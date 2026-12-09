/*******************************************************************************
 *     ___                  _   ____  ____
 *    / _ \ _   _  ___  ___| |_|  _ \| __ )
 *   | | | | | | |/ _ \/ __| __| | | |  _ \
 *   | |_| | |_| |  __/\__ \ |_| |_| | |_) |
 *    \__\_\\__,_|\___||___/\__|____/|____/
 *
 *  Copyright (c) 2014-2019 Appsicle
 *  Copyright (c) 2019-2022 QuestDB
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 ******************************************************************************/

import React, {
  CSSProperties,
  forwardRef,
  Ref,
  useEffect,
  useMemo,
  useCallback,
} from "react"
import styled, { useTheme } from "styled-components"
import { DiffEditor, Editor as MonacoEditor } from "@monaco-editor/react"

import { PaneWrapper, PaneContent, Box, Button, Key } from "../../components"
import { usePendingDiffEscape } from "./usePendingDiffEscape"

import Monaco from "./Monaco"
import { Tabs } from "./Monaco/tabs"
import { useEditor } from "../../providers/EditorProvider"
import { ExampleDashboardLoading } from "../../providers/EditorProvider/ExampleDashboardLoading"
import {
  useAIConversation,
  useActiveConversationMessages,
} from "../../providers/AIConversationProvider"
import { Metrics } from "./Metrics"
import { Notebook } from "./Notebook"
import { NotebookWorkspaceBridge } from "./Notebook/NotebookWorkspaceBridge"
import { PreviewBar } from "./PreviewBar"
import { ReadOnlyGuard } from "./ReadOnlyGuard"
import { ReadOnlyOverlay } from "./ReadOnlyOverlay"
import Notifications from "../Notifications"
import type { QueryKey } from "../../store/Query/types"
import type { ErrorResult } from "../../utils"
import { color } from "../../utils"
import { ctrlCmd } from "../../utils/platform"
import { useDispatch, useSelector } from "react-redux"
import { actions, selectors } from "../../store"
import {
  QuestDBLanguageName,
  normalizeQueryText,
  readShareLinkParams,
} from "./Monaco/utils"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { getLastTurnWithUnactionedDiff } from "../../utils/ai/turnView"
import { getMonacoThemeName } from "../../utils/monacoInit"
import { useSharedNotebookLink } from "./useSharedNotebookLink"
import { ConsoleChrome } from "../Layout/fullscreen"

type Props = Readonly<{
  style?: CSSProperties
}>

export type ExecutionInfo = {
  error?: ErrorResult
  success?: boolean
  selection?: { startOffset: number; endOffset: number }
  queryText: string
  startOffset: number
  endOffset: number
}

// Execution namespace key -> QueryKey -> Execution State.
// Key is typically a buffer id string, but can also be a non-buffer id (e.g. conversation id) for detached chat executions.
export type ExecutionRefs = Record<
  string,
  Record<
    QueryKey,
    {
      error?: ErrorResult
      success?: boolean
      selection?: { startOffset: number; endOffset: number }
      queryText: string
      startOffset: number
      endOffset: number
    }
  >
>

const EditorPaneWrapper = styled(PaneWrapper)`
  height: 100%;
  overflow: hidden;
  display: flex;
  flex-direction: row;

  & > div {
    height: 100%;
    width: 100%;
  }
`

const EditorLeftPane = styled.div`
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  overflow: hidden;
`

const EditorContent = styled.div`
  position: relative;
  flex: 1;
  display: flex;
  overflow: hidden;
  min-height: 0;
`

const EditorPane = styled.div<{ $readOnly: boolean }>`
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  overflow: hidden;
  isolation: ${({ $readOnly }) => ($readOnly ? "isolate" : "auto")};
`

const DiffViewWrapper = styled(PaneContent)`
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: ${color("editorCanvas")};
`

const DiffEditorContainer = styled.div`
  flex: 1;
  overflow: hidden;
`

const ButtonBar = styled(Box)`
  padding: 0.8rem;
  gap: 1rem;
  justify-content: center;
  flex-shrink: 0;
  width: fit-content;
  margin: 1rem auto;
  background: ${color("surfaceInset")};
  border: 1px solid ${color("interactionNeutral")};
  border-radius: 0.4rem;
`

const KeyContainer = styled(Box).attrs({ alignItems: "center", gap: "0.3rem" })`
  margin-left: 1rem;
`

const RejectButton = styled(Button).attrs({ variant: "secondary" })`
  flex: 1;
  width: 13.5rem;
`

const AcceptButton = styled(Button).attrs({ variant: "primary" })`
  flex: 1;
  width: 13.5rem;
`

