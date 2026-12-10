import React, { useLayoutEffect, useRef } from "react"
import styled, { css } from "styled-components"
import { WarningIcon } from "@phosphor-icons/react"
import {
  formatValue,
  type ColumnFormat,
  type ColumnFormats,
} from "../../../../utils/formats/columnFormat"
import {
  asNumeric,
  comparableText,
  compareValues,
  differenceOf,
  midpointOf,
  type Numeric,
} from "../../../../components/ResultGrid/highlight/comparable"
import { withAlpha } from "../../../../theme"
import { columnIndex, toNumber, type StatementRows } from "./statementRows"
import {
  orderBookSidesProblem,
  type VisualColumns,
  type OrderBookConfig,
} from "../CellChart/chartTypes"
import { RollingNumber } from "./RollingNumber"
import { pickOf, type Pick } from "../interactions/selection"
import { chartPickButtonProps } from "../interactions/chartClickFocus"
import { maxOf } from "../../../../utils/values"

// Keep each price level's original row for interactions when sorting the ladder.

type Level = {
  price: Numeric
  rawPrice: string | number
  size: number
  rawSize: string | number
  total: number | string | null
  // A level is drawn from its original result row, by its price.
  pick: Pick
}

type Side = { levels: Level[] }

export type OrderBookRead = {
  asks: Side
  bids: Side
  partial: boolean
  priceName?: string
  sizeName?: string
  totalName?: string
  problem?: string
}

// A ladder lists the levels nearest the spread; deeper levels of an unlimited
// book would only cost render time on every refresh.
export const MAX_ORDER_BOOK_LEVELS = 200

const shownLevels = (side: Side) => side.levels.slice(0, MAX_ORDER_BOOK_LEVELS)

const levelLimitNotice = (side: Side, name: "asks" | "bids") =>
  side.levels.length > MAX_ORDER_BOOK_LEVELS
    ? `Showing the first ${MAX_ORDER_BOOK_LEVELS.toLocaleString()} of ${side.levels.length.toLocaleString()} ${name}.`
    : undefined

const Root = styled.div`
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  font-family: ${({ theme }) => theme.font};
  font-size: 1.25rem;
  font-variant-numeric: tabular-nums;
  color: ${({ theme }) => theme.color.contentPrimary};
`

const Grid = css<{ $cols: number }>`
  display: grid;
  grid-template-columns: ${({ $cols }) =>
    $cols === 3 ? "1.1fr 1fr 1fr" : "1.1fr 1fr"};
  align-items: center;
  column-gap: 1.2rem;
  padding: 0 1.2rem;

  > span:not(:first-of-type) {
    text-align: right;
  }
`

const Head = styled.div<{ $cols: number }>`
  ${Grid}
  flex: 0 0 auto;
  height: 2.6rem;
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: 1.1rem;
  border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
`

const Ladder = styled.div`
  --mid-height: 3.6rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  overscroll-behavior: contain;
  scrollbar-width: thin;
`

const SideRows = styled.div`
  --level-height: 2.2rem;
  position: relative;
  min-height: calc((100% - var(--mid-height)) / 2);

  &:first-child {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
  }
`

const Row = styled.div<{
  $cols: number
  $side: "ask" | "bid"
  $clickable: boolean
}>`
  ${Grid}
  position: relative;
  height: var(--level-height);
  cursor: ${({ $clickable }) => ($clickable ? "pointer" : "default")};
  width: 100%;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;

  &:focus-visible {
    outline: 1px solid ${({ theme }) => theme.color.contentAccent};
    outline-offset: -1px;
  }

  > span {
    position: relative;
    z-index: 1;
  }

  > span:first-of-type {
    color: ${({ $side, theme }) =>
      theme.mode === "light"
        ? $side === "ask"
          ? theme.color.dataNegative
          : theme.color.dataPositive
        : $side === "ask"
          ? theme.color.chartDown
          : theme.color.chartUp};
  }

  > span:nth-of-type(3) {
    color: ${({ theme }) => theme.color.contentSecondary};
  }

  &:hover {
    background: ${({ theme }) => theme.color.interactionHover};
  }
`

const DepthBars = styled.div<{ $side: "ask" | "bid" }>`
  position: absolute;
  z-index: 1;
  inset-inline: 0;
  ${({ $side }) => ($side === "ask" ? "bottom: 0" : "top: 0")};
  display: flex;
  flex-direction: ${({ $side }) =>
    $side === "ask" ? "column-reverse" : "column"};
  pointer-events: none;
`

