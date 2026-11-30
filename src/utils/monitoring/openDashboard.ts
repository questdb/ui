import {
  bufferStore,
  MAX_BUFFER_NAME_LENGTH,
  type Buffer,
} from "../../store/buffers"
import type { EditorContext } from "../../providers/EditorProvider"
import {
  isMonitoringDashboard,
  monitoringTargetKey,
  monitoringTemplateId,
} from "./identity"
import type { MonitoringTarget, MonitoringRefreshSchedule } from "./types"
import { authSessionState } from "../../modules/OAuth2/authSessionState"
import { SessionEndedError } from "../../modules/OAuth2/session"
import type { NotebookCell } from "../../store/notebook"
import {
  cellsToRunAfterApply,
  type CellRunOutcome,
} from "../notebooks/runCellsAfterApply"
import { runCellsRetryingOpened } from "../notebooks/runCellsRetryingOpened"

export type MonitoringRequest = {
  target: MonitoringTarget
  telemetryEnabled: boolean
  telemetryUnknown?: boolean
  refreshSchedule?: MonitoringRefreshSchedule
}

export type MonitoringOpenResult = {
  buffer: Buffer
  outcome: "created" | "reused"
  // First runs of a created dashboard's grid cells.
  runs?: CellRunOutcome[]
}

const requests = new Map<string, Promise<MonitoringOpenResult | undefined>>()

// Web Locks also serialize separate browser tabs
// sharing this IndexedDB; the fresh lookup inside the lock is authoritative.
// Like an example dashboard, only an open, unedited dashboard is reused. An
// edited or archived one has left the template (`templateId` is gone) and is
// the user's notebook, so the button then creates a fresh dashboard.
// A created dashboard is filled the way apply_notebook_state fills an agent's
// notebook: the state is committed, then its run-mode cells run before the
// caller activates it. Charts draw themselves once it is shown.
// `onProgress` fires once this call creates a dashboard, so a caller never
// shows progress for just activating an open one.
export const openMonitoringDashboard = (
  request: MonitoringRequest,
  addBuffer: EditorContext["addBuffer"],
  onProgress?: () => void,
): Promise<MonitoringOpenResult | undefined> => {
  const key = monitoringTargetKey(request.target)
  const session = authSessionState.capture()
  const requestKey = `${authSessionState.getSessionId()}:${key}`
  const pending = requests.get(requestKey)
  if (pending) return pending
  const abort = new AbortController()
  const unsubscribe = authSessionState.onEnd(() => abort.abort())
  const requireSession = () => {
    if (!session.isCurrent()) throw new SessionEndedError()
  }
  // A tab closed meanwhile fails its runs as deleted or archived, which is not
  // reported.
  const firstRuns = (
    bufferId: number,
    toRun: NotebookCell[],
  ): Promise<CellRunOutcome[]> =>
    runCellsRetryingOpened(
      bufferId,
      toRun.map((cell) => ({ cellId: cell.id, sql: cell.value })),
      abort.signal,
      { kind: "autoRun", initiator: "user" },
    )
  const open = async (): Promise<MonitoringOpenResult | undefined> => {
    requireSession()
    const buffers = await bufferStore.getAll()
    requireSession()
    const templateId = monitoringTemplateId(request.target.kind)
    const existing = buffers.find(
      (buffer) =>
        buffer.id !== undefined &&
        buffer.notebookViewState &&
        isMonitoringDashboard(buffer) &&
        buffer.templateId === templateId &&
        !buffer.archived &&
        !buffer.isTemporary &&
        // The lock key ignores case, but the dashboard SQL matches the name
        // exactly: a table re-created under another case needs its own.
        buffer.monitoring?.target.name === request.target.name,
    )
    if (existing) return { buffer: existing, outcome: "reused" }
    requireSession()
    onProgress?.()
    // The templates are a separate chunk, loaded only to create a dashboard.
    const { buildMonitoringDashboard } = await import("./dashboard")
    requireSession()
    const notebookViewState = buildMonitoringDashboard({
      ...request,
      name: request.target.name,
      kind: request.target.kind,
    })
    const label = `${request.target.name} · monitoring`.slice(
      0,
      MAX_BUFFER_NAME_LENGTH,
    )
    const buffer = await addBuffer(
      {
        label,
        notebookViewState,
        templateId,
        monitoring: { target: request.target },
      },
      { activate: false, signal: abort.signal },
    )
    requireSession()
    if (buffer?.id === undefined) return undefined
    const runs = await firstRuns(
      buffer.id,
      cellsToRunAfterApply(buffer.notebookViewState?.cells ?? []),
    )
    return { buffer, outcome: "created", runs }
  }
  const locked = async (): Promise<MonitoringOpenResult | undefined> =>
    typeof navigator !== "undefined" && navigator.locks
      ? navigator.locks.request(
          `monitoring:${key}`,
          { signal: abort.signal },
          open,
        )
      : open()
  const promise = locked().finally(() => {
    unsubscribe()
    requests.delete(requestKey)
  })
  requests.set(requestKey, promise)
  return promise
}
