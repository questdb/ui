import type { Table } from "../questdb/types"
import type { RunDenialCode } from "./permissions"

/**
 * Agent output follows the source of the fact, including what controls its presence.
 * Keep the outcome of an allowed operation and withhold its Read-gated details.
 * A permission denial means the operation itself was refused.
 */
export const READ_DETAILS_WITHHELD =
  "Read permission is required to see query results and result-dependent details."

export const READ_CONTEXT_WITHHELD =
  "Earlier conversation context was withheld because Read permission is off."

export const readResult = <T>(
  canRead: boolean,
  read: () => T,
): T | undefined => (canRead ? read() : undefined)

export const readNotice = (canRead: boolean) =>
  canRead ? {} : { read_withheld: READ_DETAILS_WITHHELD }

export const readDenied = () => ({
  content: `PERMISSION_DENIED: ${READ_DETAILS_WITHHELD}`,
  is_error: true as const,
})

export const diagnosticForAgent = (canRead: boolean, message: string) =>
  canRead ? message : READ_DETAILS_WITHHELD

export const toolExecutionErrorForAgent = (canRead: boolean, detail: string) =>
  canRead
    ? `Tool execution error: ${detail}`
    : `Tool execution failed. ${READ_DETAILS_WITHHELD}`

export const VALIDATION_REQUEST_FAILED =
  "QuestDB validation request failed. Check the connection and retry."

// With Read off, use the runner's decision code and omit its diagnostic.
export const runDenialForAgent = (
  canRead: boolean,
  detail: string,
  code?: RunDenialCode,
): string => {
  if (canRead) return detail
  if (code === "permission")
    return "PERMISSION_DENIED: This cell contains a write statement and requires the 'write' permission. Ask the user to grant it in the QuestDB console."
  if (code === "classify_failed") return VALIDATION_REQUEST_FAILED
  return READ_DETAILS_WITHHELD
}

export const autoRunSkipNoteForAgent = (canRead: boolean, note: string) =>
  canRead
    ? note
    : "AUTO_RUN_SKIPPED: Write statements are never run automatically. Confirm with the user, then call run_cell explicitly."

export type SettingChange<T> =
  | { kind: "keep" }
  | { kind: "set"; value: T }
  | { kind: "clear" }

export const settingChange = <T>(
  value: T | null | undefined,
  clear = false,
): SettingChange<T> =>
  clear
    ? { kind: "clear" }
    : value == null
      ? { kind: "keep" }
      : { kind: "set", value }

/** Schema access admits catalog configuration. Statistics require Read. */
export const tableDetailsForAgent = (table: Table, canRead: boolean) => {
  if (canRead) return table
  const {
    id,
    table_name,
    partitionBy,
    designatedTimestamp,
    walEnabled,
    dedup,
    ttlValue,
    ttlUnit,
    matView,
    table_type,
    maxUncommittedRows,
    o3MaxLag,
  } = table
  return {
    id,
    table_name,
    partitionBy,
    designatedTimestamp,
    walEnabled,
    dedup,
    ttlValue,
    ttlUnit,
    matView,
    table_type,
    maxUncommittedRows,
    o3MaxLag,
    ...readNotice(false),
  }
}
