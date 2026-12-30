export type ColumnDefinition = Readonly<{
  name: string
  type: string
  dim?: number
  elemType?: string
}>

export type Value = string | number | boolean
export type RawData = Record<string, Value>

export enum Type {
  DDL = "ddl",
  DML = "dml",
  DQL = "dql",
  ERROR = "error",
  NOTICE = "notice",
}

export type InstanceType = "development" | "production" | "testing"

export type Preferences = Partial<{
  version: number
  instance_name: string
  instance_rgb: string
  instance_description: string
  instance_type: InstanceType
}>

export type Permission = {
  grant_option: boolean
  origin: string
  permission: string
  table_name: string | null
  column_name: string | null
}

export type Timings = {
  compiler: number
  authentication: number
  count: number
  execute: number
  fetch: number
}

export type Explain = { jitCompiled: boolean }

export type DatasetType = Array<Value | null>

export type RawDqlResult = {
  columns: ColumnDefinition[]
  count: number
  dataset: DatasetType[]
  ddl: undefined
  dml: undefined
  notice: undefined
  error: undefined
  query: string
  timestamp?: number
  timings: Timings
  explain?: Explain
}

export type RawDdlResult = {
  ddl: "OK"
  dml: undefined
}

export type RawDmlResult = {
  ddl: undefined
  dml: "OK"
}

export type RawErrorResult = {
  ddl: undefined
  dml: undefined
  error: string
  position: number
  query: string
  // "variables": the error lies in the `variables` parameter, and `position`
  // is a position in the parameter rather than in the query.
  errorSource?: "variables"
}

export type RawNoticeResult = {
  ddl: undefined
  dml: undefined
  error: undefined
  notice: string
  position: undefined
  query: string
  columns?: ColumnDefinition[]
  count?: number
  dataset?: DatasetType[]
  timestamp?: number
  timings?: Timings
}

export type DdlResult = {
  query: string
  type: Type.DDL
}

export type DmlResult = {
  query: string
  type: Type.DML
}

export type RawResult =
  | RawDqlResult
  | RawDmlResult
  | RawDdlResult
  | RawErrorResult
  | RawNoticeResult

// Local execution metadata shared by the client, notebooks and agent adapters.
export type SessionFailure = {
  sessionEnded?: boolean
  requestNotSent?: boolean
}

export type ErrorResult = Omit<RawErrorResult, "ddl" | "dml"> & {
  type: Type.ERROR
  // Local failures and aborted/session-ended requests have no HTTP response.
  status?: number
  connectionError?: boolean
  authRefreshUnavailable?: boolean
} & SessionFailure

export type NoticeResult = RawNoticeResult & {
  type: Type.NOTICE
}

export type QueryRawResult =
  | (Omit<RawDqlResult, "ddl" | "dml"> & {
      type: Type.DQL
      // Local request metadata for subsequent pages of the same result.
      statementTimeoutMs?: number
    })
  | DmlResult
  | DdlResult
  | ErrorResult
  | NoticeResult

export type QueryResult<T extends Record<string, unknown>> =
  | {
      columns: ColumnDefinition[]
      count: number
      data: T[]
      timings: Timings
      type: Type.DQL
      explain?: Explain
    }
  | ErrorResult
  | DmlResult
  | DdlResult
  | NoticeResult

export type ValidateQuerySuccessResult =
  | {
      query: string
      columns: Array<{
        name: string
        type: string
        dim?: number
        elemType?: string
      }>
      timestamp: number
    }
  | {
      queryType: string
    }

export type ValidateQueryErrorResult = {
  query: string
  position: number
  error: string
  // see RawErrorResult
  errorSource?: "variables"
}

export type ValidateQueryResult =
  | ValidateQuerySuccessResult
  | ValidateQueryErrorResult

export type PartitionBy = "HOUR" | "DAY" | "WEEK" | "MONTH" | "YEAR" | "NONE"

export type TableType = "T" | "M" | "V" | "L" // Table | MaterializedView | View | LiveView

export type TableKind = "table" | "matview" | "view" | "liveview"

