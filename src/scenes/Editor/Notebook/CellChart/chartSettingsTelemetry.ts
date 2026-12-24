import type { ChartType } from "./chartTypes"
import type { DrawKind } from "./drawSettings"

export type ChartSettingsCancelMethod =
  | "backdrop"
  | "close"
  | "button"
  | "escape"

export type ChartSettingsSavePayload = {
  chartType: ChartType | undefined
  seriesCount: number
  queryCount: number
  hasRightAxis: boolean
  partitioned: boolean
  // Notebook draw cells: what the cell is drawn as.
  kind?: DrawKind
}

export type ChartSettingsBlockReason =
  | "ohlc_incomplete"
  | "axis_bounds_invalid"
  | "pie_value_missing"

export type ChartSettingsTelemetry = {
  onCancel?: (method: ChartSettingsCancelMethod) => void
  onSave?: (payload: ChartSettingsSavePayload) => void
  onSaveBlocked?: (reason: ChartSettingsBlockReason) => void
  onTypeChange?: (from: ChartType, to: ChartType) => void
  onResetAuto?: (chartType: ChartType) => void
}
