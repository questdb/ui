import { paletteColor } from "../../../../theme/chartPalette"
import { visualColumnsOf } from "./visualCatalog"
import React, { useMemo } from "react"
import styled, { useTheme } from "styled-components"
import { RollingNumber } from "./RollingNumber"
import { Check } from "@phosphor-icons/react"
import { ButtonBase } from "../../../../components/Button"
import { pickOf, type Pick } from "../interactions/selection"
import { chartPickButtonProps } from "../interactions/chartClickFocus"
import {
  asDecimal,
  compareValues,
  quotientToFixed,
  sumOf,
  type Numeric,
} from "../../../../components/ResultGrid/highlight/comparable"
import { sparklineSample } from "../../../../utils/sparklineSample"
import {
  formatTargetOf,
  formatValue,
  MAX_FORMAT_DECIMALS,
  columnToneColor,
  toneTextColor,
  toneOf,
  type ColumnFormats,
} from "../../../../utils/formats/columnFormat"
import {
  columnIndex,
  missingColumnProblem,
  toLabel,
  toNumber,
  toTime,
  type StatementRows,
} from "./statementRows"
import type { RenderProblem } from "../renderReports"
import type { StatSeries, VisualConfig } from "../CellChart/chartTypes"
import { categoryLabel } from "../CellChart/categories"

type Tile = {
  label: string
  pick: Pick
  caption: string | null
  value: unknown
  change: number | null
  spark: number[]
  // Where each spark value sits across the tile: a series reading's time,
  // or an array element's position, with `extent` the array's last position.
  times?: number[]
  extent?: number
}

const Grid = styled.div<{ $count: number; $compact: boolean }>`
  display: grid;
  grid-template-columns: repeat(
    auto-fit,
    minmax(${({ $count }) => ($count > 4 ? "15rem" : "18rem")}, 1fr)
  );
  grid-auto-rows: ${({ $compact }) =>
    $compact ? "minmax(9rem, auto)" : "minmax(9rem, 1fr)"};
  align-content: ${({ $compact }) => ($compact ? "center" : "stretch")};
  flex: 1 0 auto;
`

// Tiles centre in the pane while they fit; once they overflow, the grid
// grows past the pane and scrolls from its first row instead of losing it
// above the top edge.
const Scroller = styled.div`
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: auto;
`

const TileRoot = styled(ButtonBase)<{
  $centred: boolean
  $interactive: boolean
}>`
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: ${({ $centred }) => ($centred ? "center" : "flex-start")};
  align-items: flex-start;
  gap: 0.2rem;
  padding: 1.2rem 1.6rem;
  min-width: 0;
  border: 0;
  text-align: left;
  cursor: ${({ $interactive }) => ($interactive ? "pointer" : "default")};
  background: ${({ theme }) => theme.color.surfaceInset};
  box-shadow:
    inset -1px 0 ${({ theme }) => theme.color.borderSubtle},
    inset 0 -1px ${({ theme }) => theme.color.borderSubtle};
  overflow: hidden;

  &&:focus-visible {
    outline-offset: -3px;
  }
`

const Label = styled.span`
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  max-width: 100%;
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentSecondary};

  > span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  > svg {
    flex-shrink: 0;
  }

  [aria-pressed="true"] & {
    color: ${({ theme }) => theme.color.contentPrimary};
    font-weight: 600;
  }
`

const Value = styled.span<{ $color?: string }>`
  position: relative;
  z-index: 1;
  font-size: clamp(2.2rem, 3.2vw, 3.6rem);
  font-weight: 600;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
  color: ${({ $color, theme }) => $color ?? theme.color.contentPrimary};
`

const Caption = styled.span`
  position: relative;
  z-index: 1;
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const Change = styled.span<{ $color: string }>`
  position: relative;
  z-index: 1;
  align-self: flex-start;
  font-size: 1.2rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: ${({ $color }) => $color};
`

const Spark = styled.svg`
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  width: 100%;
  height: 38%;
  opacity: 0.75;
  pointer-events: none;
