import { withoutInlineImages } from "../ai/inlineImages"
import {
  projectHistory,
  withheldContextNotice,
  type HistoryAccess,
} from "../ai/historyAccess"
import { getTableKindLabel } from "../questdb/types"
import type {
  ConversationMessage,
  UserMessageDisplayType,
} from "../../providers/AIConversationProvider/types"

export type CanonicalSQLAccess = Pick<
  ConversationMessage,
  "readAccess" | "schemaAccess"
>

export type CanonicalSQL = string | ({ sql: string } & CanonicalSQLAccess)

// Same rule as canReplayMessage: unstamped legacy SQL does not prove a restriction.
export const canReplayCurrentSQL = (
  sqlAccess: CanonicalSQLAccess | undefined,
  access: HistoryAccess,
): boolean =>
  (access.canRead || sqlAccess?.readAccess === "restricted") &&
  (access.canAccessSchema || sqlAccess?.schemaAccess === "restricted")

const MAX_MESSAGES = 20
const MAX_MESSAGE_CHARS = 2_000
const MAX_TOTAL_CHARS = 12_000
const SUMMARY_PREFIX = "## PREVIOUS CONVERSATION SUMMARY:\n\n"
const SUMMARY_SUFFIX =
  "\n\n\n**Continue helping the user from where we left off.**"

// Ends an assistant reply that stopped before it finished (output or step
// limit, refusal, interruption, or error), for every assistant that reads it
// back: the saved text alone reads as a complete answer.
export const INCOMPLETE_REPLY_NOTE =
  "(This reply was cut off before it finished.)"

export const isIncompleteReply = (message: ConversationMessage): boolean =>
  message.role === "assistant" &&
  Boolean(message.incomplete || message.interrupted)

// Attached images are not kept in the history another assistant reads: say
// they were there, or the request can refer to nothing.
export const attachedImagesNote = ({
  images,
}: ConversationMessage): string | null =>
  images?.length
    ? `[The user attached ${images.length === 1 ? "an image" : `${images.length} images`} here. Not included.]`
    : null

const truncate = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit)}…` : text

const truncateWithin = (text: string, budget: number): string =>
  text.length > budget ? truncate(text, budget - 1) : text

const withAttachedSql = (text: string, sql: string): string => {
  if (text.slice(0, MAX_MESSAGE_CHARS).includes(sql)) return text
  const heading = `${text ? "\n" : ""}Attached SQL:\n`
  const budget = MAX_MESSAGE_CHARS - heading.length
  // Leave room for both the request and the SQL, even if either is long.
  const requestBudget = Math.max(Math.floor(budget / 2), budget - sql.length)
  const request = truncateWithin(text, requestBudget)
  return `${request}${heading}${truncateWithin(sql, budget - request.length)}`
}

// What the chat shows of a request it renders from display data. The
// request's content is the prompt its model read: DDL, tables() details,
// trend samples and instructions the user never saw, which the agent's
// permissions may withhold from it.
const shownRequestText: Record<
  UserMessageDisplayType,
  (message: ConversationMessage, canRead: boolean) => string
> = {
  ask_request: (message) => message.displayUserMessage ?? "",
  explain_request: () => "Explain this query in detail.",
  fix_request: () =>
    "Help me debug and fix the error with the attached SQL query.",
  schema_explain_request: ({ displaySchemaData: schema }) =>
    `Explain the schema of ${schema ? `${getTableKindLabel(schema.kind).toLowerCase()} ${schema.tableName}` : "a table"}: an overview, detailed column descriptions and storage details.`,
  health_issue_request: (
    { displayHealthIssueData: issue, readAccess },
    canRead,
  ) =>
    issue && canRead && readAccess !== "restricted"
      ? `Analyze the ${issue.severity} health issue of table ${issue.tableName} and provide steps for resolution: ${issue.issueMessage}`
      : "Analyze a table health issue and provide steps for resolution.",
}

const visibleText = (
  message: ConversationMessage,
  access: HistoryAccess,
): { text: string | null; withheld: boolean } => {
  if (message.hideFromUI || message.isCompacted) {
    return { text: null, withheld: false }
  }
  if (message.role === "user") {
    const text = message.displayType
      ? shownRequestText[message.displayType](message, access.canRead)
      : (message.displayUserMessage ??
        (typeof message.content === "string" ? message.content : ""))
    // Another agent's command means nothing to this one; say what it was.
    if (message.agentCommand) {
      return {
        text: `(sent the previous agent's command ${text})`,
        withheld: false,
      }
    }
    const sql = message.sql?.trim()
    return {
      text: [
        attachedImagesNote(message),
        sql ? withAttachedSql(text, sql) : text,
      ]
        .filter(Boolean)
        .join("\n"),
      withheld: false,
    }
  }
  if (message.role === "assistant") {
    const text = typeof message.content === "string" ? message.content : ""
    if (message.isRejected) {
      const rawPreviousSQL = message.previousSQL?.trim()
      const previousSQLAllowed =
        !rawPreviousSQL ||
        canReplayCurrentSQL(
          {
            readAccess: message.previousSQLReadAccess,
            schemaAccess: message.previousSQLSchemaAccess,
          },
          access,
        )
      const previousSQL = previousSQLAllowed ? rawPreviousSQL : undefined
      return {
        text: [
          "The user rejected this SQL suggestion and reverted to the previous version.",
          previousSQL && `Restored SQL at that point:\n${previousSQL}`,
          text && `Historical reply (not an accepted draft):\n${text}`,
        ]
          .filter(Boolean)
          .join("\n"),
        withheld: !previousSQLAllowed,
      }
    }
    return {
      text: [
        text,
        message.sql &&
          `${message.isAccepted ? "SQL accepted at that point" : "Suggested SQL"}:\n${message.sql}`,
      ]
        .filter(Boolean)
        .join("\n"),
      withheld: false,
    }
  }
  return { text: null, withheld: false }
}

