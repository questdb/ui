import type { MouseEvent } from "react"

export const CHART_CLICK_TO_VARIABLE = "data-chart-click-to-variable"

/** HTML chart marks are only interactive when their variable value is known. */
export const chartPickButtonProps = (activate: (() => void) | undefined) =>
  activate
    ? {
        [CHART_CLICK_TO_VARIABLE]: "",
        onClick: (event: MouseEvent) => {
          event.stopPropagation()
          activate()
        },
      }
    : {}
