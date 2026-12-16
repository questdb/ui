import React, { forwardRef, useCallback, useEffect, useState } from "react"
import styled, { css, keyframes } from "styled-components"
import type { DefaultTheme } from "styled-components"
import { PlugsConnectedIcon, PlugsIcon } from "@phosphor-icons/react"
import { ButtonBase, PopperToggle } from "../../../components"
import { AgentLogo } from "../../../components/AgentLogo"
import {
  chatAgentOf,
  type ChatAgent,
} from "../../../utils/localAgent/chatAgents"
import { useMCPBridge } from "../../../providers/MCPBridgeProvider"
import { McpAgentPopover } from "./McpAgentPopover"
import { ChatAgentPopover } from "./ChatAgentPopover"
import { chatAgentStatusOf, mcpAgentStatusOf } from "./agentStatus"
import { AgentChangesPopper } from "./AgentChangesPopper"
import { useAgentChanges } from "./useAgentChanges"
import { Tone, accentColor, deriveTone, pillSuffix } from "./tone"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { statusInfoFocus } from "../../../theme"
import { useLocalAgent } from "../../../utils/localAgent/LocalAgentContext"

const pulse = keyframes`
  0%, 100% { opacity: 1; }
  50%      { opacity: 0.45; }
`

type PillStyleProps = {
  $tone: Tone
  $blink: boolean
  $newChanges: boolean
}

// New agent changes turn the pill cyan regardless of the connection tone —
// they are the one state the user can act on straight from the footer, and
// cyan is what the popover band already uses for the same message. Only the
// outline and icon carry it; the surface stays whatever the tone gives.
const accent = ({
  theme,
  $tone,
  $newChanges,
}: PillStyleProps & { theme: DefaultTheme }) =>
  $newChanges ? theme.color.statusInfo : theme.color[accentColor($tone)]

// Idle is neutral chrome, not a status: it outlines in the shared border the
// neighbouring version badge uses, while its icon stays readable. Every other
// tone — and any tone with agent changes — outlines in its own accent.
const outline = (props: PillStyleProps & { theme: DefaultTheme }) =>
  props.$tone === "idle" && !props.$newChanges
    ? props.theme.color.borderStrong
    : accent(props)

// The pill carries no surface of its own where it would only restate the
// footer: always on dark, and in the idle tone on light. It keeps its
// outline, and gains a surface on hover.
const isFlush = ({ theme, $tone }: PillStyleProps & { theme: DefaultTheme }) =>
  theme.mode === "dark" || $tone === "idle"

const flushStyles = css`
  background: transparent;
  box-shadow: none;

  &:hover {
    box-shadow: none;
  }
`

const Wrapper = styled(ButtonBase)<PillStyleProps>`
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  height: 3.2rem;
  padding: 0 1.2rem;
  border: 1px solid ${outline};
  border-radius: 0.6rem;
  background: ${({ theme }) => theme.color.controlSurface};
  box-shadow: 0 0.1rem 0.2rem ${({ theme }) => theme.color.shadowSubtle};
  color: ${({ theme }) => theme.color.contentPrimary};
  font: inherit;
  font-size: 1.25rem;
  font-weight: 500;
  cursor: pointer;
  transition:
    background 0.15s ease,
    border-color 0.15s ease,
    box-shadow 0.15s ease;

  &:hover {
    background: ${({ theme }) => theme.color.controlSurfaceHover};
    border-color: ${outline};
    box-shadow: 0 0.2rem 0.5rem ${({ theme }) => theme.color.shadowSoft};
  }

  &:focus-visible {
    outline: 1px solid ${({ theme }) => statusInfoFocus(theme.color.statusInfo)};
    outline-offset: 2px;
  }

  ${(props) => isFlush(props) && flushStyles}

  svg, img {
    color: ${accent};
    flex-shrink: 0;
    ${({ $tone, $blink }) =>
      ($tone === "connecting" || $blink) &&
      css`
        @media (prefers-reduced-motion: no-preference) {
          animation: ${pulse} 1.2s ease-in-out infinite;
        }
      `}
  }
`

type PillProps = {
  agent: ChatAgent | null
  tone: Tone
  label: string
  title: string
  blink: boolean
  newChanges: boolean
}

const Pill = forwardRef<
  HTMLButtonElement,
  PillProps & React.HTMLAttributes<HTMLButtonElement>