`

const sparklineGeometryCache = new WeakMap<number[], string>()

// x follows `times` when given: from the first time to the last, or from 0
// to `extent` for array positions, so NULLs at either end of an array keep
// their width as in the grid's sparkline.
export const sparklineGeometry = (
  values: number[],
  times?: number[],
  extent?: number,
): string => {
  const cached = sparklineGeometryCache.get(values)
  if (!times && cached !== undefined) return cached
  const sample = sparklineSample(values)
  if (!sample) return ""
  const { indexes, scale, min, span } = sample
  const start = times && extent === undefined ? times[0] : 0
  const duration = times ? (extent ?? times[times.length - 1]) - start : 0
  const x = (i: number) =>
    times && duration > 0
      ? (times[i] - start) / duration
      : i / (values.length - 1)
  const points = indexes
    .map(
      (i) =>
        `${x(i) * 100},${28 - ((values[i] / scale - min / scale) / span) * 26}`,
    )
    .join(" ")
  if (!times) sparklineGeometryCache.set(values, points)
  return points
}

const Sparkline = ({
  values,
  times,
  extent,
  color,
}: {
  values: number[]
  times?: number[]
  extent?: number
  color: string
}) => {
  const id = useMemo(() => `spark-${Math.random().toString(36).slice(2)}`, [])
  const points = useMemo(
    () => sparklineGeometry(values, times, extent),
    [values, times, extent],
  )
  if (!points) return null
  // The fill closes under the line's own ends, leaving NULL ends empty.
  const firstX = points.slice(0, points.indexOf(","))
  const lastX = points.slice(points.lastIndexOf(" ") + 1).split(",")[0]
  return (
    <Spark viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon
        points={`${firstX},30 ${points} ${lastX},30`}
        fill={`url(#${id})`}
      />
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="1.4"
        vectorEffect="non-scaling-stroke"
      />
    </Spark>
  )
}

const MAX_STAT_TILES = 24

const statTileLimitNotice = (count: number): string | undefined => {
  return count > MAX_STAT_TILES
    ? `Showing ${MAX_STAT_TILES} of ${count.toLocaleString("en-US")} tiles.`
    : undefined
}

