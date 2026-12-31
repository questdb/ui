import type { AgentPromptImage } from "../../utils/localAgent/protocol"
import type { PartitionBy, TableKind } from "../../utils/questdb"
import type { QueryKey } from "../../scenes/Editor/Monaco/utils"
import type { Message } from "../../utils/ai/types"
import type { RanStatus } from "../../utils/ai/runStatus"
import type { TabKind } from "../../utils/ai/workspaceInfo"
import type { AutoRefresh } from "../../store/notebook"
import type { ContextUsage, TokenUsage } from "../../utils/ai/aiAssistant"
import type { OperationHistory } from "../AIStatusProvider"

export type ConversationId = string

export type SchemaDisplayData = {
  tableName: string
  kind: TableKind
  partitionBy?: PartitionBy
  walEnabled?: boolean
  designatedTimestamp?: string
}

export type HealthIssueDisplayData = {
  tableName: string
  issueMessage: string
  severity: "critical" | "warning"
}

// Requests the chat shows from their display data, not from their content.
export const USER_MESSAGE_DISPLAY_TYPES = [
  "fix_request",
  "explain_request",
  "ask_request",
  "schema_explain_request",
  "health_issue_request",
] as const

export type UserMessageDisplayType = (typeof USER_MESSAGE_DISPLAY_TYPES)[number]

export type ConversationMessage = Message & {
  id: string
  timestamp: number
  error?: string
  // Console-authored terminal command shown alongside an error (never parsed from error text).
  errorCommand?: string
  interrupted?: "replaced" | "cancelled"
  // An agent stopped before finishing; keep its text but never reuse it as a completed answer.
  incomplete?: boolean
  sql?: string
  tokenUsage?: TokenUsage
  // How full the model's context was after this answer.
  contextUsage?: ContextUsage
  // Images the user attached to this message, for an agent that reads them.
  images?: AgentPromptImage[]
  // The message is one of the agent's own commands, sent as typed.
  agentCommand?: boolean
  previousSQL?: string // SQL before this change (for diff display)
  // What the turn that produced previousSQL could have seen.
  // Missing markers on legacy messages do not prove a restriction.
  previousSQLReadAccess?: "granted" | "restricted"
  previousSQLSchemaAccess?: "granted" | "restricted"
  // The chat's current query until this suggestion took its place. It can be an
  // undecided suggestion, unlike previousSQL. Retry goes back to it.
  replacedCurrentSQL?: Pick<
    AIConversation,
    "currentSQL" | "currentSQLReadAccess" | "currentSQLSchemaAccess"
  >
  isRejected?: boolean
  contentTimestamp?: number // When text content started streaming
  isAccepted?: boolean
  hideFromUI?: boolean
  isCompacted?: boolean
  // What this turn could have seen. Schema-only turns may contain DDL.
  // Missing markers on legacy messages do not prove a restriction.
  readAccess?: "granted" | "restricted"
  schemaAccess?: "granted" | "restricted"
  operationHistory?: OperationHistory
  model?: string
  // Wall-clock time for the whole assistant turn, stored on its anchor.
  turnDurationMs?: number
  // Legacy agent type marker; it does not identify a session.
  localAgentId?: string
  // The agent session a turn was addressed to, set on its request and answer
  // when the turn starts. It does not show that the session received the turn.
  addressedToLocalAgentSessionId?: string
  // The agent sessions that have this message: a prompt they got carried it or
  // counted it among those that did not fit, or it is their answer. A second mark
  // says that they have only a part of it. Empty when a turn is addressed to an
  // agent; without a list, it is not known. Extended only by withReceipt, and
  // copied by a retry.
  receivedBy?: string[]
  displayType?: UserMessageDisplayType
  displayUserMessage?: string
  displaySchemaData?: SchemaDisplayData
  displayHealthIssueData?: HealthIssueDisplayData
}

export type ConversationCompaction = {
  sources: ConversationMessage[]
  summary: ConversationMessage
}

export type AIConversation = {
  id: ConversationId
  conversationName: string
  messages: ConversationMessage[]
  // Changes only when a transcript (including its payloads) is saved.
  messagesRevision?: string
  updatedAt: number
  tableId?: number
  bufferId?: number
  queryKey?: QueryKey
  currentSQL?: string
  // What the turn that last set currentSQL could have seen.
  // Missing markers on legacy chats do not prove a restriction.
  currentSQLReadAccess?: "granted" | "restricted"
  currentSQLSchemaAccess?: "granted" | "restricted"
  // What the turn that last set queryKey could have seen (used on Reject).
  queryKeyReadAccess?: "granted" | "restricted"
  queryKeySchemaAccess?: "granted" | "restricted"
  // Monotonic provenance: once a local agent turn in this conversation ran
  // with Read or Schema access, the bridge may still reopen that ACP session
  // even if Retry later replaces the local-agent messages with an API turn.
  localAgentHadReadAccess?: boolean
  localAgentHadSchemaAccess?: boolean
  // 1:1 notebook binding — persists via Dexie, never auto-cleared.
  notebookBufferId?: number
}

// Coalesced user-action summary since the last assistant turn — see applyUserActionToDigest for fold rules.
export type UserActionDigest = {
  added: Set<string>
  deleted: Set<string>
  edited: Set<string>
  ran: Map<string, RanStatus>
  layoutModeTo?: "list" | "grid"
  autoRefreshDefaultTo?: AutoRefresh
  tabChanges: TabChange[]
}

export type TabChange = {
  bufferId: number
  kind: TabKind
  label: string
  status: "closed" | "deleted"
}

export type ChatWindowState = {
  activeConversationId: ConversationId | null
  isHistoryOpen?: boolean
  previousConversationId?: ConversationId | null // For navigating back after toggling off the history view
  // The message box, which holds what the user has not sent. Every opened chat
  // gets its own, except a new one, which takes over the open box.
  composerKey: number
}