const Depth = styled.i<{ $side: "ask" | "bid" }>`
  height: var(--level-height);
  box-sizing: border-box;
  border-block: 1px solid transparent;
  background: ${({ $side, theme }) =>
    withAlpha(
      $side === "ask" ? theme.color.chartDown : theme.color.chartUp,
      0.13,
    )};
  background-clip: padding-box;
  @media (prefers-reduced-motion: no-preference) {
    transition: width 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
`

const Mid = styled.div`
  position: sticky;
  top: 0;
  bottom: 0;
  z-index: 2;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 1.2rem;
  height: var(--mid-height);
  padding: 0 1.2rem;
  align-items: center;
  background: ${({ theme }) => theme.color.surfaceInset};
  border-block: 1px solid ${({ theme }) => theme.color.borderSubtle};
`

const MidPrice = styled.span`
  font-size: 1.7rem;
  font-weight: 600;
  white-space: nowrap;

  [data-direction="up"] {
    color: ${({ theme }) => theme.color.dataPositive};
  }

  [data-direction="down"] {
    color: ${({ theme }) => theme.color.dataNegative};
  }
`

const SpreadText = styled.span`
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: 1.15rem;

  b {
    font-weight: 600;
    color: ${({ theme }) => theme.color.contentPrimary};
  }
`

const Empty = styled.div`
  padding: 0.8rem 1.2rem;
  color: ${({ theme }) => theme.color.contentMuted};
`

const partialNotice =
  "Partial data. Best bid, best ask and spread are based on the rows received."

const PartialNotice = styled.div`
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.4rem 1.2rem;
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentSecondary};

  svg {
    flex-shrink: 0;
    color: ${({ theme }) => theme.color.statusWarning};
  }
`

/** Split one statement by its side column, preserving the original row indices for clicks. */
export const orderBookRead = (
  statements: (StatementRows | null)[],
  columns?: VisualColumns,
  book?: OrderBookConfig,
  source = 0,
): OrderBookRead => {
  const rows = statements[source]
  const read: OrderBookRead = {
    asks: { levels: [] },
    bids: { levels: [] },
    partial: !!rows?.partial,
  }
  if (!rows) return { ...read, problem: `Q${source + 1} has no result.` }
  if (!rows.rows.length) return read
  const sideIdx = columnIndex(rows, book ? book.side : "side")
  if (sideIdx < 0) return { ...read, problem: "Choose a side column." }
  const askValue = book?.askValue ?? "sell"
  const bidValue = book?.bidValue ?? "buy"
  const sideProblem = orderBookSidesProblem(book)
  if (sideProblem) return { ...read, problem: sideProblem }
  const priceIdx = columnIndex(
    rows,
    columns?.price ?? (book ? undefined : "price"),
  )
  const sizeIdx = columnIndex(
    rows,
    columns?.size ?? (book ? undefined : "size"),
  )
  if (priceIdx < 0 || sizeIdx < 0) {
    const roles = [priceIdx < 0 && "price", sizeIdx < 0 && "size"]
      .filter(Boolean)
      .join(" and ")
    return { ...read, problem: `Choose a column for ${roles}.` }
  }
  const totalIdx = columnIndex(rows, book ? book.total : "total")
  if (book?.total && totalIdx < 0)
    return { ...read, problem: `Missing total column "${book.total}".` }
  read.priceName = rows.columns[priceIdx].name
  read.sizeName = rows.columns[sizeIdx].name
  read.totalName = rows.columns[totalIdx]?.name
  rows.rows.forEach((row, index) => {
    if (row[sideIdx] == null) return
    const side = String(row[sideIdx])
    if (side !== askValue && side !== bidValue) return
    const rawPrice = row[priceIdx]
    const rawSize = row[sizeIdx]
    if (
      (typeof rawPrice !== "string" && typeof rawPrice !== "number") ||
      (typeof rawSize !== "string" && typeof rawSize !== "number")
    )
      return
    const price = asNumeric(rawPrice)
    const size = toNumber(rawSize)
    if (price === null || size === null) return
    const total = row[totalIdx]
    const target = side === askValue ? read.asks : read.bids
    target.levels.push({
      price,
      rawPrice,
      size,
      rawSize,
      pick: pickOf(source, [index], priceIdx),
      total:
        typeof total === "number" || typeof total === "string" ? total : null,
    })
  })
  read.asks.levels.sort((a, b) => compareValues(a.price, b.price))
  read.bids.levels.sort((a, b) => compareValues(b.price, a.price))
  return read
}