export const getTableKind = (table: Table): TableKind => {
  if (table.matView || table.table_type === "M") return "matview"
  if (table.table_type === "V") return "view"
  if (table.table_type === "L") return "liveview"
  return "table"
}

export const getTableKindLabel = (kind: TableKind): string => {
  switch (kind) {
    case "matview":
      return "Materialized view"
    case "view":
      return "View"
    case "liveview":
      return "Live view"
    default:
      return "Table"
  }
}

export type Table = {
  id: number
  table_name: string
  partitionBy: PartitionBy
  designatedTimestamp: string
  walEnabled: boolean
  dedup: boolean
  ttlValue?: number
  ttlUnit?: string
  matView?: boolean // Optional for backward compatibility with older servers
  table_type?: TableType // Optional for backward compatibility with older servers
  directoryName: string
  maxUncommittedRows: number
  o3MaxLag: bigint
  table_suspended: boolean
  table_row_count: bigint | null
  table_last_write_timestamp: string | null
  table_max_timestamp: string | null
  table_txn: bigint | null
  table_memory_pressure_level: number | null
  wal_pending_row_count: bigint | null
  wal_txn: bigint | null
  wal_tx_count: bigint | null
  wal_max_timestamp: string | null
  wal_dedup_row_count_since_start: bigint | null
  table_write_amp_count: bigint | null
  table_write_amp_p50: number | null
  table_write_amp_p90: number | null
  table_write_amp_p99: number | null
  table_write_amp_max: number | null
  table_merge_rate_count: bigint | null
  table_merge_rate_p50: bigint | null
  table_merge_rate_p90: bigint | null
  table_merge_rate_p99: bigint | null
  table_merge_rate_max: bigint | null
  wal_tx_size_p50: bigint | null
  wal_tx_size_p90: bigint | null
  wal_tx_size_p99: bigint | null
  wal_tx_size_max: bigint | null
}

export type StoragePolicy = {
  table_dir_name: string
  to_parquet: string
  to_remote: string
  drop_local: string
  drop_remote: string
  status: string
  last_updated: string
}

export type View = {
  view_name: string
  view_sql: string
  view_table_dir_name: string
  invalidation_reason: string
  view_status: "valid" | "invalid"
  view_status_update_time: string
}

export type Partition = {
  index: number
  partitionBy: PartitionBy
  name: string
  minTimestamp: string | null
  maxTimestamp: string | null
  numRows: string
  diskSize: string
  diskSizeHuman: string
  readOnly: boolean
  active: boolean
  attached: boolean
  detached: boolean
  attachable: boolean
}

export enum ErrorTag {
  DISK_FULL = "DISK FULL",
  TOO_MANY_OPEN_FILES = "TOO MANY OPEN FILES",
  OUT_OF_MMAP_AREAS = "OUT OF MMAP AREAS",
  OUT_OF_MEMORY = "OUT OF MEMORY",
  UNSUPPORTED_FILE_SYSTEM = "UNSUPPORTED FILE SYSTEM",
}

export type WalTable = {
  name: string
  suspended: boolean
  writerTxn: string
  writerLagTxnCount: string
  sequencerTxn: string
  errorTag?: ErrorTag
  errorMessage?: string
}

export type MaterializedView = {
  view_name: string
  refresh_type: string
  base_table_name: string
  last_refresh_start_timestamp: string | null
  last_refresh_finish_timestamp: string | null
  view_sql: string
  view_table_dir_name: string
  invalidation_reason: string | null
  view_status: "valid" | "refreshing" | "retrying" | "invalid"
  refresh_period_hi: string | null
  refresh_base_table_txn: bigint
  base_table_txn: bigint
  refresh_limit: number
  refresh_limit_unit: string | null
  timer_time_zone: string | null
  timer_start: string | null
  timer_interval: number
  timer_interval_unit: string | null
  period_length: number
  period_length_unit: string | null
  period_delay: number
  period_delay_unit: string | null
}

