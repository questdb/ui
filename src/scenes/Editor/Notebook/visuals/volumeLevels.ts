import {
  asNumeric,
  comparableText,
  compareValues,
  floorToInterval,
  sumOf,
  toDecimal,
  type Decimal,
} from "../../../../components/ResultGrid/highlight/comparable"
import type { CellValue } from "../../../../components/ResultGrid/types"
import type { StatementRows } from "./statementRows"
import { toLabel } from "./statementRows"

type Segment = { volume: Decimal | null; rows: number[] }
type Level = {
  lower: Decimal
  labelValue: string
  segments: Map<string | null, Segment>
  total: Decimal | null
}

// Accumulate only observed (price, group) pairs. Raw row indices remain
// attached to each segment for click and brush interactions.
export function volumeLevels(
  result: StatementRows,
  priceIndex: number,
  volumeIndex: number,
  splitIndex: number,
  interval?: Decimal,
) {
  const byPrice = new Map<string, Level>()
  const groups = new Set<string | null>()
  result.rows.forEach((row, index) => {
    const price = asNumeric(row[priceIndex] as CellValue)
    if (price === null) return
    const exact = toDecimal(price)
    const lower = interval ? floorToInterval(exact, interval) : exact
    const text = comparableText(lower)
    const key = text.includes(".")
      ? text.replace(/0+$/, "").replace(/\.$/, "")
      : text
    let level = byPrice.get(key)
    if (!level) {
      level = {
        lower,
        labelValue: interval ? text : String(row[priceIndex]),
        segments: new Map(),
        total: null,
      }
      byPrice.set(key, level)
    }
    const group =
      splitIndex < 0
        ? result.columns[volumeIndex].name
        : row[splitIndex] == null
          ? null
          : toLabel(row[splitIndex])
    groups.add(group)
    let segment = level.segments.get(group)
    if (!segment) {
      segment = { volume: null, rows: [] }
      level.segments.set(group, segment)
    }
    segment.rows.push(index)
    const qty = asNumeric(row[volumeIndex] as CellValue)
    if (qty === null) return
    segment.volume = sumOf([segment.volume ?? 0, qty])
    level.total = sumOf([level.total ?? 0, qty])
  })
  return {
    groups: [...groups],
    levels: [...byPrice.values()].sort((a, b) =>
      compareValues(b.lower, a.lower),
    ),
  }
}
