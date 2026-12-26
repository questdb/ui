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

// What an API model reads of the chat. A summary stands for what it compacted.
export const projectApiHistory = (
  history: ConversationMessage[],
  access: HistoryAccess,
) =>
  projectHistory(
    history.filter((message) => !message.isCompacted),
    access,
  )

const isShownInChat = ({
  hideFromUI,
  role,
  content,
  sql,
}: ConversationMessage): boolean =>
  !hideFromUI &&
  (role === "user" ||
    (role === "assistant" && Boolean(content?.trim() || sql?.trim())))

// Tells the user, not the model, that its answer lacks a part of the chat they
// see, why, and what helps. `carried` has the IDs of the messages and summaries
// it has in full. Null when it lacks nothing, or when earlier answers of the
// same model or agent said so for these messages, with the same reason.
export const leftOutNotice = (
  history: ConversationMessage[],
  carried: ReadonlySet<string>,
  access: HistoryAccess,
  { name, agentSessionId }: { name: string; agentSessionId?: string },
): NoticeRecord | null => {
  const shown = history.flatMap((message, index) => {
    if (!isShownInChat(message)) return []
    // A compacted message is read only in the summary after it, which can
    // need more access than the message did.
    const summary =
      message.isCompacted &&
      history
        .slice(index)
        .find((later) => isCompactionSummary(later) && !later.isCompacted)
    const readAs = summary || message
    return {
      id: message.id,
      readAs,
      isCarried: carried.has(message.id) || carried.has(readAs.id),
      isWithheld: !canReplayMessage(readAs, access),
    }
  })
  const missing = shown.filter(({ isCarried }) => !isCarried)
  const told = history.flatMap(
    ({ addressedToLocalAgentSessionId: address, model, operationHistory }) =>
      address === agentSessionId &&
      (agentSessionId !== undefined || model === name)
        ? (operationHistory ?? []).flatMap(({ transcriptBlock: block }) =>
            block?.kind === "notice" ? (block.notice.leftOut ?? []) : [],
          )
        : [],
  )
  const isTold = missing.every(({ id, isWithheld }) =>
    told.some(
      (earlier) => earlier.id === id && earlier.isWithheld === isWithheld,
    ),
  )
  if (isTold) return null
  const withheld = missing.filter(({ isWithheld }) => isWithheld)
  const permission =
    !access.canRead &&
    withheld.some(({ readAs }) => readAs.readAccess !== "restricted")
      ? "Read"
      : "Schema access"
  return {
    severity: "info",
    title: `${name} can't see ${withheld.length < shown.length ? "all of " : ""}your earlier conversation`,
    description: [
      withheld.length > 0 &&
        `Its ${permission} permission is off. You can turn it on in Assistant settings.`,
      withheld.length < missing.length &&
        "It is too long to hand over in full. Repeat what matters in your next message.",
    ]
      .filter(Boolean)
      .join(" "),
    leftOut: missing.map(({ id, isWithheld }) => ({ id, isWithheld })),
  }
}