type Props = {
  // Both sides, read by the visual's outcome (visualOutcome.ts).
  read: OrderBookRead
  formats: ColumnFormats
  animateDigits?: boolean
  queriesKey?: string
  // What a click on a level writes (undefined: nothing), and the click. An
  // unbound click selects the price; a bound one reads from its own side.
  pickLiteral?: (pick: Pick) => string | undefined
  onSelect?: (pick: Pick) => void
}

export const OrderBook = ({
  read,
  formats,
  animateDigits = false,
  queriesKey,
  pickLiteral,
  onSelect,
}: Props) => {
  const { asks, bids, priceName, sizeName, totalName } = read
  const ladderRef = useRef<HTMLDivElement | null>(null)
  const midRef = useRef<HTMLDivElement | null>(null)
  const asksRef = useRef<HTMLDivElement | null>(null)

  const priceFormat: ColumnFormat = (priceName && formats[priceName]) || {
    kind: "number",
  }
  const sizeFormat: ColumnFormat = (sizeName && formats[sizeName]) || {
    compact: true,
  }
  const totalFormat = (totalName && formats[totalName]) || sizeFormat
  const cols = totalName ? 3 : 2
  const depthOf = (l: Level) => toNumber(l.total) ?? l.size
  const shownAsks = shownLevels(asks)
  const shownBids = shownLevels(bids)
  const asksNotice = levelLimitNotice(asks, "asks")
  const bidsNotice = levelLimitNotice(bids, "bids")
  const maxDepth = Math.max(
    maxOf(shownAsks.map(depthOf)),
    maxOf(shownBids.map(depthOf)),
    1e-12,
  )
  const bestAsk = asks.levels[0]?.price
  const bestBid = bids.levels[0]?.price
  const spread =
    bestAsk !== undefined && bestBid !== undefined
      ? comparableText(differenceOf(bestAsk, bestBid))
      : null
  const mid =
    bestAsk !== undefined && bestBid !== undefined
      ? midpointOf(bestAsk, bestBid)
      : null
  const midText = mid === null ? "—" : comparableText(mid)
  const midNumber = Number(midText)

  useLayoutEffect(() => {
    const ladder = ladderRef.current
    const midRow = midRef.current
    const askRows = asksRef.current
    if (!ladder || !midRow || !askRows) return

    // The sticky mid row can already be pinned to an edge. Its natural
    // position in the ladder is the end of the asks.
    const centre = () =>
      Math.max(
        0,
        askRows.offsetHeight - (ladder.clientHeight - midRow.offsetHeight) / 2,
      )
    let following = true
    let lastCentre = 0
    const followSpread = () => {
      if (!following || !ladder.clientHeight) return
      ladder.scrollTop = centre()
      lastCentre = ladder.scrollTop
    }
    const onScroll = () => {
      // A shrinking book can clamp our last scroll position before resize
      // observers run. Only scrolling away from the spread pauses following.
      const clamped = Math.min(
        lastCentre,
        ladder.scrollHeight - ladder.clientHeight,
      )
      if (Math.abs(ladder.scrollTop - centre()) <= 1) following = true
      else if (Math.abs(ladder.scrollTop - clamped) > 1) following = false
    }
    followSpread()
    const observer = new ResizeObserver(followSpread)
    observer.observe(ladder)
    observer.observe(askRows)
    observer.observe(midRow)
    ladder.addEventListener("scroll", onScroll)
    return () => {
      observer.disconnect()
      ladder.removeEventListener("scroll", onScroll)
    }
  }, [queriesKey])

  // The mid bar sticks to the ladder edge a keyboard user scrolls towards, so
  // focus scrolling can land a level under it: move that level past the bar.
  const revealFocusedLevel = (event: React.FocusEvent<HTMLDivElement>) => {
    const ladder = ladderRef.current
    const midRow = midRef.current
    const level = event.target
    // Only a level row moves: the ladder itself takes focus as a scroll
    // container, and the mid bar is not a level.
    if (!ladder || !midRow || level === ladder || midRow.contains(level)) return
    const shown = level.getBoundingClientRect()
    const bar = midRow.getBoundingClientRect()
    if (shown.bottom <= bar.top || shown.top >= bar.bottom) return
    const view = ladder.getBoundingClientRect()
    const pinnedToTop = bar.top - view.top < view.bottom - bar.bottom
    ladder.scrollTop += pinnedToTop
      ? shown.top - bar.bottom
      : shown.bottom - bar.top
  }

  // A price repeated in an unaggregated book is a separate row: key it by
  // occurrence, so React keeps every one.
  const occurrences = new Map<string, number>()
  const row = (level: Level, side: "ask" | "bid") => {
    const priceKey = `${side}:${String(level.rawPrice)}`
    const occurrence = occurrences.get(priceKey) ?? 0
    occurrences.set(priceKey, occurrence + 1)
    const activate =
      onSelect && pickLiteral?.(level.pick) !== undefined
        ? () => onSelect(level.pick)
        : undefined
    const price = formatValue(level.rawPrice, priceFormat)
    const size = formatValue(level.rawSize, sizeFormat)
    const total = cols === 3 ? formatValue(level.total, totalFormat) : undefined
    return (
      <Row
        as={activate ? "button" : "div"}
        type={activate ? "button" : undefined}
        // Colour and position tell the sides apart; a button's name says it.
        aria-label={
          activate
            ? `${side === "ask" ? "Ask" : "Bid"} ${price}, size ${size}${
                total === undefined ? "" : `, total ${total}`
              }`
            : undefined
        }
        key={occurrence === 0 ? priceKey : `${priceKey}:${occurrence}`}
        $cols={cols}
        $side={side}
        $clickable={activate !== undefined}
        {...chartPickButtonProps(activate)}
        data-hook={`order-book-${side}`}
      >
        <span>{price}</span>
        <span>{size}</span>
        {total !== undefined && <span>{total}</span>}
      </Row>
    )
  }

  // Quotes can move between ranks. Keep each bar at its distance from the
  // spread while the clickable rows above it keep their price identity.
  const depthBars = (levels: Level[], side: "ask" | "bid") => (
    <DepthBars key={queriesKey} $side={side} aria-hidden="true">
      {levels.map((level, rank) => {
        const width = `${(depthOf(level) / maxDepth) * 100}%`
        return (
          <Depth
            // eslint-disable-next-line react/no-array-index-key -- distance from the spread identifies the bar
            key={rank}
            data-hook={`order-book-${side}-depth`}
            $side={side}
            style={{ width, maxWidth: width }}
          />
        )
      })}
    </DepthBars>
  )

  return (
    <Root data-hook="order-book">
      {read.partial && (
        <PartialNotice role="status">
          <WarningIcon size={15} aria-hidden="true" />
          {partialNotice}
        </PartialNotice>
      )}
      <Head $cols={cols}>
        <span>Price</span>
        <span>Size</span>
        {cols === 3 && <span>Total</span>}
      </Head>
      <Ladder ref={ladderRef} onFocus={revealFocusedLevel}>
        <SideRows ref={asksRef}>
          {depthBars(shownAsks, "ask")}
          {asks.levels.length === 0 ? (
            <Empty>No asks</Empty>
          ) : (
            <>
              {asksNotice && <Empty>{asksNotice}</Empty>}
              {[...shownAsks].reverse().map((l) => row(l, "ask"))}
            </>
          )}
        </SideRows>
        <Mid ref={midRef}>
          <MidPrice data-hook="order-book-mid-price">
            <RollingNumber
              key={`${queriesKey ?? ""}:${animateDigits}`}
              value={mid}
              text={mid === null ? midText : formatValue(midText, priceFormat)}
              enabled={animateDigits}
              showDirection
            />
          </MidPrice>
          <SpreadText>
            Spread{" "}
            <b>{spread === null ? "—" : formatValue(spread, priceFormat)}</b>
            {spread !== null && midNumber
              ? ` · ${((Number(spread) / midNumber) * 10_000).toFixed(1)} bps`
              : ""}
          </SpreadText>
        </Mid>
        <SideRows>
          {depthBars(shownBids, "bid")}
          {bids.levels.length === 0 ? (
            <Empty>No bids</Empty>
          ) : (
            <>
              {shownBids.map((l) => row(l, "bid"))}
              {bidsNotice && <Empty>{bidsNotice}</Empty>}
            </>
          )}
        </SideRows>
      </Ladder>
    </Root>
  )
}

/** What a ladder drew from its read, and each side's problems. */
export const orderBookDrawn = ({
  asks,
  bids,
  partial,
  problem,
}: OrderBookRead) => {
  return {
    drawn: {
      asks: shownLevels(asks).length,
      bids: shownLevels(bids).length,
    },
    problems: [
      ...[
        partial ? partialNotice : undefined,
        levelLimitNotice(asks, "asks"),
        levelLimitNotice(bids, "bids"),
      ]
        .filter((notice): notice is string => notice !== undefined)
        .map((message) => ({ message, severity: "warning" as const })),
      ...(problem ? [{ message: problem, severity: "error" as const }] : []),
    ],
  }
}