// The messages the agent session has received, and those its next prompt hands
// over. A turn the bridge accepted is received, with the history it carried.
// The channel's record of that (`recorded`) ends with the page: after it, a
// chat turn's saved mark stands for everything before the turn. A turn that
// never arrived is handed over if a newer message replaced it, but not if it
// was stopped or refused: that one offers Retry. A session is the agent's in
// one workspace (LocalAgentChannel.sessionId); a bridge that lost it asks for
// what it received too. Legacy markers never match and cannot suppress
// history.
export const splitHistoryFor = (
  history: ConversationMessage[],
  sessionId: string,
  recorded?: ReadonlySet<string>,
  restoreSession = false,
) => {
  const received: ConversationMessage[] = []
  const lastSeenTurn = recorded
    ? -1
    : history.findLastIndex(
        (message) =>
          message.role === "assistant" &&
          message.localAgentSessionId === sessionId,
      )
  const handOver = history.filter((message, index) => {
    const answer = message.role === "user" ? history[index + 1] : message
    const accepted =
      answer?.localAgentSessionId === sessionId ||
      (answer?.localAgentDelivered === true &&
        answer.addressedToLocalAgentSessionId === sessionId)
    const isHistory =
      message.addressedToLocalAgentSessionId !== sessionId ||
      answer?.interrupted === "replaced"
    const isReceived =
      accepted ||
      recorded?.has(message.id) ||
      (isHistory && index <= lastSeenTurn)
    if (isReceived) received.push(message)
    return !message.isCompacted && (isReceived ? restoreSession : isHistory)
  })
  return { received, handOver }
}

