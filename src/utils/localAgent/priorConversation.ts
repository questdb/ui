import isEqual from "lodash.isequal"
import { withoutInlineImages } from "../ai/inlineImages"
import {
  canReplayMessage,
  projectHistory,
  withheldContextNotice,
  type ChatCoverage,
  type HistoryAccess,
} from "../ai/historyAccess"
import { isCompactionSummary } from "../../providers/AIConversationProvider/utils"
import { getTableKindLabel } from "../questdb/types"
import type {
  ConversationMessage,
  UserMessageDisplayType,
} from "../../providers/AIConversationProvider/types"
import type { AgentPromptImage } from "./protocol"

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
// The bridge refuses a prompt over either limit.
export const MAX_PROMPT_IMAGES = 4
const MAX_PROMPT_CHARS = 1_000_000
const SUMMARY_PREFIX = "## PREVIOUS CONVERSATION SUMMARY:\n\n"
const SUMMARY_SUFFIX =
  "\n\n\n**Continue helping the user from where we left off.**"

// Ends an assistant reply that stopped before it finished (output or step
// limit, refusal, interruption, or error), for every assistant that reads it
// back: the saved text alone reads as a complete answer.
export const INCOMPLETE_REPLY_NOTE =
  "(This reply was cut off before it finished.)"

// What a reply suggested and what became of it, for every assistant that reads
// it back.
export const suggestionText = ({
  sql,
  isAccepted,
  isRejected,
}: ConversationMessage): string | null => {
  const query = sql?.trim()
  if (!query) return null
  const outcome = isRejected
    ? " (the user rejected it)"
    : isAccepted
      ? " (the user accepted it)"
      : ""
  return `Suggested SQL${outcome}:\n${query}`
}

export const isIncompleteReply = (message: ConversationMessage): boolean =>
  message.role === "assistant" &&
  Boolean(message.incomplete || message.interrupted)

// Attached images are not kept in the history another assistant reads: say
// they were there, or the request can refer to nothing. A prompt that carries
// some of them after all names their numbers.
export const attachedImagesNote = (
  { images }: ConversationMessage,
  included: number[] = [],
): string | null => {
  if (!images?.length) return null
  const attached = images.length === 1 ? "an image" : `${images.length} images`
  if (!included.length)
    return `[The user attached ${attached} here. Not included.]`
  const left = images.length - included.length
  return `[The user attached ${attached} here: image ${included.join(", ")} of this prompt.${left ? ` ${left} not included.` : ""}]`
}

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
): {
  text: string | null
  withheld: boolean
  // The parts of the text that the chat shows, uncut.
  shown: (string | null | undefined)[]
} => {
  if (message.hideFromUI || message.isCompacted) {
    return { text: null, withheld: false, shown: [] }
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
        shown: [text],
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
      shown: [text, sql],
    }
  }
  if (message.role === "assistant") {
    const text = typeof message.content === "string" ? message.content : ""
    const suggestion = suggestionText(message)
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
          suggestion,
          previousSQL && `Restored SQL at that point:\n${previousSQL}`,
          text && `Historical reply (not an accepted draft):\n${text}`,
        ]
          .filter(Boolean)
          .join("\n"),
        withheld: !previousSQLAllowed,
        shown: [text, message.sql],
      }
    }
    return {
      text: [text, suggestion].filter(Boolean).join("\n"),
      withheld: false,
      shown: [text, message.sql],
    }
  }
  return { text: null, withheld: false, shown: [] }
}

// What a prompt gave an agent session. After a session was lost, the prompt that
// restores the chat is all that the new one has. Both go by the same name, that
// of the agent in one workspace (LocalAgentChannel.sessionId).
export type AgentReceipt = {
  sessionId: string
  messageIds: readonly string[]
  // Those of them that the prompt only counted or cut.
  partialIds?: readonly string[]
  replacesLostSession: boolean
}

// Keeps apart a message that a lost session had from one no agent ever got.
const lostSession = (sessionId: string) => `${sessionId}:lost`

export const lostSessionHad = (
  { receivedBy }: ConversationMessage,
  sessionId: string,
): boolean => receivedBy?.includes(lostSession(sessionId)) === true

// Goes beside the session's own mark if the session has only a part.
const partialReceipt = (sessionId: string) => `${sessionId}:part`

// Keeps apart a message that its agent may have from one it never got.
const unknownReceipt = (sessionId: string) => `${sessionId}:unknown`

// A message to an agent starts with an empty list. Without a list, nothing
// says whether that agent got it, also once another one did.
export const receiptsOf = ({
  addressedToLocalAgentSessionId: address,
  receivedBy,
}: ConversationMessage): string[] =>
  receivedBy ?? (address === undefined ? [] : [unknownReceipt(address)])

