import type { Timings } from "../../../../utils/questdb/types"
import type { SingleQueryResult } from "../../../../store/notebook"
import type { CellFetchState } from "../cellRefresh/cellRefreshEngine"
import type { StatementFrame } from "../statementIdentity"

export type SlotRefreshChannel = Pick<
  CellFetchState,
  | "slotFetching"
  | "manualGridRefresh"
  | "slotRefreshTiming"
  | "slotErrors"
  | "slotVerifiedAt"
  | "slotVerifiedTimings"
>

// One tab's view model. Tabs follow the editor's statement list, not the
// compact result array: a statement with no result yet renders the neutral
// "Not run" state, and refresh state attaches by content, never by index.
export type StatementSlotView = {
  key: string
  sql: string
  result: SingleQueryResult | null
  refreshing: "manual" | "background" | null
  refreshStartedAt?: number
  refreshTimeoutMs?: number
  refreshError?: string
  // The status line's time: when the slot's rows were fetched, or the later
  // poll that verified them unchanged.
  fetchedAt?: number
  // Matches fetchedAt, rather than the older result frame when rows are equal.
  timings: Timings | undefined
}

// A manual round always shows progress. A background poll keeps a slot's
// settled status (rows, or the last refresh error) steady; a slot with
// nothing settled to show waits for the poll instead of reading "Not run".
export const showsRefreshProgress = (slot: StatementSlotView): boolean =>
  slot.refreshing === "manual" ||
  (slot.refreshing === "background" &&
    slot.result === null &&
    slot.refreshError === undefined)

const resultFetchedAt = (result: SingleQueryResult | null) =>
  result !== null && "fetchedAt" in result ? result.fetchedAt : undefined

const latest = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b)

export const buildStatementSlotViews = (
  frame: StatementFrame,
  fetchState: SlotRefreshChannel | undefined,
): StatementSlotView[] => {
  const pending = frame.slots.some(
    ({ result }) => result?.type === "running" || result?.type === "queued",
  )
  return frame.slots.map((slot) => {
    // A retry owns its Stop action and cancellation status. The engine keeps
    // the previous round's errors until the last sibling finishes.
    const retrying =
      (slot.result?.type === "queued" && slot.result.waitingForSlot) ||
      (pending &&
        slot.result?.type === "cancelled" &&
        slot.result.reason === "user")
    const refreshError = retrying
      ? undefined
      : fetchState?.slotErrors.get(slot.key)
    const rowsFetchedAt = resultFetchedAt(slot.result)
    const verifiedAt = fetchState?.slotVerifiedAt.get(slot.key)
    const fetchedAt = latest(rowsFetchedAt, verifiedAt)
    const timings =
      verifiedAt !== undefined &&
      (rowsFetchedAt === undefined || verifiedAt >= rowsFetchedAt) &&
      fetchState?.slotVerifiedTimings.has(slot.key)
        ? fetchState.slotVerifiedTimings.get(slot.key)
        : slot.result?.type === "dql"
          ? slot.result.timings
          : undefined
    const isFetching = fetchState?.slotFetching.has(slot.key) === true
    const refreshTiming = isFetching
      ? fetchState.slotRefreshTiming.get(slot.key)
      : undefined
    return {
      key: slot.key,
      sql: slot.sql,
      result: slot.result,
      timings,
      refreshing: isFetching
        ? fetchState.manualGridRefresh
          ? "manual"
          : "background"
        : null,
      ...(refreshTiming !== undefined
        ? {
            refreshStartedAt: refreshTiming.startedAt,
            ...(refreshTiming.statementTimeoutMs !== undefined
              ? { refreshTimeoutMs: refreshTiming.statementTimeoutMs }
              : {}),
          }
        : {}),
      ...(refreshError !== undefined ? { refreshError } : {}),
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
    }
  })
}
