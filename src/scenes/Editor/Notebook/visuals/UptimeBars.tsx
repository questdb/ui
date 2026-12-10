import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import styled, { useTheme } from "styled-components"
import { useVirtualizer } from "@tanstack/react-virtual"
import type { VisualConfig } from "../CellChart/chartTypes"
import { pickOf, type Pick } from "../interactions/selection"
import { chartPickButtonProps } from "../interactions/chartClickFocus"
import { milliseconds, stateClock, stateDuration } from "./stateTime"
import {
  stateColor,
  stateMapping,
  bucketLanes,
  bucketState,
  latestStateByLane,
  uptimeByLane,
  type Bucket,
  type Segment,
  type StateLane,
  type StateMappings,
  type StateSegments,
} from "./stateSegments"
import { categoryLabelOfKey } from "../CellChart/categories"

// Uptime as a status page draws it: one row per lane with its current state,
// a bar per time bucket coloured by the worst state inside it, and the share
// of time up. Hovering a bar lists what happened in it.

const MAX_BARS = 90
const MIN_SLOT_PX = 5

const Root = styled.div`
  position: relative;
  height: 100%;
  overflow: auto;
  padding: 0.4rem 1.6rem 1.2rem;
  font-variant-numeric: tabular-nums;
`

const Summary = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.8rem 0 1rem;
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentMuted};
`

const Lanes = styled.div`
  position: relative;
`

const Lane = styled.div<{ $clickable: boolean }>`
  position: relative;
  padding: 1.2rem 0 1rem;
  cursor: ${({ $clickable }) => ($clickable ? "pointer" : "default")};

  &[data-lane-index]:not([data-lane-index="0"]) {
    border-top: 1px solid ${({ theme }) => theme.color.borderSubtle};
  }
`

const Head = styled.div`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.8rem;
`

const Name = styled.span`
  font-size: 1.35rem;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const Current = styled.span`
  font-size: 1.25rem;
  color: ${({ theme }) => theme.color.contentPrimary};
  display: inline-flex;
  gap: 0.6rem;
  align-items: center;
  white-space: nowrap;
`

const Bars = styled.div<{ $count: number; $gap: number }>`
  display: grid;
  grid-template-columns: repeat(${({ $count }) => $count}, 1fr);
  column-gap: ${({ $gap }) => $gap}px;
  height: 2.8rem;
`

const Bar = styled.i<{ $color: string; $active: boolean }>`
  display: block;
  border-radius: 1px;
  background: ${({ $color }) => $color};
  opacity: ${({ $active }) => ($active ? 0.55 : 1)};
  transition: opacity 80ms ease-out;
`

const Foot = styled.div`
  display: flex;
  align-items: center;
  gap: 1.2rem;
  margin-top: 0.6rem;
  font-size: 1.15rem;
  color: ${({ theme }) => theme.color.contentMuted};
  white-space: nowrap;

  span:first-child,
  span:last-child {
    white-space: normal;
    overflow-wrap: anywhere;
  }

  span:last-child {
    text-align: right;
  }

  hr {
    flex: 1;
    height: 0;
    margin: 0;
    border: 0;
    border-top: 1px solid ${({ theme }) => theme.color.borderDefault};
  }
`

const Card = styled.div`
  position: absolute;
  z-index: 3;
  top: calc(100% - 3.6rem);
  width: 26rem;
  padding: 1rem 1.2rem;
  border-radius: 0.6rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  background: ${({ theme }) => theme.color.surfaceRaised};
  box-shadow: 0 6px 20px ${({ theme }) => theme.color.shadowMedium};
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentPrimary};
  pointer-events: none;

  b {
    display: block;
    margin-bottom: 0.6rem;
    font-weight: 600;
  }

  p {
    margin: 0;
    color: ${({ theme }) => theme.color.contentSecondary};
  }

  ul {
    display: grid;
    grid-template-columns: auto 1fr auto;
    gap: 0.3rem 0.8rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: contents;
  }

  /* In a lane near the bottom of the pane the card opens above the bars, so
     it is not cut off at the pane's edge. */
  [data-card-above] > & {
    top: auto;
    bottom: calc(100% - 3.2rem);
  }
`

// Opens a lane's bucket card on the side of the lane with more room.
const placeCard = (event: React.MouseEvent<HTMLDivElement>) => {
  const lane = event.currentTarget
  const root = lane.closest('[data-hook="uptime-bars"]')
  if (!root) return
  const shown = lane.getBoundingClientRect()
  const view = root.getBoundingClientRect()
  lane.toggleAttribute(
    "data-card-above",
    view.bottom - shown.bottom < shown.top - view.top,
  )
}

const Dot = styled.span<{ $color: string }>`
  align-self: center;
  width: 0.8rem;
  height: 0.8rem;
  border-radius: 2px;
  background: ${({ $color }) => $color};
`