export const withReceipt = (
  messages: ConversationMessage[],
  { sessionId, messageIds, partialIds = [], replacesLostSession }: AgentReceipt,
): ConversationMessage[] => {
  const carried = new Set(messageIds)
  const marked = messages.map((message) => {
    const before = receiptsOf(message)
    const receivedBy = new Set(
      replacesLostSession
        ? before.map((id) => (id === sessionId ? lostSession(id) : id))
        : before,
    )
    if (replacesLostSession || carried.has(message.id))
      receivedBy.delete(partialReceipt(sessionId))
    if (carried.has(message.id)) receivedBy.add(sessionId)
    if (partialIds.includes(message.id))
      receivedBy.add(partialReceipt(sessionId))
    return isEqual(before, [...receivedBy])
      ? message
      : { ...message, receivedBy: [...receivedBy] }
  })
  return marked.every((message, i) => message === messages[i])
    ? messages
    : marked
}

// The messages the agent session has, and those it is missing. `recorded` are
// the ones this page saw it receive (LocalAgentChannel.receivedMessages).
export const splitHistoryFor = (
  history: ConversationMessage[],
  sessionId: string,
  recorded?: ChatCoverage,
) => {
  const received: ConversationMessage[] = []
  const missing: ConversationMessage[] = []
  for (const message of history) {
    if (message.receivedBy?.includes(sessionId) || recorded?.has(message.id))
      received.push(message)
    else if (!message.isCompacted) missing.push(message)
  }
  return { received, missing }
}

// Whether the agent ever had a part of the chat. A session that replaces a
// lost one asks for the history only if the prompt says that there is one.
export const hasSeenChat = (
  history: ConversationMessage[],
  sessionId: string,
  recorded?: ChatCoverage,
): boolean =>
  splitHistoryFor(history, sessionId, recorded).received.length > 0 ||
  history.some((message) => lostSessionHad(message, sessionId))

// A message to an agent that never got it, also if another agent did since.
const isUndelivered = (message: ConversationMessage): boolean => {
  const { role, addressedToLocalAgentSessionId: address } = message
  if (role !== "user" || address === undefined) return false
  const receipts = receiptsOf(message)
  return ![address, lostSession(address), unknownReceipt(address)].some((id) =>
    receipts.includes(id),
  )
}

// What the console told the agent in front of a prompt. The next prompt tells
// it anew. No value inside can hold a tag (sanitizeForPromptContext).
const CONTEXT_PREFIX =
  /^(?:<(workspace|notebook_context|user_events)\b[^>]*>[\s\S]*?<\/\1>\s+)+/

// The user's own words, unlike the history of another assistant: whole. A
// quick action's words are its prompt.
const undeliveredText = (
  message: ConversationMessage,
  images: number[],
): string => {
  const { agentCommand, content, displayType, displayUserMessage } = message
  const text =
    displayType && displayType !== "ask_request"
      ? content?.replace(CONTEXT_PREFIX, "")
      : (displayUserMessage ?? content)
  return [
    attachedImagesNote(message, images),
    agentCommand ? `(sent the command ${text}, which did not run)` : text,
    // A quick action's prompt already holds its query.
    displayUserMessage !== undefined &&
      message.sql?.trim() &&
      `Attached SQL:\n${message.sql.trim()}`,
  ]
    .filter(Boolean)
    .join("\n")
}

// What the next prompt carries of the undelivered messages: the newest that
// fit beside its own `promptChars`, with up to `maxImages` of their images.
const handOverUndelivered = (
  undelivered: ConversationMessage[],
  access: HistoryAccess,
  promptChars: number,
  maxImages: number,
) => {
  // By message ID; null for a message that has to wait for a later prompt.
  const texts = new Map<string, string | null>()
  const images: AgentPromptImage[] = []
  // Leaves room for the older history and the headings around it.
  let room = MAX_PROMPT_CHARS - 2 * MAX_TOTAL_CHARS - promptChars
  for (const message of [...undelivered].reverse()) {
    if (!canReplayMessage(message, access)) continue
    const first = images.length
    const attached = message.images?.slice(0, maxImages - first) ?? []
    const text = undeliveredText(
      message,
      attached.map((_, index) => first + index + 1),
    )
    const fits = text.length <= room
    texts.set(message.id, fits ? text : null)
    if (!fits) continue
    room -= text.length
    images.push(...attached)
  }
  return { texts, images }
}

