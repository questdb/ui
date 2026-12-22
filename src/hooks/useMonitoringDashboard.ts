import { useEffect, useReducer } from "react"
import { useEditor } from "../providers/EditorProvider"
import { toast } from "../components/Toast"
import {
  openMonitoringDashboard,
  type MonitoringRequest,
} from "../utils/monitoring/openDashboard"
import { authSessionState } from "../modules/OAuth2/authSessionState"
import { trackEvent } from "../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../modules/ConsoleEventTracker/events"
import { bufferStore } from "../store/buffers"
import { notebookFailureReason } from "../utils/notebooks/notebookFailureReason"
import { NotebookToolError } from "../utils/notebooks/notebookToolError"
import {
  movedToAnotherTab,
  type ReadyInBackgroundCause,
} from "../utils/notebooks/readyInBackground"
import type { CellRunOutcome } from "../utils/notebooks/runCellsAfterApply"
import { useEditorBusy } from "./useEditorBusy"
import { useReadyInBackgroundToast } from "./useReadyInBackgroundToast"

const VALIDATION_FAILED = "validation_failed"

// Why a first run did not fill its cell, or null when it ran or was only
// interrupted (the dashboard was opened or closed, or the session ended
// mid-run). A result the browser's storage could not hold leaves the cell
// empty whether or not its query succeeded.
const firstRunFailure = (outcome: CellRunOutcome): string | null => {
  if ("error" in outcome) {
    const { error } = outcome
    // The user closed the dashboard (deleted or archived it) before or during
    // a run; the activate stage records that once (unless the user already
    // navigated away).
    if (
      error instanceof NotebookToolError &&
      (error.code === "deleted" || error.code === "archived")
    )
      return null
    return notebookFailureReason(error)
  }
  const { summary } = outcome
  // The code notebookFailureReason gives a quota error.
  if (summary.storageFull) return "storage_quota"
  if (summary.success) return null
  if (summary.denied !== undefined)
    return summary.deniedCode === "classify_failed"
      ? VALIDATION_FAILED
      : "permission_denied"
  if (summary.skipped !== undefined) return "write_blocked"
  if (summary.cancelled !== undefined || summary.unverified) return null
  return "query_error"
}

const firstRunFailureMessage = (failures: { reason: string }[]) => {
  const count = failures.length
  const cell = count === 1 ? "cell" : "cells"
  const status = `${count} monitoring ${cell} could not run.`
  const validationFailures = failures.filter(
    ({ reason }) => reason === VALIDATION_FAILED,
  ).length

  // Validation blocks the query before the cell can record an error, and
  // monitoring dashboards open in Preview, where Run cell is hidden.
  const retry = "then use Edit → Run cell in the notebook to retry."
  if (validationFailures === count)
    return `${status} Check your connection to QuestDB, ${retry}`

  // Other failures may or may not have left a diagnostic in the cell.
  const review = `${status} Review the affected ${cell} in the notebook for any errors.`
  return validationFailures > 0
    ? `${review} For cells that could not be validated, check your connection to QuestDB, ${retry}`
    : review
}

// One open at a time, shared by every instance: the drawer's action unmounts
// when the drawer switches to its Details tab, and the action shown again
// must still see the open in progress (and ignore clicks during it).
const openState: {
  inFlightTarget?: MonitoringRequest["target"]
  busy: boolean
} = { busy: false }
const openListeners = new Set<() => void>()
const setOpenState = (next: Partial<typeof openState>) => {
  Object.assign(openState, next)
  openListeners.forEach((listener) => listener())
}

