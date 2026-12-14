import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { READ_CONTEXT_WITHHELD } from "../tools/agentReadPolicy"

export type HistoryAccess = {
  canRead: boolean
  canAccessSchema: boolean
}

// A legacy message can contain DDL even when it was created without Read.
// Only an explicit restriction proves the corresponding context was absent.
export const canReplayMessage = (
  message: ConversationMessage,
  access: HistoryAccess,
): boolean =>
  (access.canRead || message.readAccess === "restricted") &&
  (access.canAccessSchema || message.schemaAccess === "restricted")

// Filter before serializing a transcript or generating a summary, not just
// before sending the final request.
export const projectHistory = (
  history: ConversationMessage[],
  access: HistoryAccess,
) => {
  const messages = history.filter((message) =>
    canReplayMessage(message, access),
  )
  const withheld =
    messages.length === history.length
      ? null
      : access.canAccessSchema
        ? READ_CONTEXT_WITHHELD
        : "Earlier conversation context was withheld because schema access is off."
  return { messages, withheld }
}
