import { trackEvent as trackConsoleEvent } from "../../../modules/ConsoleEventTracker"
import { notebookFailureReason } from "../../../utils/notebooks/notebookFailureReason"
import React, {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react"
import styled from "styled-components"
import {
  Box,
  Button,
  IconButton,
  Spinner,
  Text,
  Tooltip,
} from "../../../components"
import { AISparkle } from "../../../components/AISparkle"
import {
  ArrowUUpLeftIcon,
  ArrowUUpRightIcon,
  CornersInIcon,
  CornersOutIcon,
  DownloadSimpleIcon,
  EyeIcon,
  NotebookIcon,
  PencilSimpleLineIcon,
  SelectionBackgroundIcon,
} from "@phosphor-icons/react"
import { Stop } from "../../../components/icons"
import { color } from "../../../utils"
import { toast } from "../../../components/Toast"
import { useNotebookTelemetry } from "./useNotebookTelemetry"
import {
  claimEscape,
  isEscape,
  isEscapeClaimed,
} from "../../../utils/escapeKey"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { exportBuffers } from "../Monaco/exportTabs"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookCellsState,
  useNotebookPreview,
  useNotebookSettings,
} from "./NotebookProvider"
import type { NotebookLayoutMode, NotebookMode } from "../../../store/notebook"
import { BufferType, MAX_BUFFER_NAME_LENGTH } from "../../../store/buffers"
import { useEditor } from "../../../providers/EditorProvider"
import { useAIConversationActions } from "../../../providers/AIConversationProvider"
import {
  isBlockingAIStatus,
  useAIStatus,
} from "../../../providers/AIStatusProvider"
import { emitUserAction } from "../../../utils/notebooks/notebookAIBridge"
import { VariablesDialog } from "./variables/editor/VariablesDialog"
import { NotebookTimeRangeControl } from "./variables/NotebookTimeRangeControl"
import { NotebookRefreshControl } from "./NotebookRefreshControl"
import { NotebookChartSyncControl } from "./NotebookChartSyncControl"
import { NotebookLayoutToggle } from "./NotebookViewToggle"
import { NotebookRenameInput } from "./NotebookRenameInput"
import { useCellEditActions } from "./cellEditing/useCellEditActions"
import { CELL_SHORTCUT_LABELS } from "./cellEditing/cellShortcut"
import {
  peekRedoEntry,
  peekUndoEntry,
  subscribeUndoHistory,
} from "./undo/notebookUndoHistory"

const Toolbar = styled(Box).attrs({ align: "center", gap: "0.8rem" })`
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 6.4rem;
  box-sizing: border-box;
  padding: 1rem 2rem;
  background: ${color("surfaceBase")};
  border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
  box-shadow: ${({ theme }) =>
    theme.mode === "light"
      ? `0 1px 2px ${theme.color.shadowSubtle}, 0 2px 6px ${theme.color.shadowSoft}`
      : `0 12px 24px ${theme.color.shadowSoft}`};
  flex-shrink: 0;
  position: relative;
  z-index: 1;
`

const ScrollingControls = styled.div<{ $batchActive: boolean }>`
  display: grid;
  grid-template-columns:
    minmax(${({ $batchActive }) => ($batchActive ? "36rem" : "14rem")}, 1fr)
    max-content;
  align-items: center;
  align-self: stretch;
  gap: 1rem;
  flex: 1;
  min-width: 0;
  /* Room for the focus ring of the last control. */
  margin: 0 -0.4rem;
  padding: 0 0.4rem;
  overflow-x: auto;
  overflow-y: hidden;
`

const NotebookGlyph = styled(NotebookIcon).attrs({
  size: 20,
  weight: "regular",
})`
  display: block;
  flex-shrink: 0;
  color: ${color("statusInfo")};
`

const NotebookIdentity = styled(Box).attrs({ align: "center", gap: "1rem" })`
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
`

const BatchControls = styled(Box).attrs({ align: "center", gap: "0.8rem" })`
  min-width: 0;
  white-space: nowrap;

  > button {
    flex-shrink: 0;
  }
`

const BatchStatus = styled.span`
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
`

const NotebookBatchControls = () => {
  const { batchRun, batchSummary } = useNotebookCellsState()
  const { stopBatchRun } = useNotebookActions()
  const status = batchRun?.stopping
    ? "Stopping…"
    : (batchRun?.label ?? batchSummary)
  if (!status) return null
  return (
    <BatchControls>
      <BatchStatus
        role="status"
        aria-atomic="true"
        data-hook="notebook-batch-status"
        title={status}
      >
        <Text color="contentSecondary">{status}</Text>
      </BatchStatus>
      {batchRun && (
        <Button
          variant="dangerGhost"
          size="sm"
          disabled={batchRun.stopping}
          prefixIcon={<Stop size="16px" />}
          data-hook="stop-notebook-batch"
          onClick={stopBatchRun}
        >
          Stop run
        </Button>
      )}
    </BatchControls>
  )
}

