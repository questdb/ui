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

export type CurrentAgentPrompt = Pick<
  ConversationMessage,
  | "content"
  | "displayUserMessage"
  | "displayType"
  | "sql"
  | "images"
  | "agentCommand"
>

// Same rule as canReplayMessage: unstamped legacy SQL does not prove a restriction.
export const canReplayCurrentSQL = (
  sqlAccess: CanonicalSQLAccess | undefined,
  access: HistoryAccess,
): boolean =>
  (access.canRead || sqlAccess?.readAccess === "restricted") &&
  (access.canAccessSchema || sqlAccess?.schemaAccess === "restricted")

// 25k to 35k tokens: about a quarter of the 128k window that small models have,
// so that the agent's own instructions and the next turns fit too.
export const MAX_HISTORY_CHARS = 100_000
// The bridge refuses a prompt over either limit.
export const MAX_PROMPT_IMAGES = 4
export const MAX_PROMPT_CHARS = 1_000_000
const PRIOR_PROMPT_SEPARATOR_CHARS = 2
const CURRENT_SQL_OMITTED_NOTE =
  "Current canonical SQL was omitted due to prompt size. Do not assume earlier SQL is current."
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
} => {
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
        text,
        sql && !text.includes(sql) && `Attached SQL:\n${sql}`,
      ]
        .filter(Boolean)
        .join("\n"),
      withheld: false,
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
      }
    }
    return {
      text: [text, suggestion].filter(Boolean).join("\n"),
      withheld: false,
    }
  }
  return { text: null, withheld: false }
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

const normalizeCurrentPrompt = (
  prompt: string | CurrentAgentPrompt | undefined,
): CurrentAgentPrompt | null =>
  prompt === undefined
    ? null
    : typeof prompt === "string"
      ? { content: prompt }
      : prompt

const promptBody = (
  message: Pick<
    ConversationMessage,
    "content" | "displayType" | "displayUserMessage"
  >,
): string => {
  const raw =
    message.displayType && message.displayType !== "ask_request"
      ? (message.content ?? "")
      : (message.displayUserMessage ?? message.content ?? "")
  return raw.replace(CONTEXT_PREFIX, "").trim()
}

const isIgnorableTrailingMessage = (message: ConversationMessage): boolean => {
  if (message.isCompacted) return true
  if (message.role === "tool") return false
  if (message.hideFromUI) return !isCompactionSummary(message)
  if (message.role === "assistant") {
    const content =
      typeof message.content === "string"
        ? withoutInlineImages(message.content).trim()
        : ""
    return (
      !content &&
      !message.sql?.trim() &&
      !message.isRejected &&
      !message.tool_calls?.length
    )
  }
  return false
}

const isSamePrompt = (
  message: ConversationMessage,
  current: CurrentAgentPrompt,
  canonicalSQL: string | undefined,
): boolean => {
  const currentBody = promptBody(current)
  const currentImages = current.images ?? []
  if (!currentBody && currentImages.length === 0) return false
  if (
    (message.displayType ?? "ask_request") !==
    (current.displayType ?? "ask_request")
  ) {
    return false
  }
  if (Boolean(message.agentCommand) !== Boolean(current.agentCommand)) {
    return false
  }
  if (promptBody(message) !== currentBody) return false
  if (!isEqual(message.images ?? [], currentImages)) return false
  const messageSQL = message.sql?.trim() ?? ""
  const currentSQL = current.sql?.trim() ?? ""
  if (messageSQL === currentSQL) return true
  return (
    Boolean(messageSQL) &&
    !currentSQL &&
    Boolean(canonicalSQL) &&
    messageSQL === canonicalSQL
  )
}

