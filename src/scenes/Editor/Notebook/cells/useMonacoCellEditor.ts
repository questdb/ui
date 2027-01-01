import { useCallback, useEffect, useRef } from "react"
import type { Monaco } from "@monaco-editor/react"
import type { editor } from "monaco-editor"
import {
  clearModelMarkers,
  clearValidationMarkers,
  getQueryFromCursor,
  pinMonacoContextMenu,
  validateQueryJIT,
} from "../../Monaco/utils"
import {
  registerVariableModel,
  type VariableSuggestion,
} from "../../Monaco/questdb-sql/variableCompletion"
import type { CellValidation } from "../variables/useValidateWithGlobals"

const VALIDATION_DEBOUNCE_MS = 300
const VIEW_STATE_SAVE_DEBOUNCE_MS = 300
const EAGER_TOKENIZE_MAX_LINES = 300

// Monaco colorizes async and runs seconds behind during a mount storm;
// tokenizing the small SQL model at mount (~1-2ms) makes the first paint
// colored. `forceTokenization` is internal API — degrades to async if dropped.
const forceEagerTokenization = (ed: editor.IStandaloneCodeEditor) => {
  const model = ed.getModel()
  if (!model) return
  const tokenization = (
    model as unknown as {
      tokenization?: { forceTokenization?: (lineNumber: number) => void }
    }
  ).tokenization
  try {
    tokenization?.forceTokenization?.(
      Math.min(model.getLineCount(), EAGER_TOKENIZE_MAX_LINES),
    )
  } catch {
    // fall back to Monaco's scheduled tokenization
  }
}

export type UseMonacoCellEditorOptions = {
  cellId: string
  editorMounted: boolean
  editorViewState?: editor.ICodeEditorViewState
  onFocus: () => void
  onSaveViewState: (state: editor.ICodeEditorViewState) => void
  onRunAtCursor: () => void
  onRunAll: () => void
  // Fires every time Monaco reports a content-size change. Cell.tsx uses
  // this to drive cell.topHeight (the auto-grow path). Naturally rate-
  // limited by Monaco to per-line-count changes; no debouncing needed
  // here. Caller is responsible for guarding on cell.topResized.
  onContentHeightChange?: (px: number) => void
  validation: CellValidation
  getVariableSuggestions: () => VariableSuggestion[]
}