export const MaximizedNotebookBatchControls = () => (
  <Toolbar>
    <NotebookBatchControls />
  </Toolbar>
)

const TitleContainer = styled(Box).attrs({ align: "center", gap: "0.5rem" })`
  /* Takes what the status of a run leaves. */
  flex: 1;
  min-width: 6rem;
  max-width: max-content;
  min-height: 3.2rem;
  overflow: hidden;
  line-height: 1;
`

const Name = styled.span`
  display: block;
  min-width: 0;
  max-width: 40rem;
  font-size: 1.6rem;
  font-weight: 600;
  color: ${color("contentPrimary")};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.5;
  padding-top: 0.1rem;
`

const ToolbarRenameInput = styled(NotebookRenameInput)`
  flex: 1 1 auto;
  width: 0;
  max-width: 40rem;
`

const ToolbarActions = styled(Box).attrs({ align: "center", gap: "0.8rem" })`
  flex: 0 0 auto;
  min-width: max-content;
  justify-self: end;

  /* An absolute time range is longer; its button has the whole text as title. */
  > button {
    max-width: 28rem;
  }
`

const EditButton = styled(IconButton).attrs({
  label: "Rename notebook",
  variant: "ghost",
  size: "sm",
})`
  flex-shrink: 0;
  padding: 0.3rem;
`

const BuildWithAIButton = styled(Button).attrs({ variant: "gradient" })`
  &:disabled {
    svg {
      filter: grayscale(100%);
    }
  }
`

const TooltipButton: React.FC<{
  tooltip: string
  children: React.ReactNode
}> = ({ tooltip, children }) => (
  // The span keeps the tooltip working while the button is disabled (a
  // disabled button receives no pointer events of its own).
  <Tooltip content={tooltip}>
    <span style={{ display: "inline-flex" }}>{children}</span>
  </Tooltip>
)

const HistoryButtons = () => {
  const bufferId = useNotebookBufferId()
  const preview = useNotebookPreview()
  const { undo, redo } = useCellEditActions()
  const [, refresh] = useReducer((version: number) => version + 1, 0)

  useLayoutEffect(() => {
    const unsubscribe = subscribeUndoHistory(bufferId, refresh)
    refresh()
    return unsubscribe
  }, [bufferId])

  return (
    <Box align="center" gap="0.4rem" role="group" aria-label="Notebook history">
      <TooltipButton tooltip={`Undo (${CELL_SHORTCUT_LABELS.undo})`}>
        <IconButton
          label="Undo"
          variant="secondary"
          disabled={preview || !peekUndoEntry(bufferId)}
          onClick={() => undo("button")}
        >
          <ArrowUUpLeftIcon size={18} />
        </IconButton>
      </TooltipButton>
      <TooltipButton tooltip={`Redo (${CELL_SHORTCUT_LABELS.redo})`}>
        <IconButton
          label="Redo"
          variant="secondary"
          disabled={preview || !peekRedoEntry(bufferId)}
          onClick={() => redo("button")}
        >
          <ArrowUUpRightIcon size={18} />
        </IconButton>
      </TooltipButton>
    </Box>
  )
}

const NotebookModeToggle = ({
  notebookMode,
  onChange,
}: {
  notebookMode: NotebookMode
  onChange: (next: NotebookMode) => void
}) =>
  notebookMode === "preview" ? (
    <Button
      variant="secondary"
      prefixIcon={<PencilSimpleLineIcon size={18} />}
      onClick={() => onChange("edit")}
      dataHook="notebook-edit"
    >
      Edit
    </Button>
  ) : (
    <Button
      variant="secondary"
      prefixIcon={<EyeIcon size={18} />}
      onClick={() => onChange("preview")}
      dataHook="notebook-preview"
    >
      Preview
    </Button>
  )

const FullscreenToggle = ({
  fullscreen,
  onChange,
}: {
  fullscreen: boolean
  onChange: (next: boolean) => void
}) => {
  const label = fullscreen ? "Exit fullscreen" : "Fullscreen"
  return (
    <TooltipButton tooltip={label}>
      <Button
        variant="secondary"
        onClick={() => onChange(!fullscreen)}
        aria-label={label}
        dataHook="notebook-fullscreen"
      >
        {fullscreen ? (
          <CornersInIcon size={18} />
        ) : (
          <CornersOutIcon size={18} />
        )}
      </Button>
    </TooltipButton>
  )
}

