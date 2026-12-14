import type { CellInteractions } from "../../../../store/notebook"
import type { ChartEventHandler } from "../CellChart/ChartRenderer"
import {
  pickLiteral,
  pickOfParams,
  type Pick as MarkPick,
  type PickSources,
} from "./selection"

export { sqlLiteral } from "./selection"

export type SetVariables = (values: Record<string, string>) => void

/** Apply the click binding for a mark selected by canvas or keyboard. */
export const applyChartPick = (
  pick: MarkPick | undefined,
  click: NonNullable<CellInteractions["click"]>,
  statements: PickSources,
  setVariables: SetVariables,
  event?: Event,
): void => {
  const literal = pickLiteral(pick, click.column, statements)
  // A mark without the column, or whose rows disagree, writes nothing.
  if (literal === undefined) return
  // ZRender can emit a click from touchend instead of the browser click.
  if (event?.type === "touchend") event.preventDefault()
  event?.stopPropagation()
  setVariables({ [click.variable]: literal })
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
        event?: { event?: Event }
      }
      // Mark lines and areas (events) are not data.
      if (p.componentType === "markLine" || p.componentType === "markArea")
        return
      applyChartPick(
        pickOfParams(p),
        click,
        statements(),
        setVariables,
        p.event?.event,
      )
    }
  }
  return events
}