const Editor = ({
  innerRef,
  ...rest
}: Props & { innerRef: Ref<HTMLDivElement> }) => {
  const theme = useTheme()
  const dispatch = useDispatch()
  const {
    activeBuffer,
    pendingDashboardTitle,
    addBuffer,
    cleanupExecutionRefs,
    executionRefs,
  } = useEditor()
  const hasSharedNotebookLink = useSharedNotebookLink()
  const {
    chatWindowState,
    getConversationMeta,
    acceptSuggestion,
    rejectSuggestion,
  } = useAIConversation()
  const activeConversationMessages = useActiveConversationMessages()
  const activeSidebar = useSelector(selectors.console.getActiveSidebar)
  const queryNotifications = useSelector(selectors.query.getQueryNotifications)
  const activeNotification = useSelector(selectors.query.getActiveNotification)

  const handleClearNotifications = (bufferId: string | number) => {
    dispatch(actions.query.cleanupBufferNotifications(bufferId))
    if (typeof bufferId === "number") {
      cleanupExecutionRefs(Number(bufferId))
    } else if (typeof bufferId === "string") {
      delete executionRefs.current[bufferId]
    }
  }

  const targetNotificationsBufferId = useMemo(() => {
    if (activeSidebar?.type !== "aiChat") return undefined

    const conversationId = chatWindowState.activeConversationId
    if (!conversationId) return undefined

    if (Object.keys(queryNotifications[conversationId] || {}).length > 0) {
      return conversationId
    }

    const meta = getConversationMeta(conversationId)
    if (
      meta?.bufferId !== undefined &&
      activeNotification &&
      queryNotifications[meta.bufferId]?.[activeNotification.query]
    ) {
      return meta.bufferId
    }

    return undefined
  }, [
    activeSidebar?.type,
    chatWindowState.activeConversationId,
    getConversationMeta,
    queryNotifications,
    activeNotification,
  ])

  useEffect(() => {
    const { query } = readShareLinkParams()
    if (query && !hasSharedNotebookLink && !activeBuffer.editorViewState) {
      void addBuffer({ label: "Shared Query", value: query.trim() })
    }
  }, [])

  const isPreviewingClosedTab = activeBuffer.isTemporary === true

  const isMonacoHidden =
    !!activeBuffer.isPreviewBuffer ||
    !!activeBuffer.metricsViewState ||
    !!activeBuffer.notebookViewState

  const isDiffPreview =
    activeBuffer.isPreviewBuffer && activeBuffer.previewContent?.type === "diff"

  const isCodePreview =
    activeBuffer.isPreviewBuffer && activeBuffer.previewContent?.type === "code"

  const pendingDiffInfo = useMemo(() => {
    if (
      !isDiffPreview ||
      !activeBuffer.previewContent ||
      activeBuffer.previewContent.type !== "diff" ||
      !activeBuffer.previewContent.conversationId
    ) {
      return null
    }

    const conversationId = activeBuffer.previewContent.conversationId
    const meta = getConversationMeta(conversationId)

    if (!meta) {
      return null
    }

    const lastUnactionedDiff = getLastTurnWithUnactionedDiff(
      activeConversationMessages,
    )
    if (!lastUnactionedDiff) {
      return null
    }

    const normalizedDiffModified = normalizeQueryText(
      activeBuffer.previewContent.modified || "",
    )
    const normalizedCurrentSQL = normalizeQueryText(meta.currentSQL || "")

    if (normalizedDiffModified !== normalizedCurrentSQL) {
      return null
    }

    return {
      conversationId,
      messageId: lastUnactionedDiff.id,
    }
  }, [
    activeBuffer,
    isDiffPreview,
    getConversationMeta,
    activeConversationMessages,
  ])

  const handleAcceptFromDiffEditor = useCallback(async () => {
    if (
      !pendingDiffInfo ||
      !activeBuffer.previewContent ||
      activeBuffer.previewContent.type !== "diff"
    )
      return

    void trackEvent(ConsoleEvent.AI_EDITOR_SUGGESTION_ACCEPT)

    const { conversationId } = pendingDiffInfo

    // Use unified acceptSuggestion from provider
    await acceptSuggestion({
      conversationId,
      messageId: pendingDiffInfo.messageId,
    })
  }, [pendingDiffInfo, activeBuffer.previewContent, acceptSuggestion])

  const handleRejectFromDiffEditor = useCallback(async () => {
    if (!pendingDiffInfo) return

    void trackEvent(ConsoleEvent.AI_EDITOR_SUGGESTION_REJECT)

    const { conversationId, messageId } = pendingDiffInfo

    // Use unified rejectSuggestion from provider
    await rejectSuggestion(conversationId, messageId)
  }, [pendingDiffInfo, rejectSuggestion])

  // Keyboard shortcut: Escape to reject diff (an Escape layer, so a menu or
  // field that takes the press first keeps it)
  usePendingDiffEscape(!!pendingDiffInfo, () => {
    void handleRejectFromDiffEditor()
  })

  // Keyboard shortcut: Ctrl/Cmd+Enter to accept diff
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && pendingDiffInfo) {
        e.preventDefault()
        void handleAcceptFromDiffEditor()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [pendingDiffInfo, handleAcceptFromDiffEditor])

  return (
    <EditorPaneWrapper ref={innerRef} {...rest}>
      <NotebookWorkspaceBridge />
      <EditorLeftPane>
        <ConsoleChrome>
          <Tabs />
        </ConsoleChrome>
        {isPreviewingClosedTab && <PreviewBar />}
        <EditorContent>
          <EditorPane $readOnly={isPreviewingClosedTab}>
            <ReadOnlyGuard active={isPreviewingClosedTab}>
              {activeBuffer.editorViewState && (
                <Monaco
                  hidden={isMonacoHidden}
                  ignoreShareLink={hasSharedNotebookLink}
                />
              )}
              {/* Diff preview mode */}
              {isDiffPreview && (
                <DiffViewWrapper>
                  <DiffEditorContainer data-hook="diff-editor-container">
                    <DiffEditor
                      key={
                        (
                          activeBuffer.previewContent as {
                            original: string
                            modified: string
                          }
                        ).original +
                        (
                          activeBuffer.previewContent as {
                            original: string
                            modified: string
                          }
                        ).modified
                      }
                      onMount={(editor) => {
                        editor.onDidUpdateDiff(() => {
                          const lineChange = editor.getLineChanges()?.[0]
                          if (lineChange) {
                            editor
                              .getModifiedEditor()
                              .revealLineInCenter(
                                lineChange.modifiedStartLineNumber,
                              )
                          }
                        })
                      }}
                      original={
                        (activeBuffer.previewContent as { original: string })
                          .original
                      }
                      modified={
                        (activeBuffer.previewContent as { modified: string })
                          .modified
                      }
                      keepCurrentOriginalModel
                      keepCurrentModifiedModel
                      language={QuestDBLanguageName}
                      theme={getMonacoThemeName(theme.mode)}
                      options={{
                        readOnly: true,
                        renderSideBySide: false,
                        minimap: { enabled: false },
                        scrollBeyondLastLine: false,
                        lineNumbers: "off",
                        renderIndicators: false,
                        renderOverviewRuler: false,
                        hideCursorInOverviewRuler: true,
                        automaticLayout: true,
                        enableSplitViewResizing: false,
                        originalEditable: false,
                        fontSize: 14,
                        lineHeight: 24,
                        folding: false,
                        wordWrap: "on",
                        stickyScroll: {
                          enabled: false,
                        },
                      }}
                    />
                  </DiffEditorContainer>
                  {pendingDiffInfo && (
                    <ButtonBar align="center" justifyContent="center">
                      <RejectButton
                        onClick={handleRejectFromDiffEditor}
                        data-hook="diff-reject-button"
                      >
                        Reject
                        <KeyContainer>
                          <Key
                            keyString="Esc"
                            color={color("contentAccentStrong")}
                          />
                        </KeyContainer>
                      </RejectButton>
                      <AcceptButton
                        onClick={handleAcceptFromDiffEditor}
                        data-hook="diff-accept-button"
                      >
                        Accept
                        <KeyContainer>
                          <Key
                            keyString={ctrlCmd}
                            color={color("contentAccentStrong")}
                          />
                          <Key
                            keyString="Enter"
                            color={color("contentAccentStrong")}
                          />
                        </KeyContainer>
                      </AcceptButton>
                    </ButtonBar>
                  )}
                </DiffViewWrapper>
              )}
              {/* Code preview mode */}
              {isCodePreview && (
                <DiffViewWrapper>
                  <DiffEditorContainer data-hook="code-preview-container">
                    <MonacoEditor
                      value={
                        (activeBuffer.previewContent as { value: string }).value
                      }
                      language={QuestDBLanguageName}
                      theme={getMonacoThemeName(theme.mode)}
                      options={{
                        readOnly: true,
                        minimap: { enabled: false },
                        scrollBeyondLastLine: false,
                        lineNumbers: "off",
                        hideCursorInOverviewRuler: true,
                        automaticLayout: true,
                        fontSize: 14,
                        lineHeight: 24,
                        folding: false,
                        wordWrap: "on",
                      }}
                    />
                  </DiffEditorContainer>
                </DiffViewWrapper>
              )}
              {/* Metrics view */}
              {activeBuffer.metricsViewState && (
                <Metrics key={activeBuffer.id} />
              )}
              {pendingDashboardTitle !== undefined ? (
                <ExampleDashboardLoading title={pendingDashboardTitle} inPane />
              ) : (
                activeBuffer.notebookViewState && (
                  <Notebook
                    key={`${activeBuffer.id}:${activeBuffer.archived ? "archived" : "live"}`}
                  />
                )
              )}
              <ConsoleChrome>
                <Notifications
                  onClearNotifications={handleClearNotifications}
                  targetBufferId={targetNotificationsBufferId}
                />
              </ConsoleChrome>
            </ReadOnlyGuard>
          </EditorPane>
          {isPreviewingClosedTab && <ReadOnlyOverlay />}
        </EditorContent>
      </EditorLeftPane>
    </EditorPaneWrapper>
  )
}

const EditorWithRef = (props: Props, ref: Ref<HTMLDivElement>) => (
  <Editor {...props} innerRef={ref} />
)

export default forwardRef(EditorWithRef)
