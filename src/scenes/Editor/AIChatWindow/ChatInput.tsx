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
  StopIcon,
  WarningIcon,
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
import {
  escapeClaimOf,
  useDrawerEscape,
} from "../../../components/Drawer/escapeClaim"
import { QuestionCard, type QuestionDrafts } from "./QuestionCard"
import { LinkRequestCard } from "./LinkRequestCard"
import {
  IMAGE_TYPES,
  ImageAttachments,
  MAX_IMAGES,
  exceedsImageLimit,
  readImages,
} from "./ImageAttachments"
import type {
  AgentConfig,
  AgentPromptImage,
} from "../../../utils/localAgent/protocol"
import { LOCAL_AGENT_MODEL } from "../../../utils/localAgent/localAgentModel"
import {
  CommandArgumentHint,
  SlashCommandMenu,
  commandOptionId,
} from "./SlashCommandMenu"
import {
  availableCommands,
  matchingCommands,
  parseCommand,
  resolveEffort,
  resolveModel,
  typedCommandQuery,
  type SlashCommand,
} from "./slashCommands"
import {
  agentErrorText,
  commandSupport,
  imageSupport,
  notYetText,
} from "./agentSupport"
import { modelOptionLabel } from "./ComposerControls/modelOptions"
import { useComposerModel } from "./ComposerControls/useComposerModel"
import type { PickerRequest } from "./ComposerControls"
import { ComposerControls } from "./ComposerControls"
import type { TokenUsageCounts } from "./ComposerControls/TokenUsage"
import { QueuedMessage } from "./QueuedMessage"
import { usePointerMoved } from "./usePointerMoved"
import { getAllModelOptions } from "../../../utils/ai/settings"
import { ctrlCmd } from "../../../utils/platform"
import { isImeKeyEvent } from "../../../utils/isImeKeyEvent"

// Takes the height it needs and leaves the rest to the transcript, down to a
// few lines. Past that, a card or a long draft scrolls inside itself.
const InputContainer = styled(Box)`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.8rem;
  padding: 1rem 1.2rem;
  flex-shrink: 0;
  max-height: calc(100% - min(12rem, 25%));
  width: 100%;
  margin-top: auto;
  border-top: 1px solid ${color("interactionNeutral")};
`

// Holds the command menu above the message box, which clips its own content.
const ComposerField = styled.div`
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  width: 100%;
`

const ComposerNote = styled.p`
  margin: 0;
  font-size: 1.3rem;
  line-height: 1.5;
  color: ${color("contentSecondary")};
`

const AgentErrorNotice = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 0.8rem;
  padding: 0.8rem 1rem;
  border-radius: 0.6rem;
  background: ${({ theme }) => theme.color.statusWarningSurface};
  font-size: 1.2rem;
  line-height: 1.5;
  color: ${({ theme }) => theme.color.contentPrimary};

  > svg {
    flex-shrink: 0;
    margin-top: 0.1rem;
    color: ${({ theme }) => theme.color.statusWarning};
  }