export type LiveView = {
  view_name: string
  base_table_name: string | null
  view_sql: string | null
  view_table_dir_name: string
  view_status:
    | "creating"
    | "active"
    | "seeding"
    | "invalid"
    | "dropping"
    | "version_unsupported"
    | "state_unreadable"
  invalidation_reason: string | null
  flush_every_interval: bigint | null
  flush_every_interval_unit: string | null
  in_memory_interval: bigint | null
  in_memory_interval_unit: string | null
  view_lower_bound_timestamp: string | null
  lag_seqtxn: bigint | null
  lag_micros: bigint | null
  writer_stall_micros: bigint | null
  in_mem_rows: bigint | null
  in_mem_bytes: bigint | null
  below_lower_bound_count: bigint | null
  o3_rejected_count: bigint | null
  last_processed_seqtxn: bigint | null
  seed_target_seqtxn: bigint | null
}

export type Column = {
  column: string
  indexed: boolean
  designated: boolean
  indexBlockCapacity: number
  symbolCached: boolean
  symbolCapacity: number
  type: string
  upsertKey: boolean
}

export type SymbolColumnDetails = {
  symbolCached: boolean
  symbolCapacity: number
  indexed: boolean
}

export type Options = {
  limit?: string
  /**
   * The assignments of a DECLARE block, such as `@a := 1, @b := @a + 1`, that
   * the query reads as a DECLARE block that opens it.
   */
  variables?: string
  explain?: boolean
  nm?: boolean
  count?: boolean
  cols?: string
  src?: string
  cancellable?: boolean
  /** Background work must not extend an idle login; never sent on the wire. */
  refreshAuth?: boolean
  /**
   * A console-issued catalog, monitoring or display read (schema, catalog
   * sources, metrics, telemetry, result pages and charts), not a statement the
   * user ran. It is still aborted when the session ends, but never makes the
   * session busy or raises the "statements may have executed" warning.
   * Never sent on the wire.
   */
  background?: boolean
  /** Sent as the Statement-Timeout header, not as a query parameter. */
  statementTimeoutMs?: number
}

// In-process lifecycle hooks are not SQL wire parameters.
export type QueryLifecycle = {
  /** Invoked immediately before the SQL fetch, after any token refresh wait. */
  onRequestStart?: () => void
  /**
   * Invoked when the query starts waiting for a token refresh: before its first
   * fetch, or before retrying a fetch that the server rejected with 401.
   */
  onRefreshWait?: (timeoutMs: number) => void
}

export type Release = {
  assets: {
    browser_download_url: string
    name: string
    size: number
  }[]
  html_url: string
  name: string
  published_at: string
}

export type NewsThumbnail = {
  id: string
  width: number
  height: number
  url: string
  filename: string
  size: number
  type: string
  thumbnails: Record<
    "small" | "large" | "full",
    {
      url: string
      width: number
      height: number
    }
  >
}

export type NewsItem = {
  id: string
  title: string
  body: string
  thumbnail?: NewsThumbnail[]
  status: "published" | "draft"
  date: string
}

export enum FileCheckStatus {
  EXISTS = "Exists",
  DOES_NOT_EXIST = "Does not exist",
  RESERVED_NAME = "Reserved name",
}

export type FileCheckResponse = {
  status: FileCheckStatus
}

export type UploadModeSettings = {
  forceHeader: boolean
  overwrite: boolean
  skipLev: boolean
  delimiter: string
  atomicity: string
  maxUncommitedRows: number
}

export type SchemaColumn = {
  name: string
  type: string
  pattern?: string
  upsertKey?: boolean
}

export type InformationSchemaColumn = {
  table_name: string
  ordinal_position: number
  column_name: string
  data_type: string
}

export type UploadOptions = {
  file: File
  name: string
  owner: string
  settings?: UploadModeSettings
  schema?: SchemaColumn[]
  partitionBy?: string
  timestamp?: string
  onProgress: (progress: number) => void
}

export type UploadResultColumn = {
  name: string
  type: string
  size: number
  errors: number
}

export type UploadResult = {
  columns: UploadResultColumn[]
  header: boolean
  location: string
  rowsImported: number
  rowsRejected: number
  status: string
}

export type Parameter = {
  property_path: string
  env_var_name: string
  value: string | null
  value_source: string
  sensitive: boolean
  dynamic: boolean
}
