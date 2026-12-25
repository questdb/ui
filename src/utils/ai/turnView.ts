import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import {
  isUnchangedSuggestion,
  startsConversationTurn,
} from "../../providers/AIConversationProvider/utils"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import type {
  ContentSlice,
  OperationHistory,
  StatusEntry,
  TranscriptBlock,
} from "../../providers/AIStatusProvider"

export type AssistantTurn = {
  anchorIndex: number
  anchorMessage: ConversationMessage
  messages: ConversationMessage[]
}

export type VisibleEntry =
  | { type: "user"; message: ConversationMessage; index: number }
  | {
      type: "assistantTurn"
      anchorMessage: ConversationMessage
      anchorIndex: number
      turnMessages: ConversationMessage[]
    }

export type TurnProjection = {
  turns: AssistantTurn[]
  visibleEntries: VisibleEntry[]
  lastAssistantAnchorIndex: number
  lastVisibleUserIndex: number
  previousVisibleUserByAnchorIndex: Map<number, ConversationMessage>
}

/**
 * Single-pass projection used by both UI rendering and turn-level helpers.
 * Keeps transcript order progressive while exposing bundled UI turn entries.
 */
export function projectConversationTurns(
  messages: ConversationMessage[],
): TurnProjection {
  const turns: AssistantTurn[] = []
  const visibleEntries: VisibleEntry[] = []
  const previousVisibleUserByAnchorIndex = new Map<
    number,
    ConversationMessage
  >()
  let currentTurn: AssistantTurn | null = null
  let lastVisibleUser: ConversationMessage | null = null
  let lastVisibleUserIndex = -1

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]

    if (startsConversationTurn(message)) {
      visibleEntries.push({ type: "user", message, index: i })
      lastVisibleUser = message
      lastVisibleUserIndex = i
      currentTurn = null
      continue
    }
    if (message.role === "user") continue

    if (message.role === "assistant" && currentTurn === null) {
      currentTurn = {
        anchorIndex: i,
        anchorMessage: message,
        messages: [message],
      }
      turns.push(currentTurn)
      if (lastVisibleUser) {
        previousVisibleUserByAnchorIndex.set(i, lastVisibleUser)
      }
      if (!message.hideFromUI) {
        visibleEntries.push({
          type: "assistantTurn",
          anchorMessage: currentTurn.anchorMessage,
          anchorIndex: currentTurn.anchorIndex,
          turnMessages: currentTurn.messages,
        })
      }
      continue
    }

    if (currentTurn) {
      currentTurn.messages.push(message)
    }
  }

  return {
    turns,
    visibleEntries,
    lastAssistantAnchorIndex:
      turns.length > 0 ? turns[turns.length - 1].anchorIndex : -1,
    lastVisibleUserIndex,
    previousVisibleUserByAnchorIndex,
  }
}

// The suggestion that waits for the user's decision. Only the newest one can:
// a later suggestion replaces an undecided one, also when it goes back to the
// accepted query.
export function getLastTurnWithUnactionedDiff(
  messages: ConversationMessage[],
): ConversationMessage | null {
  const { turns } = projectConversationTurns(messages)
  const newest = turns.findLast(
    ({ anchorMessage }) => !anchorMessage.hideFromUI && anchorMessage.sql,
  )?.anchorMessage
  return newest?.previousSQL !== undefined &&
    !newest.isAccepted &&
    !newest.isRejected &&
    !isUnchangedSuggestion(newest)
    ? newest
    : null
}

export function getScrollLength(
  isStreaming: boolean,
  messages: ConversationMessage[],
): number {
  if (messages.length === 0) return 0

  const headVisibleCount = messages
    .slice(0, -1)
    .filter((message) => !message.hideFromUI).length

  const lastMessage = messages[messages.length - 1]
  if (lastMessage.hideFromUI) return headVisibleCount

  if (!isStreaming || lastMessage.role !== "assistant") {
    return headVisibleCount + 1
  }

  const contentLength =
    typeof lastMessage.content === "string" ? lastMessage.content.length : 0
  const reasoningLength = lastMessage.reasoning?.content?.length ?? 0
  const toolCallCount = lastMessage.tool_calls?.length ?? 0

  return headVisibleCount + contentLength + reasoningLength + toolCallCount
}

export type TimelineOperations = {
  type: "operations"
  operations: StatusEntry[]
  timestamp: number
  // When the group's last step ended: the start of what came after it.
  endTimestamp?: number
}

export type TimelineContent = {
  type: "content"
  content: string
  timestamp: number
}

export type TimelineItem =
  | TimelineOperations
  | TimelineContent
  | { type: "record"; block: TranscriptBlock; timestamp: number }

// Adds a streamed chunk to a response step's slices: it continues the last
// slice when it follows it in the same message.
export const extendContentSlices = (
  slices: ContentSlice[] | undefined,
  next: ContentSlice,
): ContentSlice[] => {
  const last = slices?.at(-1)
  if (!slices || !last) return [next]
  return last.messageId === next.messageId && last.end === next.start
    ? [...slices.slice(0, -1), { ...last, end: next.end }]
    : [...slices, next]
}

// The history with each response step's text read from the turn's messages
// its slices point into.
export const withResponseTexts = (
  history: OperationHistory,
  messages: ConversationMessage[],
): OperationHistory => {
  if (!history.some((entry) => entry.contentSlices)) return history
  const contentById = new Map(
    messages.map((message) => [message.id, message.content ?? ""]),
  )
  return history.map((entry) => {
    if (!entry.contentSlices) return entry
    const { contentSlices, ...step } = entry
    const content = contentSlices
      .map(({ messageId, start, end }) =>
        (contentById.get(messageId) ?? "").slice(start, end),
      )
      .join("")
    return { ...step, content }
  })
}

export function buildInterleavedTimeline(
  operationHistory: StatusEntry[],
): TimelineItem[] {
  const timeline: TimelineItem[] = []

  for (const entry of operationHistory) {
    if (entry.type === AIOperationStatus.GeneratingResponse) {
      const last = timeline[timeline.length - 1]
      if (last?.type === "operations" && last.endTimestamp === undefined) {
        last.endTimestamp = entry.timestamp
      }
      if (entry.transcriptBlock) {
        timeline.push({
          type: "record",
          block: entry.transcriptBlock,
          timestamp: entry.timestamp,
        })
      } else if (entry.content?.trim()) {
        timeline.push({
          type: "content",
          content: entry.content,
          timestamp: entry.timestamp,
        })
      }
      continue
    }

    const last = timeline[timeline.length - 1]
    if (last?.type === "operations") {
      // A response without text does not end the group: its steps go on, and
      // so does its time.
      last.operations.push(entry)
      last.endTimestamp = undefined
    } else {
      timeline.push({
        type: "operations",
        operations: [entry],
        timestamp: entry.timestamp,
      })
    }
  }

  return timeline
}