`

const AgentErrorText = styled.span`
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
`

const AgentErrorAction = styled(TextButton)`
  flex-shrink: 0;
  margin: -0.3rem -0.4rem -0.3rem auto;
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
  flex-shrink: 0;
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
  min-height: 0;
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
  $paddingRight: string
  $hasHeader: boolean
}>`
  flex: 0 1 auto;
  width: 100%;
  height: auto;
  min-height: ${({ $hasHeader }) => ($hasHeader ? "4.8rem" : "8rem")};
  max-height: 30rem;
  overflow-y: auto;
  line-height: 1.3;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: ${({ $paddingRight }) => `1.2rem ${$paddingRight} 1.2rem 1.2rem`};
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
  // The user stopped the reply it waited for, or that reply failed.
  holdReason?: "stopped" | "failed"
  preparationFailed?: boolean
  waitingFor?: AbortSignal
}

export type ChatQueue = Record<string, QueuedEntry>

// Whether the user stopped a reply, other than by sending a message instead.
export const wasReplyStopped = (signal: AbortSignal | undefined) =>
  signal?.aborted === true && signal.reason !== STEERED_ABORT_REASON

export const wasQueueCancelled = (entry: QueuedEntry) =>
  wasReplyStopped(entry.waitingFor)

// Keeps the message until the user acts, whatever model is selected next.
export const holdQueued = (
  entry: QueuedEntry,
  reason: NonNullable<QueuedEntry["holdReason"]>,
): QueuedEntry => {
  const { waitingFor: _waitingFor, ...rest } = entry
  return { ...rest, holdReason: entry.holdReason ?? reason }
}

type QueueDestination = {
  currentModel: string | null
  // The connected agent, also while another model is selected.
  agent: ReturnType<typeof useLocalAgent>
  agentConfig?: AgentConfig | null
  agentSessionId: string | null
}

// Why a queued message cannot go to the selected model by itself.
export const getQueueHold = (
  entry: QueuedEntry,
  { currentModel, agent, agentConfig, agentSessionId }: QueueDestination,
) => {
  const usesAgent = currentModel === LOCAL_AGENT_MODEL
  const selectedAgent = usesAgent ? agent : null
  const stopped = entry.holdReason === "stopped" || wasQueueCancelled(entry)
  const failed = entry.holdReason === "failed"
  const readdressed = !entry.queuedForLocalAgent
    ? null
    : !usesAgent
      ? "agent-not-selected"
      : entry.queuedForAgentSessionId &&
          agentSessionId &&
          agentSessionId !== entry.queuedForAgentSessionId
        ? "other-agent"
        : null
  const images = entry.images.length > 0 ? imageSupport(selectedAgent) : "yes"
  const command = entry.agentCommand
    ? commandSupport(
        selectedAgent,
        entry.text,
        agentConfig !== undefined
          ? agentConfig
          : (selectedAgent?.config ?? null),
      )
    : "yes"
  const unsupported =
    images !== "yes" ? "image" : command !== "yes" ? "command" : null
  return {
    stopped,
    failed,
    readdressed,
    unsupported,
    // The agent can still turn out to take it.
    unreported: images === "not yet" || command === "not yet",
    blocksDispatch: Boolean(stopped || failed || readdressed || unsupported),
  }
}

export type QueueRowFacts = QueueDestination & {
  // The selected model as the user knows it.
  destination: string | null
  agentReady: boolean
  composerEnabled: boolean
  isAnswering: boolean
  // Whether Send now can stop the running answer.
  canSteer: boolean
  // The latest reply of the chat ended with an error, and can be retried.
  lastReplyFailed: boolean
  canRetry: boolean
  draft: {
    isEmpty: boolean
    isAgentCommand: boolean
    imageCount: number
    isReadingImage: boolean
  }
}

type QueueRow = {
  note?: string
  canEdit: boolean
  // "steer" stops the answer for the message; "confirm" releases a held one.
  send: {
    kind: "steer" | "confirm"
    label?: string
    title?: string
    disabled: boolean
  } | null
}

const capitalize = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}`

