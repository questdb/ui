import React, { useEffect, useState } from "react"
import styled, { css, keyframes } from "styled-components"
import { withAlpha } from "../../theme"
import type { FeatureVisualKind } from "./types"

type Props = {
  kind: Exclude<FeatureVisualKind, "dashboards">
}

const isReducedMotion = () =>
  typeof window !== "undefined" &&
  Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)

const Stage = styled.div`
  width: 100%;
  height: 100%;
  padding: clamp(1.2rem, 2.2vh, 1.8rem) clamp(1.2rem, 1.8vw, 1.8rem);
  background: ${({ theme }) => theme.color.surfaceInset};
  font-family: ${({ theme }) => theme.font};
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0;
  overflow: hidden;
  user-select: none;
  pointer-events: none;

  @media (max-width: 900px) {
    padding: 0.8rem 1rem;
  }
`

// ─────────────────────────────────────────────────────────────────────────────
// 1. COLD STORAGE v2 (Enterprise 5.0.0)
// Exact vertical alignment:
// - Tier grid uses 30fr | 2% gap | 68fr -> Hot center = 15%, Cold Feb center = 66%
// - Routing gutter sits between WAL bar and tiers with connectors at 15% and 66%
//   so animated packets travel strictly along clean connectors, never over text.
// ─────────────────────────────────────────────────────────────────────────────

const packetDrop = keyframes`
  0% {
    top: 0%;
    opacity: 0;
  }
  15% {
    opacity: 1;
  }
  85% {
    opacity: 1;
  }
  100% {
    top: calc(100% - 6px);
    opacity: 0;
  }
`

const compactionScan = keyframes`
  0% {
    top: -28%;
    opacity: 0;
  }
  15% {
    opacity: 1;
  }
  85% {
    opacity: 1;
  }
  100% {
    top: 105%;
    opacity: 0;
  }
`

const WalBar = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.7rem 1.2rem;
  border-radius: 0.7rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
`

const WalTitle = styled.span`
  font-size: clamp(1.05rem, 1.05vw, 1.2rem);
  font-weight: 700;
  color: ${({ theme }) => theme.color.contentPrimary};
  white-space: nowrap;
`

const WalMeta = styled.span`
  font-size: clamp(0.95rem, 0.95vw, 1.1rem);
  font-weight: 500;
  color: ${({ theme }) => theme.color.contentMuted};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const RoutingGutter = styled.div`
  flex: 0 0 auto;
  position: relative;
  height: clamp(2.4rem, 3.4vh, 3.2rem);
  width: 100%;
`

const VerticalConnector = styled.div<{ $left: string; $accent?: boolean }>`
  position: absolute;
  top: 0;
  bottom: 0;
  left: ${({ $left }) => $left};
  width: 2px;
  transform: translateX(-50%);
  background: ${({ theme, $accent }) =>
    $accent
      ? withAlpha(theme.color.contentAccent, 0.45)
      : theme.color.borderDefault};

  &::after {
    content: "";
    position: absolute;
    bottom: -1px;
    left: 50%;
    transform: translateX(-50%);
    border-left: 4px solid transparent;
    border-right: 4px solid transparent;
    border-top: 5px solid
      ${({ theme, $accent }) =>
        $accent ? theme.color.contentAccent : theme.color.contentMuted};
  }
`

const ConnectorLabel = styled.span<{ $left: string; $accent?: boolean }>`
  position: absolute;
  top: 50%;
  left: calc(${({ $left }) => $left} + 0.8rem);
  transform: translateY(-50%);
  font-size: clamp(0.9rem, 0.9vw, 1.05rem);
  font-weight: 600;
  white-space: nowrap;
  color: ${({ theme, $accent }) =>
    $accent ? theme.color.contentAccent : theme.color.contentMuted};
`

const TravelDot = styled.span<{
  $accent?: boolean
  $active: boolean
  $duration: string
}>`
  position: absolute;
  left: 50%;
  top: 0;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  transform: translateX(-50%);
  background: ${({ theme, $accent }) =>
    $accent ? theme.color.contentAccent : theme.color.contentSecondary};
  box-shadow: 0 0 8px
    ${({ theme, $accent }) =>
      withAlpha(
        $accent ? theme.color.contentAccent : theme.color.contentSecondary,
        0.75,
      )};
  opacity: 0;
  ${({ $active, $duration }) =>
    $active &&
    css`
      animation: ${packetDrop} ${$duration} ease-in-out infinite;
    `}

  @media (prefers-reduced-motion: reduce) {
    animation: none;
    top: 42%;
    opacity: ${({ $active }) => ($active ? 0.8 : 0)};
  }
`

const TierGrid = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: 30fr 68fr;
  gap: 2%;
`

const TierCard = styled.div<{ $cold?: boolean }>`
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.7rem;
  padding: clamp(0.8rem, 1.3vh, 1.1rem);
  border-radius: 0.8rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border: 1px solid
    ${({ theme, $cold }) =>
      $cold
        ? withAlpha(theme.color.borderAccent, 0.75)
        : theme.color.borderDefault};
`

const TierHeader = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
`

