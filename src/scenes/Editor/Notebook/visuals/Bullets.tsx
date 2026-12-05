import { paletteColor } from "../../../../theme/chartPalette"
import { visualColumnsOf } from "./visualCatalog"
import React, { useMemo, useRef } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import styled, { keyframes, useTheme } from "styled-components"
import {
  formatValue,
  columnToneColor,
  toneTextColor,
  toneOf,
  type ColumnFormats,
  type Tone,
} from "../../../../utils/formats/columnFormat"
import {
  asDecimal,
  comparableText,
  differenceOf,
  productOf,
  quotientToFixed,
} from "../../../../components/ResultGrid/highlight/comparable"
import { withAlpha } from "../../../../theme"
import {
  columnIndex,
  toLabel,
  toNumber,
  type StatementRows,
} from "./statementRows"
import type { VisualConfig } from "../CellChart/chartTypes"
import { seriesHue } from "../CellChart/seriesColors"
import { measurementScale } from "./measurementScale"

// Each row's value against its target (a limit, a budget) on a shared scale:
// a bar coloured by the value format's thresholds, a marker for the target,
// and the use of the target in words, so the colour never has to be decoded.

const List = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  height: 100%;
  padding: 1rem 1.2rem;
  overflow: auto;
  font-variant-numeric: tabular-nums;
`

const Item = styled.div`
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  padding: 0.8rem 0.8rem 1rem;
  border-radius: 0.6rem;

  &:hover {
    background: ${({ theme }) => theme.color.interactionHover};
  }

  &:hover > [data-card] {
    display: block;
  }
`

// The card's figures for assistive technology, which cannot hover a row.
const Details = styled.dl`
  position: absolute;
  width: 1px;
  height: 1px;
  margin: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
`

// Opens a row's card on the side of the row with more room in the list.
const placeCard = (event: React.MouseEvent<HTMLDivElement>) => {
  const item = event.currentTarget
  const list = item.closest('[data-hook="bullets"]')
  if (!list) return
  const row = item.getBoundingClientRect()
  const view = list.getBoundingClientRect()
  item.toggleAttribute(
    "data-card-above",
    view.bottom - row.bottom < row.top - view.top,
  )
}

const Top = styled.div`
  display: flex;
  align-items: baseline;
  gap: 0.8rem;
  font-size: 1.3rem;
`

const Name = styled.span`
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const Status = styled.span<{ $color: string; $textColor: string }>`
  padding: 0.1rem 0.6rem;
  border-radius: 1rem;
  font-size: 1.05rem;
  font-weight: 600;
  color: ${({ $textColor }) => $textColor};
  background: ${({ $color }) => withAlpha($color, 0.12)};
`

const Figures = styled.span`
  margin-left: auto;
  color: ${({ theme }) => theme.color.contentPrimary};
  white-space: nowrap;

  small {
    font-size: 1.15rem;
    color: ${({ theme }) => theme.color.contentSecondary};
  }
`

const Track = styled.div`
  position: relative;
  height: 0.8rem;
  border-radius: 0.4rem;
  background: ${({ theme }) => theme.color.dataGrid};
`

const Fill = styled.i`
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 0.4rem;
  transition: width 300ms ease-out;
`

const Notch = styled.i`
  position: absolute;
  top: -0.2rem;
  bottom: -0.2rem;
  width: 1px;
  background: ${({ theme }) => theme.color.contentMuted};
  opacity: 0.6;
`

const Target = styled.i`
  position: absolute;
  top: -0.5rem;
  bottom: -0.5rem;
  width: 0.3rem;
  margin-left: -0.15rem;
  border-radius: 0.2rem;
  background: ${({ theme }) => theme.color.contentPrimary};
`

const cardIn = keyframes`
  from {
    opacity: 0;
    transform: translateY(-0.4rem);
  }
`

