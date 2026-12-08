import type { Table } from "../questdb/types"

/** Agent output follows the source of the fact, including what controls its presence. */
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