export const useMonitoringDashboard = () => {
  const { addOrReuseBuffer, setActiveBuffer, getActiveBufferId } = useEditor()
  const [, rerender] = useReducer((count: number) => count + 1, 0)
  useEffect(() => {
    openListeners.add(rerender)
    return () => {
      openListeners.delete(rerender)
    }
  }, [])
  // Read after the first runs, seconds after the click: a script or query
  // started meanwhile would be aborted by activating the dashboard.
  const isEditorBusy = useEditorBusy()
  const showReadyInBackground = useReadyInBackgroundToast()

  const open = async (
    request: MonitoringRequest,
    isCurrentTarget: () => boolean,
  ) => {
    // The button is disabled while the editor is busy (a script owns the tabs,
    // or a query runs); a click before that renders is ignored too.
    if (openState.inFlightTarget || isEditorBusy()) return
    // The dashboard comes to the front only over the tab on screen at the
    // click: a user (or agent) who has moved to another tab by the end of its
    // first runs stays there, unless that tab is the dashboard itself.
    const activeAtClick = getActiveBufferId()
    // Repeated clicks are ignored for the whole open, but the button shows
    // progress only while a new dashboard is created: activating an open one
    // is immediate and must not flash a disabled spinner.
    setOpenState({ inFlightTarget: request.target })
    const session = authSessionState.capture()
    let notebookId: number | undefined
    let stage = "create_or_reuse"
    const trackFailure = (reason: string) => {
      if (!session.isCurrent()) return
      void trackEvent(ConsoleEvent.MONITORING_DASHBOARD_FAILED, {
        notebookId,
        kind: request.target.kind,
        stage,
        reason,
      })
    }
    try {
      const result = await openMonitoringDashboard(
        request,
        addOrReuseBuffer,
        () => {
          setOpenState({ busy: true })
        },
      )
      if (!session.isCurrent()) return
      if (!result) {
        trackFailure("tab_limit")
        return
      }
      const { buffer, outcome, runs = [] } = result
      if (buffer.id === undefined) return
      notebookId = buffer.id
      if (outcome === "created") {
        void trackEvent(ConsoleEvent.NOTEBOOK_CREATE, {
          source: "table_monitoring",
          notebookId,
        })
      }
      const failures = runs.flatMap((run) => {
        const reason = firstRunFailure(run)
        return reason === null ? [] : [{ cellId: run.cellId, reason }]
      })
      failures.forEach(({ cellId, reason }) =>
        trackEvent(ConsoleEvent.MONITORING_DASHBOARD_FAILED, {
          notebookId,
          kind: request.target.kind,
          stage: "initial_query",
          reason,
          cellId,
          mode: "grid",
        }),
      )
      if (failures.length > 0) toast.error(firstRunFailureMessage(failures))
      stage = "activate"
      const current = await bufferStore.getById(buffer.id)
      if (!session.isCurrent()) return
      if (!current || current.archived) {
        trackFailure(current ? "archived" : "deleted")
        return
      }
      let targetChanged = false
      let tabChanged = false
      const canActivate = () => {
        targetChanged = !isCurrentTarget()
        tabChanged = movedToAnotherTab(
          getActiveBufferId(),
          activeAtClick,
          current.id,
        )
        return (
          session.isCurrent() &&
          !targetChanged &&
          !tabChanged &&
          !isEditorBusy()
        )
      }
      if (
        !canActivate() ||
        !(await setActiveBuffer(current, { canActivate }))
      ) {
        if (!session.isCurrent()) return
        const cause: ReadyInBackgroundCause | "target_changed" = targetChanged
          ? "target_changed"
          : tabChanged
            ? "tab_changed"
            : "editor_running"
        trackFailure(cause)
        if (getActiveBufferId() !== buffer.id) {
          showReadyInBackground(
            buffer.id,
            `Monitoring dashboard for ${request.target.name}`,
          )
        }
        return
      }
      if (!session.isCurrent()) return
      void trackEvent(ConsoleEvent.MONITORING_DASHBOARD_OPEN, {
        notebookId,
        kind: request.target.kind,
        outcome,
        // Table history is WAL telemetry, recorded whatever the setting.
        history: request.target.kind === "table" || request.telemetryEnabled,
      })
    } catch (error) {
      trackFailure(notebookFailureReason(error))
      if (session.isCurrent())
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not open the monitoring dashboard.",
        )
      return
    } finally {
      setOpenState({ inFlightTarget: undefined, busy: false })
    }
  }

  // The lock covers both create and reuse; only a creation shows progress.
  return {
    open,
    busy: openState.busy,
    inFlightTarget: openState.inFlightTarget,
  }
}