export const NotebookToolbar: React.FC = () => {
  const trackEvent = useNotebookTelemetry()
  const { batchRun, batchSummary, notebookMode, fullscreen } =
    useNotebookCellsState()
  const settings = useNotebookSettings()
  const { updateSettings, setNotebookMode, setFullscreen, getCellsSnapshot } =
    useNotebookActions()
  const previewing = notebookMode === "preview"
  const { activeBuffer, buffers, duplicateNotebook, updateBuffer } = useEditor()
  const { openNotebookChat } = useAIConversationActions()
  const { canUse, unavailableReason, status: aiStatus } = useAIStatus()
  const isOperationInProgress = isBlockingAIStatus(aiStatus)
  const mode: NotebookLayoutMode = settings.layoutMode ?? "list"
  const hasBuffer = typeof activeBuffer.id === "number"
  // activeBuffer is a cached snapshot that updateBuffer doesn't refresh; read the
  // label from the live buffers query so a rename shows immediately.
  const label =
    buffers.find((b) => b.id === activeBuffer.id)?.label ??
    activeBuffer.label ??
    ""
  const isArchived =
    buffers.find((b) => b.id === activeBuffer.id)?.archived ??
    !!activeBuffer.archived
  const aiTooltip = !canUse
    ? unavailableReason
    : isOperationInProgress
      ? "An operation is in progress"
      : "Build with AI"

  const [isRenaming, setIsRenaming] = useState(false)
  const [isDuplicating, setIsDuplicating] = useState(false)
  const [draftName, setDraftName] = useState("")
  const nameInputRef = useRef<HTMLInputElement>(null)
  const isMountedRef = useRef(true)
  // Set when the rename is cancelled (Escape) so the resulting blur discards.
  const cancelRenameRef = useRef(false)
  // The buffer being renamed, captured at start: the active buffer can change
  // mid-rename (e.g. an agent activating another notebook), and commit must
  // still target the notebook the user actually edited.
  const renameTargetRef = useRef<{ id: number; label: string } | null>(null)

  // Preview suspends an open rename without touching its draft or target.
  const showRenameInput = isRenaming && !previewing
  useEffect(() => {
    if (showRenameInput) {
      nameInputRef.current?.focus()
      nameInputRef.current?.select()
    }
  }, [showRenameInput])

  useEffect(
    () => () => {
      isMountedRef.current = false
    },
    [],
  )

  const startRename = () => {
    if (typeof activeBuffer.id !== "number") return
    renameTargetRef.current = { id: activeBuffer.id, label }
    setDraftName(label)
    setIsRenaming(true)
  }

  // Blur is the single commit path: Enter/Escape both blur the input.
  const commitRename = () => {
    if (!showRenameInput) return
    setIsRenaming(false)
    const target = renameTargetRef.current
    renameTargetRef.current = null
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false
      return
    }
    if (!target) return
    const trimmed = draftName.trim()
    if (!trimmed || trimmed === target.label) return
    void trackEvent(ConsoleEvent.TAB_RENAME, { type: BufferType.NOTEBOOK })
    void updateBuffer(target.id, { label: trimmed })
  }

  const handleNameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      nameInputRef.current?.blur()
    } else if (isEscape(e) && !isEscapeClaimed(e)) {
      claimEscape(e)
      cancelRenameRef.current = true
      nameInputRef.current?.blur()
    }
  }

  // User-origin only: tool-driven set_layout_mode bypasses this handler so it doesn't appear in the AI digest.
  const handleModeChange = (next: NotebookLayoutMode) => {
    if (next === mode) return
    void trackEvent(ConsoleEvent.NOTEBOOK_LAYOUT_MODE_CHANGE, { to: next })
    updateSettings({ layoutMode: next })
    if (typeof activeBuffer.id === "number") {
      emitUserAction({
        kind: "user_changed_layout_mode",
        bufferId: activeBuffer.id,
        mode: next,
      })
    }
  }

  const handleNotebookModeChange = (next: NotebookMode) => {
    if (setNotebookMode(next)) {
      void trackEvent(ConsoleEvent.NOTEBOOK_MODE_CHANGE, {
        mode: next,
        trigger: "button",
      })
    }
  }

  const handleFullscreenChange = (next: boolean) => {
    void trackEvent(ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE, {
      fullscreen: next,
      trigger: "button",
    })
    setFullscreen(next)
  }

  const handleBuildWithAI = () => {
    if (typeof activeBuffer.id !== "number") return
    void trackEvent(ConsoleEvent.NOTEBOOK_BUILD_WITH_AI, {
      cellCount: getCellsSnapshot().length,
    })
    void openNotebookChat(activeBuffer.id)
  }

  const handleDuplicate = async () => {
    if (
      typeof activeBuffer.id !== "number" ||
      isArchived ||
      isDuplicating ||
      batchRun !== null
    )
      return
    const sourceNotebookId = activeBuffer.id
    setIsDuplicating(true)
    try {
      const copied = await duplicateNotebook(sourceNotebookId)
      void trackConsoleEvent(ConsoleEvent.NOTEBOOK_DUPLICATE, {
        sourceNotebookId,
        notebookId: copied?.id,
        cellCount: getCellsSnapshot().length,
        layoutMode: mode,
        outcome: copied ? "success" : "not_created",
      })
    } catch (error) {
      void trackConsoleEvent(ConsoleEvent.NOTEBOOK_DUPLICATE, {
        sourceNotebookId,
        outcome: "error",
        reason: notebookFailureReason(error),
      })
      toast.error("Could not duplicate this notebook.")
    } finally {
      if (isMountedRef.current) setIsDuplicating(false)
    }
  }

  const handleExport = () => {
    if (typeof activeBuffer.id !== "number") return
    void trackEvent(ConsoleEvent.TAB_EXPORT, { type: BufferType.NOTEBOOK })
    exportBuffers({ bufferId: activeBuffer.id }).catch((err) => {
      toast.error(
        `Failed to export notebook: ${err instanceof Error ? err.message : "Unknown error"}`,
      )
    })
  }

  return (
    <Toolbar data-hook="notebook-toolbar">
      <ScrollingControls $batchActive={!!(batchRun || batchSummary)}>
        <NotebookIdentity data-hook="notebook-toolbar-identity">
          <NotebookGlyph aria-hidden="true" />
          {showRenameInput ? (
            <ToolbarRenameInput
              ref={nameInputRef}
              value={draftName}
              maxLength={MAX_BUFFER_NAME_LENGTH}
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={handleNameKeyDown}
              onBlur={commitRename}
              aria-label="Notebook name"
              data-hook="notebook-rename-input"
            />
          ) : (
            <TitleContainer>
              <Name title={label} data-hook="notebook-toolbar-name">
                {label}
              </Name>
              {hasBuffer && !previewing && (
                <Tooltip content="Rename notebook">
                  <EditButton
                    onClick={startRename}
                    aria-label="Rename notebook"
                    data-hook="notebook-rename"
                  >
                    <PencilSimpleLineIcon size={16} />
                  </EditButton>
                </Tooltip>
              )}
            </TitleContainer>
          )}
          <NotebookBatchControls />
        </NotebookIdentity>
        <ToolbarActions data-hook="notebook-toolbar-actions">
          {/* The AI chat docks beside the notebook, which Fullscreen hides. */}
          {!fullscreen && (
            <TooltipButton tooltip={aiTooltip}>
              <BuildWithAIButton
                disabled={!canUse || isOperationInProgress || !hasBuffer}
                onClick={handleBuildWithAI}
                aria-label="Build with AI"
              >
                <AISparkle size={18} variant="hollow" />
              </BuildWithAIButton>
            </TooltipButton>
          )}
          <TooltipButton tooltip="Duplicate notebook">
            <Button
              variant="secondary"
              disabled={
                !hasBuffer || isArchived || isDuplicating || batchRun !== null
              }
              onClick={() => void handleDuplicate()}
              aria-label="Duplicate notebook"
              aria-busy={isDuplicating}
            >
              {isDuplicating ? (
                <Spinner size={18} style={{ opacity: 0.5 }} />
              ) : (
                <SelectionBackgroundIcon size={18} />
              )}
            </Button>
          </TooltipButton>
          <TooltipButton tooltip="Export notebook">
            <Button
              variant="secondary"
              disabled={!hasBuffer}
              onClick={handleExport}
              aria-label="Export notebook"
            >
              <DownloadSimpleIcon size={18} />
            </Button>
          </TooltipButton>
          {!previewing && <VariablesDialog />}
          <NotebookTimeRangeControl />
          {!previewing && <NotebookChartSyncControl />}
          <NotebookRefreshControl />
          {!previewing && <HistoryButtons />}
          {!previewing && (
            <NotebookLayoutToggle
              mode={mode}
              onChange={handleModeChange}
              ariaLabel="Notebook layout"
            />
          )}
        </ToolbarActions>
      </ScrollingControls>
      {!isArchived && (
        <>
          <FullscreenToggle
            fullscreen={fullscreen}
            onChange={handleFullscreenChange}
          />
          <NotebookModeToggle
            notebookMode={notebookMode}
            onChange={handleNotebookModeChange}
          />
        </>
      )}
    </Toolbar>
  )
}