const trailingDuplicateIds = (
  history: ConversationMessage[],
  unseenIds: ReadonlySet<string>,
  currentPrompt: CurrentAgentPrompt | null,
  canonicalSQL: string | undefined,
): Set<string> => {
  const duplicates = new Set<string>()
  if (!currentPrompt) return duplicates
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    if (isIgnorableTrailingMessage(message)) continue
    if (
      message.role !== "user" ||
      message.hideFromUI ||
      !unseenIds.has(message.id) ||
      !isSamePrompt(message, currentPrompt, canonicalSQL)
    ) {
      break
    }
    duplicates.add(message.id)
  }
  return duplicates
}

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
// fit inside `maxChars`, with up to `maxImages` of their images.
const handOverUndelivered = (
  undelivered: ConversationMessage[],
  access: HistoryAccess,
  maxChars: number,
  maxImages: number,
) => {
  // By message ID; null for a message that has to wait for a later prompt.
  const texts = new Map<string, string | null>()
  const images: AgentPromptImage[] = []
  let room = Math.max(0, maxChars)
  let usedChars = 0
  for (const message of [...undelivered].reverse()) {
    if (!canReplayMessage(message, access)) continue
    const first = images.length
    const attached = message.images?.slice(0, maxImages - first) ?? []
    const text = undeliveredText(
      message,
      attached.map((_, index) => first + index + 1),
    )
    const lineChars = 1 + "User: ".length + text.length
    const fits = lineChars <= room
    texts.set(message.id, fits ? text : null)
    if (!fits) continue
    room -= lineChars
    usedChars += lineChars
    images.push(...attached)
  }
  return { texts, images, usedChars }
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
    currentPrompt,
  }: {
    recorded?: ChatCoverage
    promptChars?: number
    maxImages?: number
    currentPrompt?: string | CurrentAgentPrompt
  } = {},
): {
  text: string | null
  images: AgentPromptImage[]
  messageIds: string[]
  partialIds: string[]
  coverage: ChatCoverage
  currentSQLOmitted: boolean
} => {
  const { received, missing } = splitHistoryFor(history, sessionId, recorded)
  const { messages: unseen, withheld } = projectHistory(
    restoreSession
      ? history.filter((message) => !message.isCompacted)
      : missing,
    access,
  )
  const rawSQL = typeof currentSQL === "string" ? currentSQL : currentSQL?.sql
  const canonical = rawSQL?.trim()
  const currentSQLAccess =
    typeof currentSQL === "object" && currentSQL !== null
      ? currentSQL
      : undefined
  const currentSQLWithheld =
    Boolean(canonical) && !canReplayCurrentSQL(currentSQLAccess, access)
  const unseenIds = new Set(unseen.map(({ id }) => id))
  const deduplicatedIds = trailingDuplicateIds(
    history,
    unseenIds,
    normalizeCurrentPrompt(currentPrompt),
    currentSQLWithheld ? undefined : canonical || undefined,
  )
  const maxPriorChars =
    promptChars > 0
      ? Math.max(
          0,
          MAX_PROMPT_CHARS - promptChars - PRIOR_PROMPT_SEPARATOR_CHARS,
        )
      : MAX_PROMPT_CHARS
  const anyPreviousSQLWithheld =
    !withheld &&
    !currentSQLWithheld &&
    (!access.canRead || !access.canAccessSchema) &&
    unseen.some(
      (message) =>
        !deduplicatedIds.has(message.id) &&
        !isCompactionSummary(message) &&
        !isUndelivered(message) &&
        visibleText(message, access).withheld,
    )
  const reservedWithheld =
    withheld ??
    (currentSQLWithheld || anyPreviousSQLWithheld
      ? withheldContextNotice(access)
      : null)
  const withheldSeparatorChars = reservedWithheld
    ? reservedWithheld.length + PRIOR_PROMPT_SEPARATOR_CHARS
    : 0
  const budgetForPrior = Math.max(0, maxPriorChars - withheldSeparatorChars)

  const intro = restoreSession
    ? "Your earlier conversation in this chat, oldest first:"
    : unseen.every(
          (message) =>
            deduplicatedIds.has(message.id) ||
            message.hideFromUI ||
            (message.addressedToLocalAgentSessionId === sessionId &&
              !receiptsOf(message).includes(unknownReceipt(sessionId))),
        )
      ? "Earlier messages in this chat that did not reach you, oldest first:"
      : "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:"
  const wrapperChars =
    "<earlier_conversation>\n".length +
    intro.length +
    "\n</earlier_conversation>".length
  const maxCount = Math.max(unseen.length, missing.length)
  const omittedLineReserve =
    maxCount > 0
      ? 1 + `${maxCount} earlier messages are not included.`.length
      : 0

  const current = currentSQLWithheld
    ? null
    : canonical
      ? `Current canonical SQL (use this version, not historical SQL above):\n${canonical}`
      : canonical === ""
        ? "There is no current canonical SQL query."
        : null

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

  let innerRoom = budgetForPrior - wrapperChars
  const includedCurrent =
    current &&
    innerRoom >= omittedLineReserve &&
    1 + current.length <= innerRoom - omittedLineReserve
      ? current
      : null
  if (includedCurrent) innerRoom -= 1 + includedCurrent.length
  const canEmitConversation =
    innerRoom >= omittedLineReserve && (!current || includedCurrent !== null)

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
    summaryText === null ? null : `Summary of older turns: ${summaryText}`
  let includedSummary: string | null = null
  let summaryOmitted = 0
  if (canEmitConversation) {
    for (const older of summaries.slice(0, -1)) cover(older, false)
    if (summary && carriedSummary !== null) {
      if (1 + carriedSummary.length <= innerRoom - omittedLineReserve) {
        includedSummary = carriedSummary
        innerRoom -= 1 + carriedSummary.length
        cover(summary, true)
      } else {
        summaryOmitted++
        cover(summary, false)
      }
    }
  }

  const undeliveredCandidates = missing.filter(
    (message) => isUndelivered(message) && !deduplicatedIds.has(message.id),
  )
  const hasAnsweredUnseen = unseen.some(
    (message) =>
      !deduplicatedIds.has(message.id) &&
      !isCompactionSummary(message) &&
      !undeliveredCandidates.some((candidate) => candidate.id === message.id),
  )
  const usableInnerRoom = canEmitConversation
    ? Math.max(0, innerRoom - omittedLineReserve)
    : 0
  const undeliveredBudget = !canEmitConversation
    ? 0
    : hasAnsweredUnseen && usableInnerRoom > MAX_HISTORY_CHARS
      ? usableInnerRoom - MAX_HISTORY_CHARS
      : usableInnerRoom
  const {
    texts,
    images,
    usedChars: undeliveredChars,
  } = handOverUndelivered(
    undeliveredCandidates,
    access,
    undeliveredBudget,
    maxImages,
  )
  innerRoom -= undeliveredChars

  const lines: string[] = []
  const wireAnsweredBudget = canEmitConversation
    ? Math.max(0, innerRoom - omittedLineReserve)
    : 0
  const historyCapBudget = Math.max(
    0,
    MAX_HISTORY_CHARS -
      (includedSummary?.length ?? 0) -
      (includedCurrent?.length ?? 0),
  )
  let answeredRoom = Math.min(historyCapBudget, wireAnsweredBudget)
  // The newest messages that fit; the older ones are only counted. The limit
  // is for what an assistant already answered.
  let isNewest = true
  let omitted = 0
  let previousSQLWithheld = false
  const coveredUnseenIds = new Set<string>()
  for (let i = unseen.length - 1; i >= 0; i--) {
    const message = unseen[i]
    if (deduplicatedIds.has(message.id)) {
      cover(message, true)
      coveredUnseenIds.add(message.id)
      continue
    }
    if (!canEmitConversation) continue
    if (isCompactionSummary(message)) {
      coveredUnseenIds.add(message.id)
      continue
    }
    const ownText = texts.get(message.id)
    if (ownText) lines.unshift(`User: ${ownText}`)
    if (ownText !== undefined) {
      if (ownText !== null) {
        cover(message, true)
        coveredUnseenIds.add(message.id)
      }
      continue
    }
    coveredUnseenIds.add(message.id)
    const visible = visibleText(message, access)
    if (visible.withheld) previousSQLWithheld = true
    const text = withoutInlineImages(visible.text ?? "").trim()
    if (!text) continue
    const note = isIncompleteReply(message) ? `\n${INCOMPLETE_REPLY_NOTE}` : ""
    const speaker = message.role === "user" ? "User: " : "Assistant: "
    const lineOverhead = 1 + speaker.length + note.length
    const availableText = answeredRoom - lineOverhead
    const fits = text.length <= availableText
    const maxCutText = availableText - 1
    // The newest message is what the user goes on from: cut rather than missing.
    if (omitted > 0 || (!fits && !(isNewest && maxCutText > 0))) {
      omitted++
      cover(message, false)
      continue
    }
    const body = fits ? text : `${text.slice(0, maxCutText)}…`
    const line = `${speaker}${body}${note}`
    lines.unshift(line)
    cover(message, fits)
    isNewest = false
    answeredRoom -= 1 + line.length
  }
  const messageIds = unseen.flatMap(({ id }) =>
    coveredUnseenIds.has(id) ? id : [],
  )
  const left = canEmitConversation
    ? omitted +
      summaryOmitted +
      Array.from(texts.values()).filter((text) => text === null).length
    : 0
  if (left > 0)
    lines.unshift(
      `${left} earlier ${left === 1 ? "message is" : "messages are"} not included.`,
    )
  if (includedSummary) lines.unshift(includedSummary)
  const standaloneBudget = Math.max(
    0,
    maxPriorChars -
      (withheld ? withheld.length + PRIOR_PROMPT_SEPARATOR_CHARS : 0),
  )
  const standaloneCurrent = !current
    ? null
    : current.length <= standaloneBudget
      ? current
      : CURRENT_SQL_OMITTED_NOTE.length <= standaloneBudget
        ? CURRENT_SQL_OMITTED_NOTE
        : null
  const currentSQLOmitted =
    Boolean(current) &&
    (lines.length === 0
      ? standaloneCurrent !== current
      : includedCurrent === null)
  const prior =
    lines.length === 0
      ? standaloneCurrent
      : [
          "<earlier_conversation>",
          intro,
          ...lines,
          ...(includedCurrent ? [includedCurrent] : []),
          "</earlier_conversation>",
        ].join("\n")
  const rawWithheld =
    withheld ??
    (currentSQLWithheld || previousSQLWithheld
      ? withheldContextNotice(access)
      : null)
  const effectiveWithheld =
    rawWithheld &&
    (prior
      ? rawWithheld.length + PRIOR_PROMPT_SEPARATOR_CHARS + prior.length <=
        maxPriorChars
      : rawWithheld.length <= maxPriorChars)
      ? rawWithheld
      : null
  const text = [effectiveWithheld, prior].filter(Boolean).join("\n\n") || null
  const partialIds = messageIds.filter((id) => coverage.get(id) === "part")
  return { text, images, messageIds, partialIds, coverage, currentSQLOmitted }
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
