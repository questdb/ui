import React, { useEffect, useRef, useState } from "react"
import styled, { css } from "styled-components"
import { ButtonBase } from "../Button"
import { color } from "../../utils"
import {
  CHAT_AGENTS,
  type GalleryChatAgent,
} from "../../utils/localAgent/chatAgents"
import { AgentLogo } from "../AgentLogo"

export type PromoAgentId = GalleryChatAgent["id"]
const PROMO_AGENT_IDS = CHAT_AGENTS.map((agent) => agent.id)

// The agents the promo works with, as overlapping badges across the panel.
// The one shown (hovered, focused, kept, or the gallery's turn) wears the
// active colour of the feature list and names itself in "Works with …".
//
// - Hover: the row splits into one rectangle per agent at the midpoints
//   between badges, so overlaps and the lifted badge do not flicker. A
//   neighbour takes HYSTERESIS px past the border; leaving waits LEAVE_MS.
// - Only activating a badge selects an agent for the command. Activating it
//   again releases it. Hover, focus and rotation only change the preview.
// - Gallery: while nobody points at or focuses the row and none is kept, the
//   agents take turns every GALLERY_MS. Not with reduced motion, and not while
//   `paused`.

const HYSTERESIS = 8
const LEAVE_MS = 140
const GALLERY_MS = 2000
const GALLERY_START_MS = 1200
const DEFAULT_WHO = "Claude Code, Codex and more"

export const agentLabelOf = (id: PromoAgentId): string =>
  CHAT_AGENTS.find((agent) => agent.id === id)?.label ?? id

const Root = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1rem;
`

const Who = styled.div`
  font-size: 1.15rem;
  color: ${color("contentMuted")};
`

const WhoName = styled.span<{ $on: boolean }>`
  font-weight: 500;
  color: ${({ $on, theme }) =>
    $on ? theme.color.contentPrimary : theme.color.contentSecondary};
  @media (prefers-reduced-motion: no-preference) {
    transition: color 0.15s;
  }
`

const Row = styled.div`
  display: flex;
  padding-top: 0.8rem;
  margin-top: -0.8rem;
  cursor: pointer;
`

const lifted = css`
  transform: translateY(-0.4rem);
  z-index: 10;
`

const Badge = styled(ButtonBase)<{
  $shown: boolean
  $ring: boolean
  $depth: number
}>`
  && {
    position: relative;
    z-index: ${({ $depth }) => $depth};
    flex: 1 1 0;
    min-width: 0;
    height: auto;
    aspect-ratio: 1;
    margin-left: -0.7rem;
    padding: 0;
    border: 0;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    color: ${color("contentSecondary")};
    background: ${color("controlSurface")};
    box-shadow:
      0 0 0 0.25rem ${color("surfaceOverlay")},
      inset 0 0 0 1px ${color("borderSubtle")};
    @media (prefers-reduced-motion: no-preference) {
      transition: transform 0.25s cubic-bezier(0.3, 0.7, 0.4, 1);
      animation: agentBadgeIn 0.35s ease backwards;
    }
  }

  &&:first-child {
    margin-left: 0;
  }

  &&:focus-visible {
    outline: 1px solid ${color("statusInfo")};
    outline-offset: 3px;
  }

  svg,
  img {
    width: 38%;
    height: 38%;
  }

  ${({ $shown, theme }) =>
    $shown &&
    css`
      && {
        ${lifted};
        color: ${theme.color.contentPrimary};
        background: ${theme.color.controlSurfaceHover};
      }
    `}

  ${({ $ring, theme }) =>
    $ring &&
    css`
      && {
        background:
          linear-gradient(
            ${theme.color.interactionAccentActive},
            ${theme.color.interactionAccentActive}
          ),
          ${theme.color.controlSurface};
        box-shadow:
          0 0 0 0.25rem ${theme.color.surfaceOverlay},
          inset 0 0 0 1.5px ${theme.color.borderAccentStrong};
      }
    `}

  @keyframes agentBadgeIn {
    from {
      opacity: 0;
      transform: translateX(-0.6rem);
    }
  }
