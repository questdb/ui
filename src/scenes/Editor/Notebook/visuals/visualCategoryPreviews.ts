import { asNumeric } from "../../../../components/ResultGrid/highlight/comparable"
import type { CellValue } from "../../../../components/ResultGrid/types"
import { paletteHues, type PaletteHue } from "../../../../theme/chartPalette"
import type { VisualCategoryBinding } from "../CellChart/categoryColors"
import { columnIndex, type StatementRows } from "./statementRows"
import { volumeGroupValue } from "./volumeLevels"
import { categoryKey, legacyCategoryOfKey } from "../CellChart/categories"

export const visualCategoryPreviews = (
  result: StatementRows,
  binding: VisualCategoryBinding,
  priceColumn?: string,
) => {
  const previews = new Map<string | null, PaletteHue>()
  const at = columnIndex(result, binding.column)
  const to = columnIndex(result, binding.to)
  const price = columnIndex(result, priceColumn)
  const keys = new Set<string>()
  const add = (raw: unknown) => {
    const group = price >= 0 ? volumeGroupValue(raw) : undefined
    const key = categoryKey(group === undefined ? raw : group)
    if (keys.has(key)) return
    const hue = paletteHues[keys.size % paletteHues.length]
    keys.add(key)
    const value = group === undefined ? legacyCategoryOfKey(key) : group
    if (!previews.has(value)) previews.set(value, hue)
  }
  for (const row of result.rows) {
    if (price >= 0) {
      if (asNumeric(row[price] as CellValue) !== null) add(row[at])
    } else {
      add(row[at])
      if (to >= 0) add(row[to])
    }
  }
  return previews
}
