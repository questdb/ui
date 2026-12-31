import Editor from "@monaco-editor/react"
import type { Monaco } from "@monaco-editor/react"
import { NotebookIcon } from "@phosphor-icons/react"
import { Stop } from "../../../components/icons"
import { Error as ErrorIcon } from "../../../components/icons"
import type { editor } from "monaco-editor"
import { useNotebookTransfer } from "../../../hooks/useNotebookTransfer"
import React, { useContext, useEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { useDispatch, useSelector, useStore } from "react-redux"
import styled, { useTheme } from "styled-components"
import type { ExecutionInfo } from ".."
import {
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogButton,
  DialogDescription,
  ForwardRef,
  Overlay,
  PaneContent,
  Text,
} from "../../../components"
import { formatScriptRunSummary } from "../QueryResult"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { withAlpha } from "../../../theme"
import { QuestContext, useEditor } from "../../../providers"
import {
  useAIStatus,
  isBlockingAIStatus,
} from "../../../providers/AIStatusProvider"
import { useAIConversationActions } from "../../../providers/AIConversationProvider"
import { useLocalStorage } from "../../../providers/LocalStorageProvider"
import type { RunWithSelectionMode } from "../../../providers/LocalStorageProvider/types"
import { actions, selectors } from "../../../store"
import { RunningType } from "../../../store/Query/types"
import { MAX_CELL_LINES, MAX_NOTEBOOK_CELLS } from "../../../store/notebook"
import type { NotificationShape } from "../../../store/Query/types"
import { NotificationType, type StoreShape } from "../../../types"
import type { ErrorResult } from "../../../utils"
import { color } from "../../../utils"
import { getMonacoThemeName } from "../../../utils/monacoInit"
import * as QuestDB from "../../../utils/questdb"
import Loader from "../Loader"
import QueryResult from "../QueryResult"
import { registerEditorActions } from "./editor-addons"
import { registerLegacyEventBusEvents } from "./legacy-event-bus"
import { QueryInNotification } from "./query-in-notification"
import { Request } from "./utils"
import {
  applyValidationMarkers,
  cancelAllValidationRequests,
  clearModelMarkers,
  clearValidationMarkers,
  findMatches,
  isFullQueryMatch,
  getErrorRange,
  getQueryFromCursor,
  getSelectedText,
  getQueryRequestFromEditor,
  getQueryRequestFromLastExecutedQuery,
  QuestDBLanguageName,
  getAllQueries,
  getQueriesFromText,
  getQueriesInRange,
  normalizeQueryText,
  QueryKey,
  createQueryKey,
  createDetachedQueryKey,
  parseQueryKey,
  createQueryKeyFromRequest,
  InflightQuery,
  createInflightQuery,
  shiftInflightQuery,
  shiftSelection,
  applyQueryKeyUpdates,
  isInflightQueryStillInPlace,
  validateQueryJIT,
  setErrorMarkerForQuery,
  getQueryStartOffset,
  getQueriesToRun,
  getQueriesStartingFromLine,
  getStatementOffsets,
  readShareLinkParams,
  clearShareLinkParams,
  buildShareLinkUrl,
  pinMonacoContextMenu,
} from "./utils"
import { toast } from "../../../components/Toast"
import { copyToClipboard } from "../../../utils/copyToClipboard"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import {
  isAuthFailure,
  isSessionEnded,
  sessionEndedQueryMessage,
} from "../../../modules/OAuth2/session"
import ButtonBar from "../ButtonBar"
import { SharedSqlConfirmationDialog } from "../SharedSqlConfirmationDialog"
import { type SharedSqlConfirmation, validateSharedSql } from "../sharedSql"
import { NotebookActionIcon } from "../../Result/ResultToolbarAction"
import { QueryDropdown } from "./QueryDropdown"
import { QueryElapsedTime } from "../../../components/QueryElapsedTime"
import {
  getDefaultQueryTimeoutMs,
  resolveStatementTimeoutMs,
  type QueryTimeoutOverride,
} from "../../../utils/queryTimeout"
import {
  createGlyphWidget,
  createGlyphWidgetId,
  toggleGlyphWidgetLoading,
  GlyphWidgetOptions,
} from "./glyphUtils"
import type { ConversationId } from "../../../providers/AIConversationProvider/types"
import { minOf } from "../../../utils/values"

type IndividualQueryResult = {
  success: boolean
  fetchedAt?: number
  result?: QuestDB.QueryRawResult
  notification:
    | (Partial<NotificationShape> & { content: ReactNode; query: QueryKey })
    | null
}

type ScriptRunPlan = Readonly<{
  runAll: boolean
  queries?: readonly Request[]
  stopAfterFailure?: boolean
  bufferId: number
  model: editor.ITextModel
  modelVersionId: number
}>

export const LINE_NUMBER_HARD_LIMIT = MAX_CELL_LINES
const QUERY_BATCH_LIMIT_ERROR = `Cannot run more than ${MAX_NOTEBOOK_CELLS} queries`

const Content = styled(PaneContent)<{ $hidden?: boolean }>`
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: ${color("editorCanvas")};
  height: 100%;
  width: 100%;

  ${({ $hidden }) =>
    $hidden &&
    `
    position: absolute;
    width: 0;
    height: 0;
    overflow: hidden;
    visibility: hidden;
  `}
  .monaco-editor .squiggly-error {
    background: none;
    border-bottom: 0.3rem ${color("statusDanger")} solid;
  }

  .monaco-scrollable-element > .scrollbar > .slider {
    background: ${color("scrollbarThumb")};
  }

  .cursorQueryDecoration {
    width: 0.2rem !important;
    background: ${color("statusSuccess")};
    margin-left: 0.5rem;

    &.hasError {
      background: ${color("statusDanger")};
    }
  }

  .glyph-widget-container {
    align-items: center;
    width: 50px !important;
    display: flex;
    align-items: center;
    gap: 5px;
    margin-left: 1rem;
    width: 53px;
    height: 100%;
  }

  .glyph-ai-icon {
    position: absolute;
    top: 50%;
    left: 0;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 4px;
    cursor: pointer;

    .ai-sparkle-hollow,
    .ai-sparkle-filled {
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
    }

    .ai-sparkle-hollow {
      visibility: visible;
    }
    .ai-sparkle-filled {
      visibility: hidden;
    }
    &:hover,
    &.highlight {
      .ai-sparkle-hollow {
        visibility: hidden;
      }
      .ai-sparkle-filled {
        visibility: visible;
      }
    }
    &.active {
      border: 1px solid
        ${({ theme }) => withAlpha(theme.color.aiPinkStart, 0.42)};
      box-shadow: none;
      background: ${({ theme }) => withAlpha(theme.color.aiPinkStart, 0.12)};
    }

    &.highlight {
      border: 1px solid ${({ theme }) => theme.color.aiPinkStart};
      background: ${({ theme }) =>
        `linear-gradient(90deg, ${withAlpha(theme.color.aiPinkStart, theme.mode === "dark" ? 0.24 : 0.18)} 0%, ${withAlpha(theme.color.aiPinkEnd, theme.mode === "dark" ? 0.24 : 0.18)} 100%)`};
      box-shadow: none;
    }
  }

  .selectionErrorHighlight {
    background-color: ${({ theme }) => theme.color.editorErrorHighlight};
    border-radius: 2px;
  }

  .selectionSuccessHighlight {
    background-color: ${({ theme }) => theme.color.editorSuccessHighlight};
    border-radius: 2px;
  }

  .searchHighlight {
    background-color: ${({ theme }) => theme.color.editorSearchHighlight};
    border-radius: 2px;
  }

  .aiQueryHighlight {
    background-color: ${({ theme }) => theme.color.editorAiHighlight};
    border-radius: 2px;
  }

  /* Keyframe animation for glyph widget spinner */
  @keyframes glyph-spin {
    from {
      transform: rotate(0);
    }
    to {
      transform: rotate(360deg);
    }
  }
`

const CancelButton = styled(Button)`
  padding: 1.2rem 0.6rem;
`

const EditorWrapper = styled.div`
  flex: 1;
  overflow: hidden;
  position: relative;
  padding: 0;
  background: ${color("editorCanvas")};
`

const getDefaultLineNumbersMinChars = (canUseAI: boolean) => {
  return canUseAI ? 7 : 5
}

const MonacoEditor = ({
  hidden = false,
  ignoreShareLink = false,
}: {
  hidden?: boolean
  ignoreShareLink?: boolean
}) => {
  const theme = useTheme()
  const editorContext = useEditor()
  const notebookTransfer = useNotebookTransfer()
  const notebookTransferRef = useRef(notebookTransfer)
  notebookTransferRef.current = notebookTransfer
  // Editor actions and legacy bus handlers are registered once in onMount; read
  // the context through a ref so they always call the latest provider
  // callbacks (current tab list, limit, positions), not mount-time ones.
  const editorContextRef = useRef(editorContext)
  editorContextRef.current = editorContext
  const { executionRefs, cleanupExecutionRefs } = editorContext
  const {
    setTabsDisabled,
    getTabsDisabled,
    editorRef,
    monacoRef,
    activeBuffer,
    updateBuffer,
    editorReadyTrigger,
    queryParamProcessedRef,
    isNavigatingFromSearchRef,
  } = editorContext
  const [hasMultipleStatements, setHasMultipleStatements] = useState(
    () => getQueriesFromText(activeBuffer.value).length > 1,
  )
  const { quest, questExecution } = useContext(QuestContext)
  const { canUse: canUseAI, status: aiStatus } = useAIStatus()
  const { runWithSelectionMode } = useLocalStorage()
  const {
    handleGlyphClick,
    hasConversationForQuery,
    shiftQueryKeysForBuffer,
    findQueryByConversationId,
  } = useAIConversationActions()
  const [request, setRequest] = useState<Request | undefined>()
  const [lastExecutedQuery, setLastExecutedQuery] = useState("")
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [scriptConfirmationOpen, setScriptConfirmationOpen] = useState(false)
  const scriptConfirmationOpenRef = useRef(false)
  const [shareLinkConfirmation, setShareLinkConfirmation] =
    useState<SharedSqlConfirmation | null>(null)
  const shareLinkRunRef = useRef<(() => void) | null>(null)
  const editorQueryIdRef = useRef<QuestDB.QueryId | null>(null)
  const scriptQueryKeyRef = useRef<QueryKey | null>(null)
  const dispatch = useDispatch()
  const store = useStore<StoreShape>()
  const running = useSelector(selectors.query.getRunning)
  const tables = useSelector(selectors.query.getTables)
  const activeNotification = useSelector(selectors.query.getActiveNotification)
  const queryNotifications = useSelector(
    selectors.query.getQueryNotificationsForBuffer(activeBuffer.id as number),
  )
  const isRunningScriptRef = useRef(false)
  const queryOffsetsRef = useRef<
    { startOffset: number; endOffset: number }[] | null
  >([])
  const pendingScriptRunRef = useRef<ScriptRunPlan | undefined>(undefined)
  const scriptRunPlanRef = useRef<ScriptRunPlan | undefined>(undefined)
  const pendingQueryRequestRef = useRef<{
    request: Request
    resultSource?: { bufferId?: number }
    timeoutOverride?: QueryTimeoutOverride
  }>(undefined)
  const queriesToRunRef = useRef<Request[]>([])
  const scriptStopRef = useRef(false)
  const stopAfterFailureRef = useRef(true)
  const lineMarkingDecorationIdsRef = useRef<string[]>([])
  const runningValueRef = useRef(running)
  const activeBufferRef = useRef(activeBuffer)
  const requestRef = useRef(request)
  const inflightQueryRef = useRef<InflightQuery | null>(null)
  const runSeqRef = useRef(0)
  const settledRunCountRef = useRef(0)
  const queryNotificationsRef = useRef(queryNotifications)
  const activeNotificationRef = useRef(activeNotification)
  const canUseAIRef = useRef(canUseAI)
  const runWithSelectionModeRef = useRef(runWithSelectionMode)
  const hasConversationForQueryRef = useRef(hasConversationForQuery)
  const shiftQueryKeysForBufferRef = useRef(shiftQueryKeysForBuffer)
  const findQueryByConversationIdRef = useRef(findQueryByConversationId)
  const isBlockingAIStatusRef = useRef(isBlockingAIStatus(aiStatus) ?? false)
  const contentJustChangedRef = useRef(false)
  const cursorChangeTimeoutRef = useRef<number | null>(null)
  const glyphWidgetsRef = useRef<Map<string, editor.IGlyphMarginWidget>>(
    new Map(),
  )
  const highlightedLineNumberRef = useRef<number | null>(null)
  const loadingGlyphLineNumberRef = useRef<number | null>(null)
  const visibleLinesRef = useRef<{ startLine: number; endLine: number }>({
    startLine: 1,
    endLine: 1,
  })
  const scrollTimeoutRef = useRef<number | null>(null)
  const notificationTimeoutRef = useRef<number | null>(null)
  const validationTimeoutRef = useRef<number | null>(null)
  const targetPositionRef = useRef<{
    lineNumber: number
    column: number
  } | null>(null)
  const currentBufferValueRef = useRef<string | undefined>(activeBuffer.value)
  const dropdownPositionRef = useRef<{ x: number; y: number } | null>(null)
  const dropdownQueriesRef = useRef<Request[]>([])
  const isContextMenuDropdownRef = useRef<boolean>(false)
  const isAIDropdownRef = useRef<boolean>(false)
  const cleanupActionsRef = useRef<(() => void)[]>([])

  // A running script keeps the editor locked: its per-query glyphs and
  // markers are keyed by line, so edits mid-run would shift them. So does a
  // shared link's run while its queries are checked: it locks the tabs too.
  // The lock is read live: a tab switch can render after it was set.
  const syncReadOnly = (editor: editor.IStandaloneCodeEditor) => {
    editor.updateOptions({
      readOnly:
        isRunningScriptRef.current ||
        getTabsDisabled() ||
        activeBufferRef.current.isTemporary === true,
    })
  }

  const revertModelToBufferValue = () => {
    if (editorRef.current && currentBufferValueRef.current !== undefined) {
      editorRef.current.setValue(currentBufferValueRef.current)
    }
  }

  const handleBufferContentChange = (value: string | undefined) => {
    if (activeBufferRef.current.isTemporary) {
      if (value !== currentBufferValueRef.current) {
        revertModelToBufferValue()
      }
      return
    }
    const lineCount = editorRef.current?.getModel()?.getLineCount()
    if (lineCount && lineCount > LINE_NUMBER_HARD_LIMIT) {
      revertModelToBufferValue()
      toast.error("Maximum line limit reached")
      return
    }
    setHasMultipleStatements(getQueriesFromText(value ?? "").length > 1)
    currentBufferValueRef.current = value
    void updateBuffer(activeBuffer.id as number, { value })
  }

  // Set the initial line number width in chars based on the number of lines in the active buffer
  const [lineNumbersMinChars, setLineNumbersMinChars] = useState(
    (canUseAI ? 7 : 5) +
      activeBuffer.value.split("\n").length.toString().length -
      1,
  )

  const toggleRunning = (runningType?: RunningType) => {
    dispatch(actions.query.toggleRunning(runningType))
  }

  const triggerJitValidation = () => {
    if (runningValueRef.current !== RunningType.NONE || requestRef.current) {
      return
    }

    if (monacoRef.current && editorRef.current) {
      const currentBufferId = activeBufferRef.current.id as number
      validateQueryJIT(
        monacoRef.current,
        editorRef.current,
        currentBufferId,
        () => executionRefs.current[currentBufferId.toString()] || {},
        (q, signal) => quest.validateQuery(q, signal),
      )
    }
  }

  const updateQueryNotification = (queryKey?: QueryKey) => {
    let newActiveNotification: NotificationShape | null = null

    if (queryKey) {
      const queryNotifications = queryNotificationsRef.current?.[queryKey]
      if (queryNotifications) {
        newActiveNotification = queryNotifications.latest || null
      }
    }

    if (activeNotificationRef.current?.query !== newActiveNotification?.query) {
      dispatch(actions.query.setActiveNotification(newActiveNotification))
    }
  }

  const getDropdownQueries = (lineNumber: number): Request[] => {
    const queriesOnLine = getQueriesStartingFromLine(
      editorRef.current!,
      lineNumber,
      queryOffsetsRef.current || [],
    )
    const queriesToRun = queriesToRunRef.current || []

    const selectionsOnLine = queriesToRun.filter(
      (query) => query.selection && query.row + 1 === lineNumber,
    )
    const nonSelectedQueries = queriesOnLine.filter(
      (query) =>
        !selectionsOnLine.some(
          (q) =>
            q.row === query.row &&
            q.column === query.column &&
            q.endRow === query.endRow &&
            q.endColumn === query.endColumn,
        ),
    )
    return [...nonSelectedQueries, ...selectionsOnLine].sort(
      (a, b) => a.column - b.column,
    )
  }

  const setCursorBeforeRunning = (query: Request) => {
    const editor = editorRef.current
    const model = editor?.getModel()
    if (!editor || !model) return

    if (query.selection) {
      const startPosition = model.getPositionAt(query.selection.startOffset)
      const endPosition = model.getPositionAt(query.selection.endOffset)
      editor.setSelection({
        startLineNumber: startPosition.lineNumber,
        startColumn: startPosition.column,
        endLineNumber: endPosition.lineNumber,
        endColumn: endPosition.column,
      })
    } else {
      const selection = editor.getSelection()
      const queryInCursor = getQueryFromCursor(editor)
      if (
        queryInCursor &&
        (runWithSelectionModeRef.current === "off" ||
          !selection ||
          selection.isEmpty()) &&
        createQueryKeyFromRequest(editor, queryInCursor) ===
          createQueryKeyFromRequest(editor, query)
      ) {
        return
      }
      editor.setPosition({
        lineNumber: query.row + 1,
        column: query.column,
      })
    }
  }

  const openDropdownAtPosition = (
    posX: number,
    posY: number,
    targetPosition: { lineNumber: number; column: number },
    isContextMenu: boolean = false,
  ) => {
    targetPositionRef.current = targetPosition
    isContextMenuDropdownRef.current = isContextMenu

    if (editorRef.current) {
      const editorContainer = editorRef.current.getDomNode()
      const containerRect = editorContainer?.getBoundingClientRect()

      let finalPosition: { x: number; y: number }

      if (containerRect) {
        const lineHeight = 24
        const lineNumber = targetPosition.lineNumber
        const scrollTop = editorRef.current.getScrollTop()

        const yPosition =
          containerRect.top +
          (lineNumber - 1) * lineHeight -
          scrollTop +
          lineHeight / 2 +
          5
        const xPosition = containerRect.left + 115

        finalPosition = { x: xPosition, y: yPosition }
      } else {
        // Fallback to click coordinates
        finalPosition = { x: posX, y: posY }
      }

      dropdownPositionRef.current = finalPosition
      isContextMenuDropdownRef.current = isContextMenu
      setDropdownOpen(true)
    }
  }

  const handleRunQuery = (query: Request, preserveSelection = false) => {
    setDropdownOpen(false)
    runQueryAction(query, RunningType.QUERY, preserveSelection)
  }

  const handleRunQueryWithTimeout = (
    query: Request,
    timeoutOverride: QueryTimeoutOverride,
  ) => {
    setDropdownOpen(false)
    runQueryAction(query, RunningType.QUERY, false, timeoutOverride)
  }

  const handleExplainQuery = (query: Request) => {
    void trackEvent(ConsoleEvent.EDITOR_GLYPH_CONTEXT_QUERY_PLAN)
    setDropdownOpen(false)
    runQueryAction(query, RunningType.EXPLAIN)
  }

  const buildAndCopyShareLink = (requests: Request[]) => {
    if (requests.length === 0) {
      toast.error("Nothing to copy")
      return
    }
    const sql = requests
      .map((r) => r.query)
      .join(";\n\n")
      .concat(";")

    const url = buildShareLinkUrl(sql)
    copyToClipboard(url)
      .then(() => {
        toast.success(
          `Copied link to the ${requests.length > 1 ? "queries" : "query"}`,
          { autoClose: 2000 },
        )
      })
      .catch(() => {
        toast.error("Failed to copy query link")
      })
  }

  const handleCopyQueryLink = (query: Request) => {
    void trackEvent(ConsoleEvent.EDITOR_COPY_QUERY_LINK, { from: "glyph" })
    setDropdownOpen(false)
    buildAndCopyShareLink([query])
  }

  const syncQueriesToRun = (
    editor: editor.IStandaloneCodeEditor,
    selectionMode: RunWithSelectionMode,
    useAllStatementOffsets = false,
  ): Request[] => {
    const queriesToRun = getQueriesToRun(
      editor,
      useAllStatementOffsets
        ? getStatementOffsets(editor)
        : (queryOffsetsRef.current ?? []),
      selectionMode,
      { queryOffsetsAreFresh: useAllStatementOffsets },
    )
    queriesToRunRef.current = queriesToRun
    dispatch(actions.query.setQueriesToRun(queriesToRun))
    return queriesToRun
  }

  // A run plan binds the editor's model to the live active tab: a switch
  // swaps the model before React renders it and before activeBufferRef follows.
  const createScriptRunPlan = (
    runAll: boolean,
    queries?: readonly Request[],
    bufferId = editorContextRef.current.getActiveBufferId(),
  ): ScriptRunPlan | undefined => {
    const model = editorRef.current?.getModel()
    if (!model || bufferId === undefined) return

    return {
      runAll,
      queries: queries ? [...queries] : undefined,
      bufferId,
      model,
      modelVersionId: model.getVersionId(),
    }
  }

  const isCurrentScriptRunPlan = (plan: ScriptRunPlan) =>
    editorContextRef.current.getActiveBufferId() === plan.bufferId &&
    editorRef.current?.getModel() === plan.model &&
    plan.model.getVersionId() === plan.modelVersionId

  const handlePrimaryRun = () => {
    const editor = editorRef.current
    if (!editor || activeBufferRef.current.isTemporary) return

    const selectionMode = runWithSelectionModeRef.current
    const selectedText = getSelectedText(editor)
    const resolvesSelection = selectionMode !== "off" && Boolean(selectedText)
    const queries = resolvesSelection
      ? getQueriesToRun(editor, getStatementOffsets(editor), selectionMode, {
          queryOffsetsAreFresh: true,
        })
      : [getQueryRequestFromEditor(editor, selectionMode)].filter(
          (request): request is Request => request !== undefined,
        )

    if (queries.length === 1) {
      handleRunQuery(queries[0])
    } else if (queries.length > 1) {
      handleTriggerRunScript(false, queries)
    }
  }

  const handleCopyLinkSelection = () => {
    void trackEvent(ConsoleEvent.EDITOR_COPY_QUERY_LINK, {
      from: "shortcut",
    })
    const editor = editorRef.current
    if (!editor) return
    // Link sharing always expands the selection to complete queries,
    // independent of the run-with-selection setting.
    buildAndCopyShareLink(
      getQueriesToRun(editor, queryOffsetsRef.current ?? [], "complete"),
    )
  }

  const handleCopyLinkAllQueries = (shortcut?: boolean) => {
    void trackEvent(ConsoleEvent.EDITOR_COPY_QUERY_LINK, {
      from: shortcut ? "shortcut-all" : "all",
    })
    const editor = editorRef.current
    if (!editor) return
    buildAndCopyShareLink(getAllQueries(editor))
  }

  const runQueryAction = (
    query: Request,
    type: RunningType.QUERY | RunningType.EXPLAIN,
    preserveSelection = false,
    timeoutOverride?: QueryTimeoutOverride,
  ) => {
    const editor = editorRef.current
    const model = editor?.getModel()
    if (!editor || !model) return

    if (validationTimeoutRef.current) {
      window.clearTimeout(validationTimeoutRef.current)
      validationTimeoutRef.current = null
    }
    if (monacoRef.current) {
      clearValidationMarkers(
        monacoRef.current,
        editor,
        activeBufferRef.current.id as number,
      )
    }

    const targetBufferId = activeBufferRef.current.id as number
    const targetModel = model
    const targetModelVersionId = model.getVersionId()
    const queryKey = createQueryKeyFromRequest(editor, query)

    questExecution.requestExecution({
      abort: () => {
        if (editorQueryIdRef.current !== null) {
          quest.abort(editorQueryIdRef.current)
          editorQueryIdRef.current = null
        }
      },
      bufferId: targetBufferId,
      execute: () => {
        if (
          activeBufferRef.current.id !== targetBufferId ||
          editorRef.current?.getModel() !== targetModel ||
          targetModel.getVersionId() !== targetModelVersionId
        ) {
          questExecution.releaseExecution(queryKey)
          toast.error(
            "The editor changed before the query could run. Run it again.",
          )
          return
        }
        pendingQueryRequestRef.current = { request: query, timeoutOverride }
        if (!preserveSelection) {
          setCursorBeforeRunning(query)
        }
        toggleRunning(type)
      },
      queryKey,
    })
  }

  const startScriptRun = (plan: ScriptRunPlan) => {
    const editor = editorRef.current
    if (!editor || !isCurrentScriptRunPlan(plan)) {
      toast.error(
        "The editor changed before the queries could run. Run them again.",
      )
      return
    }

    const queries = plan.queries ?? getAllQueries(editor)
    if (queries.length > 1) {
      const { transfer, busy } = notebookTransferRef.current
      if (busy) return
      stopAfterFailureRef.current = true
      if (queries.length > MAX_NOTEBOOK_CELLS) {
        toast.error(QUERY_BATCH_LIMIT_ERROR)
        return
      }
      void transfer({
        queries: queries.map((query) => ({
          sql: normalizeQueryText(query.selection?.queryText ?? query.query),
        })),
        source: "editor_run",
        sourceBufferId: plan.bufferId,
        compare: true,
        canActivate: () =>
          isCurrentScriptRunPlan(plan) && !scriptConfirmationOpenRef.current,
        runBatch: {
          stopAfterFailure: plan.runAll && plan.stopAfterFailure === true,
        },
        // The model is still the plan's version (isCurrentScriptRunPlan).
        ...(plan.runAll ? { runAllScript: plan.model.getValue() } : {}),
      })
      return
    }

    scriptRunPlanRef.current = plan
    dispatch(actions.query.toggleRunning(RunningType.SCRIPT))
  }

  const executePendingScriptRun = () => {
    const pending = pendingScriptRunRef.current
    if (!pending) return
    pendingScriptRunRef.current = undefined
    startScriptRun(pending)
  }

  const handleAskAI = async (query?: Request) => {
    setDropdownOpen(false)
    void trackEvent(ConsoleEvent.AI_GLYPH_CLICK)
    if (!query || !editorRef.current) return

    const queryKey = createQueryKeyFromRequest(editorRef.current, query)

    await handleGlyphClick({
      queryKey,
      bufferId: activeBufferRef.current.id!,
    })
  }
  const handleAskAIRef = useRef(handleAskAI)
  useEffect(() => {
    handleAskAIRef.current = handleAskAI
  }, [handleAskAI])

  const applyLineMarkings = (
    monaco: Monaco,
    editor: editor.IStandaloneCodeEditor,
    source?: string,
  ) => {
    const model = editor.getModel()
    const editorValue = editor.getValue()

    if (!editorValue || !model) {
      return
    }

    const queryAtCursor = getQueryFromCursor(editor)
    const activeBufferId = activeBufferRef.current.id as number

    const lineMarkingDecorations: editor.IModelDeltaDecoration[] = []
    const bufferExecutions =
      executionRefs.current[activeBufferId.toString()] || {}

    if (queryAtCursor) {
      const queryKey = createQueryKeyFromRequest(editor, queryAtCursor)
      const queryExecutionBuffer = bufferExecutions[queryKey]
      const hasError =
        queryExecutionBuffer && queryExecutionBuffer.error !== undefined
      const startLineNumber = queryAtCursor.row + 1
      const endLineNumber = queryAtCursor.endRow + 1

      if (queryExecutionBuffer && queryExecutionBuffer.selection) {
        const startPosition = model.getPositionAt(
          queryExecutionBuffer.selection.startOffset,
        )
        const endPosition = model.getPositionAt(
          queryExecutionBuffer.selection.endOffset,
        )
        const isError = queryExecutionBuffer.error !== undefined
        const isSuccess = queryExecutionBuffer.success === true

        lineMarkingDecorations.push({
          range: new monaco.Range(
            startPosition.lineNumber,
            startPosition.column,
            endPosition.lineNumber,
            endPosition.column,
          ),
          options: {
            isWholeLine: false,
            className: isError
              ? "selectionErrorHighlight"
              : isSuccess
                ? "selectionSuccessHighlight"
                : "selectionErrorHighlight",
          },
        })
      }

      lineMarkingDecorations.push({
        range: new monaco.Range(
          startLineNumber,
          queryAtCursor.column,
          endLineNumber,
          queryAtCursor.endColumn,
        ),
        options: {
          isWholeLine: true,
          linesDecorationsClassName: `cursorQueryDecoration ${hasError ? "hasError" : ""}`,
        },
      })
    }

    const newLineMarkingIds = editor.deltaDecorations(
      lineMarkingDecorationIdsRef.current,
      lineMarkingDecorations,
    )
    lineMarkingDecorationIdsRef.current = newLineMarkingIds
    if (
      ![
        "scroll",
        "script",
        "query-notifications-sync",
        "run-finished",
      ].includes(source ?? "") &&
      !isRunningScriptRef.current
    ) {
      updateQueryNotification(
        queryAtCursor
          ? createQueryKeyFromRequest(editor, queryAtCursor)
          : undefined,
      )
    }
    if (bufferExecutions) {
      setErrorMarkerForQuery(monaco, editor, bufferExecutions, queryAtCursor)
    }
  }

  const applyGlyphsAndLineMarkings = (
    monaco: Monaco,
    editor: editor.IStandaloneCodeEditor,
    source?: string,
  ) => {
    const model = editor.getModel()
    const editorValue = editor.getValue()

    if (!editorValue || !model) {
      return
    }
    let queries: Request[] = []

    const visibleLines = visibleLinesRef.current

    if (!visibleLines) {
      queries = getAllQueries(editor)
    } else {
      const totalLines = model.getLineCount()
      const bufferSize = 500

      const startLine = Math.max(1, visibleLines.startLine - bufferSize)
      const endLine = Math.min(totalLines, visibleLines.endLine + bufferSize)

      const startPosition = { lineNumber: startLine, column: 1 }
      const endPosition = {
        lineNumber: endLine,
        column: editor.getModel()?.getLineMaxColumn(endLine) ?? 1,
      }

      queries = getQueriesInRange(editor, startPosition, endPosition)
    }

    const activeBufferId = activeBufferRef.current.id as number

    const inflightQuery = inflightQueryRef.current
    const runningQueryLineNumber =
      runningValueRef.current !== RunningType.NONE &&
      inflightQuery !== null &&
      !inflightQuery.dislodged &&
      inflightQuery.bufferId === activeBufferId
        ? model.getPositionAt(inflightQuery.startOffset).lineNumber
        : null

    const allQueryOffsets: { startOffset: number; endOffset: number }[] = []
    const newGlyphWidgetIds = new Map<string, editor.IGlyphMarginWidget>()
    const newGlyphWidgetLineNumbers = new Set<number>()

    if (queries.length > 0) {
      queries.forEach((query) => {
        const queryOffsets = {
          startOffset: model.getOffsetAt({
            lineNumber: query.row + 1,
            column: query.column,
          }),
          endOffset: model.getOffsetAt({
            lineNumber: query.endRow + 1,
            column: query.endColumn,
          }),
        }
        allQueryOffsets.push(queryOffsets)
        const bufferExecutions =
          executionRefs.current[activeBufferId.toString()] || {}
        const queryKey = createQueryKeyFromRequest(editor, query)
        const queryExecutionBuffer = bufferExecutions[queryKey]
        const hasError =
          queryExecutionBuffer && queryExecutionBuffer.error !== undefined
        const isSuccessful =
          queryNotificationsRef.current?.[queryKey]?.latest?.type ===
          NotificationType.SUCCESS

        // Convert 0-based row to 1-based line number for Monaco
        const startLineNumber = query.row + 1

        const hasConversation = canUseAIRef.current
          ? hasConversationForQueryRef.current(activeBufferId, queryKey)
          : false

        const isRunningQuery = startLineNumber === runningQueryLineNumber

        const handleRunClick = () => {
          void trackEvent(ConsoleEvent.EDITOR_GLYPH_RUN)
          if (isRunningQuery) {
            toggleRunning(RunningType.NONE)
          } else {
            const dropdownQueries = getDropdownQueries(startLineNumber)
            if (dropdownQueries.length > 1) {
              dropdownQueriesRef.current = dropdownQueries
              isAIDropdownRef.current = false
              openDropdownAtPosition(
                0,
                0,
                { lineNumber: startLineNumber, column: 1 },
                false,
              )
            } else if (dropdownQueries.length === 1) {
              runQueryAction(dropdownQueries[0], RunningType.QUERY)
            }
          }
        }

        const handleAIClick = () => {
          if (isBlockingAIStatusRef.current) return
          const dropdownQueries = getDropdownQueries(startLineNumber)
          if (dropdownQueries.length > 1) {
            dropdownQueriesRef.current = dropdownQueries
            isAIDropdownRef.current = true
            openDropdownAtPosition(
              0,
              0,
              { lineNumber: startLineNumber, column: 1 },
              false,
            )
          } else if (dropdownQueries.length === 1) {
            void handleAskAIRef.current(dropdownQueries[0])
          }
        }

        const handleRunContextMenu = () => {
          void trackEvent(ConsoleEvent.EDITOR_GLYPH_CONTEXT_OPEN)
          if (isBlockingAIStatusRef.current) return
          const dropdownQueries = getDropdownQueries(startLineNumber)
          if (dropdownQueries.length > 0) {
            dropdownQueriesRef.current = dropdownQueries
            isAIDropdownRef.current = false
            openDropdownAtPosition(
              0,
              0,
              { lineNumber: startLineNumber, column: 1 },
              true,
            )
          }
        }

        const isHighlighted =
          highlightedLineNumberRef.current === startLineNumber

        const widgetOptions: GlyphWidgetOptions = {
          isHighlighted,
          isCancel: isRunningQuery,
          hasError,
          isSuccessful,
          showAI: canUseAIRef.current,
          hasConversation,
          onRunClick: handleRunClick,
          onRunContextMenu: handleRunContextMenu,
          onAIClick: handleAIClick,
        }

        const widgetId = createGlyphWidgetId(startLineNumber, widgetOptions)
        const isNewWidget = !glyphWidgetsRef.current.has(widgetId)

        if (isNewWidget && !newGlyphWidgetLineNumbers.has(startLineNumber)) {
          const widget = createGlyphWidget(startLineNumber, widgetOptions)
          editor.addGlyphMarginWidget(widget)
          newGlyphWidgetIds.set(widgetId, widget)
          newGlyphWidgetLineNumbers.add(startLineNumber)
        } else if (!isNewWidget) {
          newGlyphWidgetIds.set(
            widgetId,
            glyphWidgetsRef.current.get(widgetId)!,
          )
          newGlyphWidgetLineNumbers.add(startLineNumber)
        }
        if (isHighlighted) {
          highlightedLineNumberRef.current = null
        }
      })
    }
    glyphWidgetsRef.current.forEach((widget, widgetId) => {
      if (!newGlyphWidgetIds.has(widgetId)) {
        editor.removeGlyphMarginWidget(widget)
      }
    })
    glyphWidgetsRef.current = newGlyphWidgetIds

    queryOffsetsRef.current = allQueryOffsets

    applyLineMarkings(monaco, editor, source)
  }

  const onMount = (editor: editor.IStandaloneCodeEditor, monaco: Monaco) => {
    monacoRef.current = monaco
    editorRef.current = editor
    editor.updateOptions({
      find: {
        addExtraSpaceOnTop: false,
      },
    })
    syncReadOnly(editor)
    editor.setModel(
      monaco.editor.createModel(activeBuffer.value, QuestDBLanguageName),
    )
    editorReadyTrigger(editor)
    isNavigatingFromSearchRef.current = false

    // Support legacy bus events for non-react codebase
    cleanupActionsRef.current.push(
      registerLegacyEventBusEvents({
        editor,
        onRefresh: (result) => {
          const request =
            result && getQueryRequestFromLastExecutedQuery(result.q)
          pendingQueryRequestRef.current = request
            ? { request, resultSource: { bufferId: result.sourceBufferId } }
            : undefined
          toggleRunning(RunningType.REFRESH)
        },
        toggleRunning,
        getRunning: () => runningValueRef.current,
        isPreviewing: () => activeBufferRef.current.isTemporary === true,
        openQueryInNewTab: async (query) => {
          try {
            const created = await editorContextRef.current.addBuffer(
              { value: query },
              { shouldSelectAll: true },
            )
            return created !== undefined
          } catch (error) {
            console.error("Could not open the query in a new tab:", error)
            toast.error("Could not open the query in a new tab.")
            return false
          }
        },
      }),
    )
    cleanupActionsRef.current.push(
      registerEditorActions({
        editor,
        monaco,
        runQuery: () => {
          handlePrimaryRun()
        },
        runScript: () => {
          handleTriggerRunScript(true)
        },
        copyQueryLink: () => {
          handleCopyLinkSelection()
        },
        copyQueriesLink: () => {
          handleCopyLinkAllQueries(true)
        },
        deleteBuffer: (id: number) => editorContextRef.current.deleteBuffer(id),
        addBuffer: () => {
          if (editorContextRef.current.getTabsDisabled()) return
          void editorContextRef.current.addBuffer()
        },
      }),
    )

    cleanupActionsRef.current.push(pinMonacoContextMenu(editor))

    editor.onDidChangeCursorPosition((e) => {
      // To ensure the fixed position of the "run query" glyph we adjust the width of the line count element.
      // This width is represented in char numbers.

      if (contentJustChangedRef.current) {
        return
      }

      if (cursorChangeTimeoutRef.current) {
        window.clearTimeout(cursorChangeTimeoutRef.current)
      }

      const settledRunCountAtMove = settledRunCountRef.current
      cursorChangeTimeoutRef.current = window.setTimeout(() => {
        syncQueriesToRun(editor, runWithSelectionModeRef.current)

        if (monacoRef.current && editorRef.current) {
          // A run that settled after this move has just shown its
          // notification; the earlier move must not replace it.
          applyLineMarkings(
            monaco,
            editor,
            settledRunCountRef.current === settledRunCountAtMove
              ? e.source
              : "run-finished",
          )
        }
        cursorChangeTimeoutRef.current = null
      }, 50)

      // JIT validation on cursor move (debounced)
      if (validationTimeoutRef.current) {
        window.clearTimeout(validationTimeoutRef.current)
      }
      validationTimeoutRef.current = window.setTimeout(() => {
        triggerJitValidation()
        validationTimeoutRef.current = null
      }, 500)
    })

    editor.onDidChangeModelContent(async (e) => {
      const model = editor.getModel()
      if (!model) return

      const lineCount = model.getLineCount()
      if (lineCount) {
        setLineNumbersMinChars(
          getDefaultLineNumbersMinChars(canUseAIRef.current) +
            (lineCount.toString().length - 1),
        )
      }

      contentJustChangedRef.current = true

      const activeBufferId = activeBufferRef.current.id as number
      const bufferExecutions = executionRefs.current[activeBufferId.toString()]

      const notificationKeyUpdates = new Map<QueryKey, QueryKey>()

      const inflightQueryBeforeChanges =
        inflightQueryRef.current &&
        inflightQueryRef.current.bufferId === activeBufferId
          ? inflightQueryRef.current
          : null
      let inflightQueryAfterChanges: InflightQuery | null = null
      if (inflightQueryBeforeChanges) {
        const shiftedInflightQuery = shiftInflightQuery(
          inflightQueryBeforeChanges,
          e.changes,
        )
        inflightQueryRef.current = shiftedInflightQuery
        inflightQueryAfterChanges = shiftedInflightQuery
        if (
          shiftedInflightQuery.queryKey !== inflightQueryBeforeChanges.queryKey
        ) {
          questExecution.rekeyActive(
            inflightQueryBeforeChanges.queryKey,
            shiftedInflightQuery.queryKey,
          )
          // Dispatched before this handler's await below: the settle handlers
          // read the live inflight key, so a query completing during the await
          // must already find its notification under the shifted key.
          dispatch(
            actions.query.updateNotificationKey(
              inflightQueryBeforeChanges.queryKey,
              shiftedInflightQuery.queryKey,
              activeBufferId,
            ),
          )
        }
      }

      if (bufferExecutions) {
        const keysToUpdate: Array<{
          oldKey: QueryKey
          newKey: QueryKey
          data: ExecutionInfo
        }> = []
        Object.keys(bufferExecutions).forEach((key) => {
          const queryKey = key as QueryKey
          const { queryText, startOffset, endOffset } =
            bufferExecutions[queryKey]

          const effectiveOffsetDelta = e.changes
            .filter((change) => change.rangeOffset < endOffset)
            .reduce(
              (acc, change) => acc + change.text.length - change.rangeLength,
              0,
            )

          if (effectiveOffsetDelta === 0) {
            return
          }

          const newOffset = startOffset + effectiveOffsetDelta
          const selection = bufferExecutions[queryKey].selection
          const shiftedSelection = selection
            ? {
                startOffset: selection.startOffset + effectiveOffsetDelta,
                endOffset: selection.endOffset + effectiveOffsetDelta,
              }
            : undefined
          keysToUpdate.push({
            oldKey: queryKey,
            newKey: createQueryKey(queryText, newOffset),
            data: {
              ...bufferExecutions[queryKey],
              startOffset: newOffset,
              endOffset: endOffset + effectiveOffsetDelta,
              selection: shiftedSelection,
            },
          })
        })

        applyQueryKeyUpdates(bufferExecutions, keysToUpdate)
        keysToUpdate.forEach(({ oldKey, newKey }) => {
          notificationKeyUpdates.set(oldKey, newKey)
        })
      }

      const currentNotifications = queryNotificationsRef.current || {}

      Object.keys(currentNotifications).forEach((key) => {
        const queryKey = key as QueryKey

        if (
          queryKey === inflightQueryBeforeChanges?.queryKey ||
          queryKey === inflightQueryAfterChanges?.queryKey
        ) {
          return
        }

        const { queryText, startOffset, endOffset } = parseQueryKey(queryKey)
        const effectiveOffsetDelta = e.changes
          .filter((change) => change.rangeOffset < endOffset)
          .reduce(
            (acc, change) => acc + change.text.length - change.rangeLength,
            0,
          )

        if (effectiveOffsetDelta === 0) {
          return
        }

        const newOffset = startOffset + effectiveOffsetDelta
        const newKey = createQueryKey(queryText, newOffset)
        notificationKeyUpdates.set(queryKey, newKey)
      })

      if (bufferExecutions && Object.keys(bufferExecutions).length === 0) {
        cleanupExecutionRefs(activeBufferId)
      }
      executionRefs.current[activeBufferId.toString()] = bufferExecutions

      let shiftedQueryKeys = false
      if (e.changes.length > 0) {
        const earliestChangeOffset = minOf(e.changes.map((c) => c.rangeOffset))
        const totalDelta = e.changes.reduce(
          (acc, c) => acc + c.text.length - c.rangeLength,
          0,
        )
        if (totalDelta !== 0) {
          shiftedQueryKeys = await shiftQueryKeysForBufferRef.current(
            activeBufferId,
            earliestChangeOffset,
            totalDelta,
          )
        }
      }

      if (!shiftedQueryKeys) {
        applyGlyphsAndLineMarkings(monaco, editor)
      }

      syncQueriesToRun(editor, runWithSelectionModeRef.current)

      contentJustChangedRef.current = false
      if (notificationKeyUpdates.size > 0) {
        dispatch(
          actions.query.updateNotificationKeys(
            Array.from(notificationKeyUpdates, ([oldKey, newKey]) => ({
              oldKey,
              newKey,
            })),
            activeBufferId,
          ),
        )
      }

      // JIT validation (debounced)
      if (validationTimeoutRef.current) {
        window.clearTimeout(validationTimeoutRef.current)
      }
      validationTimeoutRef.current = window.setTimeout(() => {
        triggerJitValidation()
        validationTimeoutRef.current = null
      }, 1000)
    })

    editor.onDidChangeModel(() => {
      cancelAllValidationRequests()
      if (validationTimeoutRef.current) {
        window.clearTimeout(validationTimeoutRef.current)
        validationTimeoutRef.current = null
      }
      glyphWidgetsRef.current.forEach((widget) => {
        editorRef.current?.removeGlyphMarginWidget(widget)
      })
      glyphWidgetsRef.current.clear()
      const lineCount = editorRef.current?.getModel()?.getLineCount()
      const hasContent =
        (editorRef.current?.getModel()?.getValueLength() ?? 0) > 0
      if (lineCount) {
        setLineNumbersMinChars(
          getDefaultLineNumbersMinChars(canUseAIRef.current) +
            (lineCount.toString().length - 1),
        )
        if (hasContent) {
          void trackEvent(ConsoleEvent.EDITOR_VIEW_TAB, { lines: lineCount })
        }
      }
      setTimeout(() => {
        if (monacoRef.current && editorRef.current) {
          applyGlyphsAndLineMarkings(monacoRef.current, editorRef.current)
        }
      }, 10)
    })

    editor.onDidScrollChange(() => {
      if (scrollTimeoutRef.current) {
        window.clearTimeout(scrollTimeoutRef.current)
      }

      scrollTimeoutRef.current = window.setTimeout(() => {
        const visibleRanges = editor.getVisibleRanges()
        if (visibleRanges.length > 0) {
          const firstRange = visibleRanges[0]

          const newVisibleLines = {
            startLine: firstRange.startLineNumber,
            endLine: firstRange.endLineNumber,
          }

          // Check if visible range has changed significantly (more than 100 lines)
          const oldVisibleLines = visibleLinesRef.current
          const startLineDiff = Math.abs(
            newVisibleLines.startLine - oldVisibleLines.startLine,
          )
          const endLineDiff = Math.abs(
            newVisibleLines.endLine - oldVisibleLines.endLine,
          )

          visibleLinesRef.current = newVisibleLines

          if (startLineDiff > 100 || endLineDiff > 100) {
            if (monacoRef.current && editorRef.current) {
              applyGlyphsAndLineMarkings(
                monacoRef.current,
                editorRef.current,
                "scroll",
              )
            }
          }
        }
        scrollTimeoutRef.current = null
      }, 200)
    })

    // Insert query, if one is found in the URL.
    // Support multi-line queries (URL encoded).
    const { query, executeQuery } = ignoreShareLink
      ? { query: null, executeQuery: null }
      : readShareLinkParams()
    const model = editor.getModel()

    // Using IIFE to await the new buffer creation before computing/executing the queries against the model.
    void (async () => {
      let sharedBufferId = activeBufferRef.current.id
      if (query && model && !queryParamProcessedRef.current) {
        const trimmedQuery = query.trim()
        // Find if the query is already in the editor
        const matches = findMatches(model, trimmedQuery)
        const statementOffsets = getStatementOffsets(editor)
        const fullQueryMatch = matches?.find((match) =>
          isFullQueryMatch(editor, match.range, statementOffsets),
        )
        if (fullQueryMatch) {
          editor.setSelection(fullQueryMatch.range)
          editor.revealPositionInCenter({
            lineNumber: fullQueryMatch.range.startLineNumber,
            column: fullQueryMatch.range.startColumn,
          })
          // otherwise, open the query in a new buffer
        } else {
          const source = await editorContext.addBuffer(
            { label: "Shared Query", value: trimmedQuery },
            { shouldSelectAll: true },
          )
          sharedBufferId = source?.id
        }
        queryParamProcessedRef.current = true
      }

      const initialVisibleRanges = editor.getVisibleRanges()
      if (initialVisibleRanges.length > 0) {
        const firstRange = initialVisibleRanges[0]

        visibleLinesRef.current = {
          startLine: firstRange.startLineNumber,
          endLine: firstRange.endLineNumber,
        }
      }

      // Initial decoration setup
      applyGlyphsAndLineMarkings(monaco, editor)
      // A ?query link selects its statements to run them all; the selection
      // always expands to complete queries, even when the run-with-selection
      // setting is off.
      const runsShareLinkSelection = Boolean(query && executeQuery)
      const queriesToRun = syncQueriesToRun(
        editor,
        runsShareLinkSelection ? "complete" : runWithSelectionModeRef.current,
        runsShareLinkSelection,
      )

      if (!query || !executeQuery || sharedBufferId === undefined) {
        triggerJitValidation()
      } else if (queriesToRun.length === 1) {
        const runPlan = createScriptRunPlan(false, queriesToRun, sharedBufferId)
        if (!runPlan) {
          clearShareLinkParams()
          return
        }
        const runQueries = () => {
          if (!isCurrentScriptRunPlan(runPlan)) return
          handleRunQuery(queriesToRun[0], true)
        }

        const statements = queriesToRun.map((q) =>
          q.selection ? q.selection.queryText : q.query,
        )
        const sharedSql = query.trim()
        setTabsDisabled(true)
        editor.updateOptions({ readOnly: true })
        const unlockEditor = () => {
          setTabsDisabled(false)
          if (editorRef.current) syncReadOnly(editorRef.current)
        }
        void validateSharedSql(statements, (sql) => quest.validateQuery(sql))
          .then(({ writeQueryTypes }) => {
            unlockEditor()
            if (!isCurrentScriptRunPlan(runPlan)) return
            if (writeQueryTypes.length > 0) {
              shareLinkRunRef.current = runQueries
              setShareLinkConfirmation({
                sql: sharedSql,
                statementCount: statements.length,
                writeQueryTypes,
              })
            } else {
              runQueries()
            }
          })
          .catch(() => {
            unlockEditor()
            if (!isCurrentScriptRunPlan(runPlan)) return
            shareLinkRunRef.current = runQueries
            setShareLinkConfirmation({
              sql: sharedSql,
              statementCount: statements.length,
              writeQueryTypes: [],
              unclassified: true,
            })
          })
      }

      if (!ignoreShareLink) clearShareLinkParams()
    })()
  }

  const runIndividualQuery = async (
    query: Request,
    isLast: boolean,
  ): Promise<IndividualQueryResult> => {
    const editor = editorRef.current
    const model = editorRef.current?.getModel()
    if (!editor || !model) {
      return {
        success: false,
        notification: null,
        result: undefined,
      }
    }

    const effectiveQueryText = query.selection
      ? query.selection.queryText
      : query.query
    const queryKey = createQueryKeyFromRequest(editor, query)
    const activeBufferId = activeBuffer.id as number
    let notification:
      | (Partial<NotificationShape> & { content: ReactNode; query: QueryKey })
      | null = null
    dispatch(actions.query.setResult(undefined))

    // Clear JIT validation markers — execution result takes over.
    if (monacoRef.current) {
      clearValidationMarkers(monacoRef.current, editor, activeBufferId)
    }
    if (validationTimeoutRef.current) {
      window.clearTimeout(validationTimeoutRef.current)
      validationTimeoutRef.current = null
    }

    const statementTimeoutMs = getDefaultQueryTimeoutMs()
    const startedAt = Date.now()
    dispatch(
      actions.query.setActiveNotification({
        type: NotificationType.LOADING,
        query: `${activeBufferRef.current.label}@${0}-${0}`,
        content: (
          <Box gap="1rem" align="center">
            <Text color="contentPrimary">
              Running query &quot;
              {effectiveQueryText.length > 30
                ? `${effectiveQueryText.slice(0, 30)}...`
                : effectiveQueryText}
              &quot;
            </Text>
            {statementTimeoutMs !== undefined && (
              <QueryElapsedTime
                startedAt={startedAt}
                timeoutMs={statementTimeoutMs}
              />
            )}
          </Box>
        ),
        createdAt: new Date(),
      }),
    )

    try {
      const { promise: scriptQueryPromise, queryId: scriptQueryId } =
        quest.queryRaw(normalizeQueryText(effectiveQueryText), {
          limit: "0,1000",
          explain: true,
          cancellable: true,
          statementTimeoutMs,
        })
      editorQueryIdRef.current = scriptQueryId

      const result = await scriptQueryPromise
      const fetchedAt = Date.now()
      if (result.type === QuestDB.Type.DQL) {
        dispatch(actions.query.recordQueryExecution(result.query))
      }

      const bufferIdStr = activeBufferId.toString()
      if (executionRefs.current[bufferIdStr]) {
        delete executionRefs.current[bufferIdStr][queryKey]
        if (Object.keys(executionRefs.current[bufferIdStr]).length === 0) {
          cleanupExecutionRefs(activeBufferId)
        }
      }

      if (
        result.type === QuestDB.Type.DDL ||
        result.type === QuestDB.Type.DML
      ) {
        notification = {
          query: queryKey,
          content: <QueryInNotification query={effectiveQueryText} />,
        }
      }

      if (result.type === QuestDB.Type.NOTICE) {
        notification = {
          query: queryKey,
          content: (
            <Text color="contentPrimary" ellipsis title={effectiveQueryText}>
              {result.notice}
              {effectiveQueryText !== undefined &&
                effectiveQueryText !== "" &&
                `: ${effectiveQueryText}`}
            </Text>
          ),
          sideContent: <QueryInNotification query={effectiveQueryText} />,
          type: NotificationType.NOTICE,
        }
      }

      if (result.type === QuestDB.Type.DQL) {
        setLastExecutedQuery(effectiveQueryText)
        notification = {
          query: queryKey,
          jitCompiled: result.explain?.jitCompiled ?? false,
          content: <QueryResult {...result.timings} rowCount={result.count} />,
          sideContent: <QueryInNotification query={effectiveQueryText} />,
        }
      }

      if (query.selection) {
        const bufferIdStr = activeBufferId.toString()
        if (!executionRefs.current[bufferIdStr]) {
          executionRefs.current[bufferIdStr] = {}
        }

        const queryStartOffset = getQueryStartOffset(editor, query)
        executionRefs.current[bufferIdStr][queryKey] = {
          success: true,
          selection: query.selection,
          queryText: query.query,
          startOffset: queryStartOffset,
          endOffset: queryStartOffset + normalizeQueryText(query.query).length,
        }
      }

      if (isLast) {
        dispatch(actions.query.setResult(result, activeBufferId, fetchedAt))
      }

      return {
        success: true,
        fetchedAt,
        notification,
        result,
      }
    } catch (_error: unknown) {
      const error = _error as ErrorResult
      const message = isSessionEnded(error)
        ? sessionEndedQueryMessage(error)
        : error.error || "Query failed"

      // A session end or failed renewal is no SQL error: it has no position
      // to mark in the query.
      if (!isAuthFailure(error)) {
        const bufferIdStr = activeBufferId.toString()
        if (!executionRefs.current[bufferIdStr]) {
          executionRefs.current[bufferIdStr] = {}
        }

        const startOffset = getQueryStartOffset(editor, query)
        executionRefs.current[bufferIdStr][queryKey] = {
          error,
          queryText: query.query,
          startOffset,
          endOffset: startOffset + normalizeQueryText(query.query).length,
          selection: query.selection,
        }
      }

      notification = {
        query: queryKey,
        content: <Text color="statusDanger">{message}</Text>,
        sideContent: <QueryInNotification query={query.query} />,
        type: NotificationType.ERROR,
      }
      return {
        success: false,
        notification,
        result: undefined,
      }
    }
  }

  const setScriptConfirmation = (open: boolean) => {
    scriptConfirmationOpenRef.current = open
    setScriptConfirmationOpen(open)
  }

  const handleTriggerRunScript = (
    runAll?: boolean,
    selectedQueries?: readonly Request[],
  ) => {
    if (activeBufferRef.current.isTemporary) return
    if (runningValueRef.current === RunningType.SCRIPT && runAll) {
      dispatch(actions.query.toggleRunning())
      return
    }

    const runPlan = createScriptRunPlan(Boolean(runAll), selectedQueries)
    if (runPlan) triggerScriptRun(runPlan)
  }

  const triggerScriptRun = (runPlan: ScriptRunPlan) => {
    if (!runPlan.runAll && (!runPlan.queries || runPlan.queries.length < 2)) {
      return
    }

    void trackEvent(ConsoleEvent.EDITOR_RUN_MULTIPLE, {
      queryCount: runPlan.queries?.length ?? 0,
      runAll: runPlan.runAll,
    })

    if (
      runningValueRef.current === RunningType.NONE &&
      !questExecution.isAnyRunning()
    ) {
      if (runPlan.runAll) {
        setScriptConfirmation(true)
      } else {
        startScriptRun(runPlan)
      }
      return
    }

    pendingScriptRunRef.current = runPlan
    setScriptConfirmation(true)
  }

  const handleConfirmRunScript = () => {
    setScriptConfirmation(false)

    questExecution.cancelActive()

    const stopAfterFailure = stopAfterFailureRef.current
    if (pendingScriptRunRef.current) {
      pendingScriptRunRef.current = {
        ...pendingScriptRunRef.current,
        stopAfterFailure,
      }
      if (runningValueRef.current === RunningType.NONE) {
        executePendingScriptRun()
      } else {
        toggleRunning(RunningType.NONE)
      }
      return
    }

    const runPlan = createScriptRunPlan(true)
    if (!runPlan) return
    startScriptRun({ ...runPlan, stopAfterFailure })
  }

  const handleToggleDialog = (open: boolean) => {
    setScriptConfirmation(open)
    if (!open) {
      setTimeout(() => editorRef.current?.focus())
    }
  }

  const handleCloseDialog = () => {
    if (!scriptConfirmationOpen) return
    pendingScriptRunRef.current = undefined
    handleToggleDialog(false)
  }

  const handleConfirmShareLinkRun = () => {
    const run = shareLinkRunRef.current
    shareLinkRunRef.current = null
    setShareLinkConfirmation(null)
    run?.()
  }

  const handleCancelShareLinkRun = () => {
    shareLinkRunRef.current = null
    setShareLinkConfirmation(null)
    setTimeout(() => editorRef.current?.focus())
  }

  const handleRunScript = async () => {
    let successfulQueries = 0
    let failedQueries = 0
    const editor = editorRef.current
    const monaco = monacoRef.current
    if (!editor || !monaco) return
    const runPlan = scriptRunPlanRef.current
    scriptRunPlanRef.current = undefined
    if (!runPlan || !isCurrentScriptRunPlan(runPlan)) {
      toast.error(
        "The editor changed before the queries could run. Run them again.",
      )
      dispatch(actions.query.stopRunning())
      if (scriptQueryKeyRef.current !== null) {
        questExecution.releaseExecution(scriptQueryKeyRef.current)
        scriptQueryKeyRef.current = null
      }
      return
    }
    const queriesToRun = runPlan.runAll ? undefined : runPlan.queries
    const runningAllQueries = !queriesToRun
    const stopAfterFailure =
      runningAllQueries &&
      (runPlan.stopAfterFailure ?? stopAfterFailureRef.current)
    // Clear all notifications & execution refs for the buffer
    const activeBufferId = activeBuffer.id as number
    if (runningAllQueries) {
      dispatch(actions.query.cleanupBufferNotifications(activeBufferId))
      cleanupExecutionRefs(activeBufferId)
    }

    isRunningScriptRef.current = true
    setTabsDisabled(true)
    const queries = queriesToRun ?? getAllQueries(editor)
    const individualQueryResults: Array<IndividualQueryResult> = []

    editor.updateOptions({ readOnly: true })

    // Drain pending microtasks (e.g., an aborted chat query's rejection
    // dispatching addNotification) before the loop starts, so iteration 0's
    // setActiveNotification / toggleGlyphWidgetLoading aren't clobbered.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    const startTime = Date.now()
    for (let i = 0; i < queries.length; i++) {
      // The run can also be stopped while it waits to start, e.g. by the end
      // of the session. No statement may be sent after that.
      if (scriptStopRef.current) break
      const query = queries[i]
      const lineNumber = query.row + 1
      editor.revealPositionInCenterIfOutsideViewport({
        lineNumber,
        column: query.column,
      })

      loadingGlyphLineNumberRef.current = lineNumber
      toggleGlyphWidgetLoading(lineNumber, true)

      const result = await runIndividualQuery(query, i === queries.length - 1)

      toggleGlyphWidgetLoading(lineNumber, false)
      loadingGlyphLineNumberRef.current = null

      individualQueryResults.push(result)
      if (result.success) {
        successfulQueries++
      } else {
        failedQueries++
      }
      if (scriptStopRef.current || (failedQueries > 0 && stopAfterFailure)) {
        break
      }
    }

    const duration = (Date.now() - startTime) * 1e6

    const lastResult = individualQueryResults[individualQueryResults.length - 1]
    if (lastResult && lastResult.result?.type === QuestDB.Type.DQL) {
      dispatch(
        actions.query.setResult(
          lastResult.result,
          activeBufferId,
          lastResult.fetchedAt,
        ),
      )
    }

    const querySchemaMessageTypes = [
      QuestDB.Type.DDL,
      QuestDB.Type.DML,
      QuestDB.Type.NOTICE,
    ]
    const querySchemaMessage = individualQueryResults
      .filter((result) => result && result.result)
      .find(
        (result) =>
          result?.result?.type &&
          querySchemaMessageTypes.includes(result.result.type),
      )

    if (querySchemaMessage) {
      eventBus.publish(EventType.MSG_QUERY_SCHEMA, querySchemaMessage.result)
    }

    individualQueryResults
      .filter((result) => result && result.notification)
      .map((result) => result.notification)
      .forEach((notification) => {
        dispatch(
          actions.query.addNotification(
            { ...notification!, updateActiveNotification: false },
            activeBuffer.id as number,
          ),
        )
      })

    const lastFailureIndex = individualQueryResults.reduce(
      (acc, result, index) => (result.success ? acc : index),
      -1,
    )
    if (lastFailureIndex !== -1) {
      editor.setPosition(
        {
          lineNumber: queries[lastFailureIndex].row + 1,
          column: queries[lastFailureIndex].column,
        },
        "script",
      )
    }
    editor.focus()
    // Ending the session unmounts the editor while the script settles, and an
    // editor without a model has no position. The run must still be settled.
    const position = editor.getPosition()
    if (position) editor.revealPositionInCenterIfOutsideViewport(position)

    const completedGracefully = queries.length === individualQueryResults.length
    if (
      completedGracefully ||
      (failedQueries > 0 && stopAfterFailure) ||
      scriptStopRef.current
    ) {
      isRunningScriptRef.current = false
      dispatch(actions.query.stopRunning())
      if (scriptQueryKeyRef.current !== null) {
        questExecution.releaseExecution(scriptQueryKeyRef.current)
        scriptQueryKeyRef.current = null
      }
    }

    dispatch(
      actions.query.addNotification(
        {
          query: `${activeBuffer.label}@${LINE_NUMBER_HARD_LIMIT + 1}-${LINE_NUMBER_HARD_LIMIT + 1}`,
          createdAt: new Date(),
          content: (
            <Text color="contentPrimary">
              {formatScriptRunSummary(
                duration,
                successfulQueries,
                failedQueries,
                completedGracefully,
              )}
            </Text>
          ),
          type: completedGracefully
            ? NotificationType.SUCCESS
            : NotificationType.ERROR,
        },
        activeBufferId,
      ),
    )
    setTabsDisabled(false)
    isRunningScriptRef.current = false
    stopAfterFailureRef.current = true
    syncReadOnly(editor)
    if (scriptStopRef.current) {
      scriptStopRef.current = false
      if (!scriptConfirmationOpenRef.current) {
        executePendingScriptRun()
      }
    }
  }

  useEffect(() => {
    runWithSelectionModeRef.current = runWithSelectionMode
    const editor = editorRef.current
    if (!editor) return
    syncQueriesToRun(editor, runWithSelectionMode)
  }, [runWithSelectionMode])

  useEffect(() => {
    canUseAIRef.current = canUseAI
    const lineCount = editorRef.current?.getModel()?.getLineCount()
    if (lineCount) {
      setLineNumbersMinChars(
        getDefaultLineNumbersMinChars(canUseAIRef.current) +
          (lineCount.toString().length - 1),
      )
    }
    if (monacoRef.current && editorRef.current) {
      applyGlyphsAndLineMarkings(monacoRef.current, editorRef.current)
    }
  }, [canUseAI])

  useEffect(() => {
    activeNotificationRef.current = activeNotification
  }, [activeNotification])

  useEffect(() => {
    const gridNotificationKeySuffix = `@${LINE_NUMBER_HARD_LIMIT + 1}-${LINE_NUMBER_HARD_LIMIT + 1}`
    const previous = queryNotificationsRef.current
    queryNotificationsRef.current = queryNotifications
    // Grid and script notifications share a key outside the editor's lines;
    // only a change to a query's own notification moves its glyph. React
    // batches a script's final dispatches into one render, so the active
    // notification cannot tell them apart.
    const editorNotificationChanged = Object.keys({
      ...previous,
      ...queryNotifications,
    }).some(
      (queryKey) =>
        !queryKey.endsWith(gridNotificationKeySuffix) &&
        previous?.[queryKey as QueryKey] !==
          queryNotifications?.[queryKey as QueryKey],
    )
    if (
      monacoRef.current &&
      editorRef.current &&
      !contentJustChangedRef.current &&
      editorNotificationChanged
    ) {
      applyGlyphsAndLineMarkings(
        monacoRef.current,
        editorRef.current,
        "query-notifications-sync",
      )
    }
  }, [queryNotifications])

  useEffect(() => {
    if (running === RunningType.NONE && request) {
      if (editorQueryIdRef.current !== null) {
        quest.abort(editorQueryIdRef.current)
        editorQueryIdRef.current = null
      }
      setRequest(undefined)
    }
  }, [request, running, quest])

  useEffect(() => {
    runningValueRef.current = running
    const editor = editorRef.current
    const monaco = monacoRef.current
    if (!editor || !monaco) {
      return
    }
    if (running !== RunningType.NONE) {
      cancelAllValidationRequests()
      clearModelMarkers(monaco, editor)
      clearValidationMarkers(
        monaco,
        editor,
        activeBufferRef.current.id as number,
      )
      if (validationTimeoutRef.current) {
        window.clearTimeout(validationTimeoutRef.current)
        validationTimeoutRef.current = null
      }
    }
    if (![RunningType.NONE, RunningType.SCRIPT].includes(running)) {
      applyGlyphsAndLineMarkings(monaco, editor)

      const captured = pendingQueryRequestRef.current
      const capturedRequest = captured?.request
      pendingQueryRequestRef.current = undefined
      const request =
        running === RunningType.REFRESH
          ? (capturedRequest ??
            getQueryRequestFromLastExecutedQuery(lastExecutedQuery))
          : (capturedRequest ??
            getQueryRequestFromEditor(editor, runWithSelectionModeRef.current))

      const isRunningExplain = running === RunningType.EXPLAIN

      const targetBufferId = activeBufferRef.current.id as number
      // The active editor owns the execution guard; the tab that produced
      // the displayed grid owns the refresh result and query log entries.
      const outputBufferId = captured?.resultSource
        ? captured.resultSource.bufferId
        : targetBufferId

      if (request?.query) {
        const parentQuery = request.query
        const runStartOffset = getQueryStartOffset(editor, request)
        const runModelVersionId = editor.getModel()?.getVersionId() ?? null
        // A refresh of another tab's result has no position in this editor.
        const anchoredToEditor = outputBufferId === targetBufferId
        const parentQueryKey = anchoredToEditor
          ? createQueryKey(parentQuery, runStartOffset)
          : createDetachedQueryKey(parentQuery)
        const runSeq = ++runSeqRef.current
        const isCurrentRun = () => runSeqRef.current === runSeq
        inflightQueryRef.current = anchoredToEditor
          ? createInflightQuery(targetBufferId, parentQuery, runStartOffset)
          : null
        questExecution.markActive(targetBufferId, parentQueryKey, () => {
          if (editorQueryIdRef.current !== null) {
            quest.abort(editorQueryIdRef.current)
            editorQueryIdRef.current = null
          }
        })

        const staleExecutions = executionRefs.current[targetBufferId.toString()]
        if (staleExecutions && staleExecutions[parentQueryKey]) {
          delete staleExecutions[parentQueryKey]
          if (Object.keys(staleExecutions).length === 0) {
            cleanupExecutionRefs(targetBufferId)
          }
        }

        const originalQueryText = request.selection
          ? request.selection.queryText
          : request.query
        let queryToRun = originalQueryText
        if (isRunningExplain) {
          queryToRun = `EXPLAIN ${originalQueryText}`
        }
        const statementTimeoutMs = isRunningExplain
          ? undefined
          : resolveStatementTimeoutMs(
              captured?.timeoutOverride,
              getDefaultQueryTimeoutMs(),
            )
        const runStartedAt = Date.now()
        let loadingAt: Date | undefined

        // give the notification a slight delay to prevent flashing for fast queries
        notificationTimeoutRef.current = window.setTimeout(() => {
          if (
            isCurrentRun() &&
            runningValueRef.current &&
            requestRef.current &&
            editor
          ) {
            loadingAt = new Date()
            dispatch(
              actions.query.addNotification(
                {
                  type: NotificationType.LOADING,
                  createdAt: loadingAt,
                  query: inflightQueryRef.current?.queryKey ?? parentQueryKey,
                  isExplain: isRunningExplain,
                  content: (
                    <Box gap="1rem" align="center">
                      <Text color="contentPrimary">Running...</Text>
                      <CancelButton
                        variant="dangerGhost"
                        onClick={() => toggleRunning()}
                      >
                        <Stop size="18px" />
                      </CancelButton>
                      {statementTimeoutMs !== undefined && (
                        <QueryElapsedTime
                          startedAt={runStartedAt}
                          timeoutMs={statementTimeoutMs}
                        />
                      )}
                    </Box>
                  ),
                  sideContent: <QueryInNotification query={queryToRun} />,
                },
                outputBufferId,
              ),
            )
          }
          notificationTimeoutRef.current = null
        }, 1000)

        const settleExecution = () => {
          // A run superseded by a newer one settles under its own key and must
          // not touch the shared running state the newer run now owns.
          if (!isCurrentRun()) {
            return { inflightQuery: null, currentQueryKey: parentQueryKey }
          }
          settledRunCountRef.current += 1
          if (notificationTimeoutRef.current) {
            window.clearTimeout(notificationTimeoutRef.current)
            notificationTimeoutRef.current = null
          }
          setRequest(undefined)
          dispatch(actions.query.stopRunning())
          const inflightQuery = inflightQueryRef.current
          const currentQueryKey = inflightQuery?.queryKey ?? parentQueryKey
          questExecution.releaseExecution(currentQueryKey)
          return { inflightQuery, currentQueryKey }
        }

        const getAnchoredInflightQuery = (
          inflightQuery: InflightQuery | null,
          model: editor.ITextModel | null,
        ): InflightQuery | null =>
          inflightQuery !== null &&
          model !== null &&
          activeBufferRef.current.id === targetBufferId &&
          isInflightQueryStillInPlace(model.getValue(), inflightQuery)
            ? inflightQuery
            : null

        const retiredLoadingTarget = (currentQueryKey: QueryKey) => {
          const state = store.getState().query
          const latest =
            outputBufferId === undefined
              ? state.activeNotification
              : state.queryNotifications[outputBufferId]?.[currentQueryKey]
                  ?.latest
          if (!loadingAt || latest?.createdAt !== loadingAt) return null
          return {
            updateActiveNotification:
              state.activeNotification?.createdAt === loadingAt,
          }
        }

        const buildSuccessNotification = (
          result: QuestDB.QueryRawResult,
          currentQueryKey: QueryKey,
          updateActiveNotification?: boolean,
        ) => {
          if (result.type === QuestDB.Type.DQL) {
            return {
              query: currentQueryKey,
              isExplain: isRunningExplain,
              jitCompiled: result.explain?.jitCompiled ?? false,
              content: (
                <QueryResult {...result.timings} rowCount={result.count} />
              ),
              sideContent: <QueryInNotification query={queryToRun} />,
              updateActiveNotification,
            }
          }
          if (result.type === QuestDB.Type.NOTICE) {
            return {
              query: currentQueryKey,
              isExplain: isRunningExplain,
              content: (
                <Text color="contentPrimary" ellipsis title={queryToRun}>
                  {result.notice}
                  {queryToRun !== undefined &&
                    queryToRun !== "" &&
                    `: ${queryToRun}`}
                </Text>
              ),
              sideContent: <QueryInNotification query={queryToRun} />,
              type: NotificationType.NOTICE,
              updateActiveNotification,
            }
          }
          return {
            query: currentQueryKey,
            isExplain: isRunningExplain,
            content: <QueryInNotification query={queryToRun} />,
            updateActiveNotification,
          }
        }

        const { promise: queryPromise, queryId } = quest.queryRaw(
          normalizeQueryText(queryToRun),
          {
            limit: "0,1000",
            explain: true,
            cancellable: true,
            statementTimeoutMs,
          },
        )
        editorQueryIdRef.current = queryId

        void queryPromise
          .then((result) => {
            const { inflightQuery, currentQueryKey } = settleExecution()
            if (!editorRef.current) {
              const target = retiredLoadingTarget(currentQueryKey)
              if (!target) return
              const targetBufferIdStr = targetBufferId.toString()
              if (executionRefs.current[targetBufferIdStr]) {
                delete executionRefs.current[targetBufferIdStr][currentQueryKey]
                if (
                  Object.keys(executionRefs.current[targetBufferIdStr])
                    .length === 0
                ) {
                  cleanupExecutionRefs(targetBufferId)
                }
              }
              if (target.updateActiveNotification) {
                if (result.type === QuestDB.Type.DQL && !isRunningExplain) {
                  dispatch(actions.query.recordQueryExecution(result.query))
                }
                dispatch(actions.query.setResult(result, outputBufferId))
              }
              dispatch(
                actions.query.addNotification(
                  buildSuccessNotification(
                    result,
                    currentQueryKey,
                    target.updateActiveNotification,
                  ),
                  outputBufferId,
                ),
              )
              if (
                result.type === QuestDB.Type.DDL ||
                result.type === QuestDB.Type.DML ||
                result.type === QuestDB.Type.NOTICE
              ) {
                eventBus.publish(EventType.MSG_QUERY_SCHEMA)
              }
              return
            }

            const targetBufferIdStr = targetBufferId.toString()
            if (executionRefs.current[targetBufferIdStr]) {
              delete executionRefs.current[targetBufferIdStr][currentQueryKey]
              if (
                Object.keys(executionRefs.current[targetBufferIdStr]).length ===
                0
              ) {
                cleanupExecutionRefs(targetBufferId)
              }
            }

            const model = editorRef.current.getModel()
            const anchoredQuery = getAnchoredInflightQuery(inflightQuery, model)
            if (request.selection && anchoredQuery) {
              if (!executionRefs.current[targetBufferIdStr]) {
                executionRefs.current[targetBufferIdStr] = {}
              }

              const offsetDelta = anchoredQuery.startOffset - runStartOffset
              executionRefs.current[targetBufferIdStr][currentQueryKey] = {
                success: true,
                selection: shiftSelection(request.selection, offsetDelta),
                queryText: parentQuery,
                startOffset: anchoredQuery.startOffset,
                endOffset: anchoredQuery.endOffset,
              }
            }

            if (result.type === QuestDB.Type.DQL && !isRunningExplain) {
              dispatch(actions.query.recordQueryExecution(result.query))
            }
            dispatch(actions.query.setResult(result, outputBufferId))

            if (
              result.type === QuestDB.Type.DDL ||
              result.type === QuestDB.Type.DML ||
              result.type === QuestDB.Type.NOTICE
            ) {
              dispatch(
                actions.query.addNotification(
                  buildSuccessNotification(result, currentQueryKey),
                  outputBufferId,
                ),
              )
              eventBus.publish(EventType.MSG_QUERY_SCHEMA)
            }

            if (result.type === QuestDB.Type.DQL) {
              setLastExecutedQuery(queryToRun)
              dispatch(
                actions.query.addNotification(
                  buildSuccessNotification(result, currentQueryKey),
                  outputBufferId,
                ),
              )
            }
          })
          .catch((error: ErrorResult) => {
            const { inflightQuery, currentQueryKey } = settleExecution()

            if (isAuthFailure(error)) {
              // A session end or failed renewal is no SQL error, and has no
              // position to mark: only replace the "Running..." notification.
              // Do so even if a session end is unmounting the editor: the next
              // login reads it, and must not be asked to sign in again.
              dispatch(
                actions.query.addNotification(
                  {
                    query: currentQueryKey,
                    isExplain: isRunningExplain,
                    content: (
                      <Text color="statusDanger">
                        {isSessionEnded(error)
                          ? sessionEndedQueryMessage(error)
                          : error.error}
                      </Text>
                    ),
                    sideContent: <QueryInNotification query={queryToRun} />,
                    type: NotificationType.ERROR,
                  },
                  outputBufferId,
                ),
              )
              return
            }

            let updateActiveNotification = true
            if (editorRef?.current && monacoRef?.current) {
              const model = editorRef.current.getModel()
              const anchoredQuery = getAnchoredInflightQuery(
                inflightQuery,
                model,
              )
              if (anchoredQuery && model) {
                // For error positioning, we need to use the original request (without EXPLAIN prefix)
                // but adjust the error position if it was an EXPLAIN query
                let adjustedErrorPosition = error.position
                if (isRunningExplain) {
                  // Adjust error position to account for removed "EXPLAIN " prefix
                  adjustedErrorPosition = Math.max(0, error.position - 8)
                }
                if (request.selection) {
                  adjustedErrorPosition += parentQuery.indexOf(
                    request.selection.queryText,
                  )
                }

                const offsetDelta = anchoredQuery.startOffset - runStartOffset
                const currentQueryPosition = model.getPositionAt(
                  anchoredQuery.startOffset,
                )
                const currentRequest: Request = {
                  ...request,
                  row: currentQueryPosition.lineNumber - 1,
                  column: currentQueryPosition.column,
                  selection:
                    request.selection &&
                    shiftSelection(request.selection, offsetDelta),
                }

                const errorRange = getErrorRange(
                  editorRef.current,
                  currentRequest,
                  adjustedErrorPosition,
                )

                const errorToStore = {
                  ...error,
                  position: adjustedErrorPosition,
                }

                const targetBufferIdStr = targetBufferId.toString()
                if (!executionRefs.current[targetBufferIdStr]) {
                  executionRefs.current[targetBufferIdStr] = {}
                }

                executionRefs.current[targetBufferIdStr][currentQueryKey] = {
                  error: errorToStore,
                  selection: currentRequest.selection,
                  queryText: parentQuery,
                  startOffset: anchoredQuery.startOffset,
                  endOffset: anchoredQuery.endOffset,
                }

                const bufferUntouchedSinceRun =
                  model.getVersionId() === runModelVersionId
                const isCancelledByUser =
                  String(error.error) === "Cancelled by user"
                if (
                  errorRange &&
                  bufferUntouchedSinceRun &&
                  !isCancelledByUser
                ) {
                  editorRef?.current.focus()

                  if (!request.selection) {
                    editorRef?.current.setPosition({
                      lineNumber: errorRange.startLineNumber,
                      column: errorRange.startColumn,
                    })
                  }

                  editorRef?.current.revealPosition({
                    lineNumber: errorRange.startLineNumber,
                    column: errorRange.endColumn,
                  })
                }
              }
            } else {
              // Switching to a notebook unmounts Monaco before the abort
              // settles. Retire only this run's loading entry in the shared Log.
              const target = retiredLoadingTarget(currentQueryKey)
              if (!target) return
              updateActiveNotification = target.updateActiveNotification
            }

            dispatch(
              actions.query.addNotification(
                {
                  query: currentQueryKey,
                  isExplain: isRunningExplain,
                  content: <Text color="statusDanger">{error.error}</Text>,
                  sideContent: <QueryInNotification query={queryToRun} />,
                  type: NotificationType.ERROR,
                  updateActiveNotification,
                },
                outputBufferId,
              ),
            )
          })
          .finally(() => {
            if (isCurrentRun()) {
              inflightQueryRef.current = null
            }
            if (!scriptConfirmationOpenRef.current) {
              executePendingScriptRun()
            }
          })
        setRequest(request)
      } else {
        dispatch(actions.query.stopRunning())
        if (
          questExecution.getActive()?.bufferId === activeBufferRef.current.id
        ) {
          questExecution.cancelActive()
        }
      }
    } else if (running === RunningType.SCRIPT) {
      const scriptQueryKey: QueryKey = `${activeBufferRef.current.label}@${LINE_NUMBER_HARD_LIMIT + 1}-${LINE_NUMBER_HARD_LIMIT + 1}`
      scriptQueryKeyRef.current = scriptQueryKey
      questExecution.markActive(
        activeBufferRef.current.id as number,
        scriptQueryKey,
        () => {
          scriptStopRef.current = true
          if (editorQueryIdRef.current !== null) {
            quest.abort(editorQueryIdRef.current)
            editorQueryIdRef.current = null
          }
        },
      )
      void handleRunScript()
    } else if (running === RunningType.NONE && isRunningScriptRef.current) {
      if (editorQueryIdRef.current !== null) {
        quest.abort(editorQueryIdRef.current)
        editorQueryIdRef.current = null
      }
      if (scriptQueryKeyRef.current !== null) {
        questExecution.releaseExecution(scriptQueryKeyRef.current)
        scriptQueryKeyRef.current = null
      }
      scriptStopRef.current = true
      eventBus.publish(EventType.MSG_QUERY_SCHEMA)
    }
  }, [running])

  useEffect(() => {
    requestRef.current = request
    if (monacoRef?.current && editorRef?.current) {
      // A finished run keeps the notification it has just added, even when
      // the cursor has left its query; React commits both in one render.
      applyGlyphsAndLineMarkings(
        monacoRef.current,
        editorRef.current,
        request ? undefined : "run-finished",
      )
    }
  }, [request])

  useEffect(() => {
    activeBufferRef.current = activeBuffer
    currentBufferValueRef.current = activeBuffer.value
    setHasMultipleStatements(getQueriesFromText(activeBuffer.value).length > 1)
    if (monacoRef.current && editorRef.current) {
      syncReadOnly(editorRef.current)
      clearModelMarkers(monacoRef.current, editorRef.current)

      applyGlyphsAndLineMarkings(monacoRef.current, editorRef.current)

      // Restore cached validation markers for this buffer
      applyValidationMarkers(
        monacoRef.current,
        editorRef.current,
        activeBuffer.id as number,
      )
    }
  }, [activeBuffer])

  useEffect(() => {
    findQueryByConversationIdRef.current = findQueryByConversationId
    shiftQueryKeysForBufferRef.current = shiftQueryKeysForBuffer
  }, [findQueryByConversationId, shiftQueryKeysForBuffer])

  useEffect(() => {
    hasConversationForQueryRef.current = hasConversationForQuery
    if (monacoRef.current && editorRef.current) {
      applyGlyphsAndLineMarkings(monacoRef.current, editorRef.current)
    }
  }, [hasConversationForQuery])

  useEffect(() => {
    const oldIsBlocking = isBlockingAIStatusRef.current
    const newIsBlocking = isBlockingAIStatus(aiStatus) ?? false
    isBlockingAIStatusRef.current = newIsBlocking
    if (
      monacoRef.current &&
      editorRef.current &&
      newIsBlocking !== oldIsBlocking
    ) {
      applyGlyphsAndLineMarkings(monacoRef.current, editorRef.current)
    }
  }, [aiStatus])

  useEffect(() => {
    const handler = (conversationId: unknown) => {
      if (!editorRef.current) return
      const model = editorRef.current.getModel()
      if (!model) return

      const queryInfo = findQueryByConversationIdRef.current(
        conversationId as ConversationId,
      )
      if (!queryInfo) return
      const { queryKey, bufferId } = queryInfo
      if (activeBufferRef.current.id !== bufferId) return
      const startOffset = parseQueryKey(queryKey).startOffset
      const lineNumber = model.getPositionAt(startOffset).lineNumber
      highlightedLineNumberRef.current = lineNumber
    }

    eventBus.subscribe(EventType.AI_QUERY_HIGHLIGHT, handler)

    return () => {
      eventBus.unsubscribe(EventType.AI_QUERY_HIGHLIGHT, handler)
    }
  }, [])

  useEffect(() => {
    const editor = editorRef.current
    const monaco = monacoRef.current
    if (!editor || !monaco) return

    glyphWidgetsRef.current.forEach((widget) => {
      editor.removeGlyphMarginWidget(widget)
    })
    glyphWidgetsRef.current.clear()
    applyGlyphsAndLineMarkings(monaco, editor)

    // The script loop's spinner lives on the widget DOM, not in the options
    // the rebuild reads from, so the executing line must get it back.
    if (loadingGlyphLineNumberRef.current !== null) {
      toggleGlyphWidgetLoading(loadingGlyphLineNumberRef.current, true)
    }
  }, [theme.mode])

  useEffect(() => {
    return () => {
      if (editorQueryIdRef.current !== null) {
        quest.abort(editorQueryIdRef.current)
        editorQueryIdRef.current = null
      }

      cleanupActionsRef.current.forEach((cleanup) => cleanup())
      if (cursorChangeTimeoutRef.current) {
        window.clearTimeout(cursorChangeTimeoutRef.current)
      }

      if (scrollTimeoutRef.current) {
        window.clearTimeout(scrollTimeoutRef.current)
      }

      if (notificationTimeoutRef.current) {
        window.clearTimeout(notificationTimeoutRef.current)
      }

      if (validationTimeoutRef.current) {
        window.clearTimeout(validationTimeoutRef.current)
        clearValidationMarkers(
          monacoRef.current,
          editorRef.current,
          activeBufferRef.current.id as number,
        )
      }

      glyphWidgetsRef.current.forEach((widget) => {
        editorRef.current?.removeGlyphMarginWidget(widget)
      })
      glyphWidgetsRef.current.clear()

      editorRef.current?.getModel()?.dispose()
      editorRef.current?.dispose()
      editorRef.current = null
      monacoRef.current = null
    }
  }, [])

  const isPendingSelectionRun = pendingScriptRunRef.current?.runAll === false

  return (
    <>
      <Content $hidden={hidden}>
        {!hidden && !activeBuffer.isTemporary && (
          <ButtonBar
            onRunQuery={handlePrimaryRun}
            onTriggerRunScript={handleTriggerRunScript}
            onCopyLinkAllQueries={handleCopyLinkAllQueries}
            hasMultipleStatements={hasMultipleStatements}
            creatingNotebook={notebookTransfer.busy}
          />
        )}
        <EditorWrapper>
          <Editor
            defaultLanguage={QuestDBLanguageName}
            onMount={onMount}
            saveViewState={false}
            onChange={handleBufferContentChange}
            options={{
              // initially null, but will be set during onMount with editor.setModel
              model: null,
              fixedOverflowWidgets: true,
              fontSize: 14,
              lineHeight: 24,
              fontFamily: theme.fontMonospace,
              glyphMargin: true,
              renderLineHighlight: "gutter",
              useShadowDOM: false,
              minimap: {
                enabled: false,
              },
              stickyScroll: {
                enabled: false,
              },
              scrollbar: {
                useShadows: false,
              },
              selectOnLineNumbers: false,
              scrollBeyondLastLine: false,
              tabSize: 2,
              lineNumbersMinChars,
              wordBasedSuggestions: "off",
              matchOnWordStartOnly: false,
            }}
            theme={getMonacoThemeName(theme.mode)}
          />
        </EditorWrapper>
        <Loader show={!!request || !tables} />
      </Content>

      <QueryDropdown
        open={dropdownOpen}
        onOpenChange={(open) => {
          setDropdownOpen(open)
          if (!open) {
            dropdownPositionRef.current = null
            dropdownQueriesRef.current = []
            isContextMenuDropdownRef.current = false
            isAIDropdownRef.current = false
          }
        }}
        positionRef={dropdownPositionRef}
        queriesRef={dropdownQueriesRef}
        isContextMenuRef={isContextMenuDropdownRef}
        isAIDropdownRef={isAIDropdownRef}
        onRunQuery={handleRunQuery}
        onRunQueryWithTimeout={handleRunQueryWithTimeout}
        onExplainQuery={handleExplainQuery}
        onCopyQueryLink={handleCopyQueryLink}
        onAskAIRef={handleAskAIRef}
      />

      <Dialog.Root
        open={scriptConfirmationOpen}
        onOpenChange={handleToggleDialog}
      >
        <Dialog.Portal>
          <ForwardRef>
            <Overlay primitive={Dialog.Overlay} />
          </ForwardRef>

          <Dialog.Content
            onEscapeKeyDown={handleCloseDialog}
            onInteractOutside={handleCloseDialog}
          >
            <Dialog.Title>
              {isPendingSelectionRun
                ? "Run selected queries"
                : "Run all queries"}
            </Dialog.Title>

            <DialogDescription>
              {pendingScriptRunRef.current && (
                <Box
                  margin="0 0 1rem 0"
                  gap="0.8rem"
                  data-hook="run-all-queries-warning"
                >
                  <ErrorIcon size="16px" color={theme.color.statusWarning} />
                  <Text color="statusWarning">
                    Current query execution will be aborted.
                  </Text>
                </Box>
              )}
              <Text color="contentPrimary">
                {isPendingSelectionRun
                  ? `You are about to run ${pendingScriptRunRef.current?.queries?.length ?? 0} selected queries. This action may modify or delete your data permanently.`
                  : hasMultipleStatements
                    ? "You are about to run all queries of this tab in a notebook. This action may modify or delete your data permanently."
                    : "You are about to run all queries in this tab. This action may modify or delete your data permanently."}
              </Text>
              {!isPendingSelectionRun && (
                <Box gap="1rem" margin="1.6rem 0">
                  <label
                    htmlFor="stop-after-failure"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "0.8rem",
                      cursor: "pointer",
                    }}
                  >
                    <Checkbox
                      defaultChecked={stopAfterFailureRef.current}
                      onChange={(e) => {
                        stopAfterFailureRef.current = e.target.checked
                      }}
                      id="stop-after-failure"
                      data-hook="stop-after-failure-checkbox"
                    />
                    <Text color="contentPrimary">
                      Stop running after a failed query
                    </Text>
                  </label>
                </Box>
              )}
            </DialogDescription>

            <Dialog.ActionButtons>
              <Dialog.Close asChild>
                <DialogButton variant="secondary" onClick={handleCloseDialog}>
                  Cancel
                </DialogButton>
              </Dialog.Close>

              <DialogButton
                variant="primary"
                data-hook="run-all-queries-confirm"
                onClick={handleConfirmRunScript}
                prefixIcon={
                  (isPendingSelectionRun || hasMultipleStatements) && (
                    <NotebookActionIcon>
                      <NotebookIcon size={16} aria-hidden="true" />
                    </NotebookActionIcon>
                  )
                }
              >
                {isPendingSelectionRun
                  ? "Run selected queries"
                  : "Run all queries"}
              </DialogButton>
            </Dialog.ActionButtons>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <SharedSqlConfirmationDialog
        confirmation={shareLinkConfirmation}
        onConfirm={handleConfirmShareLinkRun}
        onCancel={handleCancelShareLinkRun}
        onOpenInEditor={handleCancelShareLinkRun}
      />
    </>
  )
}

export default MonacoEditor
