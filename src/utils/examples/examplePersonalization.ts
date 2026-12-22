import isEqual from "lodash.isequal"
import type { Buffer } from "../../store/buffers"
import type { NotebookViewState } from "../../store/notebook"
import { isMonitoringDashboard } from "../monitoring/identity"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"

// Compare authored content, not execution/inspection state. A first result,
// editor auto-sizing, a cursor move or opening SQL must not adopt an example.
// Grid heights and absolute y positions are recomputed by the layout engine;
// row membership/order and column widths express the user's layout instead.
const authoredContent = (view: NotebookViewState) => {
  const ids = new Set(view.cells.map((cell) => cell.id))
  const layout = (view.settings?.layout ?? []).filter((item) => ids.has(item.i))
  const rows = [...new Set(layout.map((item) => item.y))].sort((a, b) => a - b)
  return {
    cells: view.cells.map((cell) => ({
      id: cell.id,
      value: cell.value,
      name: cell.name ?? "",
      type: cell.type ?? "sql",
      mode: cell.mode ?? "run",
      chartConfig: cell.chartConfig,
      highlightConfig: cell.highlightConfig,
      autoRefresh: cell.autoRefresh,
      timeRange: cell.timeRange,
      timeShift: cell.timeShift,
      showTimeRange: cell.showTimeRange,
      topHeight: cell.topResized ? cell.topHeight : undefined,
      bottomHeight: cell.bottomResized ? cell.bottomHeight : undefined,
    })),
    layoutMode: view.settings?.layoutMode ?? "list",
    // An example stored before variables had a kind did not change.
    variables: normalizeVariables(view.settings?.variables),
    timeRange: view.settings?.timeRange,
    autoRefreshDefault: view.settings?.autoRefreshDefault,
    layout: layout
      .map((item) => ({
        i: item.i,
        x: item.x,
        w: item.w,
        row: rows.indexOf(item.y),
      }))
      .sort((a, b) => a.i.localeCompare(b.i)),
  }
}

// Whether the user (or an agent) changed what the notebook holds: cells,
// names, modes, charts, manual sizes, layout, variables or time ranges.
export const notebookAuthoredContentChanged = (
  before: NotebookViewState,
  after: NotebookViewState,
): boolean => !isEqual(authoredContent(before), authoredContent(after))

// The published definition also controls the initial pane presentation.
// Keep it distinct from the comparison that decides whether a user owns a tab.
const examplePresentation = (view: NotebookViewState) => ({
  mode: view.notebookMode ?? "edit",
  markdownFillGrid: view.settings?.previewMarkdownFillGrid === true,
  panes: view.cells.map((cell) => ({
    pane:
      cell.type === "markdown" ? undefined : (cell.paneView ?? "editor_result"),
    reserveResult: cell.reserveResultPane === true,
    spotlightEditorRatio: cell.spotlightEditorRatio,
  })),
})

export const notebookExampleDefinitionChanged = (
  before: NotebookViewState,
  after: NotebookViewState,
): boolean =>
  notebookAuthoredContentChanged(before, after) ||
  !isEqual(examplePresentation(before), examplePresentation(after))

export const examplePersonalizationReason = (
  before: Buffer,
  update: Partial<Buffer>,
): "rename" | "content" | "edit" | undefined => {
  if (before.templateId === undefined || "templateId" in update) return
  if (update.label !== undefined && update.label !== before.label)
    return "rename"
  if (
    !isMonitoringDashboard(before) &&
    before.notebookViewState?.notebookMode === "preview" &&
    update.notebookViewState &&
    update.notebookViewState.notebookMode !== "preview"
  )
    return "edit"
  if (
    before.notebookViewState &&
    update.notebookViewState &&
    notebookAuthoredContentChanged(
      before.notebookViewState,
      update.notebookViewState,
    )
  )
    return "content"
}