`

type Props = {
  selected: PromoAgentId | null
  onChange: (id: PromoAgentId | null) => void
  paused?: boolean
}

export const AgentGallery = ({ selected, onChange, paused = false }: Props) => {
  const badgeRefs = useRef<(HTMLButtonElement | null)[]>([])
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [hovered, setHovered] = useState<number>(-1)
  const [focused, setFocused] = useState<number>(-1)
  const [turn, setTurn] = useState<number>(-1)
  const [motionAllowed, setMotionAllowed] = useState(false)
  const kept = selected === null ? -1 : PROMO_AGENT_IDS.indexOf(selected)
  const shown =
    hovered >= 0 ? hovered : focused >= 0 ? focused : kept >= 0 ? kept : turn
  const shownId = shown >= 0 ? PROMO_AGENT_IDS[shown] : null

  useEffect(() => () => clearTimeout(leaving.current), [])

  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)")
    const update = () => setMotionAllowed(!query?.matches)
    update()
    query?.addEventListener?.("change", update)
    return () => query?.removeEventListener?.("change", update)
  }, [])

  // A pause cancels the first turn's delay just like the interval, so
  // resuming schedules whichever one is due.
  const canRotate =
    motionAllowed && !paused && hovered < 0 && focused < 0 && kept < 0
  const started = turn >= 0
  useEffect(() => {
    if (!canRotate) return
    if (!started) {
      const start = setTimeout(() => setTurn(0), GALLERY_START_MS)
      return () => clearTimeout(start)
    }
    const id = setInterval(
      () => setTurn((t) => (t + 1) % PROMO_AGENT_IDS.length),
      GALLERY_MS,
    )
    return () => clearInterval(id)
  }, [canRotate, started])

  const toggle = (index: number) => {
    // Keep the released agent on display until the next turn, if any.
    if (index === kept) setTurn(index)
    onChange(index === kept ? null : PROMO_AGENT_IDS[index])
  }

  // Pointer: rectangles at the midpoints between badges, with hysteresis.
  const slotAt = (event: React.MouseEvent<HTMLDivElement>) => {
    const row = event.currentTarget
    const rect = row.getBoundingClientRect()
    const scale = rect.width / row.offsetWidth || 1
    const x = (event.clientX - rect.left) / scale + row.offsetLeft
    const badges = badgeRefs.current
    const borders = badges.slice(1).map((b, i) => {
      const a = badges[i]
      if (!a || !b) return 0
      return (
        (a.offsetLeft + a.offsetWidth / 2 + b.offsetLeft + b.offsetWidth / 2) /
        2
      )
    })
    const found = borders.findIndex((b) => x < b)
    const index = found < 0 ? PROMO_AGENT_IDS.length - 1 : found
    if (hovered < 0 || index === hovered) return index
    const edge = index > hovered ? borders[hovered] : borders[hovered - 1]
    return Math.abs(x - edge) < HYSTERESIS ? hovered : index
  }

  return (
    <Root>
      <Who>
        Works with{" "}
        <WhoName $on={shown >= 0} data-hook="agent-promo-works-with">
          {shownId ? agentLabelOf(shownId) : DEFAULT_WHO}
        </WhoName>
      </Who>
      <Row
        data-hook="agent-promo-agents"
        onPointerMove={(event: React.PointerEvent<HTMLDivElement>) => {
          clearTimeout(leaving.current)
          setHovered(slotAt(event))
        }}
        onPointerLeave={() => {
          clearTimeout(leaving.current)
          leaving.current = setTimeout(() => setHovered(-1), LEAVE_MS)
        }}
        onClick={(event: React.MouseEvent<HTMLDivElement>) => {
          if (event.detail === 0) return
          // A pointer can click without moving after a keyboard choice.
          toggle(hovered >= 0 ? hovered : slotAt(event))
        }}
      >
        {PROMO_AGENT_IDS.map((id, i) => (
          <Badge
            key={id}
            ref={(node: HTMLButtonElement | null) => {
              badgeRefs.current[i] = node
            }}
            type="button"
            aria-label={agentLabelOf(id)}
            aria-pressed={kept === i}
            data-hook={`agent-promo-agent-${id}`}
            $shown={shown === i}
            $ring={
              kept === i ||
              (hovered < 0 && focused < 0 && kept < 0 && turn === i)
            }
            $depth={PROMO_AGENT_IDS.length - i}
            style={{ animationDelay: `${i * 50}ms` }}
            onFocus={() => {
              clearTimeout(leaving.current)
              setHovered(-1)
              setFocused(i)
            }}
            onBlur={() => {
              setFocused((current) => (current === i ? -1 : current))
            }}
            // The mouse is handled by the row; this is the keyboard's way in.
            onClick={(event: React.MouseEvent) => {
              if (event.detail === 0) {
                setHovered(-1)
                toggle(i)
              }
            }}
          >
            <AgentLogo id={id} active={shown === i} />
          </Badge>
        ))}
      </Row>
    </Root>
  )
}
