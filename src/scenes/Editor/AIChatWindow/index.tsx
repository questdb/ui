import type { CommandNoteEntry } from "./CommandNote"
import {
  isCurrentLocalAgentChannel,
  type LocalAgentSnapshot,
} from "../../../utils/localAgent/localAgentChannel"
import {
  agentConfigFor,
  effectiveAgentModel,
  LOCAL_AGENT_MODEL,
} from "../../../utils/localAgent/localAgentModel"
import type { AgentConfig } from "../../../utils/localAgent/protocol"
import { localAgentPreferencesOf } from "../../../utils/localAgent/localAgentSettings"
import type { AiAssistantSettings } from "../../../providers/LocalStorageProvider/types"
import {
  useLocalAgent,
  useLocalAgentChannel,
  useLocalAgentTransportReady,
} from "../../../utils/localAgent/LocalAgentContext"
import { selectedAgentConfigFor } from "./ComposerControls/modelOptions"
import { isAgentCommand } from "./slashCommands"
import { commandSupport, imageSupport, notYetText } from "./agentSupport"
import {
  canReplayMessage,
  withheldContextNotice,
} from "../../../utils/ai/historyAccess"
import React, {
  useMemo,
  useState,
  useRef,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
} from "react"
import styled from "styled-components"
import { Button, Box, Drawer, Text } from "../../../components"
import { AISparkle } from "../../../components/AISparkle"
import { ExplainQueryButton } from "../../../components/ExplainQueryButton"
import { FixQueryButton } from "../../../components/FixQueryButton"
import {
  PlusIcon,
  XIcon,
  ClockCounterClockwiseIcon,
} from "@phosphor-icons/react"
import { useEditor } from "../../../providers"
import {
  useAIConversation,
  useActiveConversationMessages,
} from "../../../providers/AIConversationProvider"
import type { ConversationMessage } from "../../../providers/AIConversationProvider/types"
import { extractErrorByQueryKey } from "../utils"
import {
  createDetachedQueryKey,
  getQueryInfoFromKey,
  normalizeQueryText,
} from "../Monaco/utils"
import {
  canRetryReply,
  latestRejectionNote,
  trimSemicolonForDisplay,
} from "../../../providers/AIConversationProvider/utils"
import {
  AIOperationStatus,
  isBlockingAIStatus,
  useAIStatus,
} from "../../../providers/AIStatusProvider"
import { toast } from "../../../components/Toast"
import { color } from "../../../utils"
import { LiteEditor } from "../../../components/LiteEditor"
import { ChatMessages } from "./ChatMessages"
import type { QuestionDrafts } from "./QuestionCard"
import {
  ChatInput,
  getQueueHold,
  holdQueued,
  wasQueueCancelled,
  wasReplyStopped,
  type ComposerDrafts,
  type QueuedEntry,
  type ChatInputHandle,
  type ChatQueue,
} from "./ChatInput"
import {
  latestContextUsage,
  totalTokenUsage,
} from "../../../utils/ai/tokenCount"
import { ChatHistoryView } from "./ChatHistoryView"
import {
  useConversationTurn,
  type TurnRequest,
} from "../../../providers/AIConversationProvider/useConversationTurn"
import {
  createExplainFlowConfig,
  createFixFlowConfig,
  createHealthIssueFlowConfig,
  createSchemaExplainFlowConfig,
  hasLiveReadForModel,
} from "../../../utils/ai/executeAIFlow"
import { readHealthIssueDetails } from "../../../utils/ai/prompts"
import { getTableKind, getTableKindLabel } from "../../../utils/questdb/types"
import * as QuestDB from "../../../utils/questdb"
import { QuestContext } from "../../../providers/QuestProvider"
import { useDispatch, useSelector } from "react-redux"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { actions, selectors } from "../../../store"
import { NotificationType } from "../../../store/Query/types"
import type { QueryKey } from "../../../store/Query/types"
import { savedRevisionOf } from "../../../store/aiConversations"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { Stop } from "../../../components/icons"
import { CircleNotchSpinner } from "../Monaco/icons"
import { getBufferActionSeq } from "../../../utils/notebooks/notebookAIBridge"
import { notebookGeneration } from "../../../utils/notebooks/notebookFreshness"
import { getAllModelOptions } from "../../../utils/ai/settings"
import { buildSnapshot } from "../../../utils/ai/notebookSnapshot"
import type {
  AIFlowResult,
  NotebookFlowContext,
} from "../../../utils/ai/executeAIFlow"
import { buildWorkspaceInfo } from "../../../utils/ai/workspaceInfo"
import { QueryInNotification } from "../Monaco/query-in-notification"
import { useQueryExecutionState } from "../../../hooks/useQueryExecutionState"
import {
  getLastTurnWithUnactionedDiff,
  projectConversationTurns,
} from "../../../utils/ai/turnView"
import { runDetachedQuery } from "../../../utils/runDetachedQuery"

const selectedAgentModel = (
  agent: LocalAgentSnapshot | null,
  settings: AiAssistantSettings,
) =>
  agent &&
  effectiveAgentModel(
    agent,
    localAgentPreferencesOf(settings, agent.info.id).model,
  )

// The command of an agent-command turn that the agent does not list, like
// "/compact", or null. As in the composer, only a listed command reaches an
// agent as one; an API model takes none.
const unlistedAgentCommand = (
  request: ConversationMessage,
  agent: LocalAgentSnapshot | null,
  config: AgentConfig | null = agent?.config ?? null,
): string | null => {
  if (!request.agentCommand) return null
  const typed =
    request.displayUserMessage ??
    (typeof request.content === "string" ? request.content : "")
  return isAgentCommand(typed, agent, config)
    ? null
    : typed.trim().split(/\s/)[0]
}

const CancelButton = styled(Button)`
  padding: 1.2rem 0.6rem;
`

const HeaderLeft = styled.div`
  display: flex;
  align-items: center;
  gap: 1rem;
  flex: 1;
  min-width: 0;
  overflow: hidden;
`

const HeaderTitle = styled.span`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 1.6rem;
`

const HeaderButton = styled(Button).attrs({ variant: "ghost" })`
  padding: 0.6rem;
`

const HeaderRight = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-shrink: 0;
`

const ChatWindowContent = styled.div`
  display: flex;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: ${({ theme }) => theme.color.surfaceRaised};
`

const InitialQueryContainer = styled.div<{ $withCommandNotes: boolean }>`
  display: flex;
  flex-direction: column;
  gap: 1rem;
  padding: 1.5rem;
  overflow-y: auto;
  flex: ${({ $withCommandNotes }) =>
    $withCommandNotes ? "0 1 auto" : "1 1 auto"};
  min-height: 0;
  width: 100%;
