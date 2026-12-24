import type { ContextUsage } from "../../../utils/ai/aiAssistant"
import React, {
  useState,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  forwardRef,
  useImperativeHandle,
  useMemo,
  useId,
} from "react"
import { useSelector } from "react-redux"
import styled from "styled-components"
import {
  Box,
  Button,
  IconButton,
  LoadingSpinner,
  TextArea,
} from "../../../components"
import { TextButton } from "../../../components/TextButton"
import { SettingsModal } from "../../../components/SetupAIAssistant/SettingsModal"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { color } from "../../../utils"
import {
  ArrowUpIcon,
  CodeBlockIcon,
  ImageIcon,
  NotebookIcon,
  StopIcon,
} from "@phosphor-icons/react"
import {
  useAIStatus,
  isBlockingAIStatus,
  STEERED_ABORT_REASON,
} from "../../../providers/AIStatusProvider"
import { TableIcon } from "../../Schema/table-icon"
import { getTableKind } from "../../../utils/questdb/types"
import { selectors } from "../../../store"
import {
  useLocalAgent,
  useLocalAgentChannel,
} from "../../../utils/localAgent/LocalAgentContext"
import { QuestionCard, type QuestionDrafts } from "./QuestionCard"
import { LinkRequestCard } from "./LinkRequestCard"
import {
  IMAGE_TYPES,
  ImageAttachments,
  MAX_IMAGES,
  exceedsImageLimit,
  readImages,
} from "./ImageAttachments"
import type { AgentPromptImage } from "../../../utils/localAgent/protocol"
import { LOCAL_AGENT_MODEL } from "../../../utils/localAgent/localAgentModel"
import {
  CommandArgumentHint,
  SlashCommandMenu,
  commandOptionId,
} from "./SlashCommandMenu"
import {
  availableCommands,
  isAgentCommand,
  matchingCommands,
  parseCommand,
  resolveEffort,
  resolveModel,
  typedCommandQuery,
  type SlashCommand,
} from "./slashCommands"
import { modelOptionLabel } from "./ComposerControls/modelOptions"
import { useComposerModel } from "./ComposerControls/useComposerModel"
import type { PickerRequest } from "./ComposerControls"
import { ComposerControls } from "./ComposerControls"
import type { TokenUsageCounts } from "./ComposerControls/TokenUsage"
import { QueuedMessage } from "./QueuedMessage"
import { getAllModelOptions } from "../../../utils/ai/settings"
import { ctrlCmd } from "../../../utils/platform"
import { isImeKeyEvent } from "../../../utils/isImeKeyEvent"

const InputContainer = styled(Box)<{ $hasQuestion: boolean }>`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.8rem;
  padding: 1rem 1.2rem;
  flex-shrink: ${({ $hasQuestion }) => ($hasQuestion ? 1 : 0)};
  min-height: 0;
  max-height: 100%;
  width: 100%;
  margin-top: auto;
  border-top: 1px solid ${color("interactionNeutral")};
`

// Holds the command menu above the message box, which clips its own content.
const ComposerField = styled.div`
  position: relative;
  width: 100%;
`

const ComposerNote = styled.p`
  margin: 0;
  font-size: 1.3rem;
  line-height: 1.5;
  color: ${color("contentSecondary")};
`

// Why an image could not be attached.
const AttachError = styled.p`
  margin: -0.2rem 0 0;
  font-size: 1.2rem;
  line-height: 1.5;
  color: ${color("statusDanger")};
`

// Attached images sit inside the message box, above the text.
const ComposerAttachments = styled.div<{ $withContext: boolean }>`
  padding: ${({ $withContext }) =>
    $withContext ? "0.8rem 1.2rem 0" : "1.2rem 1.2rem 0"};
`

const ATTACHMENT_SIZE = 4.8

const InputWrapper = styled.div<{ $disabled?: boolean }>`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  position: relative;
  width: 100%;
  overflow: hidden;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.6rem;
  background: ${({ theme, $disabled }) =>
    $disabled ? theme.color.surfaceRaised : theme.color.surfaceInput};
  opacity: ${({ $disabled }) => ($disabled ? 0.6 : 1)};

  &:focus-within {
    border-color: ${({ theme, $disabled }) =>
      $disabled ? theme.color.borderDefault : theme.color.contentAccent};
  }
`

const StyledTextArea = styled(TextArea).attrs({ $tone: "accent" })<{
  $paddingTop: string
  $paddingRight: string
  $hasHeader: boolean
}>`
  flex: 0 0 auto;
  width: 100%;
  height: auto;
  min-height: ${({ $hasHeader }) => ($hasHeader ? "4.8rem" : "8rem")};
  max-height: 30rem;
  overflow-y: auto;
  line-height: 1.3;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: ${({ $paddingTop, $paddingRight }) =>
    `${$paddingTop} ${$paddingRight} 1.2rem 1.2rem`};
  resize: none;

  &:focus,
  &:focus-visible {
    border-color: transparent;
    background: transparent;
  }

  &:disabled {
    border-color: transparent;
    background: transparent;
    opacity: 1;
  }
`

const SendButton = styled(IconButton)`
  position: absolute;
  right: 0.8rem;
  bottom: 0.8rem;
`

const StopButton = styled(SendButton)<{ $alongsideSend: boolean }>`
  right: ${({ $alongsideSend }) => ($alongsideSend ? "4.8rem" : "0.8rem")};
`

const AttachButton = styled(IconButton)<{ $alongsideStop: boolean }>`
  position: absolute;
  right: ${({ $alongsideStop }) => ($alongsideStop ? "8.8rem" : "4.8rem")};
  bottom: 0.8rem;
`

export type QueueHoldReason = "stopped" | "failed" | "retried"

