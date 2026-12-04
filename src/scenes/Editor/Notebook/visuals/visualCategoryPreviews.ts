import { asNumeric } from "../../../../components/ResultGrid/highlight/comparable"
import type { CellValue } from "../../../../components/ResultGrid/types"
import { paletteHues, type PaletteHue } from "../../../../theme/chartPalette"
import type { VisualCategoryBinding } from "../CellChart/categoryColors"
import { columnIndex, toLabel, type StatementRows } from "./statementRows"
import { volumeGroupValue } from "./volumeLevels"

export const visualCategoryPreviews = (
  result: StatementRows,
  binding: VisualCategoryBinding,
  priceColumn?: string,
) => {
  const previews = new Map<string | null, PaletteHue>()
  const at = columnIndex(result, binding.column)
  const to = columnIndex(result, binding.to)
  const price = columnIndex(result, priceColumn)
  const add = (value: string | null) => {
    if (!previews.has(value))
      previews.set(value, paletteHues[previews.size % paletteHues.length])
  }
  for (const row of result.rows) {
    if (price >= 0) {
      if (asNumeric(row[price] as CellValue) !== null)
        add(volumeGroupValue(row[at]))
    } else {
      add(toLabel(row[at]))
      if (to >= 0) add(toLabel(row[to]))
    }
  }
  return previews
}
