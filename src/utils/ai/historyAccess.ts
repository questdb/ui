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

// What a model has of the chat, by the ID of the message or summary: all of it,
// or a part, if it was cut or only counted. It has nothing of the others.
export type ChatCoverage = ReadonlyMap<string, "whole" | "part">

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
// see, why, and what helps. Null when it lacks nothing, or when earlier answers
// of the same model or agent said so for these messages, with the same reason.
export const leftOutNotice = (
  history: ConversationMessage[],
  coverage: ChatCoverage,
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
    const has = [message, readAs].map(({ id }) => coverage.get(id))
    return {
      id: message.id,
      readAs,
      isWhole: has.includes("whole"),
      isWithheld: !has.includes("part") && !canReplayMessage(readAs, access),
    }
  })
  const missing = shown.filter(({ isWhole }) => !isWhole)
  const told = history.flatMap(
    ({ addressedToLocalAgentSessionId: address, model, operationHistory }) =>
      address === agentSessionId &&
      (agentSessionId !== undefined || model === name)
        ? (operationHistory ?? []).flatMap(({ transcriptBlock: block }) =>
            block?.kind === "notice" ? (block.notice.leftOut ?? []) : [],
          )
        : [],
  )
  const untold = missing.filter(
    ({ id, isWithheld }) =>
      !told.some(
        (earlier) => earlier.id === id && earlier.isWithheld === isWithheld,
      ),
  )
  if (untold.length === 0) return null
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
      untold.some(({ isWithheld }) => isWithheld) &&
        `Its ${permission} permission is off. You can turn it on in Assistant settings.`,
      untold.some(({ isWithheld }) => !isWithheld) &&
        "It is too long to hand over in full. Repeat what matters in your next message.",
    ]
      .filter(Boolean)
      .join(" "),
    leftOut: untold.map(({ id, isWithheld }) => ({ id, isWithheld })),
  }
}
