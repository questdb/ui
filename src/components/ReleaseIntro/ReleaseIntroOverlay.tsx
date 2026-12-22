import React, { useCallback, useEffect, useId, useRef, useState } from "react"
import { createPortal } from "react-dom"
import styled, { keyframes, useTheme } from "styled-components"
import { CaretLeftIcon, CaretRightIcon, XIcon } from "@phosphor-icons/react"
import { Button, ButtonBase } from "../Button"
import { IconButton } from "../IconButton"
import { ExternalLink } from "../icons"
import { withAlpha } from "../../theme"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import {
  DISSOLVE_SHARDS,
  clamp01,
  draw3DQEmblem,
  drawHorizonGrid,
  drawTrialWaveRibbon,
  easeInOutCubic,
  easeOutCubic,
  easeOutExpo,
  lerp,
  smooth,
  span,
  type CrownTarget,
  type Shockwave,
  type Spark,
  type SpeedSlash,
} from "./prism3d"
import { FeatureVisual } from "./FeatureVisuals"
import { MarketsDeskPreview } from "./MarketsDeskPreview"
import type { LogoOrigin, ReleaseDefinition } from "./types"

type Props = {
  release: ReleaseDefinition
  origin?: LogoOrigin
  onClose: () => void
}

const FEATURE_HOLD_SECS = 7.0

// Understated shine sweep matching questdb.io CTA shine
const ctaShine = keyframes`
  0% {
    transform: translateX(-160%) skewX(-20deg);
  }
  38%, 100% {
    transform: translateX(260%) skewX(-20deg);
  }
`

const OverlayRoot = styled.div`
  position: fixed;
  inset: 0;
  z-index: 10000;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 1.4rem 2.4rem 1.4rem;
  font-family: ${({ theme }) => theme.font};
  user-select: none;
  overflow: hidden;
  outline: none;
`

const FxCanvas = styled.canvas`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: none;
`

// Ghost X close button — scaled up, sharp corners
const CloseButton = styled(IconButton).attrs({
  label: "Close",
  variant: "ghost",
  size: "md",
})`
  position: fixed;
  top: 1.8rem;
  right: 2.2rem;
  z-index: 10;
  width: 4.8rem;
  height: 4.8rem;
  padding: 1rem;
  border-radius: 0;
  color: ${({ theme }) => theme.color.onboardingClose};

  &:hover {
    color: ${({ theme }) => theme.color.contentPrimary};
  }
`

const StoryDock = styled.div`
  position: relative;
  z-index: 5;
  width: min(118rem, 94vw);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
`

// Big original QuestDB 'Q' mark + big release version title tightly locked together
const BrandHeader = styled.header`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: clamp(1.4rem, 2.2vh, 2.2rem);
  margin-bottom: clamp(1.6rem, 2.6vh, 2.6rem);
`

const OriginalQMarkCrown = styled.div<{ $visible: boolean }>`
  width: clamp(6.8rem, 9.5vh, 9.8rem);
  height: clamp(6rem, 8.4vh, 8.6rem);
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  transition: opacity 280ms cubic-bezier(0.16, 1, 0.3, 1);

  svg {
    display: block;
    width: 100%;
    height: 100%;
  }

  @media (prefers-reduced-motion: reduce) {
    transition: none;
  }
`

const ReleaseTitle = styled.h1<{ $visible: boolean }>`
  margin: 0;
  font-family: ${({ theme }) => theme.font};
  font-size: clamp(2.4rem, 3.4vw, 4.2rem);
  font-weight: 700;
  letter-spacing: -0.03em;
  line-height: 1.1;
  color: ${({ theme }) => theme.color.contentPrimary};
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  transform: ${({ $visible }) =>
    $visible
      ? "translate3d(0, 0, 0) scale(1)"
      : "translate3d(0, 12px, 0) scale(0.95)"};
  filter: ${({ $visible }) => ($visible ? "blur(0px)" : "blur(6px)")};
  transition:
    opacity 320ms cubic-bezier(0.16, 1, 0.3, 1),
    transform 380ms cubic-bezier(0.16, 1, 0.3, 1),
    filter 340ms cubic-bezier(0.16, 1, 0.3, 1);

  @media (prefers-reduced-motion: reduce) {
    transition: none;
    transform: none;
    filter: none;
  }
`

const CarouselRow = styled.div<{ $visible: boolean }>`
  width: 100%;
  display: grid;
  grid-template-columns: 4.8rem 1fr 4.8rem;
  align-items: center;
  gap: 1.6rem;
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  transform: ${({ $visible }) =>
    $visible
      ? "translate3d(0, 0, 0) scale(1)"
      : "translate3d(0, 14px, 0) scale(0.96)"};
  filter: ${({ $visible }) => ($visible ? "blur(0px)" : "blur(6px)")};
  transition:
    opacity 320ms cubic-bezier(0.16, 1, 0.3, 1),
    transform 380ms cubic-bezier(0.16, 1, 0.3, 1),
    filter 340ms cubic-bezier(0.16, 1, 0.3, 1);

  @media (max-width: 860px) {
    grid-template-columns: 3.8rem 1fr 3.8rem;
    gap: 1rem;
  }

  @media (prefers-reduced-motion: reduce) {
    transition: none;
    transform: none;
    filter: none;
  }
`

const NavArrowButton = styled(ButtonBase)`
  width: 4.8rem;
  height: 4.8rem;
  border-radius: 0.6rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  background: ${({ theme }) => withAlpha(theme.color.surfaceRaised, 0.88)};
  backdrop-filter: blur(10px);
  color: ${({ theme }) => theme.color.contentPrimary};
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition:
    transform 150ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 160ms ease,
    background-color 160ms ease;

  &:hover {
    border-color: ${({ theme }) => theme.color.borderAccentStrong};
    background: ${({ theme }) => theme.color.controlSurfaceHover};
  }

  &:active {
    transform: scale(0.94);
  }

  @media (max-width: 860px) {
    width: 3.8rem;
    height: 3.8rem;
  }
`