const Card = styled.div`
  position: absolute;
  z-index: 3;
  right: 0.8rem;
  top: calc(100% - 0.4rem);
  min-width: 18rem;
  padding: 0.8rem 1rem;
  border-radius: 0.6rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  background: ${({ theme }) => theme.color.surfaceRaised};
  box-shadow: 0 6px 20px ${({ theme }) => theme.color.shadowMedium};
  font-size: 1.2rem;
  pointer-events: none;
  /* Hidden cards take no room, so they add no scroll range to the list. */
  display: none;
  animation: ${cardIn} 120ms ease-out;

  @media (prefers-reduced-motion: reduce) {
    animation: none;
  }

  /* Near the bottom of the list the card opens upwards, so it is not cut off
     at the pane's edge. */
  [data-card-above] > & {
    top: auto;
    bottom: calc(100% - 0.4rem);
  }

  dl {
    display: grid;
    grid-template-columns: auto auto;
    gap: 0.3rem 1.6rem;
    margin: 0;
  }

  dt {
    color: ${({ theme }) => theme.color.contentSecondary};
  }

  dd {
    margin: 0;
    text-align: right;
    color: ${({ theme }) => theme.color.contentPrimary};
  }
`

const STATUS: Record<"positive" | "warning" | "negative", string> = {
  positive: "OK",
  warning: "Near limit",
  negative: "Breach",
}

const statusOf = (tone: Tone | undefined) =>
  tone === "positive" || tone === "warning" || tone === "negative"
    ? STATUS[tone]
    : undefined

const HUNDRED = { unscaled: BigInt(100), scale: 0 }

const bulletReading = (source: unknown) => {
  const position = toNumber(source)
  if (position === null) return null
  const raw =
    typeof source === "string"
      ? source.trim()
      : typeof source === "bigint"
        ? source
        : position
  const exact = asDecimal(raw)
  return exact && { raw, exact, position }
}

export type BulletRows = {
  rows: StatementRows
  valueIdx: number
  targetIdx: number
  labelIdx: number
}

/** The rows a bullet visual draws, or why it cannot. */
export const bulletRows = (
  visual: VisualConfig,
  rows: StatementRows | null,
): BulletRows | { error: string } => {
  if (!rows || rows.rows.length === 0)
    return { error: "The query returned no rows." }
  const c = visualColumnsOf(visual, rows.columns)
  const valueIdx = columnIndex(rows, c.value)
  const targetIdx = columnIndex(rows, c.target)
  const labelIdx = columnIndex(rows, c.label)
  if (valueIdx < 0)
    return {
      error: `value: column not found. Columns: ${rows.columns.map((x) => x.name).join(", ")}.`,
    }
  return { rows, valueIdx, targetIdx, labelIdx }
}

type Props = {
  // The rows, read by the visual's outcome (visualOutcome.ts).
  read: BulletRows
  visual: VisualConfig
  formats: ColumnFormats
}

