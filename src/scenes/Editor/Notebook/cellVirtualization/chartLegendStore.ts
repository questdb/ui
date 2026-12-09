// The series each cell's chart legend shows or hides. A chart remounts when
// the notebook switches mode, when it scrolls back into view and when the
// theme changes; its legend comes back as the user left it, as its zoom does
// (chartZoomStore).
export type LegendSelection = Record<string, boolean>

const selections = new Map<string, LegendSelection>()

export const setChartLegend = (cellId: string, selected: LegendSelection) => {
  if (Object.values(selected).every(Boolean)) selections.delete(cellId)
  else selections.set(cellId, selected)
}

export const getChartLegend = (cellId: string): LegendSelection | undefined =>
  selections.get(cellId)

export const clearChartLegends = (cellIds: Iterable<string>) => {
  for (const cellId of cellIds) selections.delete(cellId)
}
