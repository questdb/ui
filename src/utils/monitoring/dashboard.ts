import { createCell, type NotebookViewState } from "../../store/notebook"
import { computeAgentCellGridH } from "../../scenes/Editor/Notebook/cellSizing"
import { NOTEBOOK_ROW_CAP } from "../../scenes/Editor/Notebook/notebookUtils"
import { tableTemplate } from "./tableTemplate"
import { matviewTemplate } from "./matviewTemplate"
import { maxOf } from "../values"
import type {
  MonitoringKind,
  MonitoringRefreshSchedule,
  MonitoringTarget,
  MonitoringTemplateValues,
} from "./types"

// A notebook fetches at most NOTEBOOK_ROW_CAP rows, oldest first, so a chart
// with more buckets than that would silently lose its newest ones. Every chart
// clamps the window to the buckets it can hold: 1-minute charts to
// NOTEBOOK_ROW_CAP minutes, 5-second charts to NOTEBOOK_ROW_CAP / 12 minutes.
export const MONITORING_MAX_WINDOW_MINUTES = NOTEBOOK_ROW_CAP
export const MONITORING_MAX_5S_WINDOW_MINUTES = Math.floor(
  NOTEBOOK_ROW_CAP / 12,
)

const clampedWindow = (maxMinutes: number) =>
  `least(@window_minutes,${maxMinutes})`

// Show several refreshes for timer-based views rather than a rolling window
// that is empty for most of each interval. Bound the initial scan to what a
// 1-minute chart can hold; the user can still choose a different window in
// Variables.
export const monitoringWindowMinutes = (
  schedule?: MonitoringRefreshSchedule,
): number => {
  const minutesPerUnit: Record<string, number> = {
    MINUTE: 1,
    HOUR: 60,
    DAY: 1440,
    WEEK: 10080,
  }
  if (schedule?.refresh_type !== "timer") return 30
  if (!Number.isFinite(schedule.timer_interval) || schedule.timer_interval <= 0)
    return 30
  // Calendar months/years already exceed the initial scan limit.
  if (["MONTH", "YEAR"].includes(schedule.timer_interval_unit ?? ""))
    return MONITORING_MAX_WINDOW_MINUTES
  const minutes =
    schedule.timer_interval *
    (minutesPerUnit[schedule.timer_interval_unit ?? ""] ?? 0)
  return Number.isFinite(minutes) && minutes > 0
    ? Math.max(
        30,
        Math.min(MONITORING_MAX_WINDOW_MINUTES, Math.ceil(minutes * 6)),
      )
    : 30
}

// Monitoring dashboards exist only for WAL tables and materialized views
// (always WAL): their history comes from WAL telemetry.
export const buildMonitoringDashboard = ({
  name,
  kind,
  telemetryEnabled,
  refreshSchedule,
}: {
  name: string
  kind: MonitoringKind
  telemetryEnabled: boolean
  refreshSchedule?: MonitoringRefreshSchedule
}): NotebookViewState => {
  // Only a view's refresh charts and incidents need enabled telemetry.
  const values: MonitoringTemplateValues = {
    targetSql: `'${name.replace(/'/g, "''")}'`,
    window1m: clampedWindow(MONITORING_MAX_WINDOW_MINUTES),
    window5s: clampedWindow(MONITORING_MAX_5S_WINDOW_MINUTES),
  }
  const templates = (
    kind === "matview" ? matviewTemplate(values) : tableTemplate(values)
  ).filter((cell) => telemetryEnabled || !cell.telemetry)
  const cells = templates.map((template, position) => {
    return {
      ...createCell(position, template.value),
      name: template.name,
      topHeight: 176,
      topResized: true,
      bottomHeight: template.height,
      bottomResized: true,
      paneView: "result" as const,
      autoRefresh: template.autoRefresh,
      highlightConfig: template.highlightConfig,
      ...(template.chartConfig
        ? {
            mode: "draw" as const,
            chartConfig: template.chartConfig,
          }
        : {}),
    }
  })
  let y = 0
  const layout = [...new Set(templates.map((cell) => cell.row))].flatMap(
    (row) => {
      const items = templates.flatMap((template, index) =>
        template.row === row
          ? [
              {
                i: cells[index].id,
                x: template.x,
                y,
                w: template.w,
                h: computeAgentCellGridH(cells[index], true),
              },
            ]
          : [],
      )
      y += maxOf(items.map((item) => item.h))
      return items
    },
  )
  return {
    cells,
    notebookMode: "preview",
    settings: {
      layoutMode: "grid",
      layout,
      autoRefreshDefault: "1s",
      variables: [
        {
          name: "window_minutes",
          kind: "expression",
          value: String(
            monitoringWindowMinutes(
              kind === "matview" ? refreshSchedule : undefined,
            ),
          ),
        },
        // Only views keep a per-target incident log (refresh failures).
        ...(kind === "matview" && telemetryEnabled
          ? [
              {
                name: "incident_hours",
                kind: "expression" as const,
                value: "24",
              },
            ]
          : []),
      ],
    },
  }
}

// Use the choices already made when creating this dashboard. In particular,
// keep the timer-based chart window and the availability of refresh history
// without requesting the current schedule or telemetry settings.
export const rebuildMonitoringDashboard = (
  target: MonitoringTarget,
  previous: NotebookViewState,
): NotebookViewState => {
  const variables = new Map(
    previous.settings?.variables?.map((variable) => [variable.name, variable]),
  )
  const next = buildMonitoringDashboard({
    ...target,
    telemetryEnabled: variables.has("incident_hours"),
  })
  // Display names identify the existing panels within one monitoring template.
  // Preserve their IDs so a generated UUID doesn't count as a definition change.
  const existing = new Map(
    previous.cells
      .filter((cell) => cell.type !== "markdown")
      .map((cell) => [cell.name, cell]),
  )
  const idMap = new Map<string, string>()
  const cells = next.cells.map((cell) => {
    const old = existing.get(cell.name)
    if (!old) return cell
    idMap.set(cell.id, old.id)
    return {
      ...cell,
      id: old.id,
      paneView: old.paneView ?? cell.paneView,
      spotlightEditorRatio: old.spotlightEditorRatio,
      highlightConfig: cell.highlightConfig && {
        ...cell.highlightConfig,
        rules: cell.highlightConfig.rules.map((rule, index) => ({
          ...rule,
          id: old.highlightConfig?.rules[index]?.id ?? rule.id,
        })),
      },
    }
  })
  const keepCell = (id?: string) =>
    cells.some((cell) => cell.id === id) ? id : undefined
  return {
    ...next,
    cells,
    notebookMode: previous.notebookMode,
    focusedCellId: keepCell(previous.focusedCellId),
    maximizedCellId: keepCell(previous.maximizedCellId),
    settings: {
      ...next.settings,
      layout: next.settings?.layout?.map((item) => ({
        ...item,
        i: idMap.get(item.i) ?? item.i,
      })),
      variables: next.settings?.variables?.map(
        (variable) => variables.get(variable.name) ?? variable,
      ),
      timeRange: previous.settings?.timeRange,
    },
  }
}