// Responsive fixed height (constant across all slides, adapts cleanly to shorter viewports)
const FeatureShowcase = styled.div`
  position: relative;
  width: 100%;
  height: clamp(31rem, 48vh, 43rem);
  border-radius: 1.2rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  background: ${({ theme }) => withAlpha(theme.color.surfaceRaised, 0.92)};
  backdrop-filter: blur(16px);
  box-shadow:
    0 2.2rem 5.4rem ${({ theme }) => theme.color.shadowStrong},
    inset 0 1px 0 ${({ theme }) => theme.color.borderSubtle};
  overflow: hidden;
  display: grid;
  grid-template-columns: 1.48fr 0.92fr;
  text-align: left;

  @media (max-width: 900px) {
    height: clamp(46rem, 62vh, 58rem);
    grid-template-columns: 1fr;
    grid-template-rows: 1.45fr 1fr;
  }
`

const VisualPane = styled.div`
  position: relative;
  width: 100%;
  height: 100%;
  background: ${({ theme }) => theme.color.surfaceInset};
  border-right: 1px solid ${({ theme }) => theme.color.borderSubtle};
  overflow: hidden;

  @media (max-width: 900px) {
    border-right: 0;
    border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
  }
`

const CopyPane = styled.div<{ $phase: "idle" | "out" | "in" }>`
  height: 100%;
  padding: clamp(1.8rem, 2.6vh, 2.8rem) clamp(2rem, 2.6vw, 3rem);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 1.2rem;
  overflow-y: auto;
  opacity: ${({ $phase }) => ($phase === "idle" ? 1 : 0)};
  transform: ${({ $phase }) =>
    $phase === "out"
      ? "translate3d(0, -8px, 0)"
      : $phase === "in"
        ? "translate3d(0, 10px, 0)"
        : "translate3d(0, 0, 0)"};
  filter: ${({ $phase }) => ($phase === "idle" ? "blur(0px)" : "blur(4px)")};
  transition: ${({ $phase }) =>
    $phase === "in"
      ? "none"
      : $phase === "out"
        ? "opacity 130ms ease-out, transform 140ms ease-out, filter 130ms ease-out"
        : "opacity 240ms cubic-bezier(0.16, 1, 0.3, 1), transform 280ms cubic-bezier(0.16, 1, 0.3, 1), filter 240ms cubic-bezier(0.16, 1, 0.3, 1)"};

  @media (prefers-reduced-motion: reduce) {
    transition: none;
    transform: none;
    filter: none;
  }
`

const CopyHeaderGroup = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
`

const FeatureBadge = styled.span`
  align-self: flex-start;
  font-size: 1.1rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  padding: 0.35rem 1rem;
  border-radius: 0.4rem;
  background: ${({ theme }) => withAlpha(theme.color.actionPrimary, 0.16)};
  border: 1px solid ${({ theme }) => theme.color.borderAccent};
  color: ${({ theme }) => theme.color.contentAccent};
`

const FeatureHeading = styled.h2`
  margin: 0;
  font-family: ${({ theme }) => theme.font};
  font-size: clamp(1.8rem, 1.95vw, 2.3rem);
  font-weight: 700;
  letter-spacing: -0.025em;
  line-height: 1.22;
  color: ${({ theme }) => theme.color.contentPrimary};
`

const FeatureDesc = styled.p`
  margin: 0;
  font-size: clamp(1.3rem, 1.3vw, 1.42rem);
  line-height: 1.5;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const FeaturePoints = styled.ul`
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
`

const FeaturePoint = styled.li`
  position: relative;
  padding-left: 1.5rem;
  font-size: clamp(1.22rem, 1.2vw, 1.32rem);
  font-weight: 500;
  line-height: 1.38;
  color: ${({ theme }) => theme.color.contentPrimary};

  &::before {
    content: "";
    position: absolute;
    left: 0;
    top: 0.6rem;
    width: 0.55rem;
    height: 0.55rem;
    border-radius: 999px;
    background: ${({ theme }) => theme.color.contentAccent};
  }
`

// Modeled directly on questdb.io QuoteSpotlight segmented story bars + clean editorial labels
const FeatureStoryBar = styled.div<{ $visible: boolean }>`
  margin-top: 2rem;
  width: min(88rem, 100%);
  display: flex;
  align-items: stretch;
  gap: 1.8rem;
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  transform: ${({ $visible }) =>
    $visible ? "translate3d(0, 0, 0)" : "translate3d(0, 10px, 0)"};
  transition:
    opacity 280ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 320ms cubic-bezier(0.16, 1, 0.3, 1);

  @media (max-width: 720px) {
    gap: 0.8rem;
  }

  @media (prefers-reduced-motion: reduce) {
    transition: none;
    transform: none;
  }
`

const StorySegmentButton = styled(ButtonBase)<{
  $active: boolean
  $past: boolean
}>`
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.8rem;
  padding: 0.8rem 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  text-align: left;
  color: ${({ theme, $active, $past }) =>
    $active
      ? theme.color.contentPrimary
      : $past
        ? theme.color.contentSecondary
        : theme.color.contentMuted};
  transition: color 160ms ease;

  &:hover {
    color: ${({ theme }) => theme.color.contentPrimary};
  }
`

const SegmentLabel = styled.span<{ $active: boolean }>`
  width: 100%;
  font-family: ${({ theme }) => theme.font};
  font-size: 1.3rem;
  font-weight: ${({ $active }) => ($active ? 700 : 500)};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`

