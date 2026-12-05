import {
  asNumeric,
  canonicalInstant,
  comparableText,
  compareValues,
  floorToInterval,
  sumOf,
  toDecimal,
  type Decimal,
} from "../../../../components/ResultGrid/highlight/comparable"
import type { CellValue } from "../../../../components/ResultGrid/types"
import type { FootprintTrades } from "../CellChart/chartTypes"
import { toTime, type StatementRows } from "./statementRows"

export type FootprintLevel = {
  time: number
  price: number
  priceText?: string
  buy: number | null
  sell: number | null
  buyText: unknown
  sellText: unknown
  total: Decimal | null
  indices: number[]
}

type Bucket = { price: number; buy: Decimal; sell: Decimal; indices: number[] }
type Bar = {
  candle: number[]
  first: string
  last: string
  levels: Map<string, Bucket>
}

export function aggregateFootprintTrades(
  result: StatementRows,
  columns: { time: number; price: number; quantity: number; side: number },
  config: FootprintTrades,
  priceInterval?: number,
): { error: string } | { levels: FootprintLevel[]; candles: number[][] } {
  const width = (config.barSeconds ?? 300) * 1000
  const step =
    priceInterval === undefined ? undefined : toDecimal(priceInterval)
  const bars = new Map<number, Bar>()
  const { buyValue = "buy", sellValue = "sell" } = config
  for (const [index, row] of result.rows.entries()) {
    const timestamp = row[columns.time]
    const instant =
      typeof timestamp === "string" ? canonicalInstant(timestamp) : null
    const time = instant ? toTime(instant + "Z") : null
    const price = asNumeric(row[columns.price] as CellValue)
    const quantity = asNumeric(row[columns.quantity] as CellValue)
    const side =
      row[columns.side] == null ? undefined : String(row[columns.side])
    if (
      instant === null ||
      time === null ||
      price === null ||
      quantity === null ||
      compareValues(quantity, 0) < 0
    )
      return {
        error: `Trade row ${index + 1} needs a timestamp, numeric price and non-negative quantity.`,
      }
    if (side !== buyValue && side !== sellValue)
      return {
        error: `Trade row ${index + 1} has an unmapped side (${JSON.stringify(side) ?? "null"}). Check the buy and sell side values.`,
      }
    const start = Math.floor(time / width) * width
    const tradePrice = Number(comparableText(price))
    let bar = bars.get(start)
    if (!bar) {
      bar = {
        candle: [start, tradePrice, tradePrice, tradePrice, tradePrice],
        first: instant,
        last: instant,
        levels: new Map(),
      }
      bars.set(start, bar)
    }
    if (instant < bar.first) {
      bar.first = instant
      bar.candle[1] = tradePrice
    }
    if (instant >= bar.last) {
      bar.last = instant
      bar.candle[4] = tradePrice
    }
    bar.candle[2] = Math.max(bar.candle[2], tradePrice)
    bar.candle[3] = Math.min(bar.candle[3], tradePrice)
    const lower = step
      ? floorToInterval(toDecimal(price), step)
      : toDecimal(price)
    const literal = comparableText(lower)
    const key = literal.includes(".")
      ? literal.replace(/0+$/, "").replace(/\.$/, "")
      : literal
    let bucket = bar.levels.get(key)
    if (!bucket) {
      bucket = {
        price: Number(key),
        buy: toDecimal(0),
        sell: toDecimal(0),
        indices: [],
      }
      bar.levels.set(key, bucket)
    }
    const direction = side === buyValue ? "buy" : "sell"
    bucket[direction] = sumOf([bucket[direction], quantity])
    bucket.indices.push(index)
  }
  const levels: FootprintLevel[] = []
  const candles: number[][] = []
  for (const [time, bar] of bars) {
    if (config.showCandle !== false) candles.push(bar.candle)
    for (const [priceText, bucket] of bar.levels) {
      const buyText = comparableText(bucket.buy)
      const sellText = comparableText(bucket.sell)
      levels.push({
        time,
        price: bucket.price,
        priceText,
        buy: Number(buyText),
        sell: Number(sellText),
        buyText,
        sellText,
        total: sumOf([bucket.buy, bucket.sell]),
        indices: bucket.indices,
      })
    }
  }
  return { levels, candles }
}
