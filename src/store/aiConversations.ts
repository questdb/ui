import { db, ConversationMeta } from "./db"
import { compressMessages, decompressMessages } from "./compression"
import type {
  AIConversation,
  ConversationMessage,
  ConversationId,
} from "../providers/AIConversationProvider/types"

export const aiConversationStore = {
  getAllMetas: () => db.ai_conversations.toArray(),

  hasNotebookConversation: async (bufferId: number) =>
    (await db.ai_conversations
      .where("notebookBufferId")
      .equals(bufferId)
      // An empty chat (opened, nothing sent) gives nothing to point at.
      .filter((meta) => meta.hasMessages)
      .count()) > 0,

  getMeta: (conversationId: ConversationId) =>
    db.ai_conversations.get(conversationId),

  async getMessages(
    conversationId: ConversationId,
  ): Promise<ConversationMessage[]> {
    const record = await db.ai_conversation_messages.get(conversationId)
    return record ? decompressMessages(record.data) : []
  },

  saveMeta: (meta: ConversationMeta) => db.ai_conversations.put(meta),

  async saveMessages(
    conversationId: ConversationId,
    messages: ConversationMessage[],
    extraMetaUpdates?: Partial<ConversationMeta>,
  ) {
    const hasMessages = messages.length > 0
    await db.transaction(
      "rw",
      db.ai_conversations,
      db.ai_conversation_messages,
      async () => {
        await db.ai_conversation_messages.put({
          conversationId,
          data: compressMessages(messages),
        })
        await db.ai_conversations.update(conversationId, {
          hasMessages,
          ...extraMetaUpdates,
        })
      },
    )
  },

  saveFirstNotebookMessage(
    conversationId: ConversationId,
    message: ConversationMessage,
  ): Promise<boolean> {
    // Share both tables with template close: if close won, do not save a
    // message attached to a deleted notebook. If Send won, close archives it.
    return db.transaction(
      "rw",
      db.buffers,
      db.ai_conversations,
      db.ai_conversation_messages,
      async () => {
        const meta = await db.ai_conversations.get(conversationId)
        if (
          meta?.notebookBufferId === undefined ||
          !(await db.buffers.get(meta.notebookBufferId))
        ) {
          throw new Error("The notebook or conversation no longer exists.")
        }
        if (meta.hasMessages) return false
        await aiConversationStore.saveMessages(conversationId, [message], {
          updatedAt: message.timestamp,
        })
        return true
      },
    )
  },

  async saveConversation(conversation: AIConversation) {
    const { messages, ...rest } = conversation
    const meta: ConversationMeta = { ...rest, hasMessages: messages.length > 0 }
    await db.transaction(
      "rw",
      db.ai_conversations,
      db.ai_conversation_messages,
      async () => {
        await db.ai_conversations.put(meta)
        await db.ai_conversation_messages.put({
          conversationId: conversation.id,
          data: compressMessages(messages),
        })
      },
    )
  },

  deleteConversation: (
    conversationId: ConversationId,
    { onlyIfEmpty = false } = {},
  ) =>
    db.transaction(
      "rw",
      db.ai_conversations,
      db.ai_conversation_messages,
      async () => {
        if (
          onlyIfEmpty &&
          (await db.ai_conversations.get(conversationId))?.hasMessages
        )
          return
        await db.ai_conversations.delete(conversationId)
        await db.ai_conversation_messages.delete(conversationId)
      },
    ),

  updateMeta: (
    conversationId: ConversationId,
    updates: Partial<ConversationMeta>,
  ) => db.ai_conversations.update(conversationId, updates),
}