const TierTitle = styled.span<{ $accent?: boolean }>`
  font-size: clamp(1rem, 1vw, 1.15rem);
  font-weight: 700;
  color: ${({ theme, $accent }) =>
    $accent ? theme.color.contentPrimary : theme.color.contentSecondary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const OptInPill = styled.span`
  flex: 0 0 auto;
  font-size: clamp(0.85rem, 0.85vw, 0.95rem);
  font-weight: 700;
  padding: 0.15rem 0.65rem;
  border-radius: 999px;
  background: ${({ theme }) => withAlpha(theme.color.actionPrimary, 0.18)};
  border: 1px solid ${({ theme }) => theme.color.borderAccent};
  color: ${({ theme }) => theme.color.contentAccent};
  white-space: nowrap;
`

const HotList = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0.55rem;
`

const HotRow = styled.div<{ $active?: boolean }>`
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0 0.85rem;
  border-radius: 0.5rem;
  background: ${({ theme, $active }) =>
    $active
      ? withAlpha(theme.color.actionPrimary, 0.16)
      : theme.color.surfaceBase};
  border: 1px solid
    ${({ theme, $active }) =>
      $active ? theme.color.borderAccent : theme.color.borderSubtle};
  font-size: clamp(0.95rem, 0.95vw, 1.08rem);
  font-weight: ${({ $active }) => ($active ? 600 : 500)};
  color: ${({ theme, $active }) =>
    $active ? theme.color.contentPrimary : theme.color.contentSecondary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const HotLiveDot = styled.span`
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: ${({ theme }) => theme.color.contentAccent};
`

const ColdPartitionsGrid = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.7rem;
`

const ColdPartitionCard = styled.div<{
  $state: "idle" | "writing" | "delta" | "compacting" | "compacted"
}>`
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.65rem 0.7rem;
  border-radius: 0.6rem;
  background: ${({ theme, $state }) =>
    $state === "compacting"
      ? withAlpha(theme.color.actionPrimary, 0.14)
      : $state === "compacted"
        ? withAlpha(theme.color.chartUp, 0.1)
        : theme.color.surfaceBase};
  border: 1px solid
    ${({ theme, $state }) =>
      $state === "writing" || $state === "delta" || $state === "compacting"
        ? theme.color.contentAccent
        : $state === "compacted"
          ? theme.color.chartUp
          : theme.color.borderSubtle};
  transition:
    background-color 240ms ease,
    border-color 240ms ease;
`

const PartitionHead = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
`

const PartitionMonth = styled.span`
  font-size: clamp(0.98rem, 0.98vw, 1.12rem);
  font-weight: 700;
  color: ${({ theme }) => theme.color.contentPrimary};
  white-space: nowrap;
`

const PinnedChip = styled.span<{ $highlight?: boolean }>`
  flex: 0 0 auto;
  font-size: clamp(0.8rem, 0.8vw, 0.9rem);
  font-weight: 700;
  padding: 0.1rem 0.48rem;
  border-radius: 999px;
  background: ${({ theme, $highlight }) =>
    $highlight
      ? withAlpha(theme.color.chartUp, 0.2)
      : theme.color.surfaceRaised};
  border: 1px solid
    ${({ theme, $highlight }) =>
      $highlight
        ? withAlpha(theme.color.chartUp, 0.5)
        : theme.color.borderDefault};
  color: ${({ theme, $highlight }) =>
    $highlight ? theme.color.chartUp : theme.color.contentSecondary};
  white-space: nowrap;
  transition:
    background-color 240ms ease,
    border-color 240ms ease,
    color 240ms ease;
`

const ParquetStripes = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 0.45rem;
`

const ParquetStripe = styled.div<{ $compacted?: boolean; $width: string }>`
  height: 0.55rem;
  width: ${({ $width }) => $width};
  border-radius: 999px;
  background: ${({ theme, $compacted }) =>
    $compacted
      ? withAlpha(theme.color.chartUp, 0.42)
      : withAlpha(theme.color.contentMuted, 0.28)};
  transition: background-color 260ms ease;
`

const PartitionSlot = styled.div<{
  $tone: "muted" | "delta" | "compacting" | "compacted"
}>`
  flex: 0 0 auto;
  height: 2.2rem;
  padding: 0 0.5rem;
  border-radius: 0.4rem;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: clamp(0.82rem, 0.85vw, 0.95rem);
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  background: ${({ theme, $tone }) =>
    $tone === "delta"
      ? theme.color.actionPrimary
      : $tone === "compacting"
        ? withAlpha(theme.color.actionPrimary, 0.22)
        : $tone === "compacted"
          ? withAlpha(theme.color.chartUp, 0.18)
          : withAlpha(theme.color.surfaceRaised, 0.7)};
  color: ${({ theme, $tone }) =>
    $tone === "delta"
      ? theme.color.contentInverse
      : $tone === "compacting"
        ? theme.color.contentAccent
        : $tone === "compacted"
          ? theme.color.chartUp
          : theme.color.contentMuted};
  border: 1px solid
    ${({ theme, $tone }) =>
      $tone === "delta"
        ? theme.color.actionPrimary
        : $tone === "compacting"
          ? theme.color.borderAccent
          : $tone === "compacted"
            ? withAlpha(theme.color.chartUp, 0.45)
            : theme.color.borderSubtle};
  transition:
    background-color 220ms ease,
    color 220ms ease,
    border-color 220ms ease;
`