const LimitNotice = styled.span`
  padding: 0.4rem 1.6rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

export type StatTilesRead = {
  tiles: Tile[]
  valueName: string | null
  changeName?: string
  problems: RenderProblem[]
  // Why some rows have no tile.
  limitNotice?: string
}

type Reading = { row: number; value: number; time: number; nanos: number }

const numericReading = (raw: unknown, value: number): Numeric => {
  if (typeof raw === "string") return asDecimal(raw) ?? value
  if (typeof raw === "bigint") return raw
  return value
}

function seriesExtreme(
  rows: StatementRows,
  valueIdx: number,
  readings: Reading[],
  calculation: "min" | "max",
): unknown {
  const direction = calculation === "min" ? -1 : 1
  const preferredZero = calculation === "min" ? -0 : 0
  let best: Numeric | undefined
  let value: unknown
  for (const reading of readings) {
    const raw = rows.rows[reading.row][valueIdx]
    const numeric = numericReading(raw, reading.value)
    const order = best === undefined ? direction : compareValues(numeric, best)
    if (
      order === direction ||
      (order === 0 && Object.is(reading.value, preferredZero))
    ) {
      best = numeric
      value = typeof raw === "boolean" ? reading.value : raw
    }
  }
  return value
}

function seriesMean(
  rows: StatementRows,
  valueIdx: number,
  readings: Reading[],
): number | string | null {
  const values = readings.map(({ row, value }) =>
    numericReading(rows.rows[row][valueIdx], value),
  )
  const count = values.length
  const type = rows.columns[valueIdx].type.toUpperCase()
  const fixedPoint =
    type !== "FLOAT" && type !== "DOUBLE" && formatTargetOf(type) === "number"
  if (!fixedPoint && values.every((n) => typeof n === "number")) {
    return values.reduce((sum, n) => sum + n / count, 0)
  }

  const sum = sumOf(values)
  const countDigits = String(count).length
  // Keep guard digits for a repeating quotient so formatting can round it at
  // the requested scale, including percentages and small significant values.
  const scale =
    Math.max(MAX_FORMAT_DECIMALS + 2, sum.scale + countDigits + 4) + countDigits
  const mean = quotientToFixed(
    sum,
    { unscaled: BigInt(count), scale: 0 },
    scale,
  )
  return mean?.replace(/\.?0+$/, "") ?? null
}

function seriesTiles(
  rows: StatementRows,
  options: StatSeries,
  source: number,
  valueIdx: number,
  groupIdx: number,
  timeIdx: number,
): StatTilesRead {
  const valueName = rows.columns[valueIdx].name
  const groups = new Map<string | null, Reading[] | null>()
  rows.rows.forEach((row, index) => {
    const value = toNumber(row[valueIdx])
    const rawTime = row[timeIdx]
    const time = timeIdx < 0 ? index : toTime(rawTime)
    if (value === null || time === null || !Number.isFinite(time)) return
    // Date.parse truncates QuestDB's microsecond and nanosecond timestamps.
    const digits =
      typeof rawTime === "string" ? rawTime.match(/\.(\d+)/)?.[1] : undefined
    const nanos = digits ? Number(digits.slice(3, 9).padEnd(6, "0")) : 0
    const group =
      groupIdx < 0
        ? valueName
        : row[groupIdx] == null
          ? null
          : toLabel(row[groupIdx])
    let readings = groups.get(group)
    if (readings === undefined) {
      // Count omitted stations, but retain samples only for visible tiles.
      readings = groups.size < MAX_STAT_TILES ? [] : null
      groups.set(group, readings)
    }
    readings?.push({ row: index, value, time, nanos })
  })
  const tiles: Tile[] = []
  for (const [group, readings] of groups) {
    if (!readings) break
    if (timeIdx >= 0)
      readings.sort((a, b) => a.time - b.time || a.nanos - b.nanos)
    const first = readings[0],
      last = readings[readings.length - 1]
    const values = readings.map((r) => r.value)
    let value: unknown = rows.rows[last.row][valueIdx]
    switch (options.calculation) {
      case "mean":
        value = seriesMean(rows, valueIdx, readings)
        break
      case "min":
      case "max":
        value = seriesExtreme(rows, valueIdx, readings, options.calculation)
        break
    }
    const change =
      options.showChange && readings.length > 1 && first.value !== 0
        ? (last.value - first.value) / Math.abs(first.value)
        : null
    tiles.push({
      label: groupIdx < 0 ? valueName : categoryLabel(group),
      value,
      caption: null,
      change: change !== null && Number.isFinite(change) ? change : null,
      spark: options.showSparkline === false ? [] : values,
      ...(options.showSparkline !== false &&
        timeIdx >= 0 && {
          times: readings.map(
            (r) => r.time - first.time + (r.nanos - first.nanos) / 1e6,
          ),
        }),
      pick: pickOf(
        source,
        readings.map((r) => r.row),
        groupIdx,
      ),
    })
  }
  return {
    tiles,
    valueName,
    limitNotice: statTileLimitNotice(groups.size),
    problems: tiles.length
      ? []
      : [
          {
            message:
              "No numeric readings to display. Check the value and time columns.",
            severity: "error",
            structural: true,
          },
        ],
  }
}

/** The tiles a stat visual draws from its statements, read once. */
export const statTiles = (
  visual: VisualConfig,
  statements: (StatementRows | null)[],
): StatTilesRead => {
  const rows = statements[visual.source ?? 0]
  if (!rows || rows.rows.length === 0)
    return {
      tiles: [],
      valueName: null,
      problems: [
        {
          message: "The query returned no rows.",
          severity: "error",
          structural: true,
        },
      ],
    }
  const c = visualColumnsOf(visual, rows.columns)
  const valueIdx = columnIndex(rows, c.value)
  const labelIdx = columnIndex(rows, c.label)
  const captionIdx = columnIndex(rows, c.caption)
  const changeIdx = columnIndex(rows, c.change)
  if (valueIdx < 0)
    return {
      tiles: [],
      valueName: null,
      problems: [
        c.value === undefined
          ? {
              message: "Choose a value column.",
              severity: "error",
              structural: true,
            }
          : missingColumnProblem(rows, "value", c.value),
      ],
    }

  if (visual.statSeries) {
    const timeIdx = columnIndex(rows, c.time)
    for (const [name, index] of [
      [c.time, timeIdx],
      [c.label, labelIdx],
    ] as const) {
      if (name !== undefined && index < 0)
        return {
          tiles: [],
          valueName: null,
          problems: [
            {
              message: `Column ${JSON.stringify(name)} is missing from the result.`,
              severity: "error",
              structural: true,
            },
          ],
        }
    }
    return seriesTiles(
      rows,
      visual.statSeries,
      visual.source ?? 0,
      valueIdx,
      labelIdx,
      timeIdx,
    )
  }

  const historyIndex = columnIndex(rows, c.sparkline)
  const tiles = rows.rows.slice(0, MAX_STAT_TILES).map((row, index) => {
    const label =
      labelIdx >= 0 ? toLabel(row[labelIdx]) : rows.columns[valueIdx].name
    const history = row[historyIndex]
    // Each reading keeps its place in the array, as in the grid's sparkline.
    const spark: number[] = []
    const times: number[] = []
    const samples: unknown[] = Array.isArray(history) ? history : []
    samples.forEach((sample, position) => {
      const n = toNumber(sample)
      if (n === null) return
      spark.push(n)
      times.push(position)
    })
    return {
      label,
      pick: pickOf(visual.source ?? 0, [index], labelIdx),
      caption: captionIdx >= 0 ? toLabel(row[captionIdx]) : null,
      value: row[valueIdx],
      change: changeIdx >= 0 ? toNumber(row[changeIdx]) : null,
      spark,
      ...(spark.length > 1 && { times, extent: samples.length - 1 }),
    }
  })
  const limitNotice = statTileLimitNotice(
    rows.totalRowCount ?? rows.rows.length,
  )
  return {
    tiles,
    valueName: rows.columns[valueIdx].name,
    changeName: rows.columns[changeIdx]?.name,
    problems: [],
    ...(limitNotice ? { limitNotice } : {}),
  }
}

type Props = {
  // The tiles, read by the visual's outcome (visualOutcome.ts).
  read: StatTilesRead
  visual: VisualConfig
  formats: ColumnFormats
  queriesKey?: string
  // The SQL values the click's variable holds.
  selectedValues?: readonly string[]
  // What a click on a tile writes (undefined: nothing), and the click.
  pickLiteral?: (pick: Pick) => string | undefined
  onSelect?: (pick: Pick) => void
}

export const StatTiles = ({
  read,
  visual,
  formats,
  queriesKey,
  selectedValues,
  pickLiteral,
  onSelect,
}: Props) => {
  const theme = useTheme()
  const { tiles, valueName, changeName, limitNotice } = read
  const format = valueName ? formats[valueName] : undefined
  const changeFormat = changeName ? formats[changeName] : undefined
  const labelOccurrences = new Map<string, number>()
  return (
    <Scroller>
      {limitNotice && <LimitNotice role="status">{limitNotice}</LimitNotice>}
      <Grid
        $count={tiles.length}
        $compact={tiles.every((t) => t.spark.length < 2)}
        data-hook="stat-tiles"
      >
        {tiles.map((tile) => {
          const occurrence = labelOccurrences.get(tile.label) ?? 0
          labelOccurrences.set(tile.label, occurrence + 1)
          const tone = toneOf(tile.value, format)
          const changeTone =
            tile.change === null
              ? undefined
              : tile.change > 0
                ? "positive"
                : tile.change < 0
                  ? "negative"
                  : "muted"
          const sparkColor =
            changeTone && changeTone !== "muted"
              ? changeTone === "positive"
                ? theme.color.chartUp
                : theme.color.chartDown
              : paletteColor(theme.color, "blue")
          const text = formatValue(
            tile.value,
            format ?? { kind: "number" },
            visual.statSeries?.calculation === "mean" ? "auto" : "preserve",
          )
          const literal = pickLiteral?.(tile.pick)
          const activate =
            onSelect && literal !== undefined
              ? () => onSelect(tile.pick)
              : undefined
          const selected =
            activate !== undefined &&
            literal !== undefined &&
            selectedValues?.includes(literal) === true
          return (
            <TileRoot
              as={activate ? "button" : "div"}
              key={JSON.stringify([tile.label, occurrence])}
              $centred={tile.spark.length < 2}
              $interactive={Boolean(activate)}
              aria-pressed={selected}
              {...chartPickButtonProps(activate)}
              data-hook="stat-tile"
            >
              <Sparkline
                values={tile.spark}
                times={tile.times}
                extent={tile.extent}
                color={sparkColor}
              />
              <Label title={tile.label}>
                <span>{tile.label}</span>
                {selected && <Check size={12} weight="bold" aria-hidden />}
              </Label>
              <Value
                $color={tone ? columnToneColor(tone, theme.color) : undefined}
              >
                {visual.animateDigits ? (
                  <RollingNumber
                    key={queriesKey}
                    enabled
                    value={toNumber(tile.value)}
                    text={text}
                  />
                ) : (
                  text
                )}
              </Value>
              {tile.caption && <Caption>{tile.caption}</Caption>}
              {tile.change !== null && changeTone && (
                <Change
                  $color={
                    toneTextColor(changeTone, theme.color) ??
                    theme.color.contentMuted
                  }
                >
                  {tile.change > 0 ? "▲ " : tile.change < 0 ? "▼ " : ""}
                  {formatValue(
                    Math.abs(tile.change),
                    changeFormat ?? { kind: "percent" },
                  )}
                </Change>
              )}
            </TileRoot>
          )
        })}
      </Grid>
    </Scroller>
  )
}