export const Bullets = ({ read, visual, formats }: Props) => {
  const theme = useTheme()
  const listRef = useRef<HTMLDivElement>(null)
  const count = read.rows.rows.length
  const windowed = count > 50
  const window = useVirtualizer({
    count,
    enabled: windowed,
    getScrollElement: () => listRef.current,
    estimateSize: () => 54,
    overscan: 4,
    paddingStart: 10,
    paddingEnd: 10,
    gap: 4,
  })
  const extent = useMemo(() => {
    if (visual.max !== undefined) return visual.max
    let max = 1e-12
    const { rows, valueIdx, targetIdx } = read
    for (const row of rows.rows) {
      const value = toNumber(row[valueIdx]) ?? 0
      const target = targetIdx >= 0 ? (toNumber(row[targetIdx]) ?? 0) * 1.1 : 0
      max = Math.max(max, value, Math.min(target, Number.MAX_VALUE))
    }
    return max
  }, [read, visual.max])
  const { rows, valueIdx, targetIdx, labelIdx } = read
  const valueName = rows.columns[valueIdx].name
  const format = formats[valueName]
  const headroomScale = [valueIdx, targetIdx].some((i) =>
    /^(FLOAT|DOUBLE)$/i.test(rows.columns[i]?.type ?? ""),
  )
    ? "auto"
    : "preserve"
  const baseColor = seriesHue(
    theme.color,
    visual.baseColor,
    paletteColor(theme.color, "blue"),
  )
  const min = visual.min ?? 0
  const max = extent
  const scale = measurementScale(min, max)
  const pct = (value: number) => `${100 * (scale?.fraction(value) ?? 0)}%`
  const notches = (format?.thresholds ?? []).filter(
    (t) => t.value > min && t.value < max,
  )

  const positions = windowed
    ? window.getVirtualItems().map(({ index, start }) => ({ index, start }))
    : rows.rows.map((_, index) => ({ index, start: undefined }))
  const items = positions.map(({ index, start }) => {
    const row = rows.rows[index]
    const value = bulletReading(row[valueIdx])
    const target = bulletReading(row[targetIdx])
    const valueText = formatValue(value?.raw, format)
    const targetText = formatValue(target?.raw, format)
    const tone = toneOf(value?.raw, format)
    const color = tone ? columnToneColor(tone, theme.color) : baseColor
    const status = statusOf(tone)
    const statusTextColor =
      toneTextColor(tone, theme.color) ?? theme.color.contentPrimary
    const usedPercent = value && productOf(value.exact, HUNDRED)
    const usage = (decimals: number) => {
      if (!usedPercent || !target) return null
      const rounded = quotientToFixed(usedPercent, target.exact, decimals)
      return rounded === null ? null : `${formatValue(rounded, { decimals })}%`
    }
    const use = usage(0)
    const headroom =
      value && target
        ? comparableText(differenceOf(target.exact, value.exact))
        : null
    const name = labelIdx >= 0 ? toLabel(row[labelIdx]) : valueName
    const details = (
      <>
        <dt>{valueName}</dt>
        <dd>{valueText}</dd>
        {target !== null && (
          <>
            <dt>Limit</dt>
            <dd>{targetText}</dd>
            <dt>Used</dt>
            <dd>{usage(1) ?? "—"}</dd>
            <dt>Headroom</dt>
            <dd>{formatValue(headroom, format, headroomScale)}</dd>
          </>
        )}
        {notches.map((n) => (
          <React.Fragment key={n.value}>
            <dt>{statusOf(n.tone) ?? n.tone} from</dt>
            <dd>{formatValue(n.value, format)}</dd>
          </React.Fragment>
        ))}
      </>
    )
    return (
      <Item
        key={index}
        data-index={index}
        onMouseEnter={placeCard}
        ref={windowed ? window.measureElement : undefined}
        style={
          start === undefined
            ? undefined
            : {
                position: "absolute",
                left: "1.2rem",
                right: "1.2rem",
                top: start,
              }
        }
      >
        <Top>
          <Name>{name}</Name>
          {status && (
            <Status $color={color} $textColor={statusTextColor}>
              {status}
            </Status>
          )}
          <Figures>
            {value === null ? "No measurement" : valueText}
            {value !== null && target !== null && (
              <small> of {targetText}</small>
            )}
            {use !== null && <small> · {use}</small>}
          </Figures>
        </Top>
        <Track>
          {notches.map((n) => (
            <Notch key={n.value} style={{ left: pct(n.value) }} />
          ))}
          {value !== null && (
            <Fill style={{ width: pct(value.position), background: color }} />
          )}
          {target !== null && <Target style={{ left: pct(target.position) }} />}
        </Track>
        <Details>{details}</Details>
        <Card data-card aria-hidden>
          <dl>{details}</dl>
        </Card>
      </Item>
    )
  })
  return (
    <List
      ref={listRef}
      data-hook="bullets"
      style={windowed ? { padding: 0 } : undefined}
    >
      {windowed ? (
        <div
          style={{
            height: window.getTotalSize(),
            position: "relative",
            flexShrink: 0,
          }}
        >
          {items}
        </div>
      ) : (
        items
      )}
    </List>
  )
}
