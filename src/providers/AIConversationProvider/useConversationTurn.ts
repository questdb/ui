import { useAIConversationActions } from "."
import { useAIStatus } from "../AIStatusProvider"
import { toast } from "../../components/Toast"
import {
  executeAIFlow,
  localAgentDispatchError,
  type AIFlowConfig,
  type AIFlowResult,
} from "../../utils/ai/executeAIFlow"
import { trimSemicolonForDisplay } from "./utils"
import { projectConversationTurns } from "../../utils/ai/turnView"
import { resolveCurrentSQLAfterRemoval } from "../../store/aiConversations"
import { receiptsOf } from "../../utils/localAgent/priorConversation"
import type { ConversationMessage } from "./types"

const lastRound = (messages: ConversationMessage[]) => {
  const { visibleEntries, previousVisibleUserByAnchorIndex } =
    projectConversationTurns(messages)
  const lastEntry = visibleEntries[visibleEntries.length - 1]
  const lastAssistantMessage =
    lastEntry?.type === "assistantTurn" ? lastEntry.anchorMessage : undefined

  let lastUserMessage: ConversationMessage | undefined
  if (lastEntry?.type === "assistantTurn") {
    lastUserMessage = previousVisibleUserByAnchorIndex.get(
      lastEntry.anchorIndex,
    )
  } else if (lastEntry?.type === "user") {
    lastUserMessage = lastEntry.message
  }

  return {
    lastUserMessage,
    lastAssistantMessage,
  }
}

// Only the session can supply a chat prompt's revision-dependent fields.
export type TurnRequest =
  | Exclude<AIFlowConfig, { type: "chat" }>
  | Omit<
      Extract<AIFlowConfig, { type: "chat" }>,
      | "conversationHistory"
      | "isFirstMessage"
      | "currentSQL"
      | "currentSQLAccess"
    >

type TurnOptions = {
  onUserMessageAccepted?: () => void
  replaceOnRetry?: ReadonlySet<string>
}

// The composer, Retry and quick actions share one hand-off from a revocable
// UI selection to a specific session. A closed drawer is still the owner;
// a different chat, even one selected before React renders, is not.
export const useConversationTurn = () => {
  const {
    getChatDispatchState,
    addMessage,
    removeMessages,
    updateMessage,
    markReceived,
    setIsStreaming,
    persistMessages,
    saveBeforeSend,
    updateConversationName,
    updateMessagesWithCompaction,
    bindConversationToNotebook,
    captureUserActionDigest,
  } = useAIConversationActions()
  const { setStatus, isOperationBlocking, getOperationSignal, abortOperation } =
    useAIStatus()

  return async (
    config: TurnRequest,
    options: TurnOptions = {},
  ): Promise<AIFlowResult> => {
    const { conversationId: id, abortSignal } = config
    const active = getChatDispatchState(id)
    const refused = { success: false }
    if (!active || isOperationBlocking()) return refused
    const { session, draft } = active
    const turn = await session.beginTurn(abortOperation, draft)
    if (!turn) return refused
    try {
      const canDispatch = () =>
        turn.owns() &&
        getChatDispatchState(id)?.session === session &&
        session.contentRevision === turn.contentRevision &&
        !isOperationBlocking() &&
        abortSignal === getOperationSignal() &&
        config.canDispatch?.() !== false
      const { replaceOnRetry, onUserMessageAccepted } = options
      // Retry replaces a specific tail. Never delete or replay a different
      // tail just because it occupies the same positions after a refresh.
      if (replaceOnRetry && turn.contentRevision !== active.contentRevision) {
        toast.error(
          "This conversation changed in another tab. Check the latest messages before retrying.",
        )
        return refused
      }
      if (!canDispatch()) return refused

      const history = replaceOnRetry
        ? turn.messages.filter((message) => !replaceOnRetry.has(message.id))
        : turn.messages
      const retried = turn.messages.find(
        ({ id, role }) => role === "user" && replaceOnRetry?.has(id),
      )
      const meta = {
        ...turn.meta,
        ...resolveCurrentSQLAfterRemoval(turn.meta, turn.messages, history),
      }
      const retriedReceipts = retried ? receiptsOf(retried) : []
      const prepared: AIFlowConfig =
        config.type === "chat"
          ? {
              ...config,
              conversationHistory: history,
              isFirstMessage: !history.some((m) => m.role === "assistant"),
              currentSQL: trimSemicolonForDisplay(meta.currentSQL),
              currentSQLAccess: {
                readAccess: meta.currentSQLReadAccess,
                schemaAccess: meta.currentSQLSchemaAccess,
              },
            }
          : { ...config, conversationHistory: history }

      let notebookDeleted = false
      const result = await executeAIFlow(
        { ...prepared, canDispatch },
        {
          addMessage: (message) => {
            // saveBeforeSend has added the user's message.
            if (turn.owns() && message.role !== "user") addMessage(message)
          },
          onUserMessageAccepted,
          removeMessages: (ids) => {
            if (turn.owns()) removeMessages(ids)
          },
          updateMessage: (...args) => {
            if (turn.owns()) updateMessage(...args)
          },
          // Acceptance can arrive after Stop. It is addressed by chat and
          // message id, unlike the live updates above. The saved chat has the
          // retried question until this turn ends. A lost session's receipt has
          // no messages.
          markReceived: (chatId, receipt) =>
            void markReceived(chatId, {
              ...receipt,
              messageIds: [
                ...receipt.messageIds,
                ...(retried && receipt.messageIds.length > 0
                  ? [retried.id]
                  : []),
              ],
            }),
          setStatus,
          setIsStreaming: (streaming) => {
            if (abortSignal === getOperationSignal()) setIsStreaming(streaming)
          },
          persistMessages: async () => {
            if (!turn.owns()) return
            const saving = persistMessages(id)
            turn.release()
            await saving
          },
          // Until the message is saved, a Stop or a lost connection drops the
          // turn.
          saveBeforeSend: async (conversationId, message) => {
            const outcome = await saveBeforeSend(
              conversationId,
              // The new copy stands for the same question, also if it never
              // arrives.
              retriedReceipts.length > 0
                ? { ...message, receivedBy: retriedReceipts }
                : message,
              {
                replaced: replaceOnRetry,
                canSend: () =>
                  canDispatch() &&
                  !localAgentDispatchError(
                    config.settings.model,
                    config.localAgentChannel ?? null,
                  ),
              },
            )
            if (outcome === "notebookDeleted") notebookDeleted = true
            return outcome === "saved"
          },
          updateConversationName,
          getLastRoundMessages: () => Promise.resolve(lastRound(turn.messages)),
          bindConversationToNotebook,
          captureUserActionDigest,
          updateMessagesWithCompaction: (summary) => {
            if (turn.owns()) updateMessagesWithCompaction(summary)
          },
        },
      )
      return notebookDeleted ? { ...result, notebookDeleted: true } : result
    } finally {
      turn.release()
    }
  }
}