const CompactionBeam = styled.div`
  position: absolute;
  left: 0;
  right: 0;
  height: 28%;
  background: ${({ theme }) =>
    `linear-gradient(180deg, ${withAlpha(theme.color.contentAccent, 0)}, ${withAlpha(theme.color.contentAccent, 0.45)}, ${withAlpha(theme.color.contentAccent, 0)})`};
  animation: ${compactionScan} 1.4s ease-in-out infinite;
  pointer-events: none;

  @media (prefers-reduced-motion: reduce) {
    display: none;
  }
`

const PitrBar = styled.div`
  flex: 0 0 auto;
  margin-top: 1rem;
  padding: 0.65rem 1.1rem;
  border-radius: 0.7rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  display: flex;
  align-items: center;
  gap: 1.2rem;
`

const PitrTag = styled.span`
  flex: 0 0 auto;
  font-size: clamp(0.95rem, 0.95vw, 1.08rem);
  font-weight: 700;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const PitrTrackArea = styled.div`
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
`

const PitrLabelsRow = styled.div`
  position: relative;
  height: 1.3rem;
  width: 100%;
`

const PitrLabel = styled.span<{ $left: string; $accent?: boolean }>`
  position: absolute;
  top: 0;
  left: ${({ $left }) => $left};
  transform: translateX(-50%);
  font-size: clamp(0.82rem, 0.85vw, 0.95rem);
  font-weight: 700;
  white-space: nowrap;
  color: ${({ theme, $accent }) =>
    $accent ? theme.color.contentAccent : theme.color.contentSecondary};
  transition: left 600ms cubic-bezier(0.22, 1, 0.36, 1);
`

const PitrRail = styled.div`
  position: relative;
  height: 0.4rem;
  width: 100%;
  border-radius: 999px;
  background: ${({ theme }) => theme.color.borderDefault};
`

const PitrActiveSpan = styled.div<{ $left: string; $width: string }>`
  position: absolute;
  top: 0;
  bottom: 0;
  left: ${({ $left }) => $left};
  width: ${({ $width }) => $width};
  border-radius: 999px;
  background: ${({ theme }) =>
    `linear-gradient(90deg, ${theme.color.actionPrimary}, ${theme.color.contentAccent})`};
  transition: width 600ms cubic-bezier(0.22, 1, 0.36, 1);
`

const PitrDot = styled.span<{ $left: string; $accent?: boolean }>`
  position: absolute;
  top: 50%;
  left: ${({ $left }) => $left};
  width: 0.9rem;
  height: 0.9rem;
  border-radius: 999px;
  transform: translate(-50%, -50%);
  background: ${({ theme, $accent }) =>
    $accent ? theme.color.contentAccent : theme.color.contentSecondary};
  border: 2px solid ${({ theme }) => theme.color.surfaceRaised};
  transition: left 600ms cubic-bezier(0.22, 1, 0.36, 1);