export const useMonacoCellEditor = ({
  cellId,
  editorMounted,
  editorViewState,
  onFocus,
  onSaveViewState,
  onRunAtCursor,
  onRunAll,
  onContentHeightChange,
  validation,
  getVariableSuggestions,
}: UseMonacoCellEditorOptions) => {
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const monacoRef = useRef<Monaco | null>(null)
  const getVariableSuggestionsRef = useRef(getVariableSuggestions)
  const variableModelCleanupRef = useRef<(() => void) | null>(null)
  const validationTimeoutRef = useRef<number | null>(null)
  const viewStateSaveTimeoutRef = useRef<number | null>(null)
  const pendingViewStateRef = useRef<editor.ICodeEditorViewState | null>(null)
  const contextMenuCleanupRef = useRef<(() => void) | null>(null)
  const cursorQueryDecorationIdsRef = useRef<string[]>([])
  const decoratingRef = useRef(false)

  const decorateCursorQuery = useCallback(() => {
    const ed = editorRef.current
    const mon = monacoRef.current
    if (!ed || !mon) return
    if (decoratingRef.current) return
    decoratingRef.current = true
    try {
      const query = getQueryFromCursor(ed)
      cursorQueryDecorationIdsRef.current = ed.deltaDecorations(
        cursorQueryDecorationIdsRef.current,
        query
          ? [
              {
                range: new mon.Range(
                  query.row + 1,
                  query.column,
                  query.endRow + 1,
                  query.endColumn,
                ),
                options: {
                  isWholeLine: true,
                  linesDecorationsClassName: "cursorQueryDecoration",
                },
              },
            ]
          : [],
      )
    } finally {
      decoratingRef.current = false
    }
  }, [])

  // Refs for handlers so the once-mounted Monaco listeners always read
  // the latest callbacks instead of capturing stale closures.
  const onRunAtCursorRef = useRef(onRunAtCursor)
  onRunAtCursorRef.current = onRunAtCursor
  const onRunAllRef = useRef(onRunAll)
  onRunAllRef.current = onRunAll
  const onContentHeightChangeRef = useRef(onContentHeightChange)
  onContentHeightChangeRef.current = onContentHeightChange
  const validationRef = useRef(validation)
  validationRef.current = validation
  const onSaveViewStateRef = useRef(onSaveViewState)
  onSaveViewStateRef.current = onSaveViewState

  const flushViewStateSave = useCallback(() => {
    const state =
      editorRef.current?.saveViewState() ?? pendingViewStateRef.current
    pendingViewStateRef.current = null
    if (state) {
      onSaveViewStateRef.current(state)
    }
  }, [])

  // Capture eagerly, notify debounced: by the time a teardown effect runs the
  // editor is already disposed (saveViewState returns null), so the flush must
  // read the last state captured while the editor was alive.
  const scheduleViewStateSave = useCallback(() => {
    pendingViewStateRef.current = editorRef.current?.saveViewState() ?? null
    if (viewStateSaveTimeoutRef.current) {
      window.clearTimeout(viewStateSaveTimeoutRef.current)
    }
    viewStateSaveTimeoutRef.current = window.setTimeout(() => {
      viewStateSaveTimeoutRef.current = null
      flushViewStateSave()
    }, VIEW_STATE_SAVE_DEBOUNCE_MS)
  }, [flushViewStateSave])

  const triggerValidation = useCallback(() => {
    const ed = editorRef.current
    const mon = monacoRef.current
    if (!mon || !ed) return
    // A list can take long to answer, or never do. The mark of the last check
    // goes before the wait, and with it the cache that would skip this check.
    const query = getQueryFromCursor(ed)
    if (query && validationRef.current.mustWait(query.query)) {
      clearValidationMarkers(mon, ed, cellId)
    }
    validateQueryJIT(
      mon,
      ed,
      cellId,
      () => ({}),
      (q, signal) => validationRef.current.validate(q, signal),
    )
  }, [cellId])

  const scheduleValidation = useCallback(() => {
    if (validationTimeoutRef.current) {
      window.clearTimeout(validationTimeoutRef.current)
    }
    validationTimeoutRef.current = window.setTimeout(() => {
      triggerValidation()
      validationTimeoutRef.current = null
    }, VALIDATION_DEBOUNCE_MS)
  }, [triggerValidation])

  const handleEditorMount = useCallback(
    (ed: editor.IStandaloneCodeEditor, monaco: Monaco) => {
      editorRef.current = ed
      monacoRef.current = monaco

      if (editorViewState) {
        ed.restoreViewState(editorViewState)
      }

      forceEagerTokenization(ed)

      const reportHeight = () => {
        onContentHeightChangeRef.current?.(ed.getContentHeight())
      }

      ed.onDidContentSizeChange(reportHeight)
      reportHeight()

      contextMenuCleanupRef.current = pinMonacoContextMenu(ed)
      const model = ed.getModel()
      if (model) {
        variableModelCleanupRef.current = registerVariableModel(model, () =>
          getVariableSuggestionsRef.current(),
        )
      }

      ed.onDidFocusEditorWidget(onFocus)
      ed.onDidChangeCursorPosition(() => {
        scheduleValidation()
        decorateCursorQuery()
        scheduleViewStateSave()
      })
      ed.onDidScrollChange(scheduleViewStateSave)
      ed.onDidChangeModelContent(() => {
        scheduleValidation()
        decorateCursorQuery()
      })
      decorateCursorQuery()
      if (editorViewState) scheduleValidation()

      ed.addAction({
        id: "notebook-run",
        label: "Run Query",
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
        run: () => void onRunAtCursorRef.current(),
      })

      ed.addAction({
        id: "notebook-run-all",
        label: "Run All",
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter,
        ],
        run: () => void onRunAllRef.current(),
      })
    },
    [
      editorViewState,
      onFocus,
      scheduleValidation,
      decorateCursorQuery,
      scheduleViewStateSave,
    ],
  )

  const clearPendingTimers = useCallback(() => {
    if (validationTimeoutRef.current) {
      window.clearTimeout(validationTimeoutRef.current)
      validationTimeoutRef.current = null
    }
    if (viewStateSaveTimeoutRef.current) {
      window.clearTimeout(viewStateSaveTimeoutRef.current)
      viewStateSaveTimeoutRef.current = null
    }
  }, [])

  useEffect(() => {
    getVariableSuggestionsRef.current = getVariableSuggestions
  }, [getVariableSuggestions])

  useEffect(
    () =>
      validation.onOutdated(() => {
        clearValidationMarkers(monacoRef.current, editorRef.current, cellId)
        scheduleValidation()
      }),
    [validation, cellId, scheduleValidation],
  )

  useEffect(() => {
    if (editorMounted) return
    clearPendingTimers()
    flushViewStateSave()
    contextMenuCleanupRef.current?.()
    contextMenuCleanupRef.current = null
    variableModelCleanupRef.current?.()
    variableModelCleanupRef.current = null
    if (editorRef.current && monacoRef.current) {
      clearModelMarkers(monacoRef.current, editorRef.current)
      clearValidationMarkers(monacoRef.current, editorRef.current, cellId)
    }
    editorRef.current = null
    monacoRef.current = null
  }, [editorMounted, cellId, clearPendingTimers, flushViewStateSave])

  useEffect(() => {
    return () => {
      clearPendingTimers()
      contextMenuCleanupRef.current?.()
      contextMenuCleanupRef.current = null
      variableModelCleanupRef.current?.()
      variableModelCleanupRef.current = null
      if (editorRef.current && monacoRef.current) {
        clearModelMarkers(monacoRef.current, editorRef.current)
        clearValidationMarkers(monacoRef.current, editorRef.current, cellId)
      }
      flushViewStateSave()
    }
  }, [])

  return {
    editorRef,
    monacoRef,
    handleEditorMount,
  }
}
