import {
  bufferStore,
  MAX_BUFFER_NAME_LENGTH,
  type Buffer,
} from "../../store/buffers"
import type { AddOrReuseBuffer } from "../../providers/EditorProvider"
import { findOpenExampleCopy } from "../examples/findOpenExampleCopy"
import { monitoringTargetKey, monitoringTemplateId } from "./identity"
import type { MonitoringTarget, MonitoringRefreshSchedule } from "./types"
import { authSessionState } from "../../modules/OAuth2/authSessionState"
import { SessionEndedError } from "../../modules/OAuth2/session"
import {
  cellsToRunAfterApply,
  type CellRunOutcome,
} from "../notebooks/runCellsAfterApply"
import { runConsoleCells } from "../notebooks/runConsoleCells"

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

// Web Locks also serialize separate browser tabs sharing this IndexedDB
// where the console runs in a secure context. Like an example dashboard, only
// an open, unedited dashboard of the same template version and table is
// reused (findOpenExampleCopy, the rule addOrReuseBuffer applies inside its
// store transaction). An edited or archived one has left the template
// (`templateId` is gone) and is the user's notebook, so the button then
// creates a fresh dashboard.
// A created dashboard is filled like an example dashboard: the tab is added,
// then its grid cells run as the console's automatic run (runConsoleCells)
// before the caller activates it. Charts draw themselves once it is shown.
// `onProgress` fires once this call creates a dashboard, so a caller never
// shows progress for just activating an open one.
export const openMonitoringDashboard = (
  request: MonitoringRequest,
  addOrReuseBuffer: AddOrReuseBuffer,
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
  const open = async (): Promise<MonitoringOpenResult | undefined> => {
    requireSession()
    const templateId = monitoringTemplateId(request.target.kind)
    // Read before building, so that activating an open dashboard shows no
    // progress and loads no templates. The lock key ignores case, but the
    // dashboard SQL matches the name exactly: a table re-created under
    // another case needs its own.
    const existing = findOpenExampleCopy(
      await bufferStore.getAll(),
      templateId,
      request.target,
    )
    requireSession()
    if (existing) return { buffer: existing, outcome: "reused" }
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
    const added = await addOrReuseBuffer(
      {
        label,
        notebookViewState,
        templateId,
        monitoring: { target: request.target },
      },
      { activate: false, signal: abort.signal },
    )
    requireSession()
    const bufferId = added?.buffer.id
    if (added === undefined || bufferId === undefined) return undefined
    const { buffer } = added
    // Another console tab added this table's dashboard meanwhile, without a
    // Web Lock to wait on: that tab runs its cells.
    if (added.reused) return { buffer, outcome: "reused" }
    // The console's automatic run: a cell whose result was dropped because
    // the tab was opened, left or switched away from mid-run runs once more,
    // as nothing else would run it (its auto-refresh only starts once the
    // cell has a result). The caller reports the cells left without one.
    const runs = await runConsoleCells(
      bufferId,
      cellsToRunAfterApply(buffer.notebookViewState?.cells ?? []).map(
        (cell) => cell.id,
      ),
      abort.signal,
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
