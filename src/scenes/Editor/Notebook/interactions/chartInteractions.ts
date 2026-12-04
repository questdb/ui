import type { EChartsOption, EChartsType } from "echarts"
import type { CellInteractions } from "../../../../store/notebook"
import type { ChartEventHandler } from "../CellChart/ChartRenderer"
import { sameVariableName } from "../variableName"
import {
  pickLiteral,
  pickOfParams,
  type Pick as MarkPick,
  type PickSources,
} from "./selection"

export { sqlLiteral } from "./selection"

// Clicking and dragging on a chart sets notebook variables: a click sets the
// value the clicked mark selects (see selection.ts), a drag across a time
// chart sets a time window. Values become SQL literals, since a variable
// holds an expression.

/** A time as a quoted ISO timestamp QuestDB compares with timestamps. */
export const timeLiteral = (ms: number): string =>
  `'${new Date(ms).toISOString()}'`

export type SetVariables = (values: Record<string, string>) => void

/** Apply the click binding for a mark selected by canvas or keyboard. */
export const applyChartPick = (
  pick: MarkPick | undefined,
  click: NonNullable<CellInteractions["click"]>,
  statements: PickSources,
  setVariables: SetVariables,
): void => {
  const literal = pickLiteral(pick, click.column, statements)
  // A mark without the column, or whose rows disagree, writes nothing.
  if (literal !== undefined) setVariables({ [click.variable]: literal })
}

// Older bindings may name the same variable at both ends of the drag.
const activeBrush = (interactions: CellInteractions | undefined) => {
  const brush = interactions?.brush
  return brush && !sameVariableName(brush.from, brush.to) ? brush : undefined
}

/**
 * ECharts event handlers for a cell's interactions. A click reads the cell's
 * statements when it happens, so the handlers stay the same across refreshes.
 */
export const interactionEvents = (
  interactions: CellInteractions | undefined,
  setVariables: SetVariables,
  statements: () => PickSources,
): Record<string, ChartEventHandler> => {
  const events: Record<string, ChartEventHandler> = {}
  const click = interactions?.click
  if (click) {
    events.click = (params) => {
      const p = params as Parameters<typeof pickOfParams>[0] & {
        componentType?: string
      }
      // Mark lines and areas (events) are not data.
      if (p.componentType === "markLine" || p.componentType === "markArea")
        return
      applyChartPick(pickOfParams(p), click, statements(), setVariables)
    }
  }
  const brush = activeBrush(interactions)
  if (brush) {
    events.brushEnd = (params, instance) => {
      const areas = (params as { areas?: { coordRange?: unknown }[] }).areas
      const range = areas?.[0]?.coordRange
      if (!Array.isArray(range) || range.length < 2) return
      const [from, to] = range as [unknown, unknown]
      if (typeof from !== "number" || typeof to !== "number") return
      setVariables({
        [brush.from]: timeLiteral(Math.min(from, to)),
        [brush.to]: timeLiteral(Math.max(from, to)),
      })
      instance.dispatchAction({ type: "brush", areas: [] })
    }
  }
  return events
}

/** The shared brush selects X coordinates on the first Cartesian axis. */
export const hasTimeBrushAxis = (
  option: Pick<EChartsOption, "xAxis">,
): boolean => {
  const x = Array.isArray(option.xAxis) ? option.xAxis[0] : option.xAxis
  return x?.type === "time"
}

/** Adds the brush a drag needs to a time chart's option. */
export const withBrush = (
  option: EChartsOption,
  interactions: CellInteractions | undefined,
): EChartsOption => {
  if (!activeBrush(interactions) || !hasTimeBrushAxis(option)) return option
  const zooms = Array.isArray(option.dataZoom)
    ? option.dataZoom
    : option.dataZoom
      ? [option.dataZoom]
      : []
  return {
    ...option,
    // The brush's own toolbar buttons are not needed: dragging selects.
    toolbox: { show: false },
    brush: {
      toolbox: [],
      xAxisIndex: 0,
      brushType: "lineX",
      brushMode: "single",
      transformable: false,
      throttleType: "debounce",
      throttleDelay: 100,
      outOfBrush: { colorAlpha: 0.35 },
    },
    // Dragging selects instead of panning; the wheel still zooms.
    dataZoom: zooms.map((z) =>
      (z as { type?: string }).type === "inside"
        ? { ...z, moveOnMouseMove: false }
        : z,
    ),
  }
}

/** Turns the drag cursor into the brush once the chart has mounted. */
export const armBrush = (
  instance: EChartsType,
  interactions: CellInteractions | undefined,
): void => {
  if (!activeBrush(interactions)) return
  instance.dispatchAction({
    type: "takeGlobalCursor",
    key: "brush",
    brushOption: { brushType: "lineX", brushMode: "single" },
  })
}