// Everything the row of a queued message shows. The note names a step only
// from the actions decided here, so that it cannot offer one that is missing.
export const getQueueRow = (
  entry: QueuedEntry,
  facts: QueueRowFacts,
): QueueRow => {
  const {
    currentModel,
    agent,
    destination,
    composerEnabled,
    isAnswering,
    draft,
  } = facts
  const { stopped, failed, readdressed, unsupported, unreported } =
    getQueueHold(entry, facts)
  const waitsForAgent =
    currentModel === LOCAL_AGENT_MODEL &&
    (!facts.agentReady || (unreported && agent?.state === "starting"))

  const draftConflict = !composerEnabled
    ? undefined
    : draft.isReadingImage
      ? "Wait for the draft images to finish loading before choosing Edit."
      : entry.agentCommand && !draft.isEmpty
        ? "Clear the draft text and remove any draft images, then choose Edit again to restore the queued command."
        : draft.isAgentCommand
          ? "Clear the draft command, then choose Edit to restore the queued message."
          : exceedsImageLimit(entry.images.length + draft.imageCount)
            ? `Remove draft images before editing; a message can contain up to ${MAX_IMAGES} images.`
            : undefined
  const canEdit = composerEnabled && !draftConflict

  const needsConfirmation = failed || readdressed !== null
  const canConfirm =
    needsConfirmation &&
    !stopped &&
    !unsupported &&
    !waitsForAgent &&
    !isAnswering &&
    composerEnabled
  const showsSteer =
    isAnswering &&
    !stopped &&
    (!needsConfirmation ||
      (!failed && readdressed === "agent-not-selected" && unsupported !== null))
  const sendWith = readdressed && destination && `Send with ${destination}`
  const send: QueueRow["send"] = canConfirm
    ? {
        kind: "confirm",
        label: sendWith || "Send now",
        title: sendWith
          ? `Send this queued message with ${destination}`
          : "Send this queued message",
        disabled: draft.isReadingImage,
      }
    : showsSteer
      ? { kind: "steer", disabled: !facts.canSteer }
      : null

  const note = () => {
    const held = `${entry.agentCommand ? "Command" : "Queued message"} held`
    if (draftConflict)
      return stopped || needsConfirmation
        ? `${held}. ${draftConflict}`
        : draftConflict
    // Without a usable model the composer is disabled, and so is Edit.
    const setUp = !entry.queuedForLocalAgent
      ? "select a model"
      : `${agent ? "select" : "reconnect"} your agent`
    if (stopped)
      return `${held}. ${canEdit ? "Choose Edit to restore it" : `${capitalize(setUp)} to edit it`}, or remove it.`

    const steps = (message: string) => {
      const offered = [
        ...(canConfirm ? [sendWith || "send"] : []),
        ...(composerEnabled ? [] : [setUp]),
        ...(canEdit ? ["edit"] : []),
        `remove ${message}`,
      ]
      return offered.length > 2
        ? `${offered.slice(0, -1).join(", ")}, or ${offered.at(-1)}`
        : offered.join(" or ")
    }
    if (unreported && agent && !waitsForAgent)
      return `${agent.info.label} is unavailable. ${agent.needsConnectRestart ? "Restart the connect command" : "Start it again"}, or ${steps("this message")}.`
    if (unsupported && currentModel && !waitsForAgent)
      return unsupported === "image"
        ? `The selected model does not read images. ${capitalize(steps("this message"))}.`
        : `The selected model does not have this command. ${capitalize(steps("it"))}.`

    const cause =
      readdressed &&
      (!agent
        ? "your agent is offline"
        : readdressed === "agent-not-selected"
          ? "this message was written for your agent"
          : waitsForAgent
            ? "this message was written for a different agent or workspace"
            : "a different agent or workspace is connected")
    const previousFailed =
      failed && facts.lastReplyFailed ? "previous reply failed" : null
    const reasons = [previousFailed, cause].filter(Boolean).join(" and ")
    const next = waitsForAgent
      ? `${needsConfirmation ? `${held}. ` : ""}Waiting for ${agent?.info.label ?? "your agent"}.`
      : isAnswering
        ? needsConfirmation && `${held} while this reply finishes.`
        : cause
          ? `${capitalize(steps("this message"))}.`
          : previousFailed && facts.canRetry
            ? `${held} so you can retry, or ${steps("it")}.`
            : (needsConfirmation || !composerEnabled) &&
              `${held}. ${capitalize(steps("it"))}.`
    return (
      [reasons && `${capitalize(reasons)}.`, next].filter(Boolean).join(" ") ||
      undefined
    )
  }
  return { note: note(), canEdit, send }
}

const ContextBadgeContainer = styled.div`
  display: flex;
  align-items: center;
  padding: 0.8rem 0.8rem 0;
  width: 100%;
`

const ContextBadge = styled(Button).attrs({
  variant: "tertiary",
})`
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

const ContextBadgeIcon = styled.div`
  display: flex;
  align-items: center;
  color: ${color("contentSecondary")};
  flex-shrink: 0;

  svg {
    color: ${color("contentSecondary")};
  }