// Apply the same permission filter as for a model, including summaries.
export const priorConversationFor = (
  history: ConversationMessage[],
  sessionId: string,
  access: HistoryAccess,
  currentSQL?: CanonicalSQL,
  restoreSession = false,
  recorded?: ReadonlySet<string>,
): string | null => {
  const { handOver } = splitHistoryFor(
    history,
    sessionId,
    recorded,
    restoreSession,
  )
  const { messages: unseen, withheld } = projectHistory(handOver, access)
  const lines: string[] = []
  // Compaction already keeps the old turns out of the live context. Carry
  // their summary separately so a busy recent tail cannot crowd it out.
  const summary = unseen.findLast(
    (message) =>
      message.role === "user" &&
      message.hideFromUI &&
      !message.isCompacted &&
      typeof message.content === "string" &&
      message.content.startsWith(SUMMARY_PREFIX) &&
      message.content.endsWith(SUMMARY_SUFFIX),
  )?.content
  const carriedSummary =
    typeof summary === "string"
      ? `Summary of older turns: ${truncate(withoutInlineImages(summary.slice(SUMMARY_PREFIX.length, -SUMMARY_SUFFIX.length)).trim(), MAX_TOTAL_CHARS / 2)}`
      : null
  const rawSQL = typeof currentSQL === "string" ? currentSQL : currentSQL?.sql
  const canonical = rawSQL?.trim()
  const currentSQLAccess =
    typeof currentSQL === "object" && currentSQL !== null
      ? currentSQL
      : undefined
  const currentSQLWithheld =
    Boolean(canonical) && !canReplayCurrentSQL(currentSQLAccess, access)
  // Never cut: the agent rewrites from this copy, and no tool returns the
  // editor's text. A long query leaves less room for older messages.
  const current = currentSQLWithheld
    ? null
    : canonical
      ? `Current canonical SQL (use this version, not historical SQL above):\n${canonical}`
      : canonical === ""
        ? "There is no current canonical SQL query."
        : null
  let total = (carriedSummary?.length ?? 0) + (current?.length ?? 0)
  // The newest messages that fit; the older ones are only counted.
  let omitted = 0
  let previousSQLWithheld = false
  for (let i = unseen.length - 1; i >= 0; i--) {
    const message = unseen[i]
    const visible = visibleText(message, access)
    if (visible.withheld) previousSQLWithheld = true
    const text = withoutInlineImages(visible.text ?? "").trim()
    if (!text) continue
    // A long cut-off reply keeps its note when it is shortened.
    const note = isIncompleteReply(message) ? `\n${INCOMPLETE_REPLY_NOTE}` : ""
    const line = `${message.role === "user" ? "User" : "Assistant"}: ${truncate(text, MAX_MESSAGE_CHARS - note.length)}${note}`
    if (
      omitted > 0 ||
      lines.length === MAX_MESSAGES ||
      total + line.length > MAX_TOTAL_CHARS
    ) {
      omitted++
      continue
    }
    lines.unshift(line)
    total += line.length
  }
  if (omitted > 0)
    lines.unshift(
      `${omitted} earlier ${omitted === 1 ? "message is" : "messages are"} not included.`,
    )
  if (carriedSummary) lines.unshift(carriedSummary)
  const prior =
    lines.length === 0
      ? current
      : [
          "<earlier_conversation>",
          // A restored session reads back its own turns, not another's.
          restoreSession
            ? "Your earlier conversation in this chat, oldest first:"
            : unseen.every(
                  (message) =>
                    message.hideFromUI ||
                    message.addressedToLocalAgentSessionId === sessionId,
                )
              ? "Earlier messages in this chat that did not reach you, oldest first:"
              : "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:",
          ...lines,
          ...(current ? [current] : []),
          "</earlier_conversation>",
        ].join("\n")
  const effectiveWithheld =
    withheld ??
    (currentSQLWithheld || previousSQLWithheld
      ? withheldContextNotice(access)
      : null)
  if (!effectiveWithheld) return prior
  return prior ? `${effectiveWithheld}\n\n${prior}` : effectiveWithheld
}

const MAX_TITLE_LENGTH = 48

// A chat title from the user's first message, cut at a word boundary.
export const titleFromMessage = (message: string): string | null => {
  const singleLine = message.replace(/\s+/g, " ").trim()
  if (!singleLine) return null
  if (singleLine.length <= MAX_TITLE_LENGTH) return singleLine
  const cut = singleLine.slice(0, MAX_TITLE_LENGTH)
  const lastSpace = cut.lastIndexOf(" ")
  return `${(lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`
}
