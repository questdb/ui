import { normalizeQueryText } from "../../scenes/Editor/Monaco/utils"
import type { ConversationMessage } from "./types"

export const startsConversationTurn = (message: ConversationMessage) =>
  message.role === "user" && !message.hideFromUI

// Whether a suggestion repeats the query the user already accepted. Their
// texts can differ in a trailing semicolon.
export const isUnchangedSuggestion = ({
  sql = "",
  previousSQL,
}: Pick<ConversationMessage, "sql" | "previousSQL">): boolean =>
  previousSQL !== undefined &&
  normalizeQueryText(sql) === normalizeQueryText(previousSQL)

export const REJECTION_NOTE =
  "User rejected your latest change. Please use the previous version as the base for future modifications."

// The note about the newest rejected reply. It goes when Retry removes that
// reply: a model would read it as being about an earlier change.
export const latestRejectionNote = (messages: ConversationMessage[]) =>
  messages.findLast(
    ({ hideFromUI, content }) => hideFromUI && content === REJECTION_NOTE,
  )

// The user has used a reply whose query they accepted: Retry would remove it.
export const canRetryReply = ({ error, isAccepted }: ConversationMessage) =>
  Boolean(error) && !isAccepted

// Saved summaries, including those from older builds, have this envelope.
const SUMMARY_PREFIX = "## PREVIOUS CONVERSATION SUMMARY:\n\n"
const SUMMARY_SUFFIX =
  "\n\n\n**Continue helping the user from where we left off.**"

export const buildContinuationPrompt = (summary: string) =>
  SUMMARY_PREFIX + summary + SUMMARY_SUFFIX

export const isCompactionSummary = (message: ConversationMessage) =>
  message.role === "user" &&
  message.hideFromUI === true &&
  message.content?.startsWith(SUMMARY_PREFIX) === true &&
  message.content.endsWith(SUMMARY_SUFFIX)

export const withoutCompaction = (messages: ConversationMessage[]) =>
  messages.flatMap((message) => {
    if (isCompactionSummary(message)) return []
    if (!message.isCompacted) return message
    const { isCompacted: _, ...original } = message
    return original
  })

/**
 * Trims trailing semicolon from SQL for display purposes.
 * Also ensures the result ends with a newline for Monaco diff editor compatibility.
 */
export const trimSemicolonForDisplay = (
  sql: string | undefined | null,
): string => {
  if (!sql || typeof sql !== "string") return "\n"
  let trimmed = sql.trim()
  if (trimmed.endsWith(";")) {
    trimmed = trimmed.slice(0, -1).trim()
  }
  return trimmed + "\n"
}