// A submitted message waiting for the answer to end or for context preparation.
export type QueuedEntry = {
  text: string
  images: AgentPromptImage[]
  agentCommand: boolean
  queuedForLocalAgent?: boolean
  queuedForAgentSessionId?: string
  saving?: boolean
  // The agent it goes to, known once it is being saved.
  channel?: ReturnType<typeof useLocalAgentChannel>
  heldByStop?: boolean
  holdReason?: QueueHoldReason
  preparationFailed?: boolean
  waitingFor?: AbortSignal
}

export type ChatQueue = Record<string, QueuedEntry>

// A queued message goes to the model selected when it is sent. This is why
// that model cannot take it; `agent` is null for an API model.
export const queueBlockedReason = (
  entry: QueuedEntry,
  agent: ReturnType<typeof useLocalAgent>,
): string | null => {
  if (entry.images.length > 0 && !agent?.acceptsImages)
    return "The selected model does not read images. Edit or remove this message."
  if (entry.agentCommand && !isAgentCommand(entry.text, agent))
    return "The selected model does not have this command. Edit or remove it."
  return null
}

export const wasQueueCancelled = (entry: QueuedEntry) =>
  entry.waitingFor?.aborted === true &&
  entry.waitingFor.reason !== STEERED_ABORT_REASON

export const hasDurableQueueHold = (entry: QueuedEntry): boolean =>
  Boolean(entry.heldByStop || entry.holdReason)

export type QueueHoldContext = {
  currentModel: string | null
  localAgentSessionId: string | null
  failedTurn?: boolean
}

export type QueueHoldState = {
  hasDurableHold: boolean
  heldByStop: boolean
  cancelled: boolean
  heldByFailure: boolean
  heldAfterRetry: boolean
  agentOfflineFallback: boolean
  agentSessionMismatch: boolean
  isHeld: boolean
  blocksDispatch: boolean
  canConfirm: boolean
}

// Single source of truth for whether a queued entry is held, blocked from
// automatic dispatch/steering, or waiting on explicit user confirmation.
// Durable holds (`hasDurableHold`) are stored on the entry itself; derived
// transient holds (`agentCommand && cancelled`, `agentOfflineFallback`,
// `agentSessionMismatch`, `failedTurn`) depend on external state.
export const getQueueHoldState = (
  entry: QueuedEntry,
  { currentModel, localAgentSessionId, failedTurn = false }: QueueHoldContext,
): QueueHoldState => {
  const cancelled = wasQueueCancelled(entry)
  const hasDurableHold = hasDurableQueueHold(entry)
  const heldByStop = Boolean(
    entry.heldByStop ||
      entry.holdReason === "stopped" ||
      (entry.agentCommand && cancelled),
  )
  const heldByFailure =
    !heldByStop && (entry.holdReason === "failed" || failedTurn)
  const heldAfterRetry = !heldByStop && entry.holdReason === "retried"
  const agentOfflineFallback = Boolean(
    entry.queuedForLocalAgent && currentModel !== LOCAL_AGENT_MODEL,
  )
  const agentSessionMismatch = Boolean(
    entry.queuedForLocalAgent &&
      currentModel === LOCAL_AGENT_MODEL &&
      entry.queuedForAgentSessionId &&
      localAgentSessionId &&
      localAgentSessionId !== entry.queuedForAgentSessionId,
  )
  const isHeld =
    heldByStop ||
    heldByFailure ||
    heldAfterRetry ||
    agentOfflineFallback ||
    agentSessionMismatch
  const blocksDispatch = isHeld || cancelled
  const canConfirm =
    !heldByStop &&
    (heldByFailure ||
      heldAfterRetry ||
      agentOfflineFallback ||
      agentSessionMismatch)

  return {
    hasDurableHold,
    heldByStop,
    cancelled,
    heldByFailure,
    heldAfterRetry,
    agentOfflineFallback,
    agentSessionMismatch,
    isHeld,
    blocksDispatch,
    canConfirm,
  }
}

const ContextBadgeContainer = styled.div`
  display: flex;
  align-items: center;
  padding: 0.8rem 0.8rem 0;
  width: 100%;
`

const ContextBadge = styled(Button).attrs<{ $warn?: boolean }>((props) => ({
  variant: props.$warn ? "dangerGhost" : "tertiary",
}))<{ $warn?: boolean }>`
  display: flex;
  padding: 0.3rem 0.6rem;
  align-items: center;
  gap: 0.4rem;
  line-height: 1.4;
  border-radius: 0.6rem;
  font-size: 1.3rem;
  user-select: none;
  height: unset;
`

const ContextBadgeIcon = styled.div<{ $warn?: boolean }>`
  display: flex;
  align-items: center;
  color: ${color("contentSecondary")};
  flex-shrink: 0;

  svg {
    color: ${({ $warn, theme }) =>
      $warn ? theme.color.statusDanger : color("contentSecondary")};
  }
`

export type NotebookContext = {
  label: string
  warn?: "archived" | "deleted" | null
  onClick: () => void | Promise<void>
}

export type ChatInputProps = {
  conversationId: string | null
  queue: ChatQueue
  sendingImmediately?: boolean
  setQueue: (update: (current: ChatQueue) => ChatQueue) => boolean
  // The token usage of the chat's latest answer, shown beside the settings.
  contextUsage?: ContextUsage | null
  chatTokens?: TokenUsageCounts | null
  // What a console command, like /model, did, for the chat to show.
  onCommandNote?: (note: {
    command: string
    text: string
    error: boolean
  }) => void
  disabled?: boolean
  localAgentTransportReady?: boolean
  questionDrafts?: QuestionDrafts
  placeholder?: string
  contextSQL?: string
  contextTableId?: number
  contextNotebook?: NotebookContext
  onContextClick: () => void
}

