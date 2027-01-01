import React, { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import styled, { useTheme } from "styled-components"
import { Editor, type Monaco } from "@monaco-editor/react"
import type { editor } from "monaco-editor"
import {
  registerVariableModel,
  type VariableSuggestion,
} from "../../scenes/Editor/Monaco/questdb-sql/variableCompletion"
import { QuestDBLanguageName } from "../../scenes/Editor/Monaco/utils"
import {
  escapeCodeEditor,
  tabPastCodeEditor,
} from "../../scenes/Editor/Notebook/CellChart/codeEditorKeys"
import { isEscape, isEscapeClaimed } from "../../utils/escapeKey"
import {
  getMonacoThemeClassName,
  getMonacoThemeName,
  monacoPromise,
} from "../../utils/monacoInit"

const LINE_HEIGHT_PX = 21
const VERTICAL_PADDING_PX = 8
// Inline, because Monaco's stylesheet also positions `.monaco-editor`.
const OVERFLOW_WIDGETS_STYLE: React.CSSProperties = {
  position: "fixed",
  top: 0,
  left: 0,
  zIndex: 10000,
  // A modal dialog turns pointer events off on the body.
  pointerEvents: "auto",
}

const Root = styled.div<{ $invalid: boolean }>`
  position: relative;
  border: 1px solid
    ${({ $invalid, theme }) =>
      $invalid ? theme.color.statusDanger : theme.color.borderDefault};
  border-radius: 0.4rem;
  background: ${({ theme }) => theme.color.editorCanvas};
  overflow: hidden;
  transition: border-color 120ms ease;

  &:focus-within {
    border-color: ${({ $invalid, theme }) =>
      $invalid ? theme.color.statusDanger : theme.color.borderAccent};
  }
`

const Placeholder = styled.span`
  position: absolute;
  z-index: 1;
  top: ${VERTICAL_PADDING_PX}px;
  left: 1.2rem;
  color: ${({ theme }) => theme.color.contentMuted};
  font-family: ${({ theme }) => theme.fontMonospace};
  font-size: 1.3rem;
  line-height: ${LINE_HEIGHT_PX}px;
  pointer-events: none;
  user-select: none;
`

type Props = {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  minLines?: number
  invalid?: boolean
  ariaLabel?: string
  dataHook?: string
  onSubmit?: () => void
  getVariableSuggestions?: () => VariableSuggestion[]
}

export const SqlInput = ({
  value,
  onChange,
  placeholder,
  minLines = 4,
  invalid = false,
  ariaLabel,
  dataHook,
  onSubmit,
  getVariableSuggestions,
}: Props) => {
  const theme = useTheme()
  const [ready, setReady] = useState(false)
  // Monaco deep-copies its options. A node that React renders links to the
  // whole tree, which has cycles, so Monaco gets a plain node inside that one.
  const [widgetsNode] = useState(() => document.createElement("div"))
  const onSubmitRef = useRef(onSubmit)
  const getVariableSuggestionsRef = useRef(getVariableSuggestions)
  const variableModelCleanupRef = useRef<(() => void) | null>(null)
  const modelChangeCleanupRef = useRef<(() => void) | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const height = `${minLines * LINE_HEIGHT_PX + VERTICAL_PADDING_PX * 2}px`

  const attachWidgets = useCallback(
    (host: HTMLDivElement | null) => host?.append(widgetsNode),
    [widgetsNode],
  )

  const registerModelVariables = (ed: editor.IStandaloneCodeEditor) => {
    variableModelCleanupRef.current?.()
    variableModelCleanupRef.current = null
    const model = ed.getModel()
    if (model) {
      variableModelCleanupRef.current = registerVariableModel(
        model,
        () => getVariableSuggestionsRef.current?.() ?? [],
      )
    }
  }

  const handleMount = (ed: editor.IStandaloneCodeEditor, monaco: Monaco) => {
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () =>
      onSubmitRef.current?.(),
    )
    registerModelVariables(ed)
    modelChangeCleanupRef.current?.()
    modelChangeCleanupRef.current = null
    const modelChange = ed.onDidChangeModel(() => registerModelVariables(ed))
    modelChangeCleanupRef.current = () => modelChange.dispose()
  }

  useEffect(() => {
    onSubmitRef.current = onSubmit
  }, [onSubmit])

  useEffect(() => {
    getVariableSuggestionsRef.current = getVariableSuggestions
  }, [getVariableSuggestions])

  useEffect(
    () => () => {
      modelChangeCleanupRef.current?.()
      modelChangeCleanupRef.current = null
      variableModelCleanupRef.current?.()
      variableModelCleanupRef.current = null
    },
    [],
  )

  // On the window, because a dialog around the field sees Escape before the field
  // does, and closes on one that is not claimed.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const frame = rootRef.current
      const dialog = frame?.closest<HTMLElement>("[role='dialog']") ?? null
      if (tabPastCodeEditor(event, dialog)) return
      if (isEscape(event) && !isEscapeClaimed(event))
        escapeCodeEditor(event, frame, widgetsNode)
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [widgetsNode])

  useEffect(() => {
    let cancelled = false
    void monacoPromise.then(() => {
      if (!cancelled) setReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <Root
      ref={rootRef}
      $invalid={invalid}
      data-hook="code-editor-field"
      // Escape leaves the editor by focusing its frame.
      tabIndex={-1}
      style={{ height }}
    >
      {placeholder && value === "" && <Placeholder>{placeholder}</Placeholder>}
      {/* Monaco draws the widgets that do not fit in the field here. In a portal,
          a dialog around the field takes a press on them as one inside it. */}
      {createPortal(
        <div
          ref={attachWidgets}
          className={`monaco-editor ${getMonacoThemeClassName(theme.mode)}`}
          style={OVERFLOW_WIDGETS_STYLE}
        />,
        document.body,
      )}
      {ready && (
        <Editor
          value={value}
          language={QuestDBLanguageName}
          theme={getMonacoThemeName(theme.mode)}
          loading={null}
          wrapperProps={{ "data-hook": dataHook }}
          onChange={(next) => onChange(next ?? "")}
          onMount={handleMount}
          options={{
            ariaLabel,
            useShadowDOM: false,
            automaticLayout: true,
            minimap: { enabled: false },
            lineNumbers: "off",
            glyphMargin: false,
            folding: false,
            lineDecorationsWidth: 8,
            lineNumbersMinChars: 0,
            renderLineHighlight: "none",
            overviewRulerLanes: 0,
            occurrencesHighlight: "off",
            stickyScroll: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: "on",
            fontSize: 13,
            lineHeight: LINE_HEIGHT_PX,
            padding: { top: VERTICAL_PADDING_PX, bottom: VERTICAL_PADDING_PX },
            scrollbar: {
              useShadows: false,
              verticalScrollbarSize: 8,
              alwaysConsumeMouseWheel: false,
            },
            fixedOverflowWidgets: true,
            overflowWidgetsDomNode: widgetsNode,
          }}
        />
      )}
    </Root>
  )
}