// The history a prompt takes along, and the IDs of the messages it covers.
// Not covered, so that a later prompt can carry it, is what the permissions
// withhold and an undelivered message that has to wait for room. Older messages
// that are only counted are covered: the agent knows that they are missing.
// Applies the same permission filter as for a model, including summaries.
// `coverage` is what the session has of the chat with this prompt.
export const priorConversationFor = (
  history: ConversationMessage[],
  sessionId: string,
  access: HistoryAccess,
  currentSQL?: CanonicalSQL,
  restoreSession = false,
  {
    recorded,
    promptChars = 0,
    maxImages = 0,
  }: {
    recorded?: ChatCoverage
    promptChars?: number
    maxImages?: number
  } = {},
): {
  text: string | null
  images: AgentPromptImage[]
  messageIds: string[]
  partialIds: string[]
  coverage: ChatCoverage
} => {
  const { received, missing } = splitHistoryFor(history, sessionId, recorded)
  const { texts, images } = handOverUndelivered(
    missing.filter(isUndelivered),
    access,
    promptChars,
    maxImages,
  )
  const { messages: unseen, withheld } = projectHistory(
    restoreSession
      ? history.filter((message) => !message.isCompacted)
      : missing,
    access,
  )
  const messageIds = unseen.flatMap(({ id }) =>
    texts.get(id) === null ? [] : id,
  )
  const coverage = new Map<string, "whole" | "part">()
  if (!restoreSession) {
    for (const { id, receivedBy } of received) {
      const isPart = receivedBy?.includes(partialReceipt(sessionId))
      coverage.set(id, recorded?.get(id) ?? (isPart ? "part" : "whole"))
    }
    // Nothing shows that the session lacks what it may have.
    for (const message of missing) {
      if (receiptsOf(message).includes(unknownReceipt(sessionId)))
        coverage.set(message.id, "whole")
    }
  }
  const cover = ({ id }: ConversationMessage, isWhole: boolean) => {
    if (isWhole) coverage.set(id, "whole")
    else if (!coverage.has(id)) coverage.set(id, "part")
  }
  const lines: string[] = []
  // Compaction already keeps the old turns out of the live context. Carry
  // their summary separately so a busy recent tail cannot crowd it out.
  const summaries = unseen.filter(isCompactionSummary)
  const summary = summaries.at(-1)
  const summaryText =
    typeof summary?.content === "string"
      ? withoutInlineImages(
          summary.content.slice(SUMMARY_PREFIX.length, -SUMMARY_SUFFIX.length),
        ).trim()
      : null
  const carriedSummary =
    summaryText === null
      ? null
      : `Summary of older turns: ${truncate(summaryText, MAX_TOTAL_CHARS / 2)}`
  for (const older of summaries.slice(0, -1)) cover(older, false)
  if (summary && summaryText !== null)
    cover(summary, summaryText.length <= MAX_TOTAL_CHARS / 2)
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
  // The newest messages that fit; the older ones are only counted. The limits
  // are for what an assistant already answered.
  let answered = 0
  let omitted = 0
  let previousSQLWithheld = false
  for (let i = unseen.length - 1; i >= 0; i--) {
    const message = unseen[i]
    const ownText = texts.get(message.id)
    if (ownText) lines.unshift(`User: ${ownText}`)
    if (ownText !== undefined) {
      if (ownText !== null) cover(message, true)
      continue
    }
    const visible = visibleText(message, access)
    if (visible.withheld) previousSQLWithheld = true
    const text = withoutInlineImages(visible.text ?? "").trim()
    if (!text) continue
    // A long cut-off reply keeps its note when it is shortened.
    const note = isIncompleteReply(message) ? `\n${INCOMPLETE_REPLY_NOTE}` : ""
    const line = `${message.role === "user" ? "User" : "Assistant"}: ${truncate(text, MAX_MESSAGE_CHARS - note.length)}${note}`
    if (
      omitted > 0 ||
      answered === MAX_MESSAGES ||
      total + line.length > MAX_TOTAL_CHARS
    ) {
      omitted++
      cover(message, false)
      continue
    }
    lines.unshift(line)
    cover(
      message,
      visible.shown.every((part) =>
        line.includes(withoutInlineImages(part ?? "").trim()),
      ),
    )
    answered++
    total += line.length
  }
  const left =
    omitted + Array.from(texts.values()).filter((text) => text === null).length
  if (left > 0)
    lines.unshift(
      `${left} earlier ${left === 1 ? "message is" : "messages are"} not included.`,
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
                    (message.addressedToLocalAgentSessionId === sessionId &&
                      !receiptsOf(message).includes(unknownReceipt(sessionId))),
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
  const text = [effectiveWithheld, prior].filter(Boolean).join("\n\n") || null
  const partialIds = messageIds.filter((id) => coverage.get(id) === "part")
  return { text, images, messageIds, partialIds, coverage }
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