`

type ColdPhase = "writing" | "delta" | "compacting" | "compacted"

const COLD_PHASE_SEQUENCE: readonly { phase: ColdPhase; ms: number }[] = [
  { phase: "writing", ms: 1500 },
  { phase: "delta", ms: 1700 },
  { phase: "compacting", ms: 1500 },
  { phase: "compacted", ms: 2100 },
]

const ColdStorageVisual = () => {
  const reducedMotion = isReducedMotion()
  const [step, setStep] = useState(
    reducedMotion ? COLD_PHASE_SEQUENCE.length - 1 : 0,
  )

  useEffect(() => {
    if (reducedMotion) return
    const id = window.setTimeout(() => {
      setStep((s) => (s + 1) % COLD_PHASE_SEQUENCE.length)
    }, COLD_PHASE_SEQUENCE[step].ms)
    return () => window.clearTimeout(id)
  }, [reducedMotion, step])

  const phase = COLD_PHASE_SEQUENCE[step].phase
  const restorePct =
    phase === "compacted" ? 78 : phase === "compacting" ? 60 : 48

  const febSlotTone =
    phase === "delta"
      ? "delta"
      : phase === "compacting"
        ? "compacting"
        : phase === "compacted"
          ? "compacted"
          : "muted"

  const febSlotLabel =
    phase === "writing"
      ? "Incoming late row"
      : phase === "delta"
        ? "Delta · late / dedup"
        : phase === "compacting"
          ? "Compacting…"
          : "Compacted"

  return (
    <Stage data-hook="feature-visual-cold-storage">
      <WalBar>
        <WalTitle>Ingestion / WAL</WalTitle>
        <WalMeta>
          Live rows to Hot · late &amp; dedup rows to Cold Delta
        </WalMeta>
      </WalBar>

      <RoutingGutter>
        <VerticalConnector $left="15%">
          <TravelDot $active $duration="1.3s" />
        </VerticalConnector>
        <ConnectorLabel $left="15%">Live</ConnectorLabel>

        <VerticalConnector $left="66%" $accent>
          <TravelDot
            $accent
            $active={phase === "writing" || phase === "delta"}
            $duration="1.15s"
          />
        </VerticalConnector>
        <ConnectorLabel $left="66%" $accent>
          Late / dedup
        </ConnectorLabel>
      </RoutingGutter>

      <TierGrid>
        <TierCard>
          <TierHeader>
            <TierTitle>Hot NVMe</TierTitle>
          </TierHeader>
          <HotList>
            <HotRow $active>
              <span>Today</span>
              <HotLiveDot />
            </HotRow>
            <HotRow>
              <span>Yesterday</span>
            </HotRow>
            <HotRow>
              <span>2 days ago</span>
            </HotRow>
          </HotList>
        </TierCard>

        <TierCard $cold>
          <TierHeader>
            <TierTitle $accent>Object Storage · Cold v2</TierTitle>
            <OptInPill>Opt-in Delta</OptInPill>
          </TierHeader>
          <ColdPartitionsGrid>
            {(["Jan", "Feb", "Mar"] as const).map((month) => {
              const isFeb = month === "Feb"
              const cardState = isFeb ? phase : "idle"
              const isCompacted = isFeb && phase === "compacted"
              return (
                <ColdPartitionCard key={month} $state={cardState}>
                  <PartitionHead>
                    <PartitionMonth>{month}</PartitionMonth>
                    <PinnedChip $highlight={isCompacted}>Pinned</PinnedChip>
                  </PartitionHead>
                  <ParquetStripes>
                    <ParquetStripe $width="92%" $compacted={isCompacted} />
                    <ParquetStripe $width="78%" $compacted={isCompacted} />
                    <ParquetStripe $width="86%" $compacted={isCompacted} />
                  </ParquetStripes>
                  <PartitionSlot $tone={isFeb ? febSlotTone : "muted"}>
                    {isFeb ? febSlotLabel : "Parquet"}
                  </PartitionSlot>
                  {isFeb && phase === "compacting" && <CompactionBeam />}
                </ColdPartitionCard>
              )
            })}
          </ColdPartitionsGrid>
        </TierCard>
      </TierGrid>

      <PitrBar>
        <PitrTag>PITR</PitrTag>
        <PitrTrackArea>
          <PitrLabelsRow>
            <PitrLabel $left="22%">Backup snapshot</PitrLabel>
            <PitrLabel $left={`${restorePct}%`} $accent>
              Restore point
            </PitrLabel>
          </PitrLabelsRow>
          <PitrRail>
            <PitrActiveSpan $left="22%" $width={`${restorePct - 22}%`} />
            <PitrDot $left="22%" />
            <PitrDot $left={`${restorePct}%`} $accent />
          </PitrRail>
        </PitrTrackArea>
      </PitrBar>
    </Stage>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. MERGE-APPEND PARTITIONS (On by Default — OSS 10.3.0 & Enterprise 5.0.0)
// Exact column alignment across both lanes:
// - 10 equal partition chunks (1..10) + dedicated append bay on the right
// - Chunks 4 & 5 align vertically across Before and Now
// - Dedicated I/O column on the far right with label above bar (never overlapping)
// ─────────────────────────────────────────────────────────────────────────────

const TriggerBar = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.65rem 1.1rem;
  border-radius: 0.7rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  margin-bottom: 1rem;
`

const TriggerLeft = styled.div`
  display: flex;
  align-items: center;
  gap: 0.7rem;
  min-width: 0;
`

const TriggerDot = styled.span<{ $active: boolean }>`
  flex: 0 0 auto;
  width: 0.75rem;
  height: 0.75rem;
  border-radius: 999px;
  background: ${({ theme, $active }) =>
    $active ? theme.color.contentAccent : theme.color.contentMuted};
  box-shadow: ${({ theme, $active }) =>
    $active ? `0 0 10px ${withAlpha(theme.color.contentAccent, 0.8)}` : "none"};
  transition: background-color 200ms ease;
`

const TriggerLabel = styled.span`
  font-size: clamp(1rem, 1vw, 1.12rem);
  font-weight: 700;
  color: ${({ theme }) => theme.color.contentPrimary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const TriggerTarget = styled.span`
  flex: 0 0 auto;
  font-size: clamp(0.88rem, 0.9vw, 1rem);
  font-weight: 600;
  padding: 0.15rem 0.65rem;
  border-radius: 999px;
  background: ${({ theme }) => withAlpha(theme.color.actionPrimary, 0.16)};
  border: 1px solid ${({ theme }) => theme.color.borderAccent};
  color: ${({ theme }) => theme.color.contentAccent};
  white-space: nowrap;
`

const LanesWrap = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-rows: 1fr 1fr;
  gap: 1rem;
`

const LaneCard = styled.div<{ $highlight?: boolean }>`
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0.85rem;
  padding: clamp(0.9rem, 1.4vh, 1.2rem) clamp(1rem, 1.4vw, 1.3rem);
  border-radius: 0.8rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border: 1px solid
    ${({ theme, $highlight }) =>
      $highlight ? theme.color.borderAccent : theme.color.borderDefault};
`