`

const InitialQueryBox = styled.div`
  display: flex;
  flex-direction: column;
  align-self: flex-end;
  flex-shrink: 0;
  overflow: hidden;
  width: 100%;
`

const InitialQueryEditor = styled.div`
  width: 100%;
  overflow: hidden;
`

const ButtonContainer = styled.div`
  display: flex;
  justify-content: flex-start;
  align-items: center;
  gap: 1rem;
  width: 100%;
  margin-top: 0.5rem;
`

const BlankChatContainer = styled.div`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 1.2rem;
  padding: 1.8rem;
  flex: 1 1 auto;
  min-height: 0;
  max-width: 40rem;
  text-align: center;
  margin: 0 auto;
`

const BlankChatHeading = styled.h2`
  font-size: 2rem;
  font-weight: 600;
  text-align: left;
  color: ${color("contentPrimary")};
  margin: 0;
`

const BlankChatSubheading = styled.p`
  font-size: 1.4rem;
  font-weight: 400;
  color: ${color("contentSecondary")};
  text-align: left;
  margin: 0;
  line-height: 1.5;
`

const ChatPanel = styled(Box)`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  height: 100%;
  width: 100%;
  gap: 0;
  background: ${({ theme }) => theme.color.surfaceRaised};
`

const lastVisibleMessageId = (messages: ConversationMessage[]) => {
  const entry = projectConversationTurns(messages).visibleEntries.at(-1)
  return entry?.type === "user"
    ? entry.message.id
    : (entry?.anchorMessage.id ?? null)
}

const AIChatWindow: React.FC = () => {
  const dispatch = useDispatch()
  const activeSidebar = useSelector(selectors.console.getActiveSidebar)
  const { quest, questExecution } = useContext(QuestContext)
  const {
    editorRef,
    showPreviewBuffer,
    closePreviewBuffer,
    addBuffer,
    executionRefs,
    highlightQuery,
    buffers,
    activeBuffer,
  } = useEditor()
  const activeConversationMessages = useActiveConversationMessages()
  const {
    conversationMetas,
    chatWindowState,
    isLoadingMessages,
    getChatDispatchState,
    setHasPendingSubmission,
    isStreaming,
    scrollToMessageId,
    setScrollToMessageId,
    closeChatWindow,
    openBlankChatWindow,
    openHistoryView,
    closeHistoryView,
    deleteConversation,
    getConversationMeta,
    acceptSuggestion,
    rejectSuggestion,
  } = useAIConversation()
  const {
    status: aiStatus,
    operationFailed,
    isOperationBlocking,
    getOperationSignal,
    canUse,
    unavailableReason,
    hasSchemaAccess,
    currentModel,
    apiKey,
    aiAssistantSettings,
  } = useAIStatus()
  const localAgentChannel = useLocalAgentChannel()
  const localAgent = useLocalAgent()
  const runTurn = useConversationTurn()
  const questionDrafts = useRef<QuestionDrafts>(new WeakMap())
  const composerDrafts = useRef<ComposerDrafts>(new Map())
  const localAgentTransportReady = useLocalAgentTransportReady()
  const tables = useSelector(selectors.query.getTables)
  const { active: activeExecution } = useQueryExecutionState()
  const runningQueryKey = activeExecution?.queryKey ?? null

  const conversationMeta = chatWindowState.activeConversationId
    ? getConversationMeta(chatWindowState.activeConversationId)
    : null

  const conversation = useMemo(() => {
    if (!conversationMeta) return null
    return { ...conversationMeta, messages: activeConversationMessages }
  }, [conversationMeta, activeConversationMessages])

  const notificationNamespaceKey = useMemo(() => {
    if (!conversation) return -1
    if (conversation.bufferId !== undefined) {
      return conversation.bufferId
    }
    return conversation.id
  }, [conversation?.bufferId, conversation?.id])

  const queryNotifications = useSelector(
    selectors.query.getQueryNotificationsForBuffer(notificationNamespaceKey),
  )

  // Ref for ChatInput to programmatically focus
  const chatInputRef = useRef<ChatInputHandle>(null)
  // Keep submitted follow-ups when closing the drawer unmounts the composer.
  const [chatQueue, setChatQueueState] = useState<ChatQueue>({})
  const chatQueueRef = useRef(chatQueue)
  const setChatQueue = useCallback(
    (update: (current: ChatQueue) => ChatQueue) => {
      const previous = chatQueueRef.current
      const next = update(previous)
      if (next === previous) return false
      chatQueueRef.current = next
      // Publish synchronously; close/switch can run before the queue renders.
      for (const id of Object.keys(previous)) {
        if (!next[id]) setHasPendingSubmission(id, false)
      }
      for (const id of Object.keys(next)) {
        if (!previous[id]) setHasPendingSubmission(id, true)
      }
      setChatQueueState(next)
      return true
    },
    [setHasPendingSubmission],
  )
  // A new chat takes over the composer once the open chat is saved. A message
  // sent before that would stay behind in the open chat, so it is not taken.
  const setComposerQueue = useCallback(
    (update: (current: ChatQueue) => ChatQueue) => {
      const id = chatWindowState.activeConversationId
      return id && getChatDispatchState(id) ? setChatQueue(update) : false
    },
    [chatWindowState.activeConversationId, getChatDispatchState, setChatQueue],
  )
  const hasAutoFocusedRef = useRef(false)
  const notificationTimeoutRef = useRef<number | null>(null)

  const currentSQL = useMemo(() => {
    return trimSemicolonForDisplay(conversation?.currentSQL)
  }, [conversation?.currentSQL])

  const queryInfo = useMemo(() => {
    return getQueryInfoFromKey(conversation?.queryKey)
  }, [conversation?.queryKey])

  const messages = activeConversationMessages
  const contextUsage = useMemo(
    () => latestContextUsage(messages, localAgentChannel?.sessionId),
    [messages, localAgentChannel],
  )
  const chatTokens = useMemo(() => totalTokenUsage(messages), [messages])

  const hasUnactionedDiff = useMemo(() => {
    return getLastTurnWithUnactionedDiff(messages) !== null
  }, [messages])

  // What the console commands the user ran did, per chat. They are for the
  // user only, kept for the session, and never sent to a model.
  const [commandNotes, setCommandNotes] = useState<
    Record<string, CommandNoteEntry[]>
  >({})
  const activeCommandNotes = chatWindowState.activeConversationId
    ? (commandNotes[chatWindowState.activeConversationId] ?? [])
    : []
  const addCommandNote = (note: {
    command: string
    text: string
    error: boolean
  }) => {
    const conversationId = chatWindowState.activeConversationId
    if (!conversationId) return
    const afterMessageId = lastVisibleMessageId(messages)
    setCommandNotes((current) => ({
      ...current,
      [conversationId]: [
        ...(current[conversationId] ?? []),
        {
          ...note,
          id: crypto.randomUUID(),
          afterMessageId,
        },
      ],
    }))
  }

  const shouldShowMessages = useMemo(() => {
    return (
      (messages.length > 0 || activeCommandNotes.length > 0) &&
      !isLoadingMessages
    )
  }, [messages, activeCommandNotes.length, isLoadingMessages])

  const initialQuery =
    conversation?.queryKey && messages.length === 0 ? currentSQL.trim() : ""
  const shouldShowExplainButton =
    Boolean(initialQuery) && canUse && !isBlockingAIStatus(aiStatus)
  const queryError =
    shouldShowExplainButton &&
    conversation?.queryKey &&
    conversation.bufferId != null &&
    conversation.bufferId === activeBuffer.id
      ? extractErrorByQueryKey(
          conversation.queryKey,
          conversation.bufferId,
          executionRefs,
          editorRef,
        )
      : null
  const shouldShowFixButton = Boolean(queryError?.queryText.trim())

  const isHistoryOpen = chatWindowState.isHistoryOpen ?? false
  const hasConversations = conversationMetas.size > 0
  const conversationId = chatWindowState.activeConversationId
  const queued = conversationId ? chatQueue[conversationId] : undefined
  const conversationLocked =
    queued?.saving === true || isBlockingAIStatus(aiStatus)
  // A queued turn can start behind History. Returning to its composer does
  // not switch the conversation that owns the turn.
  const returningToActiveChat =
    isHistoryOpen &&
    conversationId !== null &&
    (chatWindowState.previousConversationId ?? conversationId) ===
      conversationId

  const addButtonDisabled = useMemo(() => {
    if (conversationLocked) return true
    if (!conversation) return false
    return (
      conversation.messages.length === 0 &&
      !conversation.queryKey &&
      !conversation.tableId &&
      conversation.notebookBufferId === undefined
    )
  }, [conversation, conversationLocked])

  const headerTitle = useMemo(() => {
    if (isHistoryOpen) {
      return "Chat history"
    }

    if (!conversation) return ""

    if (conversation.conversationName) {
      return conversation.conversationName
    }

    // Otherwise, show a generic title based on the flow type
    // Check the first message's displayType to determine the flow
    const firstMessage = conversation.messages[0]
    if (firstMessage?.displayType) {
      switch (firstMessage.displayType) {
        case "fix_request":
          return "Fix query"
        case "explain_request":
          return "Explain query"
        case "ask_request":
          return "Ask AI"
        case "health_issue_request":
          return "Health issue analysis"
        default:
          return "AI Assistant"
      }
    }

    return "AI Assistant"
  }, [conversation, isHistoryOpen])

  const handleHistoryToggle = useCallback(() => {
    if (isHistoryOpen) {
      void closeHistoryView()
    } else {
      openHistoryView()
    }
  }, [isHistoryOpen, closeHistoryView, openHistoryView])

  const getPlaceholder = () => {
    if (messages.length > 0) {
      return "Ask a follow up question or request refinement..."
    }
    if (conversation?.tableId != null || currentSQL?.trim()) {
      return "Ask a question or request an edit..."
    }
    return "Ask AI about your tables, or generate a query..."
  }

  // <workspace> always emits when tabs exist so unbound chats can resolve user-said labels to buffer_ids.
  const buildNotebookFlowContext = useCallback(
    async (
      conversationId: string,
    ): Promise<NotebookFlowContext | undefined> => {
      const meta = getConversationMeta(conversationId)
      const bufferId = meta?.notebookBufferId
      // Taken first, so an agent edit committed while the snapshot is read
      // or the prompt waits keeps the snapshot from counting as a read.
      const generation = notebookGeneration()
      const readSeq =
        typeof bufferId === "number" ? getBufferActionSeq(bufferId) : undefined
      const snapshot = bufferId
        ? await buildSnapshot(
            bufferId,
            hasLiveReadForModel(aiAssistantSettings, currentModel),
          ).catch((err) => {
            console.warn(
              "Notebook snapshot unavailable, sending without it",
              err,
            )
            return null
          })
        : null
      const workspace = buildWorkspaceInfo(buffers, activeBuffer, bufferId)
      if (!snapshot && !workspace) return undefined
      return { snapshot, workspace, readSeq, generation }
    },
    [
      getConversationMeta,
      buffers,
      activeBuffer,
      aiAssistantSettings,
      currentModel,
    ],
  )

  const hasReadyLocalAgent = (channel: typeof localAgentChannel) =>
    isCurrentLocalAgentChannel(channel) && channel.isTransportReady()
  const deleteTargetRef = useRef<string | null>(null)
  const deletingConversationRef = useRef<string | null>(null)
  const preparingQueued = useRef(new Set<string>())
  const [, setQueuePreparation] = useState(0)
  const setDeleteTarget = useCallback((id: string | null) => {
    deleteTargetRef.current = id
    setQueuePreparation((count) => count + 1)
  }, [])

  const confirmDeleteConversation = async (id: string) => {
    if (
      deleteTargetRef.current !== id ||
      chatQueueRef.current[id]?.saving ||
      deletingConversationRef.current !== null ||
      (isOperationBlocking() &&
        (conversationId === id || getChatDispatchState(id) !== null))
    ) {
      return false
    }

    // Keep the target paused even if history closes during the store write.
    deletingConversationRef.current = id
    try {
      await deleteConversation(id)
      setChatQueue((current) => {
        if (!current[id]) return current
        const { [id]: _deleted, ...rest } = current
        return rest
      })
      return true
    } catch (error) {
      console.error("Could not delete conversation", error)
      toast.error("Could not delete the conversation.")
      return false
    } finally {
      deletingConversationRef.current = null
      setQueuePreparation((count) => count + 1)
    }
  }

  const lastBlockingTurnRef = useRef<{
    signal: AbortSignal
    conversationId: string | null
  } | null>(null)
  const failedSignalsRef = useRef(new WeakSet<AbortSignal>())
  // The reply that just ended, and why the messages behind it must not follow
  // it by themselves. Every Stop button ends the reply, so all of them hold.
  const settledTurn = isBlockingAIStatus(aiStatus)
    ? null
    : lastBlockingTurnRef.current
  const settledHold = operationFailed
    ? "failed"
    : wasReplyStopped(settledTurn?.signal)
      ? "stopped"
      : null
  // A message queued during a stopped reply is held by its signal already, and
  // returns to the composer. An earlier one in the chat waited for it as well.
  const isHeldBySettledTurn = (id: string, entry: QueuedEntry) =>
    settledTurn !== null &&
    settledHold !== null &&
    !entry.saving &&
    entry.holdReason === undefined &&
    !wasQueueCancelled(entry) &&
    (entry.waitingFor === settledTurn.signal ||
      settledTurn.conversationId === id)
  const isWaitingOnEndedTurn = (id: string, entry: QueuedEntry) =>
    (entry.waitingFor !== undefined &&
      failedSignalsRef.current.has(entry.waitingFor)) ||
    isHeldBySettledTurn(id, entry)

  useLayoutEffect(() => {
    if (isBlockingAIStatus(aiStatus)) {
      const signal = getOperationSignal()
      if (lastBlockingTurnRef.current?.signal !== signal) {
        lastBlockingTurnRef.current = { signal, conversationId }
      } else if (
        lastBlockingTurnRef.current.conversationId === null &&
        conversationId !== null
      ) {
        lastBlockingTurnRef.current = { signal, conversationId }
      }
      return
    }
    lastBlockingTurnRef.current = null
    if (!settledTurn || !settledHold) return
    if (settledHold === "failed")
      failedSignalsRef.current.add(settledTurn.signal)
    setChatQueue((current) => {
      let changed = false
      const next: ChatQueue = {}
      for (const [id, entry] of Object.entries(current)) {
        const held = isHeldBySettledTurn(id, entry)
        next[id] = held ? holdQueued(entry, settledHold) : entry
        changed ||= held
      }
      return changed ? next : current
    })
  }, [
    aiStatus,
    operationFailed,
    conversationId,
    getOperationSignal,
    setChatQueue,
  ])

  const canDispatchQueued = (id: string, entry: QueuedEntry) => {
    const snapshot = localAgentChannel?.getSnapshot() ?? null
    const rawConfig =
      localAgentChannel && id
        ? (agentConfigFor(localAgentChannel, id, messages) ??
          snapshot?.config ??
          null)
        : (snapshot?.config ?? null)
    const queuedConfig = snapshot
      ? selectedAgentConfigFor(
          snapshot,
          localAgentPreferencesOf(aiAssistantSettings, snapshot.info.id),
          rawConfig,
        )
      : null
    const { blocksDispatch } = getQueueHold(entry, {
      currentModel,
      agent: snapshot,
      agentConfig: queuedConfig,
      agentSessionId: localAgentChannel?.sessionId ?? null,
    })
    return (
      canUse &&
      !isLoadingMessages &&
      deleteTargetRef.current !== id &&
      deletingConversationRef.current !== id &&
      !isOperationBlocking() &&
      !getOperationSignal().aborted &&
      !entry.saving &&
      !blocksDispatch &&
      !isWaitingOnEndedTurn(id, entry) &&
      (currentModel !== LOCAL_AGENT_MODEL ||
        hasReadyLocalAgent(localAgentChannel))
    )
  }

  const dispatchQueuedRef = useRef<
    | ((
        id: string,
        owner: symbol,
        entry: QueuedEntry,
        notebookContext: NotebookFlowContext | undefined,
      ) => void)
    | null
  >(null)

  // Only the committed conversation and target may use the active transcript.
  useLayoutEffect(() => {
    dispatchQueuedRef.current = (id, owner, entry, notebookContext) => {
      const active = getChatDispatchState(id)
      if (
        conversationId !== id ||
        !conversation ||
        !canUse ||
        active?.owner !== owner ||
        active.messages !== conversation.messages ||
        chatQueueRef.current[id] !== entry ||
        !canDispatchQueued(id, entry)
      )
        return

      // The snapshot is revocable. Once storage starts, claim the exact entry
      // so stale composer actions cannot withdraw or replace it during the write.
      const channel =
        currentModel === LOCAL_AGENT_MODEL ? localAgentChannel : null
      const submission = { ...entry, saving: true, channel }
      setChatQueue((current) => ({ ...current, [id]: submission }))

      void trackEvent(ConsoleEvent.AI_CHAT_SEND)
      if (hasUnactionedDiff) void closePreviewBuffer()

      let accepted = false
      let turnResult: AIFlowResult | undefined
      preparingQueued.current.add(id)
      void runTurn(
        {
          type: "chat",
          conversationId: id,
          userMessage: entry.text,
          ...(entry.images.length > 0 && { images: entry.images }),
          ...(entry.agentCommand && { agentCommand: true }),
          settings: { model: currentModel, apiKey },
          localAgentChannel: channel,
          aiAssistantSettings,
          questClient: quest,
          tables,
          hasSchemaAccess,
          abortSignal: getOperationSignal(),
          notebookContext,
        },
        {
          onUserMessageAccepted: () => {
            accepted = true
            preparingQueued.current.delete(id)
            // The flow has added the first message before releasing
            // protection from empty-chat cleanup.
            setChatQueue((current) => {
              if (current[id] !== submission) return current
              const { [id]: _sent, ...rest } = current
              return rest
            })
          },
        },
      )
        .then((result) => {
          turnResult = result
        })
        .catch((error) => {
          console.error("Failed to complete chat request", error)
          toast.error("Could not complete the AI request.")
        })
        .finally(() => {
          if (accepted) return
          preparingQueued.current.delete(id)
          if (turnResult?.notebookDeleted) {
            setChatQueue((current) => {
              if (current[id] !== submission) return current
              const { [id]: _dropped, ...rest } = current
              return rest
            })
            chatInputRef.current?.restoreIfEmpty(id, entry.text, entry.images)
            return
          }
          const transientLocalAgent =
            turnResult?.waitingForTransport === true ||
            turnResult?.agentDisconnected === true
          // A transient transport drop or disconnect restores the entry so
          // reconnect can dispatch it (or offline/session-mismatch holds can
          // confirm before sending elsewhere). Any other refusal keeps Edit
          // and Remove without looping.
          setChatQueue((current) => {
            if (current[id] !== submission) return current
            if (transientLocalAgent) {
              return { ...current, [id]: entry }
            }
            return { ...current, [id]: holdQueued(entry, "stopped") }
          })
          // If the entry changed while waiting, reconsider the queue.
          setQueuePreparation((count) => count + 1)
        })
    }
    return () => {
      dispatchQueuedRef.current = null
    }
  })

  useEffect(() => {
    if (
      !conversationId ||
      preparingQueued.current.has(conversationId) ||
      !conversation ||
      !queued ||
      !canDispatchQueued(conversationId, queued)
    )
      return
    const active = getChatDispatchState(conversationId)
    if (!active || active.messages !== conversation.messages) return
    preparingQueued.current.add(conversationId)
    void buildNotebookFlowContext(conversationId)
      .then((context) => {
        preparingQueued.current.delete(conversationId)
        dispatchQueuedRef.current?.(
          conversationId,
          active.owner,
          queued,
          context,
        )
        // If the entry or owner changed while waiting, reconsider the queue.
        if (dispatchQueuedRef.current) setQueuePreparation((count) => count + 1)
      })
      .catch((error) => {
        preparingQueued.current.delete(conversationId)
        if (
          chatQueueRef.current[conversationId] !== queued ||
          queued.preparationFailed
        )
          return
        console.error("Could not prepare chat context", error)
        // Keep Edit and Remove available if preparing an idle send failed.
        setChatQueue((current) => ({
          ...current,
          [conversationId]: { ...queued, preparationFailed: true },
        }))
        toast.error("Could not prepare the message. It is still queued.")
      })
  })

  const handleAcceptChange = useCallback(
    async (messageId: string) => {
      if (!chatWindowState.activeConversationId) return

      void trackEvent(ConsoleEvent.AI_CHAT_ACCEPT)
      await acceptSuggestion({
        conversationId: chatWindowState.activeConversationId,
        messageId,
      })
    },
    [chatWindowState.activeConversationId, acceptSuggestion],
  )

  const handleRejectChange = useCallback(
    async (messageId: string) => {
      if (!chatWindowState.activeConversationId) return

      void trackEvent(ConsoleEvent.AI_CHAT_REJECT)
      await rejectSuggestion(chatWindowState.activeConversationId, messageId)

      setTimeout(() => {
        chatInputRef.current?.focus()
      }, 100)
    },
    [chatWindowState.activeConversationId, rejectSuggestion],
  )

  const handleRunQuery = useCallback(
    (sql: string) => {
      if (!conversation) return

      const normalizedSQL = normalizeQueryText(sql)
      const queryKey = createDetachedQueryKey(normalizedSQL)
      const sourceBufferId = activeBuffer.id
      let queryId: QuestDB.QueryId | null = null

      questExecution.requestExecution({
        abort: () => {
          if (queryId !== null) {
            quest.abort(queryId)
          }
        },
        bufferId: notificationNamespaceKey,
        queryKey,
        execute: () => {
          const timeoutId = window.setTimeout(() => {
            dispatch(
              actions.query.addNotification(
                {
                  query: queryKey,
                  type: NotificationType.LOADING,
                  content: (
                    <Box gap="1rem" align="center">
                      <Text color="contentPrimary">Running...</Text>
                      <CancelButton
                        variant="dangerGhost"
                        onClick={() => {
                          questExecution.cancelActive()
                        }}
                      >
                        <Stop size="18px" />
                      </CancelButton>
                    </Box>
                  ),
                  sideContent: <QueryInNotification query={normalizedSQL} />,
                },
                notificationNamespaceKey,
              ),
            )
            notificationTimeoutRef.current = null
          }, 1000)
          notificationTimeoutRef.current = timeoutId

          void runDetachedQuery({
            normalizedSQL,
            queryKey,
            namespaceKey: notificationNamespaceKey,
            quest,
            dispatch,
            executionRefs,
            releaseExecution: questExecution.releaseExecution,
            sourceBufferId,
            onQueryStarted: (nextQueryId) => {
              queryId = nextQueryId
            },
            onSettled: () => {
              if (notificationTimeoutRef.current === timeoutId) {
                window.clearTimeout(timeoutId)
                notificationTimeoutRef.current = null
              }
            },
          })
        },
      })
    },
    [
      activeBuffer.id,
      conversation,
      executionRefs,
      notificationNamespaceKey,
      quest,
      questExecution,
    ],
  )

  const handleCancelQuery = useCallback(
    (queryKey: QueryKey) => {
      if (questExecution.getActive()?.queryKey !== queryKey) return
      if (notificationTimeoutRef.current !== null) {
        window.clearTimeout(notificationTimeoutRef.current)
        notificationTimeoutRef.current = null
      }
      questExecution.cancelActive()
    },
    [questExecution],
  )

  const handleContextClick = useCallback(async () => {
    void trackEvent(ConsoleEvent.AI_CONTEXT_BADGE_CLICK, {
      type: conversation?.tableId ? "table" : "query",
    })
    if (conversation?.queryKey && conversation?.bufferId) {
      return await highlightQuery(conversation.queryKey, conversation.bufferId)
    }
    if (conversation?.tableId) {
      const table = tables.find((t) => t.id === conversation.tableId)
      if (table) {
        dispatch(
          actions.console.pushSidebarHistory({
            type: "tableDetails",
            payload: {
              tableName: table.table_name,
              kind: getTableKind(table),
            },
          }),
        )
        return true
      }
    }
    return false
  }, [
    conversation?.queryKey,
    conversation?.bufferId,
    conversation?.tableId,
    highlightQuery,
    tables,
  ])

  const handleScrollToMessageComplete = useCallback(() => {
    setScrollToMessageId(null)
  }, [setScrollToMessageId])

  const handleOpenInEditor = useCallback(
    async (
      content:
        | { type: "diff"; original: string; modified: string }
        | { type: "code"; value: string },
      existingQuery: boolean = false,
    ) => {
      if (existingQuery) {
        const highlighted = await handleContextClick()
        if (highlighted) {
          return
        }
      }

      if (content.type === "diff") {
        if (!chatWindowState.activeConversationId) return
        void showPreviewBuffer({
          type: "diff",
          original: content.original,
          modified: content.modified,
          conversationId: chatWindowState.activeConversationId,
        })
      } else {
        void addBuffer({ value: content.value })
      }
    },
    [
      showPreviewBuffer,
      addBuffer,
      chatWindowState.activeConversationId,
      handleContextClick,
    ],
  )

  const handleApplyToEditor = useCallback(
    async (messageId: string) => {
      if (!chatWindowState.activeConversationId) return

      try {
        await acceptSuggestion({
          conversationId: chatWindowState.activeConversationId,
          messageId,
          reapply: true,
        })
      } catch (error) {
        console.error("Error applying SQL to editor:", error)
        toast.error("Failed to apply changes to editor")
      }
    },
    [chatWindowState.activeConversationId, acceptSuggestion],
  )

  const latestRetry = useRef<symbol | null>(null)
  const retrySelection = useRef<{
    model: string
    apiKey: string
    hasSchemaAccess: boolean
    channel: typeof localAgentChannel
    settings: typeof aiAssistantSettings
  } | null>(null)
  useLayoutEffect(() => {
    retrySelection.current = canUse
      ? {
          model: currentModel,
          apiKey,
          hasSchemaAccess,
          channel: localAgentChannel,
          settings: aiAssistantSettings,
        }
      : null
    return () => {
      retrySelection.current = null
    }
  })

  const getRetryDisabledReason = (request: ConversationMessage) => {
    if (unavailableReason) return unavailableReason
    if (
      (request.displayType === "schema_explain_request" ||
        request.displayType === "health_issue_request") &&
      !hasSchemaAccess
    ) {
      return "Enable schema access before retrying."
    }
    const usesLocalAgent = currentModel === LOCAL_AGENT_MODEL
    if (usesLocalAgent && !localAgentTransportReady)
      return "Waiting for your agent"
    const agent = usesLocalAgent ? localAgent : null
    const rawActiveConfig =
      usesLocalAgent && localAgentChannel && conversationId
        ? (agentConfigFor(localAgentChannel, conversationId, messages) ??
          agent?.config ??
          null)
        : (agent?.config ?? null)
    const activeConfig = agent
      ? selectedAgentConfigFor(
          agent,
          localAgentPreferencesOf(aiAssistantSettings, agent.info.id),
          rawActiveConfig,
        )
      : null
    const command = unlistedAgentCommand(request, agent, activeConfig)
    const missingImageSupport =
      Boolean(request.images?.length) && imageSupport(agent) === "no"
    if (
      agent &&
      ((command &&
        commandSupport(agent, command, activeConfig) === "not yet") ||
        (request.images?.length && imageSupport(agent) === "not yet"))
    )
      return agent.state === "starting"
        ? `Waiting for ${agent.info.label}`
        : notYetText(agent, "retry")
    if (command) {
      return usesLocalAgent
        ? `${agent?.info.label ?? "Your agent"} has no ${command} command.`
        : "Select your agent before retrying this command."
    }
    if (missingImageSupport) {
      return agent
        ? `${agent.info.label} does not read images.`
        : "Select an agent that reads images before retrying."
    }
  }

  // An offline agent can leave an API model selected. Name a different
  // destination on the button before the user sends the request there.
  const retryLabel = (request: ConversationMessage) => {
    if (!request.addressedToLocalAgentSessionId || !canUse) return "Retry"
    if (currentModel === LOCAL_AGENT_MODEL) {
      return localAgentChannel &&
        localAgentChannel.sessionId !== request.addressedToLocalAgentSessionId
        ? `Retry with ${localAgentChannel.info.label}`
        : "Retry"
    }
    if (request.agentCommand || request.images?.length) return "Retry"
    const model = getAllModelOptions(aiAssistantSettings).find(
      (option) => option.value === currentModel,
    )
    return `Retry with ${model?.label ?? currentModel} via API`
  }

  // Matches when the chat shows an enabled Retry, for a queued message's note.
  const { visibleEntries, lastVisibleUserIndex } = useMemo(
    () => projectConversationTurns(messages),
    [messages],
  )
  const lastEntry = visibleEntries.at(-1)
  const lastReply =
    lastEntry?.type === "assistantTurn" ? lastEntry.anchorMessage : undefined
  const lastReplyError = lastReply?.error
  const canRetry =
    lastReply !== undefined &&
    canRetryReply(lastReply) &&
    lastVisibleUserIndex >= 0 &&
    !isStreaming &&
    !isBlockingAIStatus(aiStatus) &&
    !getRetryDisabledReason(messages[lastVisibleUserIndex])

  const handleRetry = async (userMessageId: string) => {
    if (!conversationId || isOperationBlocking()) return
    const active = getChatDispatchState(conversationId)
    if (!active || active.messages !== messages) return
    const userMessageIndex = messages.findIndex((m) => m.id === userMessageId)
    if (userMessageIndex < 0) return
    const userMessage = messages[userMessageIndex]
    if (!canUse) return
    const disabledReason = getRetryDisabledReason(userMessage)
    if (disabledReason) {
      toast.error(disabledReason)
      return
    }
    const usesLocalAgent = currentModel === LOCAL_AGENT_MODEL
    const channel = usesLocalAgent ? localAgentChannel : null
    if (usesLocalAgent && !hasReadyLocalAgent(channel)) return
    const agent = channel?.getSnapshot() ?? null
    const agentModel = selectedAgentModel(agent, aiAssistantSettings)
    if (userMessage.images?.length && !agent?.acceptsImages) {
      toast.error("Select an agent that reads images before retrying.")
      return
    }
    if (
      (userMessage.displayType === "schema_explain_request" ||
        userMessage.displayType === "health_issue_request") &&
      !hasSchemaAccess
    ) {
      toast.error("Enable schema access before retrying.")
      return
    }

    const attempt = Symbol()
    latestRetry.current = attempt
    const abortSignal = getOperationSignal()
    const ownsChat = () => {
      const current = getChatDispatchState(conversationId)
      return (
        current?.owner === active.owner &&
        current.contentRevision === active.contentRevision
      )
    }
    const stillOwnsRetry = () => {
      const selection = retrySelection.current
      const currentAgent = channel?.getSnapshot() ?? null
      return (
        latestRetry.current === attempt &&
        ownsChat() &&
        !isOperationBlocking() &&
        !abortSignal.aborted &&
        abortSignal === getOperationSignal() &&
        selection?.model === currentModel &&
        selection.apiKey === apiKey &&
        selection.hasSchemaAccess === hasSchemaAccess &&
        (!usesLocalAgent ||
          (selection.channel === channel &&
            hasReadyLocalAgent(channel) &&
            selectedAgentModel(currentAgent, selection.settings) ===
              agentModel &&
            (!userMessage.images?.length || currentAgent?.acceptsImages) &&
            !unlistedAgentCommand(
              userMessage,
              currentAgent,
              currentAgent
                ? selectedAgentConfigFor(
                    currentAgent,
                    localAgentPreferencesOf(
                      selection.settings,
                      currentAgent.info.id,
                    ),
                    (channel
                      ? agentConfigFor(channel, conversationId, messages)
                      : undefined) ??
                      currentAgent.config ??
                      null,
                  )
                : null,
            )))
      )
    }

    try {
      const notebookContext = await buildNotebookFlowContext(conversationId)
      if (!stillOwnsRetry()) return
      const commonConfig = {
        conversationId,
        settings: { model: currentModel, apiKey },
        localAgentChannel: channel,
        aiAssistantSettings,
        questClient: quest,
        tables,
        hasSchemaAccess,
        abortSignal,
        notebookContext,
      }
      const historyUpToFailed = messages.slice(0, userMessageIndex)
      let config: TurnRequest
      switch (userMessage.displayType) {
        case "explain_request":
          if (!userMessage.sql) return
          config = createExplainFlowConfig({
            ...commonConfig,
            queryText: userMessage.sql,
          })
          break
        case "fix_request":
          if (!userMessage.sql) return
          config = createFixFlowConfig({
            ...commonConfig,
            queryText: userMessage.sql,
          })
          break
        case "schema_explain_request": {
          const schemaData = userMessage.displaySchemaData
          if (!schemaData) return
          const ddlResult = await quest.showDDL(
            schemaData.tableName,
            schemaData.kind,
          )
          if (!stillOwnsRetry()) return
          const ddl =
            ddlResult?.type === QuestDB.Type.DQL
              ? (ddlResult.data?.[0] as { ddl?: string } | undefined)?.ddl
              : undefined
          if (!ddl) {
            toast.error("Failed to fetch table schema for retry")
            return
          }
          config = createSchemaExplainFlowConfig({
            ...commonConfig,
            tableName: schemaData.tableName,
            schema: ddl,
            kindLabel: getTableKindLabel(schemaData.kind),
            schemaDisplayData: schemaData,
          })
          break
        }
        case "health_issue_request": {
          const issue = userMessage.displayHealthIssueData
          if (!issue) return
          const { tableName, issueMessage: message, severity } = issue
          const saved = readHealthIssueDetails(userMessage.content ?? "")
          // Without Read, the question holds no details and needs none.
          const canRead = () =>
            hasLiveReadForModel(aiAssistantSettings, currentModel)
          const details =
            saved || !canRead() ? null : await quest.getTableDetails(tableName)
          if (!stillOwnsRetry()) return
          const row =
            details?.type === QuestDB.Type.DQL ? details.data[0] : undefined
          const hasDetails = Boolean(saved || row)
          if (!hasDetails && canRead()) {
            toast.error(`Cannot fetch details for table '${tableName}'`)
            return
          }
          const { currentValue, ...rest } = saved ?? {
            tableDetails: row ? QuestDB.stringifyWithBigInts(row, 2) : "",
            monitoringDocs: "Documentation unavailable",
          }
          // The turn decides what Read lets it send. No prompt uses the id or
          // the field, which the chat does not keep.
          config = createHealthIssueFlowConfig({
            ...commonConfig,
            tableName,
            issue: { id: "", field: "", message, severity, currentValue },
            ...rest,
            // Read can be granted before the turn starts.
            canDispatch: () => hasDetails || !canRead(),
          })
          break
        }
        default: {
          const access = {
            canRead: hasLiveReadForModel(aiAssistantSettings, currentModel),
            canAccessSchema: channel?.canAccessSchema ?? hasSchemaAccess,
          }
          const canReplay = canReplayMessage(userMessage, access)
          config = {
            type: "chat",
            ...commonConfig,
            userMessage:
              userMessage.displayUserMessage ??
              (canReplay && typeof userMessage.content === "string"
                ? userMessage.content
                : withheldContextNotice(access)),
            ...(userMessage.images?.length && { images: userMessage.images }),
            ...(userMessage.agentCommand && { agentCommand: true }),
          }
        }
      }
      if (!stillOwnsRetry()) return
      // Replace the failed turn only when its replacement is added. Until
      // then it may be the only record that a restored agent had Read.
      // Hidden user notes can record decisions on earlier suggestions made
      // after the failure. Only replace the question and its response records.
      const replacedIds = new Set([userMessage.id])
      for (const message of messages.slice(userMessageIndex + 1)) {
        if (message.role !== "user") replacedIds.add(message.id)
      }
      const rejection = latestRejectionNote(messages)
      if (
        rejection &&
        messages.some(({ id, isRejected }) => isRejected && replacedIds.has(id))
      )
        replacedIds.add(rejection.id)
      const undecided = getLastTurnWithUnactionedDiff(messages)
      if (undecided && replacedIds.has(undecided.id)) void closePreviewBuffer()
      void runTurn(
        {
          ...config,
          canDispatch: () =>
            !!stillOwnsRetry() && config.canDispatch?.() !== false,
        },
        {
          replaceOnRetry: replacedIds,
          onUserMessageAccepted: () => {
            // Commands after the failure now precede the replacement request.
            setCommandNotes((current) => {
              const notes = current[conversationId]
              if (!notes) return current
              const afterMessageId = lastVisibleMessageId(historyUpToFailed)
              return {
                ...current,
                [conversationId]: notes.map((note) =>
                  note.afterMessageId !== null &&
                  replacedIds.has(note.afterMessageId)
                    ? { ...note, afterMessageId }
                    : note,
                ),
              }
            })
          },
        },
      )
    } catch (error) {
      if (!stillOwnsRetry()) return
      console.error("Could not prepare retry:", error)
      toast.error("Could not prepare the retry. The failed message was kept.")
    }
  }

  const explainButtonRef = useRef<HTMLDivElement | null>(null)

  const handleExplainQuery = useCallback(() => {
    if (isOperationBlocking()) return false
    const button = explainButtonRef.current?.querySelector<HTMLButtonElement>(
      'button[data-hook="button-explain-query"]',
    )
    if (!button?.isConnected || button.disabled) return false
    button.click()
    return true
  }, [isOperationBlocking])

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!shouldShowExplainButton) return
      if (!((e.metaKey || e.ctrlKey) && (e.key === "e" || e.key === "E"))) {
        return
      }
      if (handleExplainQuery()) e.preventDefault()
    },
    [shouldShowExplainButton, handleExplainQuery],
  )

  useEffect(() => {
    if (shouldShowExplainButton) {
      eventBus.subscribe(EventType.EXPLAIN_QUERY_EXEC, handleExplainQuery)

      document.addEventListener("keydown", handleKeyDown)
      return () => {
        document.removeEventListener("keydown", handleKeyDown)
        eventBus.unsubscribe(EventType.EXPLAIN_QUERY_EXEC, handleExplainQuery)
      }
    }
  }, [shouldShowExplainButton, handleKeyDown, handleExplainQuery])

  useEffect(() => {
    return () => {
      if (notificationTimeoutRef.current !== null) {
        window.clearTimeout(notificationTimeoutRef.current)
        notificationTimeoutRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    for (const key of composerDrafts.current.keys()) {
      if (key !== chatWindowState.composerKey) {
        composerDrafts.current.delete(key)
      }
    }
  }, [chatWindowState.composerKey])

  useEffect(() => {
    if (activeSidebar?.type !== "aiChat") {
      hasAutoFocusedRef.current = false
      return
    }
    if (hasAutoFocusedRef.current || isHistoryOpen || isLoadingMessages) return
    if (!chatInputRef.current) return
    chatInputRef.current.focus()
    hasAutoFocusedRef.current = true
  }, [activeSidebar?.type, isHistoryOpen, isLoadingMessages, conversationId])

  const handleNewChat = useCallback(async () => {
    hasAutoFocusedRef.current = false
    await openBlankChatWindow()
    chatInputRef.current?.focus()
  }, [openBlankChatWindow])

  if (activeSidebar?.type !== "aiChat" || (!conversation && !isHistoryOpen)) {
    return null
  }

  return (
    <>
      <Drawer
        mode="side"
        data-hook="ai-chat-window"
        open={activeSidebar?.type === "aiChat"}
        onOpenChange={(open) => {
          if (!open) closeChatWindow()
        }}
        onDismiss={closeChatWindow}
        trigger={<span />}
        title={
          <HeaderLeft>
            <AISparkle size={20} variant="filled" />
            <HeaderTitle data-hook="chat-window-title">
              {headerTitle}
            </HeaderTitle>
          </HeaderLeft>
        }
        afterTitle={
          <HeaderRight>
            <HeaderButton
              onClick={handleNewChat}
              title="New chat"
              aria-label="New chat"
              disabled={addButtonDisabled}
              data-hook="chat-window-new"
            >
              <PlusIcon size={16} weight="bold" />
            </HeaderButton>
            <HeaderButton
              onClick={handleHistoryToggle}
              title={isHistoryOpen ? "Back to chat" : "Chat history"}
              aria-label={isHistoryOpen ? "Back to chat" : "Chat history"}
              aria-pressed={isHistoryOpen}
              disabled={
                !hasConversations ||
                (conversationLocked && !returningToActiveChat)
              }
              data-hook="chat-window-history"
            >
              <ClockCounterClockwiseIcon size={16} weight="bold" />
            </HeaderButton>
            <HeaderButton
              onClick={closeChatWindow}
              title="Close"
              aria-label="Close AI chat"
              data-hook="chat-window-close"
            >
              <XIcon size={16} weight="bold" />
            </HeaderButton>
          </HeaderRight>
        }
      >
        <ChatWindowContent>
          {isLoadingMessages ? (
            <ChatPanel>
              <CircleNotchSpinner size={20} style={{ margin: "auto" }} />
            </ChatPanel>
          ) : isHistoryOpen ? (
            <ChatHistoryView
              conversationLocked={conversationLocked}
              currentConversationId={
                chatWindowState.previousConversationId ?? null
              }
              onDeleteTargetChange={setDeleteTarget}
              onConfirmDelete={confirmDeleteConversation}
            />
          ) : (
            <ChatPanel data-chat-panel="">
              {conversation && initialQuery && (
                <InitialQueryContainer $withCommandNotes={shouldShowMessages}>
                  <InitialQueryBox data-hook="chat-initial-query-box">
                    <InitialQueryEditor data-hook="chat-lite-editor">
                      <LiteEditor
                        value={initialQuery}
                        maxHeight={216}
                        onOpenInEditor={() =>
                          handleOpenInEditor(
                            { type: "code", value: initialQuery },
                            true,
                          )
                        }
                      />
                    </InitialQueryEditor>
                  </InitialQueryBox>
                  {shouldShowExplainButton && (
                    <ButtonContainer ref={explainButtonRef}>
                      <ExplainQueryButton
                        conversationId={conversation.id}
                        queryText={initialQuery}
                      />
                      {shouldShowFixButton && (
                        <FixQueryButton conversationId={conversation.id} />
                      )}
                    </ButtonContainer>
                  )}
                </InitialQueryContainer>
              )}
              {shouldShowMessages ? (
                <ChatMessages
                  messages={messages}
                  commandNotes={activeCommandNotes}
                  onAcceptChange={handleAcceptChange}
                  onRejectChange={handleRejectChange}
                  onRunQuery={handleRunQuery}
                  onOpenInEditor={handleOpenInEditor}
                  onApplyToEditor={handleApplyToEditor}
                  onRetry={handleRetry}
                  getRetryDisabledReason={getRetryDisabledReason}
                  retryLabel={retryLabel}
                  onCancelQuery={handleCancelQuery}
                  runningQueryKey={runningQueryKey}
                  queryNotifications={queryNotifications}
                  isOperationInProgress={isBlockingAIStatus(aiStatus)}
                  isOutdated={
                    savedRevisionOf(messages) !==
                    conversationMeta?.messagesRevision
                  }
                  editorSQL={queryInfo.queryText}
                  isStreaming={isStreaming}
                  isLoadingMessages={isLoadingMessages}
                  scrollToMessageId={scrollToMessageId}
                  onScrollToMessageComplete={handleScrollToMessageComplete}
                />
              ) : !initialQuery ? (
                <BlankChatContainer data-hook="chat-blank-state">
                  <BlankChatHeading>
                    Leverage AI directly in your database
                  </BlankChatHeading>
                  <BlankChatSubheading>
                    {currentModel === LOCAL_AGENT_MODEL && localAgentChannel
                      ? `Ask ${localAgentChannel.info.label} to analyze your data, monitor your instance or build a dashboard.`
                      : "Our AI Assistant is a specialized programming and support agent that makes you more effective and helps you solve problems as you interface with your QuestDB database. Start a conversation."}
                  </BlankChatSubheading>
                </BlankChatContainer>
              ) : null}
              <ChatInput
                key={chatWindowState.composerKey}
                composerKey={chatWindowState.composerKey}
                composerDrafts={composerDrafts.current}
                ref={chatInputRef}
                queue={chatQueue}
                setQueue={setComposerQueue}
                sendingImmediately={Boolean(
                  conversationId &&
                    queued &&
                    !queued.waitingFor &&
                    !queued.preparationFailed &&
                    canDispatchQueued(conversationId, queued),
                )}
                conversationId={chatWindowState.activeConversationId}
                contextUsage={contextUsage}
                chatTokens={chatTokens}
                onCommandNote={addCommandNote}
                disabled={!canUse}
                localAgentTransportReady={localAgentTransportReady}
                lastReplyFailed={
                  Boolean(lastReplyError) &&
                  lastReplyError !== AIOperationStatus.Aborted
                }
                canRetry={canRetry}
                questionDrafts={questionDrafts.current}
                placeholder={getPlaceholder()}
                contextSQL={queryInfo.queryText}
                contextTableId={conversation?.tableId}
                onContextClick={handleContextClick}
              />
            </ChatPanel>
          )}
        </ChatWindowContent>
      </Drawer>
    </>
  )
}

export default AIChatWindow