const spanLabel = (duration: bigint): string => {
  const ms = milliseconds(duration)
  if (ms < 60_000) return stateDuration(duration)
  const hours = ms / 3_600_000
  if (hours >= 48) return `${Math.round(hours / 24)} days`
  if (hours >= 1.5) return `${Math.round(hours)} hours`
  return `${Math.max(1, Math.round(ms / 60_000))} minutes`
}

const bucketTitle = (bucket: Bucket): string =>
  `${stateClock(bucket.from, true)} – ${stateClock(bucket.to, true)} UTC`

const useWidth = () => {
  const [node, setNode] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!node) {
      setWidth(0)
      return
    }
    const observer = new ResizeObserver(([entry]) =>
      setWidth(entry.contentRect.width),
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [node])
  return [setNode, node, width] as const
}

// A lane's bars re-render only when that lane's buckets or hovered bar
// change, not on every bar the pointer enters elsewhere.
const LaneBars = memo(function LaneBars({
  lane,
  buckets,
  count,
  gap,
  activeIndex,
  mappings,
  onEnter,
}: {
  lane: StateLane
  buckets: Bucket[]
  count: number
  gap: number
  activeIndex: number | null
  mappings: StateMappings
  onEnter: (lane: StateLane, index: number) => void
}) {
  const { color: colors } = useTheme()
  return (
    <Bars $count={count} $gap={gap}>
      {buckets.map((bucket, index) => {
        const state = bucketState(bucket, mappings)
        return (
          <Bar
            key={String(bucket.from)}
            $active={activeIndex === index}
            $color={
              state === null
                ? colors.borderDefault
                : stateColor(stateMapping(mappings, state), colors)
            }
            onMouseEnter={() => onEnter(lane, index)}
          />
        )
      })}
    </Bars>
  )
})

type Props = {
  // The segments, read by the visual's outcome (visualOutcome.ts).
  read: StateSegments
  visual: VisualConfig
  // What a click on a lane writes (undefined: nothing), and the click.
  pickLiteral?: (pick: Pick) => string | undefined
  onSelect?: (pick: Pick) => void
}