`

export type ComposerDraft = {
  input: string
  attachments: AgentPromptImage[]
}

export type ComposerDrafts = Map<number, ComposerDraft>

export type ChatInputProps = {
  conversationId: string | null
  composerKey?: number
  composerDrafts?: ComposerDrafts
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
  lastReplyFailed?: boolean
  canRetry?: boolean
  questionDrafts?: QuestionDrafts
  placeholder?: string
  contextSQL?: string
  contextTableId?: number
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
  restoreIfEmpty: (
    targetConversationId: string,
    text: string,
    images?: AgentPromptImage[],
  ) => void
}

// Holds the unsent message, including images still being read. The chat window
// decides by its key which chats share it.
export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(
  (
    {
      conversationId,
      composerKey,
      composerDrafts,
      queue,
      sendingImmediately: preparing = false,
      setQueue,
      contextUsage = null,
      chatTokens = null,
      onCommandNote,
      disabled = false,
      localAgentTransportReady = false,
      lastReplyFailed = false,
      canRetry = false,
      questionDrafts,
      placeholder = "Ask a question or request a refinement...",
      contextSQL,
      contextTableId,
      onContextClick,
    },
    ref,
  ) => {
    const [input, setInput] = useState(
      () =>
        (composerKey !== undefined
          ? composerDrafts?.get(composerKey)?.input
          : undefined) ?? "",
    )
    const inputContainerRef = useRef<HTMLDivElement>(null)
    const textareaRef = useRef<HTMLTextAreaElement>(null)
    const restoreFocusAfterAnswer = useRef(false)
    const tables = useSelector(selectors.query.getTables)

    const tableData = useMemo(() => {
      if (contextTableId == null) return null
      return tables.find((t) => t.id === contextTableId) ?? null
    }, [contextTableId, tables])

    const contextText = tableData?.table_name
      ? truncateText(tableData.table_name)
      : contextSQL
        ? truncateText(contextSQL)
        : null
    const hasContext = Boolean(contextText)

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
    const [attachments, setAttachments] = useState<AgentPromptImage[]>(
      () =>
        (composerKey !== undefined
          ? composerDrafts?.get(composerKey)?.attachments
          : undefined) ?? [],
    )
    useImperativeHandle(ref, () => ({
      focus: () => {
        textareaRef.current?.focus()
      },
      restoreIfEmpty: (
        targetConversationId: string,
        text: string,
        images?: AgentPromptImage[],
      ) => {
        if (
          conversationId !== targetConversationId ||
          input !== "" ||
          attachments.length > 0
        )
          return
        setInput(text)
        if (images?.length) setAttachments(images)
      },
    }))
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
    useLayoutEffect(() => {
      if (composerKey === undefined || !composerDrafts) return
      if (input === "" && attachments.length === 0) {
        composerDrafts.delete(composerKey)
      } else {
        composerDrafts.set(composerKey, { input, attachments })
      }
    }, [composerKey, composerDrafts, input, attachments])

    const localAgent = useLocalAgent()
    const localAgentChannel = useLocalAgentChannel()
    const composerModel = useComposerModel()
    const selectedAgent = currentModel === LOCAL_AGENT_MODEL ? localAgent : null
    const imagesSupported = imageSupport(selectedAgent)
    const acceptsImages = imagesSupported === "yes"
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

    const destination = useMemo(() => {
      if (!currentModel) return null
      if (currentModel === LOCAL_AGENT_MODEL)
        return localAgent?.info.label ?? null
      const option = getAllModelOptions(aiAssistantSettings).find(
        (candidate) => candidate.value === currentModel,
      )
      return `${option?.label ?? currentModel} via API`
    }, [aiAssistantSettings, currentModel, localAgent])

    const queueDestination: QueueDestination = {
      currentModel,
      agent: localAgent,
      agentConfig: composerModel.usesAgent ? composerModel.agentConfig : null,
      agentSessionId: localAgentChannel?.sessionId ?? null,
    }
    const queuedHold = queued && getQueueHold(queued, queueDestination)
    // The shortcut can create the queue. Use the same readiness checks for
    // both controls, sampling the live transport and image read on activation.
    const canSteer = (reading: boolean, transportReady: boolean) =>
      !disabled &&
      !reading &&
      !queuedHold?.blocksDispatch &&
      (currentModel !== LOCAL_AGENT_MODEL || transportReady)
    const canSteerNow =
      isAIInProgress && canSteer(isReadingAttachment, localAgentTransportReady)
    const agentCommands = composerModel.usesAgent
      ? (localAgent?.commands ?? [])
      : null
    const agentConfig = composerModel.usesAgent
      ? composerModel.agentConfig
      : null
    // /effort runs in the console even where the menu leaves it out, without
    // levels to offer: it says so rather than reaching the model.
    const runnableCommands = useMemo(
      () => availableCommands(agentCommands ?? [], true, agentConfig),
      [agentCommands, agentConfig],
    )
    const draftCommand = parseCommand(input, runnableCommands)
    const draftIsAgentCommand = draftCommand?.command.source === "agent"
    const queueRow =
      queued &&
      getQueueRow(queued, {
        ...queueDestination,
        destination,
        agentReady: localAgentTransportReady,
        composerEnabled: !disabled,
        isAnswering: isAIInProgress,
        canSteer: canSteerNow,
        lastReplyFailed,
        canRetry,
        draft: {
          isEmpty: input === "" && attachments.length === 0,
          isAgentCommand: draftIsAgentCommand,
          imageCount: attachments.length,
          isReadingImage: isReadingAttachment,
        },
      })
    const canEditQueued = queueRow?.canEdit === true

    // A message stopped outside the drawer returns to the composer, as it
    // does when the user stops the reply here.
    useEffect(() => {
      if (
        isAIInProgress ||
        !conversationId ||
        !queued ||
        queued.agentCommand ||
        !wasQueueCancelled(queued) ||
        !canEditQueued ||
        readingAttachment.current ||
        !unqueue(conversationId, queued)
      )
        return
      setInput((current) => [queued.text, current].filter(Boolean).join("\n\n"))
      setAttachments((current) => [...queued.images, ...current])
    }, [isAIInProgress, conversationId, queued, canEditQueued, unqueue])

    const clearInput = () => {
      setInput("")
      setDismissedAt(null)
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto"
      }
    }

    const commandListId = useId()
    const [highlighted, setHighlighted] = useState(0)
    const pointerMoved = usePointerMoved()
    // The input at which the user closed the menu; typing reopens it.
    const [dismissedAt, setDismissedAt] = useState<string | null>(null)
    // Why an image could not be attached.
    const [attachError, setAttachError] = useState<string | null>(null)
    // What the user tried with an image that the model does not take now.
    const [refusedImage, setRefusedImage] = useState<"attach" | "send" | null>(
      null,
    )
    // Why the draft cannot join the queued message.
    const [queueRefusal, setQueueRefusal] = useState<string | null>(null)
    useLayoutEffect(
      () => setQueueRefusal(null),
      // Undefined once no message is queued.
      [queuedHold?.blocksDispatch, attachments.length],
    )
    useLayoutEffect(
      () => setRefusedImage(null),
      [imagesSupported, selectedAgent?.state, attachments.length > 0],
    )
    const refusal = !refusedImage
      ? null
      : selectedAgent && imagesSupported === "not yet"
        ? notYetText(selectedAgent, `${refusedImage} the image`)
        : refusedImage === "send"
          ? "Change to an agent that reads images, or remove the attachments."
          : selectedAgent
            ? `${selectedAgent.info.label} does not read images.`
            : "Images work with agents that read them."
    const refuseImage = (action: "attach" | "send") => {
      setAttachError(null)
      setRefusedImage(action)
    }
    const [pickerRequest, setPickerRequest] = useState<PickerRequest | null>(
      null,
    )
    // A slash command opens the mounted picker once, not a later remount.
    useEffect(() => {
      if (pickerRequest) setPickerRequest(null)
    }, [pickerRequest])
    const offersEffort =
      composerModel.effort !== null && !composerModel.effort.onRequest
    const commands = useMemo(
      () => availableCommands(agentCommands ?? [], offersEffort, agentConfig),
      [agentCommands, offersEffort, agentConfig],
    )
    const commandQuery = typedCommandQuery(input)
    // The argument a command just added takes, until the user types it.
    const awaitedArgument = (() => {
      if (dismissedAt === input || !/\s$/.test(input)) return null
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
      setRefusedImage(null)
      setQueueRefusal(null)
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
      noteDone(
        `Effort set to ${found.value.label}${
          composerModel.effort?.unconfirmed
            ? ", if this chat's model has it."
            : ""
        }`,
      )
      return true
    }

    const sendText = (
      text: string,
      images: AgentPromptImage[] = [],
      agentCommand = false,
    ) => {
      if (!conversationId || disabled || readingAttachment.current) return false
      if (images.length > 0 && !acceptsImages) {
        refuseImage("send")
        return false
      }
      setRefusedImage(null)
      let error: string | null = null
      const submitted = setQueue((current) => {
        const previous = current[conversationId]
        if (previous?.saving) return current
        const previousHeld =
          previous !== undefined &&
          getQueueHold(previous, queueDestination).blocksDispatch
        if (previousHeld && !previous.agentCommand) {
          error = "Edit or remove the queued message before sending."
          return current
        }
        if (previous && (agentCommand || previous.agentCommand)) {
          error = previousHeld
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
      setAttachError(null)
      setQueueRefusal(error)
      if (!submitted) return false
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
        refuseImage("attach")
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
      if (!canEditQueued || readingAttachment.current) return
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
      if (e.key === "Escape" && awaitedArgument) {
        e.preventDefault()
        e.stopPropagation()
        return setDismissedAt(input)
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
          queued.holdReason ||
          queuedHold?.readdressed ||
          !canEditQueued ||
          readingAttachment.current)
      ) {
        // Keep both messages until the user chooses Edit or Remove.
        setQueue((current) =>
          current[conversationId] === queued
            ? { ...current, [conversationId]: holdQueued(queued, "stopped") }
            : current,
        )
      } else {
        editQueued()
      }
      abortOperation()
    }

    // Explicitly confirms sending a held queued message to the active destination.
    const confirmSendQueued = () => {
      if (!conversationId || !queued || readingAttachment.current) return
      setQueue((current) => {
        if (current[conversationId] !== queued) return current
        const {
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

    const sendQueuedNow = () => {
      if (
        canSteer(
          readingAttachment.current,
          localAgentChannel?.isTransportReady() ?? false,
        )
      )
        steerOperation()
    }

    const showDraftShortcut =
      canSteerNow &&
      hasDraft &&
      !sendingImmediately &&
      (!queued || canEditQueued) &&
      draftCommand?.command.source !== "console" &&
      (attachments.length === 0 || acceptsImages)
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
    const hasUnsentDraft = input.length > 0 || attachments.length > 0
    const hasQuestionCard = Boolean(question && localAgent)
    useDrawerEscape(inputContainerRef, () => {
      textareaRef.current?.focus()
    })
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
        {...escapeClaimOf(hasUnsentDraft && !hasQuestionCard && !disabled)}
        onKeyDown={(event) => {
          // Keep Enter handled by the composer, its questions or a portalled
          // picker out of the editor's window shortcuts.
          if (event.key === "Enter" && event.defaultPrevented) {
            event.stopPropagation()
          }
        }}
      >
        {queued && queueRow && (!sendingImmediately || queueRefusal) && (
          <QueuedMessage
            text={queued.text}
            imageCount={queued.images.length}
            removeOnly={Boolean(question)}
            onSendNow={
              queueRow.send?.kind === "steer"
                ? sendQueuedNow
                : queueRow.send
                  ? confirmSendQueued
                  : undefined
            }
            sendNowLabel={queueRow.send?.label}
            sendNowTitle={queueRow.send?.title}
            sendNowDisabled={queueRow.send?.disabled ?? true}
            showShortcut={canSteerNow && !hasDraft}
            blockedReason={queueRow.note}
            editDisabled={!canEditQueued}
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
            {!unavailableReason && selectedAgent?.state === "error" && (
              <AgentErrorNotice role="alert" data-hook="chat-agent-error">
                <WarningIcon size={16} weight="duotone" aria-hidden="true" />
                <AgentErrorText>{agentErrorText(selectedAgent)}</AgentErrorText>
                {!selectedAgent.needsConnectRestart && (
                  <AgentErrorAction
                    type="button"
                    onClick={() => localAgentChannel?.restart()}
                    data-hook="chat-agent-restart"
                  >
                    Start again
                  </AgentErrorAction>
                )}
              </AgentErrorNotice>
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
                  onHighlight={(index) => {
                    if (pointerMoved()) setHighlighted(index)
                  }}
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
                      onClick={onContextClick}
                      aria-label={`Chat context: ${contextText}`}
                      data-hook="chat-context-badge"
                    >
                      <ContextBadgeIcon>
                        {tableData ? (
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
                      {contextText}
                    </ContextBadge>
                  </ContextBadgeContainer>
                )}
                {attachments.length > 0 && (
                  <ComposerAttachments $withContext={hasContext}>
                    <ImageAttachments
                      images={attachments}
                      size={ATTACHMENT_SIZE}
                      onRemove={(index) => {
                        setAttachments((current) =>
                          current.filter((_, i) => i !== index),
                        )
                        textareaRef.current?.focus()
                      }}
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
                  aria-controls={menuOpen ? commandListId : undefined}
                  aria-activedescendant={
                    menuOpen
                      ? commandOptionId(commandListId, activeCommand)
                      : undefined
                  }
                  disabled={disabled}
                  rows={1}
                  $hasHeader={hasHeader}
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
            {(attachError ?? refusal ?? queueRefusal) && (
              <AttachError role="alert" data-hook="chat-attach-error">
                {attachError ?? refusal ?? queueRefusal}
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