const LaneHeader = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
`

const LaneTitle = styled.span<{ $primary?: boolean }>`
  font-size: clamp(1.02rem, 1.05vw, 1.18rem);
  font-weight: 700;
  color: ${({ theme, $primary }) =>
    $primary ? theme.color.contentPrimary : theme.color.contentSecondary};
  white-space: nowrap;
`

const LaneStatus = styled.span<{ $tone: "muted" | "danger" | "accent" | "up" }>`
  font-size: clamp(0.9rem, 0.92vw, 1.04rem);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: ${({ theme, $tone }) =>
    $tone === "danger"
      ? theme.color.chartDown
      : $tone === "accent"
        ? theme.color.contentAccent
        : $tone === "up"
          ? theme.color.chartUp
          : theme.color.contentMuted};
`

const LaneBody = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 7.4rem;
  gap: 1.2rem;
  align-items: stretch;
`

const PartitionTrack = styled.div`
  position: relative;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(10, minmax(0, 1fr)) 0.6rem minmax(0, 2.5fr);
  gap: 0.3rem;
  align-items: stretch;
`

const ChunkCell = styled.div<{
  $tone: "idle" | "hit" | "rewrite" | "dead" | "compacted"
  $delayMs?: number
}>`
  min-width: 0;
  border-radius: 0.4rem;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: clamp(0.82rem, 0.82vw, 0.92rem);
  font-weight: 600;
  color: ${({ theme, $tone }) =>
    $tone === "rewrite"
      ? theme.color.chartDown
      : $tone === "hit"
        ? theme.color.contentAccent
        : $tone === "dead"
          ? theme.color.statusWarning
          : $tone === "compacted"
            ? theme.color.chartUp
            : theme.color.contentMuted};
  background: ${({ theme, $tone }) =>
    $tone === "rewrite"
      ? withAlpha(theme.color.chartDown, 0.24)
      : $tone === "hit"
        ? withAlpha(theme.color.actionPrimary, 0.22)
        : $tone === "dead"
          ? withAlpha(theme.color.statusWarning, 0.14)
          : $tone === "compacted"
            ? withAlpha(theme.color.chartUp, 0.2)
            : theme.color.surfaceBase};
  border: 1px ${({ $tone }) => ($tone === "dead" ? "dashed" : "solid")}
    ${({ theme, $tone }) =>
      $tone === "rewrite"
        ? theme.color.chartDown
        : $tone === "hit"
          ? theme.color.contentAccent
          : $tone === "dead"
            ? withAlpha(theme.color.statusWarning, 0.75)
            : $tone === "compacted"
              ? theme.color.chartUp
              : theme.color.borderSubtle};
  transition:
    background-color 220ms ease ${({ $delayMs }) => $delayMs ?? 0}ms,
    border-color 220ms ease ${({ $delayMs }) => $delayMs ?? 0}ms,
    color 220ms ease ${({ $delayMs }) => $delayMs ?? 0}ms;
`

const DeadRangeOverlay = styled.div<{ $visible: boolean }>`
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-columns: repeat(10, minmax(0, 1fr)) 0.6rem minmax(0, 2.5fr);
  gap: 0.3rem;
  pointer-events: none;
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  transition: opacity 200ms ease;
`

const DeadRangeBadge = styled.span`
  grid-column: 4 / 6;
  align-self: center;
  justify-self: center;
  padding: 0.15rem 0.45rem;
  border-radius: 0.3rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border: 1px solid ${({ theme }) => withAlpha(theme.color.statusWarning, 0.65)};
  color: ${({ theme }) => theme.color.statusWarning};
  font-size: clamp(0.78rem, 0.8vw, 0.88rem);
  font-weight: 700;
  white-space: nowrap;
`

const AppendBay = styled.div<{ $state: "hidden" | "empty" | "active" }>`
  grid-column: 12;
  min-width: 0;
  border-radius: 0.45rem;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 0.4rem;
  font-size: clamp(0.84rem, 0.88vw, 0.96rem);
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  background: ${({ theme, $state }) =>
    $state === "active"
      ? withAlpha(theme.color.actionPrimary, 0.28)
      : "transparent"};
  border: 1px ${({ $state }) => ($state === "active" ? "solid" : "dashed")}
    ${({ theme, $state }) =>
      $state === "active"
        ? theme.color.contentAccent
        : $state === "empty"
          ? theme.color.borderSubtle
          : "transparent"};
  color: ${({ theme, $state }) =>
    $state === "active"
      ? theme.color.contentPrimary
      : theme.color.contentMuted};
  opacity: ${({ $state }) =>
    $state === "hidden" ? 0 : $state === "empty" ? 0.5 : 1};
  transform: ${({ $state }) =>
    $state === "active" ? "scale(1)" : "scale(0.95)"};
  transition:
    opacity 240ms ease,
    transform 240ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 220ms ease,
    border-color 220ms ease;
`

const IoColumn = styled.div`
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0.45rem;
`

const IoHeader = styled.div`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.3rem;
`

const IoCaption = styled.span`
  font-size: clamp(0.8rem, 0.82vw, 0.9rem);
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentMuted};
`