const SegmentTrack = styled.span`
  position: relative;
  display: block;
  width: 100%;
  height: 3px;
  background: ${({ theme }) => theme.color.borderDefault};
  overflow: visible;
`

const SegmentFill = styled.span<{ $active: boolean }>`
  position: absolute;
  inset: 0;
  background: ${({ theme, $active }) =>
    $active ? theme.color.contentAccent : theme.color.actionPrimary};
  box-shadow: ${({ theme, $active }) =>
    $active
      ? `0 4px 10px -1px ${withAlpha(theme.color.actionPrimary, 0.8)}, 0 8px 22px 1px ${withAlpha(theme.color.contentAccent, 0.45)}`
      : "none"};
  transform-origin: left center;
  transform: scaleX(0);
  will-change: transform;
`

const ActionRow = styled.div<{ $visible: boolean }>`
  margin-top: clamp(2.4rem, 3.6vh, 3.6rem);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 1.2rem;
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  transform: ${({ $visible }) =>
    $visible
      ? "translate3d(0, 0, 0) scale(1)"
      : "translate3d(0, 10px, 0) scale(0.97)"};
  transition:
    opacity 280ms cubic-bezier(0.16, 1, 0.3, 1),
    transform 320ms cubic-bezier(0.16, 1, 0.3, 1);

  @media (prefers-reduced-motion: reduce) {
    transition: none;
    transform: none;
  }
`

const ReleaseNotesLink = styled.a`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.7rem;
  padding: 1.1rem 2.2rem;
  font-family: ${({ theme }) => theme.font};
  font-size: 1.45rem;
  font-weight: 500;
  line-height: 1.2;
  border-radius: 0.6rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  background: ${({ theme }) => theme.color.controlSurface};
  color: ${({ theme }) => theme.color.contentPrimary};
  text-decoration: none;
  cursor: pointer;
  transition:
    background-color 150ms ease,
    border-color 150ms ease,
    transform 140ms cubic-bezier(0.22, 1, 0.36, 1);

  &:hover {
    background: ${({ theme }) => theme.color.controlSurfaceHover};
    border-color: ${({ theme }) => theme.color.borderStrong};
    color: ${({ theme }) => theme.color.contentPrimary};
  }

  &:active {
    transform: scale(0.97);
  }
`

// Clean, unslopped QuestDB normal primary CTA (`actionPrimary`) + subtle shine sweep
const ContinueButton = styled(Button)`
  && {
    position: relative;
    overflow: hidden;
    height: auto;
    padding: 1.1rem 2.8rem;
    font-size: 1.45rem;
    font-weight: 600;
    border-radius: 0.6rem;
    background: ${({ theme }) => theme.color.actionPrimary};
    border: 1px solid ${({ theme }) => theme.color.actionPrimary};
    color: ${({ theme }) => theme.color.contentInverse};
    box-shadow: 0 0.4rem 1.4rem ${({ theme }) => theme.color.shadowMedium};
    transition:
      background-color 150ms ease,
      border-color 150ms ease,
      transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  &&::after {
    content: "";
    position: absolute;
    inset: 0;
    width: 45%;
    background: ${({ theme }) =>
      `linear-gradient(90deg, ${withAlpha(theme.color.contentInverse, 0)}, ${withAlpha(theme.color.contentInverse, 0.2)}, ${withAlpha(theme.color.contentInverse, 0)})`};
    animation: ${ctaShine} 3.6s ease-in-out infinite;
    pointer-events: none;
  }

  &&:hover:not([disabled]) {
    background: ${({ theme }) => theme.color.actionPrimaryHover};
    border-color: ${({ theme }) => theme.color.actionPrimaryHover};
  }

  &&:active:not([disabled]) {
    transform: scale(0.97);
  }

  @media (prefers-reduced-motion: reduce) {
    &&::after {
      display: none;
    }
  }
`

// Exact original QuestDB 'Q' mark SVG (paths copied verbatim from QuestDBLogo.tsx, colors from theme tokens)
const OriginalQuestDBMark = () => {
  const theme = useTheme()
  const uid = useId().replace(/:/g, "")
  const gradMain = `qdb-mark-main-${uid}`
  const gradRight = `qdb-mark-right-${uid}`
  const gradTail = `qdb-mark-tail-${uid}`
  const gradSheen = `qdb-mark-sheen-${uid}`

  return (
    <svg
      viewBox="0 0 26.36 23"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="QuestDB"
    >
      <defs>
        <linearGradient
          id={gradMain}
          x1="323.795"
          x2="72.1141"
          y1="283.316"
          y2="22.6459"
          gradientTransform="scale(.08058 .08127)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor={theme.color.aiPinkEnd} />
          <stop offset="1" stopColor={theme.color.aiPinkStart} />
        </linearGradient>
        <linearGradient
          id={gradRight}
          x1="57.9878"
          x2="318.658"
          y1="17.5099"
          y2="279.464"
          gradientTransform="scale(.08058 .08127)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor={theme.color.aiPinkStart} />
          <stop offset="1" stopColor={theme.color.aiPinkEnd} />
        </linearGradient>
        <linearGradient
          id={gradTail}
          x1="312.238"
          x2="46.4317"
          y1="276.898"
          y2="17.5118"
          gradientTransform="scale(.08058 .08127)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor={theme.color.aiPinkEnd} />
          <stop offset="1" stopColor={theme.color.aiPinkStart} />
        </linearGradient>
        <linearGradient
          id={gradSheen}
          x1="34.7127"
          x2="70.973"
          y1="192.381"
          y2="89.5761"
          gradientTransform="scale(.08058 .08127)"
          gradientUnits="userSpaceOnUse"
        >
          <stop
            offset="0"
            stopColor={theme.color.contentInverse}
            stopOpacity="0.38"
          />
          <stop
            offset="0.86"
            stopColor={theme.color.contentInverse}
            stopOpacity="0.01"
          />
          <stop
            offset="1"
            stopColor={theme.color.contentInverse}
            stopOpacity="0"
          />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${gradMain})`}
        d="M4.335938 11.507812c0-3.972656 3.242187-7.171874 7.265624-7.171874 1.453126 0 2.792969.402343 3.910157 1.140624l3.128906-3.054687C16.703125.949219 14.246094.0664062 11.601562.0664062 5.195312.0664062.015625 5.179688.015625 11.507812c0 6.332032 5.179687 11.445313 11.585937 11.445313v-4.269531c-4.023437 0-7.265624-3.199219-7.265624-7.175782z"
      />
      <path
        fill={`url(#${gradRight})`}
        d="M18.863281 11.507812h4.320313c0-3.015624-1.191406-5.773437-3.128906-7.835937L17 6.691406c1.15625 1.285156 1.863281 2.976563 1.863281 4.816406z"
      />
      <path
        fill={`url(#${gradTail})`}
        d="M15.140625 11.878906H8.769531l11.25 11.109375 6.332031-.035156z"
      />
      <path
        fill={`url(#${gradSheen})`}
        d="M1.542969 5.808594C-1.25 13.828125 7.09375 17.175781 7.09375 17.175781c-.894531-.660156-2.011719-2.207031-2.347656-3.3125-.707032-2.28125-.484375-4.082031.671875-6.070312"
      />
    </svg>
  )
}