export const UptimeBars = ({ read, visual, pickLiteral, onSelect }: Props) => {
  const { color: colors } = useTheme()
  const [ref, scrollElement, width] = useWidth()
  const [hover, setHover] = useState<{ lane: StateLane; index: number } | null>(
    null,
  )
  const enterBar = useCallback(
    (lane: StateLane, index: number) =>
      setHover((previous) =>
        previous?.lane === lane && previous.index === index
          ? previous
          : { lane, index },
      ),
    [],
  )
  const lanesRef = useRef<HTMLDivElement>(null)
  const laneNames = read.lanes
  const laneKey = (index: number) => laneNames[index]
  const windowLanes = laneNames.length > 50
  const virtual = useVirtualizer({
    count: laneNames.length,
    enabled: windowLanes,
    getScrollElement: () => scrollElement,
    getItemKey: laneKey,
    estimateSize: () => 95,
    scrollMargin: lanesRef.current?.offsetTop ?? 36,
    overscan: 3,
  })
  const visible = windowLanes
    ? virtual.getVirtualItems().map(({ index, start }) => ({
        index,
        offset: start - virtual.options.scrollMargin,
      }))
    : laneNames.map((_, index) => ({ index, offset: undefined }))
  const barsWidth = Math.max(width - 32, 0)
  const count = Math.max(
    1,
    Math.min(
      Number(read.to - read.from),
      MAX_BARS,
      Math.max(10, Math.floor(barsWidth / MIN_SLOT_PX) || MAX_BARS),
    ),
  )
  const firstVisibleLane = visible[0]?.index ?? 0
  const lastVisibleLane = visible.at(-1)?.index ?? -1
  const segmentsByLane = useMemo(() => {
    const grouped = new Map<StateLane, Segment[]>()
    for (const segment of read.segments) {
      const lane = grouped.get(segment.lane)
      if (lane) lane.push(segment)
      else grouped.set(segment.lane, [segment])
    }
    return grouped
  }, [read])
  const lanes = useMemo(() => {
    const names = read.lanes.slice(firstVisibleLane, lastVisibleLane + 1)
    return bucketLanes(
      {
        ...read,
        lanes: names,
        segments: names.flatMap((name) => segmentsByLane.get(name) ?? []),
      },
      count,
    )
  }, [read, count, firstVisibleLane, lastVisibleLane, segmentsByLane])
  const mappings = useMemo(
    () => new Map(visual.stateMappings?.map((entry) => [entry.value, entry])),
    [visual.stateMappings],
  )
  const uptimes = useMemo(
    () => uptimeByLane(read.segments, mappings),
    [read, mappings],
  )
  const current = useMemo(() => latestStateByLane(read.segments), [read])
  // A lane is drawn from all of its rows, by its lane column; a click on it
  // selects only when they agree, so it is a button only then.
  const clickableLanes = useMemo(() => {
    const out = new Map<StateLane, Pick>()
    if (!pickLiteral) return out
    for (const [lane, rows] of read.laneRows) {
      const pick = pickOf(visual.source ?? 0, rows, read.laneColumn)
      if (pickLiteral(pick) !== undefined) out.set(lane, pick)
    }
    return out
  }, [read, pickLiteral])
  const span = spanLabel(read.to - read.from)
  const slot = barsWidth / count
  const gap = Math.max(1, Math.min(3, Math.round(slot * 0.4)))
  const nearNow =
    Math.abs(Date.now() - milliseconds(read.to)) <
    milliseconds(read.to - read.from) / count + 60_000

  return (
    <Root ref={ref} data-hook="uptime-bars">
      <Summary>
        <span>Uptime over {span}</span>
      </Summary>
      <Lanes
        ref={lanesRef}
        style={windowLanes ? { height: virtual.getTotalSize() } : undefined}
      >
        {visible.map(({ index: laneIndex, offset }) => {
          const lane = laneNames[laneIndex]
          const buckets = lanes.get(lane) ?? []
          const uptime = uptimes.get(lane) ?? null
          const state = current.get(lane)
          const mapping =
            state === undefined ? undefined : stateMapping(mappings, state)
          const active = hover?.lane === lane ? buckets[hover.index] : null
          const left =
            hover?.lane === lane
              ? Math.min(
                  Math.max(hover.index * slot - 120, 0),
                  Math.max(barsWidth - 260, 0),
                )
              : 0
          const pick = clickableLanes.get(lane)
          const activate = onSelect && pick ? () => onSelect(pick) : undefined
          return (
            <Lane
              key={laneKey(laneIndex)}
              data-lane-index={laneIndex}
              data-index={laneIndex}
              ref={windowLanes ? virtual.measureElement : undefined}
              style={
                offset === undefined
                  ? undefined
                  : { position: "absolute", top: offset, width: "100%" }
              }
              $clickable={Boolean(activate)}
              role={activate ? "button" : undefined}
              tabIndex={activate ? 0 : undefined}
              {...chartPickButtonProps(activate)}
              onKeyDown={
                activate &&
                ((event) => {
                  if (event.key !== "Enter" && event.key !== " ") return
                  event.preventDefault()
                  activate()
                })
              }
              onMouseEnter={placeCard}
              onMouseLeave={() => setHover(null)}
            >
              <Head>
                <Name>{categoryLabelOfKey(lane)}</Name>
                <Current>
                  <Dot $color={stateColor(mapping, colors)} />
                  {mapping?.label ||
                    (state === undefined ? "" : categoryLabelOfKey(state))}
                </Current>
              </Head>
              <LaneBars
                lane={lane}
                buckets={buckets}
                count={count}
                gap={gap}
                activeIndex={hover?.lane === lane ? hover.index : null}
                mappings={mappings}
                onEnter={enterBar}
              />
              <Foot>
                <span>
                  {nearNow
                    ? `${span} ago`
                    : `${stateClock(read.from, true)} UTC`}
                </span>
                <hr />
                <span>
                  {uptime === null
                    ? "— uptime"
                    : `${(uptime * 100).toFixed(uptime === 1 ? 0 : 2)} % uptime`}
                </span>
                <hr />
                <span>
                  {nearNow ? "Now" : `${stateClock(read.to, true)} UTC`}
                </span>
              </Foot>
              {uptime === null && (
                <small>Map a state to Up or Down to calculate uptime.</small>
              )}
              {active && (
                <Card style={{ left }}>
                  <b>{bucketTitle(active)}</b>
                  <BucketDetail bucket={active} mappings={mappings} />
                </Card>
              )}
            </Lane>
          )
        })}
      </Lanes>
    </Root>
  )
}

const BucketDetail = ({
  bucket,
  mappings,
}: {
  bucket: Bucket
  mappings: StateMappings
}) => {
  const { color: colors } = useTheme()
  const entries = [...bucket.time.entries()].sort((a, b) => Number(b[1] - a[1]))
  if (entries.length === 0) return <p>No data recorded.</p>
  return (
    <ul>
      {entries.map(([state, duration]) => (
        <li key={state}>
          <Dot $color={stateColor(stateMapping(mappings, state), colors)} />
          <span>
            {stateMapping(mappings, state)?.label || categoryLabelOfKey(state)}
          </span>
          <span>{stateDuration(duration)}</span>
        </li>
      ))}
    </ul>
  )
}
