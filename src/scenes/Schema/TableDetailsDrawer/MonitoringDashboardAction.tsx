import React from "react"
import { useSelector } from "react-redux"
import { selectors } from "../../../store"
import { useMonitoringDashboard } from "../../../hooks/useMonitoringDashboard"
import {
  EDITOR_BUSY_HINT,
  useEditorBusyState,
} from "../../../hooks/useEditorBusy"
import type {
  MonitoringKind,
  MonitoringRefreshSchedule,
} from "../../../utils/monitoring/types"
import { MonitoringDashboardButton } from "./MonitoringDashboardButton"

// The drawer's dashboard action. It owns the editor-state subscriptions an
// open needs, so the drawer itself does not re-render on every buffer write.
export const MonitoringDashboardAction = ({
  kind,
  name,
  refreshSchedule,
  tablesUnavailable,
  isCurrentTarget,
}: {
  kind: MonitoringKind
  name: string
  refreshSchedule?: MonitoringRefreshSchedule
  tablesUnavailable: boolean
  isCurrentTarget: (name: string, kind: MonitoringKind) => boolean
}) => {
  const { open, busy, inFlightTarget } = useMonitoringDashboard()
  const isOwnTarget =
    inFlightTarget?.kind === kind && inFlightTarget.name === name
  const anotherTargetOpening = inFlightTarget !== undefined && !isOwnTarget
  // Opening the dashboard would switch tabs and abort the editor's work.
  const editorBusy = useEditorBusyState()
  const telemetryConfig = useSelector(selectors.telemetry.getConfig)

  const openDashboard = () =>
    void open(
      {
        target: { kind, name },
        // The startup read of the telemetry config may have failed: then the
        // setting is unknown, and the dashboard says so.
        telemetryEnabled: telemetryConfig?.enabled === true,
        telemetryUnknown: telemetryConfig === undefined,
        refreshSchedule,
      },
      () => isCurrentTarget(name, kind),
    )

  return (
    <MonitoringDashboardButton
      busy={busy && isOwnTarget}
      disabled={tablesUnavailable || anotherTargetOpening}
      unavailableReason={
        editorBusy && !anotherTargetOpening ? EDITOR_BUSY_HINT : undefined
      }
      onClick={openDashboard}
    />
  )
}