const IoValue = styled.span<{ $tone: "muted" | "danger" | "up" }>`
  font-size: clamp(0.88rem, 0.9vw, 1rem);
  font-weight: 700;
  color: ${({ theme, $tone }) =>
    $tone === "danger"
      ? theme.color.chartDown
      : $tone === "up"
        ? theme.color.chartUp
        : theme.color.contentSecondary};
`

const IoRail = styled.div`
  flex: 1 1 auto;
  min-height: 1.6rem;
  border-radius: 0.45rem;
  background: ${({ theme }) => theme.color.surfaceBase};
  border: 1px solid ${({ theme }) => theme.color.borderSubtle};
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
`

const IoFill = styled.div<{ $pct: number; $tone: "danger" | "up" }>`
  width: 100%;
  height: ${({ $pct }) => `${$pct}%`};
  background: ${({ theme, $tone }) =>
    $tone === "danger"
      ? withAlpha(theme.color.chartDown, 0.65)
      : withAlpha(theme.color.chartUp, 0.72)};
  transition: height 420ms cubic-bezier(0.22, 1, 0.36, 1);
`

type MergePhase = "idle" | "hit" | "apply" | "compacted"

const MERGE_SEQUENCE: readonly { phase: MergePhase; ms: number }[] = [
  { phase: "idle", ms: 900 },
  { phase: "hit", ms: 850 },
  { phase: "apply", ms: 2600 },
  { phase: "compacted", ms: 1850 },
]

const CHUNK_INDICES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const

