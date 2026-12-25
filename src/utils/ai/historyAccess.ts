import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { isCompactionSummary } from "../../providers/AIConversationProvider/utils"
import type { NoticeRecord } from "../localAgent/noticeTranscript"
import { READ_CONTEXT_WITHHELD } from "../tools/agentReadPolicy"

export const SCHEMA_CONTEXT_WITHHELD =
  "Earlier conversation context was withheld because schema access is off."

export type HistoryAccess = {
  canRead: boolean
  canAccessSchema: boolean
}

export const withheldContextNotice = (access: HistoryAccess): string =>
  access.canAccessSchema ? READ_CONTEXT_WITHHELD : SCHEMA_CONTEXT_WITHHELD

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
    messages.length === history.length ? null : withheldContextNotice(access)
  return { messages, withheld }
}

// Tells the user, not the model, which permission keeps their conversation with
// an agent from an API model. Null when nothing is kept from it, or when the
// chat has said so since this model took over.
export const withheldAgentChatNotice = (
  history: ConversationMessage[],
  access: HistoryAccess,
  model: string,
): NoticeRecord | null => {
  // A model reads a compacted message only in the summary after it, which can
  // need more access than the message did.
  const agentMessages = history.flatMap((message, index) => {
    if (message.addressedToLocalAgentSessionId === undefined) return []
    const summary =
      message.isCompacted &&
      history
        .slice(index)
        .find((later) => isCompactionSummary(later) && !later.isCompacted)
    return summary || message
  })
  const withheld = agentMessages.filter(
    (message) => !canReplayMessage(message, access),
  )
  if (withheld.length === 0) return null
  const part = withheld.length < agentMessages.length ? "all of " : ""
  const permission =
    !access.canRead &&
    withheld.some((message) => message.readAccess !== "restricted")
      ? "Read"
      : "Schema access"
  const notice: NoticeRecord = {
    severity: "info",
    title: `${model} can't see ${part}your earlier conversation with the agent`,
    description: `Its ${permission} permission is off. You can turn it on in Assistant settings.`,
  }
  // Back to the last message to an agent, or answer of another model.
  for (const answer of [...history].reverse()) {
    if (answer.addressedToLocalAgentSessionId !== undefined) break
    if (!answer.model) continue
    const seen = {
      canRead: answer.readAccess === "granted",
      canAccessSchema: answer.schemaAccess === "granted",
    }
    if (
      answer.model !== model ||
      withheld.some((message) => canReplayMessage(message, seen))
    )
      break
    const isTold = answer.operationHistory?.some(
      ({ transcriptBlock: block }) =>
        block?.kind === "notice" &&
        block.notice.title === notice.title &&
        block.notice.description === notice.description,
    )
    if (isTold) return null
  }
  return notice
}
