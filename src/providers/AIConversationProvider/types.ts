import type { PartitionBy, TableKind } from "../../utils/questdb"
import type { QueryKey } from "../../scenes/Editor/Monaco/utils"
import type { Message } from "../../utils/ai/types"
import type { RanStatus } from "../../utils/ai/runStatus"
import type { TabKind } from "../../utils/ai/workspaceInfo"
import type { AutoRefresh } from "../../store/notebook"
import type { TokenUsage } from "../../utils/ai/aiAssistant"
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

export type UserMessageDisplayType =
  | "fix_request"
  | "explain_request"
  | "ask_request"
  | "schema_explain_request"
  | "health_issue_request"

export type ConversationMessage = Message & {
  id: string
  timestamp: number
  error?: string
  sql?: string
  tokenUsage?: TokenUsage
  previousSQL?: string // SQL before this change (for diff display)
  isRejected?: boolean
  contentTimestamp?: number // When text content started streaming
  isAccepted?: boolean
  hideFromUI?: boolean
  isCompacted?: boolean
  // Legacy messages without this marker are unsafe to replay without Read.
  readAccess?: "granted" | "restricted"
  operationHistory?: OperationHistory
  model?: string
  displayType?: UserMessageDisplayType
  displayUserMessage?: string
  displaySchemaData?: SchemaDisplayData
  displayHealthIssueData?: HealthIssueDisplayData
}

export type AIConversation = {
  id: ConversationId
  conversationName: string
  messages: ConversationMessage[]
  updatedAt: number
  tableId?: number
  bufferId?: number
  queryKey?: QueryKey
  currentSQL?: string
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
}