export const ReleaseIntroOverlay = ({ release, origin, onClose }: Props) => {
  const theme = useTheme()
  const overlayRootRef = useRef<HTMLDivElement>(null)
  const fxCanvasRef = useRef<HTMLCanvasElement>(null)
  const crownMarkRef = useRef<HTMLDivElement>(null)
  const crownTargetRef = useRef<CrownTarget | undefined>(undefined)
  const progressFillRefs = useRef<(HTMLSpanElement | null)[]>([])

  const prefersReducedMotion =
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)

  const [uiRevealed, setUiRevealed] = useState(prefersReducedMotion)
  const [logoSettled, setLogoSettled] = useState(prefersReducedMotion)
  const [featureIndex, setFeatureIndex] = useState(0)
  const [copyPhase, setCopyPhase] = useState<"idle" | "out" | "in">("idle")

  const featureIndexRef = useRef(0)
  const featureElapsedRef = useRef(0)
  const timerPausedRef = useRef(false)
  const swapTimerRef = useRef<number | null>(null)
  const swapRafRef = useRef<number | null>(null)
  const exitRef = useRef<{ startPerf: number; fromTime: number } | null>(null)
  const startPerfRef = useRef(performance.now())
  const uiRevealedRef = useRef(prefersReducedMotion)
  const logoSettledRef = useRef(prefersReducedMotion)

  const measureCrownTarget = useCallback(() => {
    const el = crownMarkRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    // Align 3D prism ring center (0,0) and radius 1.0 pixel-for-pixel with the SVG Q mark (center 11.6, 11.51; radius 11.58 in 26.36x23)
    const unitPx = Math.min(rect.width / 26.36, rect.height / 23)
    const svgW = 26.36 * unitPx
    const svgH = 23 * unitPx
    const svgLeft = rect.left + (rect.width - svgW) / 2
    const svgTop = rect.top + (rect.height - svgH) / 2
    crownTargetRef.current = {
      cx: svgLeft + 11.6 * unitPx,
      cy: svgTop + 11.51 * unitPx,
      scale: 11.58 * unitPx,
    }
  }, [])

  const switchFeature = useCallback(
    (
      nextIdx: number,
      nav?: {
        direction: "next" | "prev" | "tab"
        method: "button" | "keyboard" | "tab"
      },
    ) => {
      if (exitRef.current) return
      const count = release.features.length
      const prevIdx = featureIndexRef.current
      const wrapped = ((nextIdx % count) + count) % count
      if (nav && (nav.direction !== "tab" || wrapped !== prevIdx)) {
        void trackEvent(ConsoleEvent.RELEASE_INTRO_NEXT, {
          release: release.storageKey,
          direction: nav.direction,
          method: nav.method,
          fromSlide: prevIdx,
          toSlide: wrapped,
          feature: release.features[wrapped]?.id,
        })
      }
      featureIndexRef.current = wrapped
      featureElapsedRef.current = 0
      if (swapTimerRef.current !== null) {
        window.clearTimeout(swapTimerRef.current)
        swapTimerRef.current = null
      }
      if (swapRafRef.current !== null) {
        window.cancelAnimationFrame(swapRafRef.current)
        swapRafRef.current = null
      }

      if (prefersReducedMotion) {
        setFeatureIndex(wrapped)
        setCopyPhase("idle")
        return
      }

      setCopyPhase("out")
      swapTimerRef.current = window.setTimeout(() => {
        swapTimerRef.current = null
        setFeatureIndex(wrapped)
        setCopyPhase("in")
        swapRafRef.current = window.requestAnimationFrame(() => {
          swapRafRef.current = window.requestAnimationFrame(() => {
            swapRafRef.current = null
            setCopyPhase("idle")
          })
        })
      }, 135)
    },
    [prefersReducedMotion, release.features, release.storageKey],
  )

  const triggerRewind = useCallback(() => {
    if (exitRef.current) return
    if (swapTimerRef.current !== null) {
      window.clearTimeout(swapTimerRef.current)
      swapTimerRef.current = null
    }
    if (swapRafRef.current !== null) {
      window.cancelAnimationFrame(swapRafRef.current)
      swapRafRef.current = null
    }
    if (prefersReducedMotion) {
      exitRef.current = { startPerf: performance.now(), fromTime: 0 }
      onClose()
      return
    }
    measureCrownTarget()
    setUiRevealed(false)
    setLogoSettled(false)
    uiRevealedRef.current = false
    logoSettledRef.current = false
    const now = performance.now()
    const elapsed = (now - startPerfRef.current) / 1000
    exitRef.current = { startPerf: now, fromTime: Math.min(elapsed, 1.9) }
  }, [measureCrownTarget, onClose, prefersReducedMotion])

  const handleClose = useCallback(
    (method: "escape" | "close_button") => {
      if (exitRef.current) return
      const slide = featureIndexRef.current
      void trackEvent(ConsoleEvent.RELEASE_INTRO_CLOSE, {
        release: release.storageKey,
        method,
        slide,
        feature: release.features[slide]?.id,
      })
      triggerRewind()
    },
    [release.features, release.storageKey, triggerRewind],
  )

  const handleContinue = useCallback(
    (method: "enter" | "button") => {
      if (exitRef.current) return
      const slide = featureIndexRef.current
      void trackEvent(ConsoleEvent.RELEASE_INTRO_CONTINUE, {
        release: release.storageKey,
        method,
        slide,
        feature: release.features[slide]?.id,
      })
      triggerRewind()
    },
    [release.features, release.storageKey, triggerRewind],
  )

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    overlayRootRef.current?.focus({ preventScroll: true })
    const onFocusIn = (e: FocusEvent) => {
      const root = overlayRootRef.current
      if (!root) return
      if (e.target instanceof Node && !root.contains(e.target)) {
        root.focus({ preventScroll: true })
      }
    }
    document.addEventListener("focusin", onFocusIn, true)
    return () => {
      document.removeEventListener("focusin", onFocusIn, true)
      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus({ preventScroll: true })
      }
    }
  }, [])

  useEffect(() => {
    const getFocusableElements = (): HTMLElement[] => {
      const root = overlayRootRef.current
      if (!root) return []
      const candidates = root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      )
      return Array.from(candidates).filter(
        (el) => !el.closest('[data-hook="release-intro-visual-pane"]'),
      )
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        handleClose("escape")
      } else if (e.key === "Tab") {
        const focusables = getFocusableElements()
        if (focusables.length === 0) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement
        const outsideOverlay =
          !active || !overlayRootRef.current?.contains(active)
        if (outsideOverlay) {
          e.preventDefault()
          e.stopPropagation()
          ;(e.shiftKey ? last : first).focus()
        } else if (e.shiftKey) {
          if (active === first || active === overlayRootRef.current) {
            e.preventDefault()
            e.stopPropagation()
            last.focus()
          }
        } else if (active === last) {
          e.preventDefault()
          e.stopPropagation()
          first.focus()
        }
      } else if (e.key === "Enter") {
        // Trigger "Continue to Console" when focus is neutral, outside overlay, or on Continue itself;
        // let focused links, tabs, Close, or Prev/Next buttons handle Enter natively.
        const active = document.activeElement
        const outsideOverlay =
          !active || !overlayRootRef.current?.contains(active)
        const isNeutralFocus =
          outsideOverlay ||
          active === overlayRootRef.current ||
          active.getAttribute("data-hook") === "release-intro-continue"
        if (!isNeutralFocus) return
        e.preventDefault()
        e.stopPropagation()
        handleContinue("enter")
      } else if (e.key === "ArrowRight") {
        if (e.metaKey || e.ctrlKey || e.altKey) return
        e.preventDefault()
        e.stopPropagation()
        switchFeature(featureIndexRef.current + 1, {
          direction: "next",
          method: "keyboard",
        })
      } else if (e.key === "ArrowLeft") {
        if (e.metaKey || e.ctrlKey || e.altKey) return
        e.preventDefault()
        e.stopPropagation()
        switchFeature(featureIndexRef.current - 1, {
          direction: "prev",
          method: "keyboard",
        })
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [handleClose, handleContinue, switchFeature])

  useEffect(() => {
    return () => {
      if (swapTimerRef.current !== null) {
        window.clearTimeout(swapTimerRef.current)
      }
      if (swapRafRef.current !== null) {
        window.cancelAnimationFrame(swapRafRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const canvas = fxCanvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const resolvedOrigin: LogoOrigin = origin ?? { x: 42, y: 24 }
    const isLight = theme.mode === "light"

    startPerfRef.current = performance.now()
    let lastPerf = startPerfRef.current
    let rafId = 0
    let gridScroll = 0

    let ringFired = false
    let topRightFired = false
    let impactFired = false
    let shake = 0
    let dollyPunch = 0
    let flashBoost = 0
    let wavePulse = 0
    let gridWarp = 4.2

    const sparks: Spark[] = []
    const shockwaves: Shockwave[] = []
    const speedSlashes: SpeedSlash[] = []

    const spawnSparks = (
      cx: number,
      cy: number,
      count: number,
      power: number,
    ) => {
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2
        const spd = (140 + Math.random() * 520) * power
        const pick = Math.random()
        const color =
          pick < 0.36
            ? theme.color.actionPrimary
            : pick < 0.68
              ? theme.color.contentAccentStrong
              : pick < 0.88
                ? theme.color.contentAccent
                : theme.color.contentInverse
        sparks.push({
          x: cx + (Math.random() - 0.5) * 24,
          y: cy + (Math.random() - 0.5) * 24,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          life: 0,
          maxLife: 0.42 + Math.random() * 0.52,
          size: 1.4 + Math.random() * 2.6,
          color,
        })
      }
    }

    const drawStaticBackdrop = () => {
      const w = window.innerWidth
      const h = window.innerHeight
      ctx.clearRect(0, 0, w, h)
      ctx.fillStyle = withAlpha(theme.color.surfaceStage, 0.985)
      ctx.fillRect(0, 0, w, h)

      const wash = ctx.createRadialGradient(
        w * 0.5,
        h * 0.24,
        10,
        w * 0.5,
        h * 0.24,
        Math.max(w, h) * 0.65,
      )
      wash.addColorStop(
        0,
        withAlpha(theme.color.contentAccent, isLight ? 0.11 : 0.2),
      )
      wash.addColorStop(
        0.48,
        withAlpha(theme.color.actionPrimary, isLight ? 0.05 : 0.12),
      )
      wash.addColorStop(1, withAlpha(theme.color.surfaceStage, 0))
      ctx.fillStyle = wash
      ctx.fillRect(0, 0, w, h)

      drawHorizonGrid(ctx, w, h, isLight ? 0.5 : 0.85, 0, theme.color, isLight)
    }

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.floor(window.innerWidth * dpr)
      canvas.height = Math.floor(window.innerHeight * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      measureCrownTarget()
      if (prefersReducedMotion) {
        drawStaticBackdrop()
      }
    }
    resize()
    window.addEventListener("resize", resize)

    if (prefersReducedMotion) {
      return () => {
        window.removeEventListener("resize", resize)
      }
    }

    const slashColors = [
      theme.color.actionPrimary,
      theme.color.actionPrimaryHover,
      theme.color.contentAccentStrong,
      theme.color.contentAccent,
      theme.color.actionPrimaryHover,
    ]
    for (let i = 0; i < 5; i++) {
      speedSlashes.push({
        delay: 0.14 + i * 0.055,
        life: 0,
        duration: 0.52,
        lane: (i - 2) * (window.innerWidth * 0.12),
        width: 46 + i * 8,
        color: slashColors[i],
      })
    }

    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick)
      const dt = Math.min(0.05, (now - lastPerf) / 1000)
      lastPerf = now

      const w = window.innerWidth
      const h = window.innerHeight

      shake *= Math.pow(0.002, dt)
      dollyPunch *= Math.pow(0.015, dt)
      flashBoost *= Math.pow(0.008, dt)
      wavePulse *= Math.pow(0.03, dt)
      gridWarp = lerp(gridWarp, 0.55, clamp01(dt * 2.5))
      gridScroll = (gridScroll + dt * 0.22 * gridWarp + 10) % 1

      let morphTime: number
      let dissolveProgress: number
      let crownCanvasFade = 1

      if (exitRef.current) {
        const rewindDur = 0.9
        const p = clamp01((now - exitRef.current.startPerf) / 1000 / rewindDur)
        if (p >= 1) {
          window.cancelAnimationFrame(rafId)
          onClose()
          return
        }
        morphTime = exitRef.current.fromTime * (1 - easeInOutCubic(p))
        dissolveProgress = 1 - easeOutCubic(p)
        crownCanvasFade = 1
      } else {
        morphTime = (now - startPerfRef.current) / 1000
        dissolveProgress = easeOutCubic(span(morphTime, 0, 0.3))

        const centerX = w * 0.5
        const centerY = h * 0.44

        if (!ringFired && morphTime >= 0.96) {
          ringFired = true
          shake = 4
          spawnSparks(centerX - 60, centerY, 18, 0.65)
        }
        if (!topRightFired && morphTime >= 1.15) {
          topRightFired = true
          shake = 5
          spawnSparks(centerX + 75, centerY - 55, 18, 0.75)
        }
        if (!impactFired && morphTime >= 1.32) {
          impactFired = true
          measureCrownTarget()
          // Single opening impact shockwave (NEVER repeats!)
          shake = 13
          dollyPunch = 0.22
          flashBoost = 1.0
          wavePulse = 1.0
          gridWarp = 5.0
          shockwaves.push({
            cx: centerX + 26,
            cy: centerY + 34,
            maxR: Math.max(w, h) * 0.48,
            color: theme.color.contentAccent,
            width: 4.5,
            life: 0,
            duration: 0.76,
          })
          spawnSparks(centerX + 26, centerY + 34, 52, 1.3)
        }

        // Pixel-locked cross-dissolve once the 3D Q reaches the exact original SVG Q crown
        crownCanvasFade = 1 - smooth(span(morphTime, 1.72, 1.94))

        if (!logoSettledRef.current && morphTime >= 1.72) {
          measureCrownTarget()
          logoSettledRef.current = true
          setLogoSettled(true)
        }
        if (!uiRevealedRef.current && morphTime >= 1.56) {
          uiRevealedRef.current = true
          setUiRevealed(true)
        }

        if (uiRevealedRef.current) {
          const activeIdx = featureIndexRef.current
          if (!timerPausedRef.current) {
            featureElapsedRef.current += dt
          }
          const fillEl = progressFillRefs.current[activeIdx]
          if (fillEl) {
            fillEl.style.transform = `scaleX(${clamp01(
              featureElapsedRef.current / FEATURE_HOLD_SECS,
            ).toFixed(4)})`
          }
          if (
            !timerPausedRef.current &&
            featureElapsedRef.current >= FEATURE_HOLD_SECS
          ) {
            switchFeature(activeIdx + 1)
          }
        }
      }

      ctx.clearRect(0, 0, w, h)

      // 1. Atmospheric backdrop scrim + monochromatic brand-pink wash
      ctx.fillStyle = withAlpha(
        theme.color.surfaceStage,
        dissolveProgress * 0.985,
      )
      ctx.fillRect(0, 0, w, h)

      const wash = ctx.createRadialGradient(
        w * 0.5,
        h * 0.24,
        10,
        w * 0.5,
        h * 0.24,
        Math.max(w, h) * 0.65,
      )
      wash.addColorStop(
        0,
        withAlpha(
          theme.color.contentAccent,
          dissolveProgress * (isLight ? 0.11 : 0.2),
        ),
      )
      wash.addColorStop(
        0.48,
        withAlpha(
          theme.color.actionPrimary,
          dissolveProgress * (isLight ? 0.05 : 0.12),
        ),
      )
      wash.addColorStop(1, withAlpha(theme.color.surfaceStage, 0))
      ctx.fillStyle = wash
      ctx.fillRect(0, 0, w, h)

      // 2. Opening shatter shards (0 -> 0.70s)
      if (morphTime < 0.72) {
        const shardA =
          (1 - smooth(span(morphTime, 0.24, 0.7))) *
          smooth(span(morphTime, 0, 0.08))
        if (shardA > 0.01) {
          const shardColors = [
            theme.color.actionPrimary,
            theme.color.actionPrimaryHover,
            theme.color.contentAccent,
          ]
          ctx.save()
          ctx.globalCompositeOperation = isLight ? "source-over" : "lighter"
          for (const sh of DISSOLVE_SHARDS) {
            const x0 = sh.rx * w
            const y0 = sh.ry * h
            const dx = x0 - resolvedOrigin.x
            const dy = y0 - resolvedOrigin.y
            const dist = Math.hypot(dx, dy) || 1
            const push = Math.pow(morphTime, 1.4) * 320 * sh.speed
            ctx.save()
            ctx.translate(x0 + (dx / dist) * push, y0 + (dy / dist) * push)
            ctx.rotate(sh.rot + morphTime * sh.rotV)
            ctx.globalAlpha = shardA * 0.65
            ctx.fillStyle = shardColors[sh.tint]
            ctx.fillRect(-sh.size / 2, -sh.size * 0.35, sh.size, sh.size * 0.7)
            ctx.restore()
          }
          ctx.restore()
        }
      }

      // 3. Perspective horizon grid
      drawHorizonGrid(
        ctx,
        w,
        h,
        dissolveProgress * (isLight ? 0.5 : 0.85),
        gridScroll,
        theme.color,
        isLight,
      )

      // 4. Opening crimson slash barrage
      for (let i = speedSlashes.length - 1; i >= 0; i--) {
        const sl = speedSlashes[i]
        sl.life += dt
        const local = sl.life - sl.delay
        if (local < 0) continue
        const p = local / sl.duration
        if (p >= 1) {
          speedSlashes.splice(i, 1)
          continue
        }
        const sweep = easeOutCubic(p)
        const alpha = Math.sin(p * Math.PI) * (isLight ? 0.45 : 0.7)
        const xCenter = w * 0.5 + sl.lane + lerp(-w * 0.65, w * 0.65, sweep)
        const slant = h * 0.55
        ctx.save()
        ctx.globalCompositeOperation = isLight ? "source-over" : "lighter"
        ctx.globalAlpha = alpha
        const g = ctx.createLinearGradient(
          xCenter - slant,
          -80,
          xCenter + slant,
          h + 80,
        )
        g.addColorStop(0, withAlpha(sl.color, 0))
        g.addColorStop(0.5, sl.color)
        g.addColorStop(1, withAlpha(sl.color, 0))
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.moveTo(xCenter - slant - sl.width / 2, -80)
        ctx.lineTo(xCenter - slant + sl.width / 2, -80)
        ctx.lineTo(xCenter + slant + sl.width / 2, h + 80)
        ctx.lineTo(xCenter + slant - sl.width / 2, h + 80)
        ctx.closePath()
        ctx.fill()
        ctx.restore()
      }

      // 5. Opening trial-wave energy ribbon
      drawTrialWaveRibbon(ctx, w, h * 0.44, wavePulse, theme.color, isLight)

      // 6. 22-segment 3D Q prism -> lands pixel-locked onto OriginalQMarkCrown!
      draw3DQEmblem({
        ctx,
        w,
        h,
        morphTime,
        origin: resolvedOrigin,
        crownTarget: crownTargetRef.current,
        shake,
        dollyPunch,
        flashBoost,
        crownOpacityFade: crownCanvasFade,
        colors: theme.color,
        isLight,
      })

      // 7. Single opening shockwave
      for (let i = shockwaves.length - 1; i >= 0; i--) {
        const sw = shockwaves[i]
        sw.life += dt
        const p = sw.life / sw.duration
        if (p >= 1) {
          shockwaves.splice(i, 1)
          continue
        }
        const r = lerp(24, sw.maxR, easeOutExpo(p))
        const a = (1 - p) * (1 - p)
        ctx.save()
        ctx.globalCompositeOperation = isLight ? "source-over" : "lighter"
        ctx.globalAlpha = a * 0.85
        ctx.strokeStyle = sw.color
        ctx.lineWidth = sw.width * (1 - p * 0.7)
        ctx.beginPath()
        ctx.arc(sw.cx, sw.cy, r, 0, Math.PI * 2)
        ctx.stroke()
        ctx.restore()
      }

      // 8. Opening impact sparks
      ctx.save()
      ctx.globalCompositeOperation = isLight ? "source-over" : "lighter"
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i]
        sp.life += dt
        if (sp.life >= sp.maxLife) {
          sparks.splice(i, 1)
          continue
        }
        const drag = Math.pow(0.06, dt)
        sp.vx *= drag
        sp.vy *= drag
        sp.x += sp.vx * dt
        sp.y += sp.vy * dt
        const a = 1 - sp.life / sp.maxLife
        ctx.globalAlpha = a
        ctx.strokeStyle = sp.color
        ctx.lineWidth = sp.size * a
        ctx.lineCap = "round"
        ctx.beginPath()
        ctx.moveTo(sp.x, sp.y)
        ctx.lineTo(sp.x - sp.vx * 0.028, sp.y - sp.vy * 0.028)
        ctx.stroke()
      }
      ctx.restore()
    }

    rafId = window.requestAnimationFrame(tick)
    return () => {
      window.cancelAnimationFrame(rafId)
      window.removeEventListener("resize", resize)
    }
  }, [
    measureCrownTarget,
    onClose,
    origin,
    prefersReducedMotion,
    release,
    switchFeature,
    theme,
  ])

  useEffect(() => {
    progressFillRefs.current.forEach((el, idx) => {
      if (!el) return
      el.style.transform =
        idx < featureIndex || (prefersReducedMotion && idx === featureIndex)
          ? "scaleX(1)"
          : "scaleX(0)"
    })
  }, [featureIndex, prefersReducedMotion])

  const activeFeature = release.features[featureIndex] ?? release.features[0]

  const content = (
    <OverlayRoot
      ref={overlayRootRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`What's new in ${release.title}`}
      data-hook="release-intro-overlay"
    >
      <FxCanvas ref={fxCanvasRef} aria-hidden="true" />

      <CloseButton
        title="Close"
        data-hook="release-intro-close"
        onClick={() => handleClose("close_button")}
      >
        <XIcon size={28} weight="bold" />
      </CloseButton>

      <StoryDock>
        {/* Big original QuestDB Q mark (pixel-locked with 3D landing) + bold title directly under it */}
        <BrandHeader>
          <OriginalQMarkCrown
            ref={crownMarkRef}
            $visible={logoSettled}
            data-hook="release-intro-logo"
          >
            <OriginalQuestDBMark />
          </OriginalQMarkCrown>
          <ReleaseTitle $visible={uiRevealed}>{release.title}</ReleaseTitle>
        </BrandHeader>

        <CarouselRow $visible={uiRevealed}>
          <NavArrowButton
            type="button"
            aria-label="Previous feature"
            data-hook="release-intro-prev"
            onClick={() =>
              switchFeature(featureIndexRef.current - 1, {
                direction: "prev",
                method: "button",
              })
            }
          >
            <CaretLeftIcon size={22} weight="bold" />
          </NavArrowButton>

          <FeatureShowcase
            data-hook="release-intro-showcase"
            onMouseEnter={() => {
              timerPausedRef.current = true
            }}
            onMouseLeave={() => {
              timerPausedRef.current = false
            }}
          >
            <VisualPane
              inert
              aria-hidden="true"
              data-hook="release-intro-visual-pane"
            >
              {activeFeature.visual === "dashboards" ? (
                <MarketsDeskPreview />
              ) : (
                <FeatureVisual kind={activeFeature.visual} />
              )}
            </VisualPane>

            <CopyPane $phase={copyPhase}>
              <CopyHeaderGroup>
                <FeatureBadge>{activeFeature.badge}</FeatureBadge>
                <FeatureHeading>{activeFeature.heading}</FeatureHeading>
                <FeatureDesc>{activeFeature.description}</FeatureDesc>
              </CopyHeaderGroup>

              <FeaturePoints>
                {activeFeature.points.map((point) => (
                  <FeaturePoint key={point}>{point}</FeaturePoint>
                ))}
              </FeaturePoints>
            </CopyPane>
          </FeatureShowcase>

          <NavArrowButton
            type="button"
            aria-label="Next feature"
            data-hook="release-intro-next"
            onClick={() =>
              switchFeature(featureIndexRef.current + 1, {
                direction: "next",
                method: "button",
              })
            }
          >
            <CaretRightIcon size={22} weight="bold" />
          </NavArrowButton>
        </CarouselRow>

        {/* questdb.io QuoteSpotlight-style segmented story timer bars */}
        <FeatureStoryBar
          $visible={uiRevealed}
          role="tablist"
          aria-label="Release highlights"
        >
          {release.features.map((feature, idx) => (
            <StorySegmentButton
              key={feature.id}
              type="button"
              role="tab"
              aria-selected={idx === featureIndex}
              $active={idx === featureIndex}
              $past={idx < featureIndex}
              data-hook={`release-intro-tab-${feature.id}`}
              onClick={() =>
                switchFeature(idx, { direction: "tab", method: "tab" })
              }
            >
              <SegmentLabel $active={idx === featureIndex}>
                {feature.tab}
              </SegmentLabel>
              <SegmentTrack>
                <SegmentFill
                  $active={idx === featureIndex}
                  ref={(el) => {
                    progressFillRefs.current[idx] = el
                  }}
                />
              </SegmentTrack>
            </StorySegmentButton>
          ))}
        </FeatureStoryBar>

        <ActionRow $visible={uiRevealed}>
          <ContinueButton
            variant="primary"
            dataHook="release-intro-continue"
            onClick={() => handleContinue("button")}
          >
            Continue to Console
          </ContinueButton>
          <ReleaseNotesLink
            href={release.releaseNotesUrl}
            target="_blank"
            rel="noreferrer"
            data-hook="release-intro-release-notes"
            onClick={() => {
              void trackEvent(ConsoleEvent.RELEASE_INTRO_RELEASE_NOTES_CLICK, {
                release: release.storageKey,
                slide: featureIndex,
                feature: activeFeature.id,
              })
            }}
          >
            <span>View release notes</span>
            <ExternalLink size={15} />
          </ReleaseNotesLink>
        </ActionRow>
      </StoryDock>
    </OverlayRoot>
  )

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content
}

export default ReleaseIntroOverlay
