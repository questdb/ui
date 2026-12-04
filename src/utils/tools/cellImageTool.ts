import type { EChartsType } from "echarts"
import type { NotebookViewState } from "../../store/notebook"
import { NotebookToolError } from "../notebooks/notebookToolError"
import type {
  RenderReport,
  ReportFrameVersion,
} from "../../scenes/Editor/Notebook/renderReports"
import {
  matchesVisualReport,
  renderReportWire,
} from "../../scenes/Editor/Notebook/renderReports"
import { HTML_VISUAL_TYPES } from "../../scenes/Editor/Notebook/visuals/visualCatalog"
import {
  waitForCellDraw,
  type CellChartPicture,
} from "../../scenes/Editor/Notebook/cellChartImages"

// get_cell_image: a PNG of a draw cell's chart as it is on screen, with the
// cell's render report. The notebook must be open in the console; a cell
// scrolled away is brought into view for the picture and the user's scroll
// put back. Components drawn in HTML have no picture.

export const denyReasonForCellImage = (): string =>
  "PERMISSION_DENIED: a picture of a chart shows query results, so " +
  "get_cell_image needs the 'read' permission. Ask the user to grant it in " +
  "the QuestDB console (footer → MCP popover or AI Assistant settings)."

/** What the tool reads and does in the page; tests pass their own. */
export type CellImageDeps = {
  readView: (
    bufferId: number,
    signal?: AbortSignal,
  ) => Promise<NotebookViewState>
  liveView: (bufferId: number) => NotebookViewState | null
  savedFrameVersion: (
    bufferId: number,
    cellId: string,
  ) => Promise<ReportFrameVersion | undefined>
  chartOf: (bufferId: number, cellId: string) => EChartsType | null
  // Brings a cell into view; returns a function that puts the scroll back.
  bringIntoView: (cellId: string) => () => void
  waitForChart: (
    bufferId: number,
    cellId: string,
    signal?: AbortSignal,
  ) => Promise<EChartsType | null>
  // Resolves once a chart that just mounted has finished animating in.
  settle: (instance: EChartsType, signal?: AbortSignal) => Promise<void>
  picture: (instance: EChartsType) => CellChartPicture | null
  reportOf: (bufferId: number, cellId: string) => RenderReport | undefined
}

export type CellImageResult = {
  body: Record<string, unknown>
  picture: CellChartPicture | null
}

export const cellImage = async (
  bufferId: number,
  cellId: string,
  deps: CellImageDeps,
  signal?: AbortSignal,
): Promise<CellImageResult> => {
  const view = await deps.readView(bufferId, signal)
  const cell = view.cells.find((c) => c.id === cellId)
  if (!cell)
    throw new NotebookToolError(
      "unknown_cell",
      `Cell ${cellId} not found in notebook ${bufferId}.`,
    )
  if (cell.type === "markdown" || cell.mode !== "draw")
    throw new NotebookToolError(
      "validation",
      "Only draw cells have a chart to picture: set_cell_mode with mode 'draw' first.",
    )
  // Read when answering: a cell scrolled into view reports once drawn.
  const report = () => {
    const r = deps.reportOf(bufferId, cellId)
    return r ? { render_report: renderReportWire(r, true) } : {}
  }
  const visual = cell.chartConfig?.visual
  if (visual && HTML_VISUAL_TYPES.has(visual.type)) {
    const reportForView = (
      view: NotebookViewState | null,
      savedFrameVersion?: ReportFrameVersion,
    ) => {
      const candidate = deps.reportOf(bufferId, cellId)
      const currentCell = view?.cells.find((c) => c.id === cellId)
      return currentCell?.chartConfig?.visual?.type === visual.type &&
        matchesVisualReport(
          candidate,
          currentCell,
          view?.settings?.variables,
          savedFrameVersion,
        )
        ? candidate
        : undefined
    }
    // A released frame can still match its saved run token and slot fetch times.
    const savedFrameVersion =
      !cell.result && deps.reportOf(bufferId, cellId)?.visualSource?.frame
        ? await deps.savedFrameVersion(bufferId, cellId)
        : undefined
    signal?.throwIfAborted()
    const live = deps.liveView(bufferId)
    let current = reportForView(live ?? view, savedFrameVersion)
    if (
      (!current || current.status === "waiting") &&
      live &&
      (live.maximizedCellId == null || live.maximizedCellId === cellId)
    ) {
      const restore = deps.bringIntoView(cellId)
      try {
        await waitForCellDraw(
          () => {
            current = reportForView(deps.liveView(bufferId))
            return current?.status === "waiting" ? undefined : current
          },
          4000,
          signal,
        )
      } finally {
        restore()
      }
    }
    return {
      body: {
        picture: false,
        reason: `The ${visual.type} component is drawn in HTML, not as a chart, so there is no picture.`,
        ...(current
          ? { render_report: renderReportWire(current, true) }
          : {
              report_status:
                "The component has not reported a draw for its current query and settings.",
            }),
      },
      picture: null,
    }
  }
  const live = deps.liveView(bufferId)
  if (!live)
    throw new NotebookToolError(
      "validation",
      "The notebook is not open in the console, so nothing is drawn: activate_notebook first.",
    )
  if (live.maximizedCellId != null && live.maximizedCellId !== cellId)
    throw new NotebookToolError(
      "validation",
      `Cell ${live.maximizedCellId} is maximized, so no other cell is drawn: set_cell_maximized with cell_id null first.`,
    )

  let instance = deps.chartOf(bufferId, cellId)
  let restoreScroll = () => undefined as void
  try {
    const justDrawn = !instance
    if (!instance) {
      // Cells away from the viewport are not drawn; bring this one in.
      restoreScroll = deps.bringIntoView(cellId)
      instance = await deps.waitForChart(bufferId, cellId, signal)
    }
    const notDrawn = () => ({
      body: {
        picture: false,
        reason:
          "The cell draws no chart right now: it may have no results yet (run_cell), or nothing to draw. Its render_report says why.",
        ...report(),
      },
      picture: null,
    })
    if (!instance) return notDrawn()
    if (justDrawn) await deps.settle(instance, signal)
    // The chart can be replaced while it settles (a theme change, a new
    // option, the cell scrolled away again).
    if (instance.isDisposed?.()) return notDrawn()
    const picture = deps.picture(instance)
    if (!picture)
      return {
        body: {
          picture: false,
          reason:
            "The picture is too large to send. Make the cell smaller (set_cell_dimensions) and ask again.",
          ...report(),
        },
        picture: null,
      }
    return {
      body: {
        picture: true,
        width: picture.width,
        height: picture.height,
        ...report(),
      },
      picture,
    }
  } finally {
    restoreScroll()
  }
}