const MergeAppendVisual = () => {
  const reducedMotion = isReducedMotion()
  const [step, setStep] = useState(reducedMotion ? 2 : 0)

  useEffect(() => {
    if (reducedMotion) return
    const id = window.setTimeout(() => {
      setStep((s) => (s + 1) % MERGE_SEQUENCE.length)
    }, MERGE_SEQUENCE[step].ms)
    return () => window.clearTimeout(id)
  }, [reducedMotion, step])

  const phase = MERGE_SEQUENCE[step].phase
  const isRewriting = phase === "apply"
  const hasAppended = phase === "apply"
  const isCompacted = phase === "compacted"

  return (
    <Stage data-hook="feature-visual-merge-append">
      <TriggerBar>
        <TriggerLeft>
          <TriggerDot $active={phase === "hit" || phase === "apply"} />
          <TriggerLabel>Out-of-order / deduplicated write</TriggerLabel>
        </TriggerLeft>
        <TriggerTarget>Affects chunks 4–5</TriggerTarget>
      </TriggerBar>

      <LanesWrap>
        <LaneCard>
          <LaneHeader>
            <LaneTitle>Before · Full partition rewrite</LaneTitle>
            <LaneStatus $tone={isRewriting ? "danger" : "muted"}>
              {isRewriting
                ? "Rewriting all 10 chunks"
                : "High write amplification"}
            </LaneStatus>
          </LaneHeader>
          <LaneBody>
            <PartitionTrack>
              {CHUNK_INDICES.map((n, idx) => {
                const isHit = n === 4 || n === 5
                const tone = isRewriting
                  ? "rewrite"
                  : phase === "hit" && isHit
                    ? "hit"
                    : "idle"
                return (
                  <ChunkCell
                    key={n}
                    $tone={tone}
                    $delayMs={isRewriting ? idx * 55 : 0}
                  >
                    {n}
                  </ChunkCell>
                )
              })}
              <AppendBay $state="hidden" aria-hidden="true" />
            </PartitionTrack>
            <IoColumn>
              <IoHeader>
                <IoCaption>I/O</IoCaption>
                <IoValue $tone={isRewriting ? "danger" : "muted"}>
                  {isRewriting ? "100%" : "0%"}
                </IoValue>
              </IoHeader>
              <IoRail>
                <IoFill $pct={isRewriting ? 100 : 10} $tone="danger" />
              </IoRail>
            </IoColumn>
          </LaneBody>
        </LaneCard>

        <LaneCard $highlight>
          <LaneHeader>
            <LaneTitle $primary>Now · Merge-append (default)</LaneTitle>
            <LaneStatus
              $tone={isCompacted ? "up" : hasAppended ? "accent" : "muted"}
            >
              {isCompacted
                ? "Idle compacted · pieceCount: 1 · deadRows: 0"
                : hasAppended
                  ? "pieceCount: 2 · deadRows reclaimed on idle"
                  : "pieceCount: 1 · deadRows: 0"}
            </LaneStatus>
          </LaneHeader>
          <LaneBody>
            <PartitionTrack>
              {CHUNK_INDICES.map((n) => {
                const isAffected = n === 4 || n === 5
                const tone = !isAffected
                  ? "idle"
                  : phase === "hit"
                    ? "hit"
                    : hasAppended
                      ? "dead"
                      : isCompacted
                        ? "compacted"
                        : "idle"
                return (
                  <ChunkCell key={n} $tone={tone}>
                    {hasAppended && isAffected ? "" : n}
                  </ChunkCell>
                )
              })}
              <AppendBay $state={hasAppended ? "active" : "empty"}>
                {hasAppended ? "+Piece" : "Append"}
              </AppendBay>
              <DeadRangeOverlay $visible={hasAppended}>
                <DeadRangeBadge>deadRows</DeadRangeBadge>
              </DeadRangeOverlay>
            </PartitionTrack>
            <IoColumn>
              <IoHeader>
                <IoCaption>I/O</IoCaption>
                <IoValue $tone={hasAppended || isCompacted ? "up" : "muted"}>
                  {hasAppended ? "20%" : "0%"}
                </IoValue>
              </IoHeader>
              <IoRail>
                <IoFill $pct={hasAppended ? 22 : 10} $tone="up" />
              </IoRail>
            </IoColumn>
          </LaneBody>
        </LaneCard>
      </LanesWrap>
    </Stage>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. 14.5× FASTER QUERIES (Exact 5-row OSS 10.3.0 benchmark table)
// Pure brand-pink shades + visible Before baseline bar + exact proportional width
// ─────────────────────────────────────────────────────────────────────────────

const BENCHMARKS = [
  {
    label: "Basic SAMPLE BY aggregates",
    before: "6.31 ms",
    after: "0.43 ms",
    speedup: "14.5×",
    afterPct: (0.43 / 6.31) * 100,
  },
  {
    label: "Gapped FILL(PREV)",
    before: "6.29 ms",
    after: "0.56 ms",
    speedup: "11.2×",
    afterPct: (0.56 / 6.29) * 100,
  },
  {
    label: "ORDER BY <bucket> DESC LIMIT n",
    before: "2.24 ms",
    after: "0.24 ms",
    speedup: "9.2×",
    afterPct: (0.24 / 2.24) * 100,
  },
  {
    label: "Keyed FILL(LINEAR)",
    before: "78.4 ms",
    after: "10.8 ms",
    speedup: "7.3×",
    afterPct: (10.8 / 78.4) * 100,
  },
  {
    label: "64-symbol SAMPLE BY",
    before: "19.3 ms",
    after: "6.98 ms",
    speedup: "2.8×",
    afterPct: (6.98 / 19.3) * 100,
  },
] as const

const BenchCard = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0.7rem;
  padding: clamp(0.9rem, 1.5vh, 1.35rem) clamp(1.1rem, 1.6vw, 1.5rem);
  border-radius: 0.8rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border: 1px solid ${({ theme }) => theme.color.borderDefault};

  @media (max-width: 900px) {
    gap: 0.45rem;
    padding: 0.7rem 0.9rem;
  }
`

const BenchHeader = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
`

const BenchTitle = styled.span`
  font-size: clamp(1.02rem, 1.05vw, 1.18rem);
  font-weight: 700;
  color: ${({ theme }) => theme.color.contentPrimary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const Legend = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 1rem;
`

const LegendItem = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-size: clamp(0.86rem, 0.88vw, 0.98rem);
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentSecondary};
  white-space: nowrap;
`

const LegendSwatch = styled.span<{ $accent?: boolean }>`
  width: 1.1rem;
  height: 0.65rem;
  border-radius: 0.25rem;
  background: ${({ theme, $accent }) =>
    $accent
      ? theme.color.contentAccent
      : withAlpha(theme.color.contentSecondary, 0.55)};
  border: 1px solid
    ${({ theme, $accent }) =>
      $accent
        ? theme.color.contentAccent
        : withAlpha(theme.color.contentSecondary, 0.75)};
`

const BenchRows = styled.div`
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-evenly;
  gap: 0.55rem;

  @media (max-width: 900px) {
    gap: 0.3rem;
  }
`

const BenchRow = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.35rem;

  @media (max-width: 900px) {
    gap: 0.2rem;
  }
`

const BenchRowMeta = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
`

const BenchLabel = styled.span`
  font-size: clamp(0.95rem, 0.98vw, 1.1rem);
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const SpeedupPill = styled.span`
  flex: 0 0 auto;
  min-width: 4.4rem;
  text-align: center;
  padding: 0.1rem 0.55rem;
  border-radius: 999px;
  font-size: clamp(0.86rem, 0.88vw, 0.98rem);
  font-weight: 700;
  background: ${({ theme }) => withAlpha(theme.color.actionPrimary, 0.2)};
  border: 1px solid ${({ theme }) => theme.color.borderAccent};
  color: ${({ theme }) => theme.color.contentAccent};
`

const BarCompareGroup = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.28rem;

  @media (max-width: 900px) {
    gap: 0.2rem;
  }
`

const BarLine = styled.div`
  display: grid;
  grid-template-columns: 4.2rem minmax(0, 1fr) 5.2rem;
  align-items: center;
  gap: 0.7rem;
`

const BarTag = styled.span<{ $accent?: boolean }>`
  font-size: clamp(0.8rem, 0.82vw, 0.9rem);
  font-weight: ${({ $accent }) => ($accent ? 700 : 600)};
  color: ${({ theme, $accent }) =>
    $accent ? theme.color.contentAccent : theme.color.contentSecondary};
  white-space: nowrap;
`

const BarRail = styled.div`
  width: 100%;
  height: clamp(0.85rem, 1.25vh, 1.1rem);
  border-radius: 0.35rem;
  background: ${({ theme }) => theme.color.surfaceBase};
  border: 1px solid ${({ theme }) => theme.color.borderSubtle};
  overflow: hidden;

  @media (max-width: 900px) {
    height: 0.8rem;
  }
`

const BeforeBarFill = styled.div`
  height: 100%;
  width: 100%;
  border-radius: 0.25rem;
  background: ${({ theme }) => withAlpha(theme.color.contentSecondary, 0.55)};
  border-right: 1px solid
    ${({ theme }) => withAlpha(theme.color.contentSecondary, 0.85)};
`

const AfterBarFill = styled.div<{
  $visible: boolean
  $pct: number
  $delayMs: number
}>`
  height: 100%;
  width: ${({ $visible, $pct }) => ($visible ? `${$pct}%` : "0%")};
  min-width: ${({ $visible }) => ($visible ? "1.4rem" : "0")};
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  border-radius: 0.25rem;
  background: ${({ theme }) =>
    `linear-gradient(90deg, ${theme.color.actionPrimary}, ${theme.color.contentAccent})`};
  box-shadow: 0 0 10px
    ${({ theme }) => withAlpha(theme.color.contentAccent, 0.4)};
  transition: ${({ $visible, $delayMs }) =>
    $visible
      ? `width 720ms cubic-bezier(0.16, 1, 0.3, 1) ${$delayMs}ms, opacity 240ms ease ${$delayMs}ms`
      : "none"};

  @media (prefers-reduced-motion: reduce) {
    width: ${({ $pct }) => `${$pct}%`};
    min-width: 1.4rem;
    opacity: 1;
    transition: none;
  }
`

const BarValue = styled.span<{ $accent?: boolean; $revealed?: boolean }>`
  text-align: right;
  font-size: clamp(0.84rem, 0.86vw, 0.96rem);
  font-weight: ${({ $accent }) => ($accent ? 700 : 500)};
  color: ${({ theme, $accent }) =>
    $accent ? theme.color.contentPrimary : theme.color.contentMuted};
  opacity: ${({ $accent, $revealed }) => ($accent ? ($revealed ? 1 : 0) : 1)};
  transition: opacity 280ms ease;
  white-space: nowrap;

  @media (prefers-reduced-motion: reduce) {
    opacity: 1;
    transition: none;
  }
`

const BenchFooter = styled.div`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: clamp(0.82rem, 0.84vw, 0.94rem);
  color: ${({ theme }) => theme.color.contentMuted};
`

const FasterQueriesVisual = () => {
  const reducedMotion = isReducedMotion()
  const [nowVisible, setNowVisible] = useState(reducedMotion)

  useEffect(() => {
    if (reducedMotion) return
    let revealId: number | null = window.setTimeout(
      () => setNowVisible(true),
      500,
    )
    const loopId = window.setInterval(() => {
      setNowVisible(false)
      revealId = window.setTimeout(() => setNowVisible(true), 500)
    }, 7100)
    return () => {
      if (revealId !== null) window.clearTimeout(revealId)
      window.clearInterval(loopId)
    }
  }, [reducedMotion])

  return (
    <Stage data-hook="feature-visual-sample-by">
      <BenchCard>
        <BenchHeader>
          <BenchTitle>SAMPLE BY &amp; time-bucket GROUP BY</BenchTitle>
          <Legend>
            <LegendItem>
              <LegendSwatch />
              Before
            </LegendItem>
            <LegendItem>
              <LegendSwatch $accent />
              Now
            </LegendItem>
          </Legend>
        </BenchHeader>

        <BenchRows>
          {BENCHMARKS.map((row, idx) => {
            const delayMs = idx * 70
            return (
              <BenchRow key={row.label}>
                <BenchRowMeta>
                  <BenchLabel>{row.label}</BenchLabel>
                  <SpeedupPill>{row.speedup}</SpeedupPill>
                </BenchRowMeta>
                <BarCompareGroup>
                  <BarLine>
                    <BarTag>Before</BarTag>
                    <BarRail>
                      <BeforeBarFill />
                    </BarRail>
                    <BarValue>{row.before}</BarValue>
                  </BarLine>
                  <BarLine>
                    <BarTag $accent>Now</BarTag>
                    <BarRail>
                      <AfterBarFill
                        $visible={nowVisible}
                        $pct={row.afterPct}
                        $delayMs={delayMs}
                      />
                    </BarRail>
                    <BarValue $accent $revealed={nowVisible}>
                      {row.after}
                    </BarValue>
                  </BarLine>
                </BarCompareGroup>
              </BenchRow>
            )
          })}
        </BenchRows>

        <BenchFooter>
          <span>2M rows · 4 workers · shorter bar is faster</span>
          <span>Normalized latency per query</span>
        </BenchFooter>
      </BenchCard>
    </Stage>
  )
}

export const FeatureVisual = ({ kind }: Props) => {
  switch (kind) {
    case "coldStorage":
      return <ColdStorageVisual />
    case "mergeAppend":
      return <MergeAppendVisual />
    case "sampleBy":
      return <FasterQueriesVisual />
  }
}