const truncateText = (text: string, maxLength: number = 30): string => {
  if (!text) return ""
  const trimmed = text.trim().replace(/\s+/g, " ")
  if (trimmed.length <= maxLength) return trimmed
  return trimmed.slice(0, maxLength) + "..."
}

export type ChatInputHandle = {
  focus: () => void
}

// A conversation change replaces the full unsent draft, including pending reads.
export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(
  (props, ref) => (
    <ConversationInput key={props.conversationId} {...props} ref={ref} />
  ),
)

const ConversationInput = forwardRef<ChatInputHandle, ChatInputProps>(
  (
    {
      conversationId,
      queue,
      sendingImmediately: preparing = false,
      setQueue,
      contextUsage = null,
      chatTokens = null,
      onCommandNote,
      disabled = false,
      localAgentTransportReady = false,
      questionDrafts,
      placeholder = "Ask a question or request a refinement...",
      contextSQL,
      contextTableId,
      contextNotebook,
      onContextClick,
    },
    ref,
  ) => {
    const [input, setInput] = useState("")
    const inputContainerRef = useRef<HTMLDivElement>(null)
    const textareaRef = useRef<HTMLTextAreaElement>(null)
    const restoreFocusAfterAnswer = useRef(false)
    const tables = useSelector(selectors.query.getTables)

    const tableData = useMemo(() => {
      if (contextTableId == null) return null
      return tables.find((t) => t.id === contextTableId) ?? null
    }, [contextTableId, tables])

    // Notebook context wins over table/SQL when the chat is bound; bound chats never carry SQL context.
    const contextText = contextNotebook
      ? truncateText(contextNotebook.label)
      : tableData?.table_name
        ? truncateText(tableData.table_name)
        : contextSQL
          ? truncateText(contextSQL)
          : null
    const hasContext = Boolean(contextText)
    const notebookWarn = contextNotebook?.warn
    const notebookBadgeTitle = contextNotebook
      ? notebookWarn === "archived"
        ? `Notebook archived`
        : notebookWarn === "deleted"
          ? `Notebook deleted`
          : `Attached: ${contextNotebook.label} — click to switch`
      : undefined

    useImperativeHandle(ref, () => ({
      focus: () => {
        textareaRef.current?.focus()
      },
    }))
    const {
      status: aiStatus,
      getOperationSignal,
      abortOperation,
      steerOperation,
      unavailableReason,
      currentModel,
      aiAssistantSettings,
    } = useAIStatus()

    const isAIInProgress = isBlockingAIStatus(aiStatus)
    const submission = conversationId ? queue[conversationId] : undefined
    const sendingImmediately = preparing || submission?.saving === true
    const queued = submission?.saving ? undefined : submission
    // Images attached to the message being written.
    const [attachments, setAttachments] = useState<AgentPromptImage[]>([])
    const fileInputRef = useRef<HTMLInputElement>(null)
    const readingAttachment = useRef(false)
    const [isReadingAttachment, setIsReadingAttachment] = useState(false)
    const [isComposerFocused, setIsComposerFocused] = useState(false)
    const [settingsOpen, setSettingsOpen] = useState(false)
    const mounted = useRef(false)
    useLayoutEffect(() => {
      mounted.current = true
      return () => {
        mounted.current = false
      }
    }, [])

    const localAgent = useLocalAgent()
    const localAgentChannel = useLocalAgentChannel()
    const composerModel = useComposerModel()
    const selectedAgent = currentModel === LOCAL_AGENT_MODEL ? localAgent : null
    const acceptsImages = selectedAgent?.acceptsImages === true
    // Unlike API requests, agent prompts use the channel's live preferences.
    // A claimed first write still owns them if the user switches chats.
    const selectionLocked =
      isAIInProgress ||
      (preparing && currentModel === LOCAL_AGENT_MODEL) ||
      (localAgentChannel !== null &&
        Object.values(queue).some(
          (entry) => entry.saving && entry.channel === localAgentChannel,
        ))

    const unqueue = useCallback(
      (id: string, entry: QueuedEntry) =>
        setQueue((current) => {
          if (current[id] !== entry) return current
          const { [id]: _removed, ...rest } = current
          return rest
        }),
      [setQueue],
    )

    const fallbackModelLabel = useMemo(() => {
      if (!currentModel || currentModel === LOCAL_AGENT_MODEL) return null
      const option = getAllModelOptions(aiAssistantSettings).find(
        (candidate) => candidate.value === currentModel,
      )
      return option?.label ?? currentModel
    }, [aiAssistantSettings, currentModel])

    const queueBlocked = queued && queueBlockedReason(queued, selectedAgent)
    const waitingForBridge =
      currentModel === LOCAL_AGENT_MODEL && !localAgentTransportReady
    const holdContext: QueueHoldContext = {
      currentModel,
      localAgentSessionId: localAgentChannel?.sessionId ?? null,
    }
    const queuedHold = queued ? getQueueHoldState(queued, holdContext) : null
    const queuedIsHeld = queuedHold?.isHeld ?? false
    const queuedCancelled = queuedHold?.cancelled ?? false
    const agentCommands = composerModel.usesAgent
      ? (localAgent?.commands ?? [])
      : null
    const agentConfig = composerModel.usesAgent
      ? (localAgent?.config ?? null)
      : null
    // /effort runs in the console even for a model without effort, which the
    // menu leaves it out for: it says so rather than reaching the model.
    const runnableCommands = useMemo(
      () => availableCommands(agentCommands ?? [], true, agentConfig),
      [agentCommands, agentConfig],
    )
    const draftCommand = parseCommand(input, runnableCommands)
    const draftIsAgentCommand = draftCommand?.command.source === "agent"
    const queueEditHint = (() => {
      if (!queued) return
      if (isReadingAttachment)
        return "Wait for the draft images to finish loading before choosing Edit."
      if (queued.agentCommand && (input !== "" || attachments.length > 0))
        return "Clear the draft text and remove any draft images, then choose Edit again to restore the queued command."
      if (draftIsAgentCommand)
        return "Clear the draft command, then choose Edit to restore the queued message."
      if (exceedsImageLimit(queued.images.length + attachments.length))
        return `Remove draft images before editing; a message can contain up to ${MAX_IMAGES} images.`
    })()

    useEffect(() => {
      if (
        isAIInProgress ||
        disabled ||
        !conversationId ||
        !queued ||
        queued.agentCommand ||
        queuedIsHeld ||
        queueEditHint ||
        readingAttachment.current ||
        !queuedCancelled ||
        !unqueue(conversationId, queued)
      )
        return
      setInput((current) => [queued.text, current].filter(Boolean).join("\n\n"))
      setAttachments((current) => [...queued.images, ...current])
    }, [
      isAIInProgress,
      disabled,
      conversationId,
      queued,
      queuedIsHeld,
      queuedCancelled,
      queueEditHint,
      unqueue,
    ])

    const clearInput = () => {
      setInput("")
      setDismissedAt(null)
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto"
      }
    }

    const commandListId = useId()
    const [highlighted, setHighlighted] = useState(0)
    // The input at which the user closed the menu; typing reopens it.
    const [dismissedAt, setDismissedAt] = useState<string | null>(null)
    // Why an image could not be attached.
    const [attachError, setAttachError] = useState<string | null>(null)
    const [pickerRequest, setPickerRequest] = useState<PickerRequest | null>(
      null,
    )
    // A slash command opens the mounted picker once, not a later remount.
    useEffect(() => {
      if (pickerRequest) setPickerRequest(null)
    }, [pickerRequest])
    const commands = useMemo(
      () =>
        availableCommands(
          agentCommands ?? [],
          composerModel.effort !== null,
          agentConfig,
        ),
      [agentCommands, composerModel.effort, agentConfig],
    )
    const commandQuery = typedCommandQuery(input)
    // The argument a command just added takes, until the user types it.
    const awaitedArgument = (() => {
      if (!/\s$/.test(input)) return null
      const parsed = parseCommand(input, commands)
      return parsed && !parsed.args && parsed.command.hint
        ? parsed.command
        : null
    })()
    const menuCommands =
      commandQuery !== null && dismissedAt !== input
        ? matchingCommands(commands, commandQuery)
        : []
    const menuOpen = menuCommands.length > 0
    const activeCommand = Math.min(highlighted, menuCommands.length - 1)

    const changeInput = (value: string) => {
      setInput(value)
      setDismissedAt(null)
      setAttachError(null)
      setHighlighted(0)
    }

    // /model and /effort run in the console: without a name they open the
    // picker, with one they pick it. What they did shows in the chat; after
    // an error the message stays, to be fixed. True when handled.
    const runConsoleCommand = (command: SlashCommand, args: string) => {
      if (command.source !== "console") return false
      const typed = `/${command.name}${args ? ` ${args}` : ""}`
      const noteError = (text: string) =>
        onCommandNote?.({ command: typed, text, error: true })
      const noteDone = (text: string) =>
        onCommandNote?.({ command: typed, text, error: false })
      if (selectionLocked) {
        noteError(
          `Wait for the answer to finish to change the ${command.name}.`,
        )
        const kept =
          draftCommand?.command.source === "console" &&
          draftCommand.command.name === command.name
            ? input
            : typed
        if (kept !== input) setInput(kept)
        setDismissedAt(kept)
        return true
      }
      const picker = command.name === "effort" ? "effort" : "model"
      if (!args) {
        if (picker === "effort" && !composerModel.effort) {
          noteError("This model has no effort setting.")
          return true
        }
        setPickerRequest({ picker, nonce: Date.now() })
        clearInput()
        return true
      }
      if (picker === "model") {
        const found = resolveModel(composerModel.groups, args)
        if (!found.ok) {
          noteError(found.error)
          return true
        }
        composerModel.selectModel(found.value.selection)
        const group = composerModel.groups.find((candidate) =>
          candidate.options.includes(found.value),
        )
        clearInput()
        noteDone(
          `Model set to ${modelOptionLabel(found.value)}${
            group && group.provider === null ? ` · ${group.label}` : ""
          }`,
        )
        return true
      }
      const found = resolveEffort(composerModel.effort, args)
      if (!found.ok) {
        noteError(found.error)
        return true
      }
      composerModel.selectEffort(found.value.value)
      clearInput()
      noteDone(`Effort set to ${found.value.label}`)
      return true
    }

    const sendText = (
      text: string,
      images: AgentPromptImage[] = [],
      agentCommand = false,
    ) => {
      if (!conversationId || disabled || readingAttachment.current) return false
      if (images.length > 0 && !acceptsImages) {
        setAttachError(
          "Change to an agent that reads images, or remove the attachments.",
        )
        return false
      }
      let error: string | null = null
      const submitted = setQueue((current) => {
        const previous = current[conversationId]
        if (previous?.saving) return current
        const previousHold = previous
          ? getQueueHoldState(previous, holdContext)
          : null
        if (
          previous &&
          !previous.agentCommand &&
          (previousHold?.blocksDispatch ||
            queueBlockedReason(previous, selectedAgent))
        ) {
          error = "Edit or remove the queued message before sending."
          return current
        }
        if (previous && (agentCommand || previous.agentCommand)) {
          error =
            previous.agentCommand &&
            (previousHold?.blocksDispatch ||
              queueBlockedReason(previous, selectedAgent))
              ? "Agent commands must send separately. Edit or remove the held command first."
              : "Agent commands must send separately."
          return current
        }
        if (exceedsImageLimit((previous?.images.length ?? 0) + images.length)) {
          error = `A message takes up to ${MAX_IMAGES} images. Remove an image or wait for the queued message to send.`
          return current
        }
        const usesLocalAgent = currentModel === LOCAL_AGENT_MODEL
        return {
          ...current,
          [conversationId]: previous
            ? {
                ...previous,
                text: [previous.text, text].filter(Boolean).join("\n\n"),
                images: [...previous.images, ...images],
                queuedForLocalAgent:
                  previous.queuedForLocalAgent || usesLocalAgent,
                ...(usesLocalAgent &&
                  localAgentChannel && {
                    queuedForAgentSessionId:
                      previous.queuedForAgentSessionId ??
                      localAgentChannel.sessionId,
                  }),
              }
            : {
                text,
                images,
                agentCommand,
                queuedForLocalAgent: usesLocalAgent,
                ...(usesLocalAgent &&
                  localAgentChannel && {
                    queuedForAgentSessionId: localAgentChannel.sessionId,
                  }),
                waitingFor: isAIInProgress ? getOperationSignal() : undefined,
              },
        }
      })
      if (!submitted) {
        setAttachError(error)
        return false
      }
      setAttachError(null)
      clearInput()
      setAttachments([])
      return true
    }

    const hasImageRoom = attachments.length < MAX_IMAGES
    const takesImagesNow = () =>
      acceptsImages && hasImageRoom && !readingAttachment.current

    // An agent that reads images takes them pasted, dropped or picked.
    const attach = async (files: File[]) => {
      if (files.length === 0) return
      if (!acceptsImages) {
        setAttachError(
          composerModel.usesAgent
            ? `${localAgent?.info.label ?? "This agent"} does not read images.`
            : "Images work with agents that read them.",
        )
        return
      }
      if (readingAttachment.current) {
        setAttachError(
          "Wait for the current image attachments to finish reading.",
        )
        return
      }
      readingAttachment.current = true
      setIsReadingAttachment(true)
      // Focus now, before the user can move elsewhere during the read.
      textareaRef.current?.focus()
      try {
        const { images, error } = await readImages(
          files,
          MAX_IMAGES - attachments.length,
        )
        if (!mounted.current) return
        if (images.length > 0) {
          setAttachments((current) => [...current, ...images])
        }
        setAttachError(error)
      } catch {
        if (mounted.current)
          setAttachError("Could not read the image attachments.")
      } finally {
        readingAttachment.current = false
        if (mounted.current) setIsReadingAttachment(false)
      }
    }
    const imageFilesOf = (items: DataTransferItemList | null) =>
      Array.from(items ?? [])
        .filter(
          (item) => item.kind === "file" && item.type.startsWith("image/"),
        )
        .flatMap((item) => {
          const file = item.getAsFile()
          return file ? [file] : []
        })
    const hasDraggedFiles = (dataTransfer: DataTransfer) =>
      Array.from(dataTransfer.types ?? []).includes("Files")
    const droppedFilesOf = (dataTransfer: DataTransfer) => {
      const fromFiles = Array.from(dataTransfer.files ?? [])
      if (fromFiles.length > 0) return fromFiles
      return Array.from(dataTransfer.items ?? [])
        .filter((item) => item.kind === "file")
        .flatMap((item) => {
          const file = item.getAsFile()
          return file ? [file] : []
        })
    }

    // A command picked from the menu runs as it is; an agent's goes to the
    // agent as the message.
    // One that takes an argument waits for it: Enter adds the command, and
    // the next Enter sends it.
    const chooseCommand = (command: SlashCommand) => {
      if (readingAttachment.current || sendingImmediately) return
      if (runConsoleCommand(command, "")) return
      if (command.hint) return completeCommand(command)
      const text = `/${command.name}`
      if (!sendText(text, attachments, true) && queued) {
        // Keep the chosen command as a draft, without submitting it as text.
        setInput(text)
        setDismissedAt(text)
      }
    }

    const completeCommand = (command: SlashCommand) => {
      changeInput(`/${command.name} `)
      textareaRef.current?.focus()
    }

    const trimmed = input.trim()
    const hasDraft = trimmed !== "" || attachments.length > 0
    const hasAttachmentDraft = attachments.length > 0 || isReadingAttachment
    const handleSend = () => {
      if (readingAttachment.current || sendingImmediately) return false
      if (!hasDraft || disabled || !conversationId) return false
      if (
        draftCommand &&
        runConsoleCommand(draftCommand.command, draftCommand.args)
      )
        return false
      return sendText(trimmed, attachments, draftIsAgentCommand)
    }

    // Takes the queued message back into the input for editing.
    const editQueued = () => {
      if (!conversationId || !queued) return
      if (queueEditHint || readingAttachment.current) return
      if (!unqueue(conversationId, queued)) return
      setInput((current) =>
        current ? `${queued.text}\n\n${current}` : queued.text,
      )
      setAttachments((current) => [...queued.images, ...current])
      textareaRef.current?.focus()
    }

    // Cmd/Ctrl+Enter submits the draft before steering, so it sends both
    // messages when one is already queued. The row sends only the queue.
    const steer = () => {
      if (readingAttachment.current) return
      const submitted = handleSend()
      if ((submitted || (!hasDraft && queued)) && isAIInProgress) {
        sendQueuedNow()
      }
    }

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeKeyEvent(e)) return
      if (menuOpen) {
        const move = (by: number) => {
          e.preventDefault()
          setHighlighted(
            (activeCommand + by + menuCommands.length) % menuCommands.length,
          )
        }
        if (e.key === "ArrowDown") return move(1)
        if (e.key === "ArrowUp") return move(-1)
        if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
          e.preventDefault()
          return chooseCommand(menuCommands[activeCommand])
        }
        if (e.key === "Tab" && !e.shiftKey) {
          e.preventDefault()
          return completeCommand(menuCommands[activeCommand])
        }
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          return setDismissedAt(input)
        }
      }
      if (e.key === "Escape" && hasAttachmentDraft) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        steer()
      } else if (e.key === "Enter" && !e.shiftKey) {
        // Enter without Shift -> send message
        e.preventDefault()
        handleSend()
      } else if (e.key === "ArrowUp" && queued && input === "") {
        e.preventDefault()
        editQueued()
      }
      // Shift+Enter -> allow default behavior (new line)
    }

    const handleStop = () => {
      if (
        conversationId &&
        queued &&
        (queued.agentCommand ||
          queuedIsHeld ||
          queueEditHint ||
          readingAttachment.current)
      ) {
        // Keep both messages until the user chooses Edit or Remove.
        // Preserve existing durable holds ("failed"/"retried"/"stopped") while
        // promoting transient holds to a durable stop hold so clearing
        // waitingFor or switching models/sessions never auto-dispatches.
        setQueue((current) => {
          if (current[conversationId] !== queued) return current
          if (hasDurableQueueHold(queued)) {
            if (!queued.waitingFor) return current
            const { waitingFor: _waitingFor, ...rest } = queued
            return { ...current, [conversationId]: rest }
          }
          const { waitingFor: _waitingFor, ...rest } = queued
          return {
            ...current,
            [conversationId]: {
              ...rest,
              heldByStop: true,
              holdReason: "stopped",
            },
          }
        })
      } else {
        editQueued()
      }
      abortOperation()
    }

    // Explicitly confirms sending a held queued message to the active destination.
    const confirmSendQueued = () => {
      if (!conversationId || !queued) return
      if (
        disabled ||
        readingAttachment.current ||
        queueBlocked ||
        waitingForBridge
      )
        return
      setQueue((current) => {
        if (current[conversationId] !== queued) return current
        const {
          heldByStop: _heldByStop,
          holdReason: _holdReason,
          waitingFor: _waitingFor,
          preparationFailed: _preparationFailed,
          ...rest
        } = queued
        const usesLocalAgent = currentModel === LOCAL_AGENT_MODEL
        return {
          ...current,
          [conversationId]: {
            ...rest,
            queuedForLocalAgent: usesLocalAgent,
            queuedForAgentSessionId: usesLocalAgent
              ? localAgentChannel?.sessionId
              : undefined,
          },
        }
      })
    }

    // The shortcut can create the queue. Use the same readiness checks for
    // both controls, sampling the live transport and image read on activation.
    const canSteer = (reading: boolean, transportReady: boolean) =>
      !disabled &&
      !queueBlocked &&
      !reading &&
      !queuedHold?.blocksDispatch &&
      (currentModel !== LOCAL_AGENT_MODEL || transportReady)
    const sendQueuedNow = () => {
      if (
        canSteer(
          readingAttachment.current,
          localAgentChannel?.isTransportReady() ?? false,
        )
      )
        steerOperation()
    }

    const canConfirmQueued = Boolean(
      !isAIInProgress &&
        !disabled &&
        !queueBlocked &&
        !waitingForBridge &&
        queuedHold?.canConfirm,
    )
    const confirmSendLabel =
      queuedHold?.agentOfflineFallback && fallbackModelLabel
        ? `Send with ${fallbackModelLabel} via API`
        : queuedHold?.agentSessionMismatch && localAgentChannel
          ? `Send with ${localAgentChannel.info.label}`
          : "Send now"
    const confirmSendTitle =
      queuedHold?.agentOfflineFallback && fallbackModelLabel
        ? `Send this queued message with ${fallbackModelLabel} via API`
        : queuedHold?.agentSessionMismatch && localAgentChannel
          ? `Send this queued message with ${localAgentChannel.info.label}`
          : "Send this queued message"

    const onSendNow =
      isAIInProgress &&
      !queuedHold?.heldByStop &&
      !queuedHold?.heldByFailure &&
      !queuedHold?.heldAfterRetry &&
      !queuedHold?.agentSessionMismatch &&
      !queuedHold?.cancelled &&
      (!queuedHold?.agentOfflineFallback || Boolean(queueBlocked))
        ? sendQueuedNow
        : canConfirmQueued
          ? confirmSendQueued
          : undefined
    const sendNowDisabled = isAIInProgress
      ? !canSteer(isReadingAttachment, localAgentTransportReady)
      : disabled || isReadingAttachment
    const showDraftShortcut =
      isAIInProgress &&
      hasDraft &&
      onSendNow &&
      !sendNowDisabled &&
      !sendingImmediately &&
      !queueEditHint &&
      draftCommand?.command.source !== "console" &&
      (attachments.length === 0 || acceptsImages)
    const queueBlockedText = (() => {
      if (!queued || !queuedHold) return undefined
      if (queueEditHint) return queueEditHint
      const itemLabel = queued.agentCommand ? "Command" : "Queued message"
      const agentLabel = localAgentChannel?.info.label ?? "your agent"
      if (queuedHold.heldByStop) {
        return `${itemLabel} held. Choose Edit to restore it, or remove it.`
      }
      if (queueBlocked) return queueBlocked
      if (queuedHold.agentOfflineFallback) {
        const destination =
          !disabled && fallbackModelLabel
            ? `Send with ${fallbackModelLabel} via API, edit, or remove this message.`
            : "Reconnect your agent, edit, or remove this message."
        return queuedHold.heldByFailure
          ? `Previous reply failed and your agent is offline. ${destination}`
          : `Your agent is offline. ${destination}`
      }
      if (queuedHold.agentSessionMismatch) {
        const action = waitingForBridge
          ? `Waiting for ${agentLabel}.`
          : `Send with ${agentLabel}, edit, or remove this message.`
        return queuedHold.heldByFailure
          ? `Previous reply failed and a different agent or workspace is connected. ${action}`
          : `A different agent or workspace is connected. ${action}`
      }
      if (queuedHold.heldByFailure) {
        return waitingForBridge
          ? `Previous reply failed. Waiting for ${agentLabel}.`
          : `Previous reply failed. ${itemLabel} held so you can retry, or send, edit, or remove it.`
      }
      if (queuedHold.heldAfterRetry) {
        if (waitingForBridge) return `Waiting for ${agentLabel}.`
        return isAIInProgress
          ? `${itemLabel} held while this reply finishes.`
          : `${itemLabel} held. Send, edit, or remove it.`
      }
      if (waitingForBridge) {
        return `Waiting for ${agentLabel}.`
      }
      return undefined
    })()
    const combinedSendHintId = useId()
    const combinedSendHint =
      queued && showDraftShortcut
        ? `${ctrlCmd}+Enter stops the answer and sends the queued message and this draft together.`
        : undefined
    const queueTitle = !showDraftShortcut
      ? "Queue (Enter)"
      : combinedSendHint
        ? `Queue (Enter) • ${combinedSendHint}`
        : `Queue (Enter) • Send now, stopping the answer (${ctrlCmd}+Enter)`
    const showSend = !isAIInProgress || hasDraft
    const showBoth = isAIInProgress && showSend
    const question = localAgent?.questions.find(
      (pending) => pending.conversationId === conversationId,
    )

    const hasHeader = hasContext || attachments.length > 0
    const paddingTop = hasHeader ? "0.8rem" : "1.2rem"
    const paddingRight = `${4.5 + (acceptsImages ? 4 : 0) + (showBoth ? 4 : 0)}rem`
    useLayoutEffect(() => {
      // The same draft can need more room after an attachment or a context change.
      const textarea = textareaRef.current
      if (!textarea) return
      textarea.style.height = "auto"
      textarea.style.height = `${textarea.scrollHeight}px`
    }, [
      input,
      isAIInProgress,
      hasContext,
      attachments.length,
      paddingTop,
      paddingRight,
      question,
    ])

    const handleQuestionAnswer = (
      answers: Record<string, string | string[]> | null,
    ) => {
      if (!question || !localAgentChannel) return false
      restoreFocusAfterAnswer.current =
        inputContainerRef.current?.contains(document.activeElement) ?? false
      const sent = localAgentChannel.answerQuestion(question.requestId, answers)
      if (!sent) restoreFocusAfterAnswer.current = false
      return sent
    }

    // Stop removes the card too: return focus as an answer would.
    const handleQuestionStop = () => {
      restoreFocusAfterAnswer.current =
        inputContainerRef.current?.contains(document.activeElement) ?? false
      handleStop()
    }

    useLayoutEffect(() => {
      // A next question focuses itself. Only fill a focus gap left by the
      // last card, never override another control the user moved to.
      if (
        restoreFocusAfterAnswer.current &&
        document.activeElement === document.body
      ) {
        textareaRef.current?.focus()
      }
      restoreFocusAfterAnswer.current = false
    }, [question?.requestId])

    return (
      <InputContainer
        ref={inputContainerRef}
        $hasQuestion={Boolean(question)}
        onKeyDown={(event) => {
          // Keep Enter handled by the composer, its questions or a portalled
          // picker out of the editor's window shortcuts.
          if (event.key === "Enter" && event.defaultPrevented) {
            event.stopPropagation()
          }
        }}
      >
        {queued && (!sendingImmediately || attachError) && (
          <QueuedMessage
            text={queued.text}
            imageCount={queued.images.length}
            removeOnly={Boolean(question)}
            onSendNow={onSendNow}
            sendNowLabel={canConfirmQueued ? confirmSendLabel : undefined}
            sendNowTitle={canConfirmQueued ? confirmSendTitle : undefined}
            sendNowDisabled={sendNowDisabled}
            showShortcut={isAIInProgress && !hasDraft && !sendNowDisabled}
            blockedReason={queueBlockedText}
            editDisabled={Boolean(queueEditHint)}
            onEdit={editQueued}
            onRemove={() => conversationId && unqueue(conversationId, queued)}
          />
        )}
        {question?.url != null && localAgent ? (
          <LinkRequestCard
            key={question.requestId}
            agentLabel={localAgent.info.label}
            question={{ ...question, url: question.url }}
            onAnswer={handleQuestionAnswer}
            onStop={handleQuestionStop}
          />
        ) : question && localAgent ? (
          <QuestionCard
            key={question.requestId}
            agentLabel={localAgent.info.label}
            question={question}
            drafts={questionDrafts}
            interruptsTyping={isComposerFocused}
            onAnswer={handleQuestionAnswer}
            onStop={handleQuestionStop}
          />
        ) : (
          <>
            {unavailableReason && (
              <ComposerNote role="status">
                {unavailableReason}.{" "}
                <TextButton
                  onClick={() => {
                    void trackEvent(ConsoleEvent.AI_SETTINGS_OPEN)
                    setSettingsOpen(true)
                  }}
                >
                  Open Assistant settings
                </TextButton>{" "}
                to connect an agent or configure an API model.
              </ComposerNote>
            )}
            <ComposerField
              onDragOver={(event) => {
                if (hasDraggedFiles(event.dataTransfer)) event.preventDefault()
              }}
              onDrop={(event) => {
                if (hasDraggedFiles(event.dataTransfer)) event.preventDefault()
                const files = droppedFilesOf(event.dataTransfer)
                if (files.length === 0) return
                event.preventDefault()
                void attach(files)
              }}
            >
              {menuOpen && (
                <SlashCommandMenu
                  id={commandListId}
                  commands={menuCommands}
                  highlighted={activeCommand}
                  onHighlight={setHighlighted}
                  onChoose={chooseCommand}
                />
              )}
              {!menuOpen && awaitedArgument && (
                <CommandArgumentHint command={awaitedArgument} />
              )}
              <InputWrapper $disabled={disabled}>
                {hasContext && (
                  <ContextBadgeContainer>
                    <ContextBadge
                      type="button"
                      $warn={Boolean(notebookWarn)}
                      onClick={
                        contextNotebook
                          ? () => void contextNotebook.onClick()
                          : onContextClick
                      }
                      title={notebookBadgeTitle}
                      aria-label={`Chat context: ${contextText}`}
                      data-hook="chat-context-badge"
                    >
                      <ContextBadgeIcon $warn={Boolean(notebookWarn)}>
                        {contextNotebook ? (
                          <NotebookIcon size={14} weight="regular" />
                        ) : tableData ? (
                          <TableIcon
                            kind={getTableKind(tableData)}
                            partitionBy={tableData.partitionBy}
                            walEnabled={tableData.walEnabled}
                            designatedTimestamp={tableData.designatedTimestamp}
                          />
                        ) : (
                          <CodeBlockIcon size={14} weight="regular" />
                        )}
                      </ContextBadgeIcon>
                      {notebookWarn === "archived"
                        ? `Archived: ${contextText}`
                        : notebookWarn === "deleted"
                          ? `Deleted: ${contextText}`
                          : contextText}
                    </ContextBadge>
                  </ContextBadgeContainer>
                )}
                {attachments.length > 0 && (
                  <ComposerAttachments $withContext={hasContext}>
                    <ImageAttachments
                      images={attachments}
                      size={ATTACHMENT_SIZE}
                      onRemove={(index) =>
                        setAttachments((current) =>
                          current.filter((_, i) => i !== index),
                        )
                      }
                    />
                  </ComposerAttachments>
                )}
                <StyledTextArea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => changeInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onFocus={() => setIsComposerFocused(true)}
                  onBlur={() => setIsComposerFocused(false)}
                  onPaste={(event) => {
                    const files = imageFilesOf(event.clipboardData.items)
                    if (files.length === 0) return
                    // Text pastes as usual when its images cannot be taken.
                    if (
                      !takesImagesNow() &&
                      event.clipboardData.getData("text/plain")
                    )
                      return
                    event.preventDefault()
                    void attach(files)
                  }}
                  placeholder={
                    isAIInProgress
                      ? "Queue a follow-up message..."
                      : placeholder
                  }
                  aria-label="Chat with AI assistant"
                  aria-describedby={
                    combinedSendHint ? combinedSendHintId : undefined
                  }
                  aria-keyshortcuts="Enter"
                  aria-autocomplete="list"
                  aria-expanded={menuOpen}
                  aria-controls={menuOpen ? commandListId : undefined}
                  aria-activedescendant={
                    menuOpen
                      ? commandOptionId(commandListId, activeCommand)
                      : undefined
                  }
                  disabled={disabled}
                  rows={1}
                  $hasHeader={hasHeader}
                  $paddingTop={paddingTop}
                  $paddingRight={paddingRight}
                  data-drawer-owns-escape={hasAttachmentDraft ? "" : undefined}
                  data-hook="chat-input-textarea"
                />
                {acceptsImages && (
                  <>
                    <AttachButton
                      label="Attach images"
                      tooltip="Attach images, or paste or drop them"
                      variant="ghost"
                      onClick={() => fileInputRef.current?.click()}
                      $alongsideStop={showBoth}
                      disabled={
                        disabled || isReadingAttachment || !hasImageRoom
                      }
                      data-hook="chat-attach-image"
                    >
                      <ImageIcon size={18} />
                    </AttachButton>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={IMAGE_TYPES.join(",")}
                      multiple
                      hidden
                      onChange={(event) => {
                        void attach(Array.from(event.target.files ?? []))
                        event.target.value = ""
                      }}
                      data-hook="chat-attach-image-input"
                    />
                  </>
                )}
                {isAIInProgress && (
                  <StopButton
                    $alongsideSend={showBoth}
                    label="Stop AI generation"
                    variant="secondary"
                    onClick={handleStop}
                    title="Stop generation"
                    data-hook="chat-stop-button"
                  >
                    <StopIcon size={14} weight="fill" />
                  </StopButton>
                )}
                {showSend && (
                  <SendButton
                    label={
                      sendingImmediately
                        ? "Sending message"
                        : isAIInProgress
                          ? "Queue message"
                          : "Send message"
                    }
                    aria-busy={sendingImmediately}
                    variant="primary"
                    onClick={handleSend}
                    disabled={
                      !hasDraft ||
                      disabled ||
                      isReadingAttachment ||
                      sendingImmediately
                    }
                    title={
                      sendingImmediately
                        ? "Sending message…"
                        : isAIInProgress
                          ? queueTitle
                          : "Send (Enter) • New line (Shift+Enter)"
                    }
                    data-hook="chat-send-button"
                  >
                    {sendingImmediately ? (
                      <LoadingSpinner size="20px" />
                    ) : (
                      <ArrowUpIcon size={20} weight="bold" />
                    )}
                  </SendButton>
                )}
              </InputWrapper>
            </ComposerField>
            {combinedSendHint && (
              <ComposerNote id={combinedSendHintId}>
                {combinedSendHint}
              </ComposerNote>
            )}
            {attachError && (
              <AttachError role="alert" data-hook="chat-attach-error">
                {attachError}
              </AttachError>
            )}
          </>
        )}
        <ComposerControls
          disabled={selectionLocked}
          contextUsage={contextUsage}
          chatTokens={chatTokens}
          pickerRequest={pickerRequest}
          onPicked={() => textareaRef.current?.focus()}
        />
        {settingsOpen && <SettingsModal open onOpenChange={setSettingsOpen} />}
      </InputContainer>
    )
  },
)