>(({ agent, tone, label, title, blink, newChanges, ...rest }, ref) => {
  const Icon =
    tone === "connected" || tone === "warning" ? PlugsConnectedIcon : PlugsIcon
  return (
    <Wrapper
      ref={ref}
      type="button"
      title={title}
      aria-label={label}
      data-hook="mcp-status-pill"
      $tone={tone}
      $blink={blink}
      $newChanges={newChanges}
      {...rest}
    >
      {agent ? (
        <AgentLogo id={agent.id} size={15} />
      ) : (
        <Icon size={15} weight="duotone" />
      )}
      <span>{label}</span>
    </Wrapper>
  )
})
Pill.displayName = "MCPBridgeStatusPill"

const POPPER_MODIFIERS = [
  { name: "offset", options: { offset: [0, 8] as [number, number] } },
]

const Container = styled.div`
  display: inline-flex;
`

const Announcer = styled.span`
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
`

export const MCPBridgeStatus: React.FC = () => {
  const { status, url, token, versionMismatch, pairedAgent, mcpClient } =
    useMCPBridge()
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [anchorEl, setAnchorEl] = useState<HTMLDivElement | null>(null)
  const agentChanges = useAgentChanges()
  const localAgent = useLocalAgent()
  const paired = !!(url && token)
  const bridgeTone = deriveTone(paired, status, versionMismatch)
  // The link only names the agent. Keep the identity from hello when the
  // channel is released after retries, but not when the pairing is cleared.
  const info = localAgent?.info
  const [lastInfo, setLastInfo] = useState(info)
  const offline = status === "disconnected" && !!pairedAgent
  useEffect(() => {
    if (!offline) setLastInfo(info)
  }, [offline, info])
  const chatAgent = paired ? ((offline ? lastInfo : info) ?? pairedAgent) : null
  const chatAgentLabel = chatAgent?.label
  const agentStatus = chatAgentLabel
    ? chatAgentStatusOf({
        agentLabel: chatAgentLabel,
        agent: localAgent,
        bridgeTone,
        versionMismatch,
      })
    : mcpAgentStatusOf({ tone: bridgeTone, client: mcpClient, versionMismatch })
  const tone = agentStatus.tone

  let label = agentStatus.label
  let title = `${agentStatus.description} ${
    tone === "idle" ? "Click to see how." : "Click to manage."
  }`

  const closePopover = useCallback(() => setPopoverOpen(false), [])

  // Opening the popover is the user's "check": it shows the agent-changes
  // row, so the pill stops blinking until the next background edit.
  const handleToggle = (open: boolean) => {
    if (open) void trackEvent(ConsoleEvent.MCP_STATUS_POPOVER_OPEN, { tone })
    setPopoverOpen(open)
    if (open) agentChanges.markPopoverOpened()
  }

  // Viewing the change also closes the pair popover if it's open.
  const handleView = useCallback(() => {
    void agentChanges.view()
    setPopoverOpen(false)
  }, [agentChanges])

  const suffix = pillSuffix(agentChanges.unread, bridgeTone)
  if (suffix) label = `${label} (${suffix})`
  const changeMessage = `${agentChanges.messagePrefix} ${agentChanges.label}`
  if (agentChanges.unread) title = `${title} ${changeMessage}.`

  return (
    <Container ref={setAnchorEl}>
      <PopperToggle
        placement="top-end"
        modifiers={POPPER_MODIFIERS}
        active={popoverOpen}
        onToggle={handleToggle}
        trigger={
          <Pill
            agent={paired ? chatAgentOf(chatAgent ?? mcpClient) : null}
            tone={tone}
            label={label}
            title={title}
            blink={agentChanges.unread}
            newChanges={agentChanges.unread}
          />
        }
      >
        {chatAgent?.label ? (
          <ChatAgentPopover
            open={popoverOpen}
            onClose={closePopover}
            agentChanges={agentChanges}
            agentInfo={chatAgent}
          />
        ) : (
          <McpAgentPopover
            open={popoverOpen}
            onClose={closePopover}
            agentChanges={agentChanges}
          />
        )}
      </PopperToggle>
      <AgentChangesPopper
        open={agentChanges.showPopper && !popoverOpen}
        anchorEl={anchorEl}
        messagePrefix={agentChanges.messagePrefix}
        label={agentChanges.label}
        onView={handleView}
        onDismiss={agentChanges.dismiss}
        onAutoHidePausedChange={agentChanges.setAutoHidePaused}
      />
      <Announcer role="status" aria-live="polite" aria-atomic="true">
        {agentChanges.hasUnseen ? changeMessage : ""}
      </Announcer>
    </Container>
  )
}

export default MCPBridgeStatus
