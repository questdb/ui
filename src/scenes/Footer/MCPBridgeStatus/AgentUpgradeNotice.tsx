import React, { useState } from "react"
import styled from "styled-components"
import { WarningIcon } from "@phosphor-icons/react"
import {
  EXPECTED_MCP_VERSION,
  MCP_PACKAGE,
  type BridgeVersionMismatch,
} from "../../../utils/mcp/protocolVersion"
import {
  restartCommandOf,
  consoleUrlOf,
  type CommandChannel,
} from "../../../components/ConnectCodingAgent/connectCommand"
import { CommandChannelSwitch } from "../../../components/ConnectCodingAgent/parts"
import { CopyableCommand } from "./CopyableCommand"
import { chatAgentOf } from "../../../utils/localAgent/chatAgents"

const Text = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  flex: 1;
  min-width: 0;
  line-height: 1.4;
`

const Detail = styled.span`
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentSecondary};
  word-break: break-word;
`

const messageOf = (severity: BridgeVersionMismatch, restart: string) =>
  severity === "major"
    ? `This console expects ${EXPECTED_MCP_VERSION}. Stop the process and ${restart}`
    : `This console expects ${EXPECTED_MCP_VERSION}. Some tools may not work until you stop the process and ${restart}`

// Chat mode: the agent's MCP server runs another version than this console
// expects. Titles match the terminal mode's BridgeUpgradeNotice; the command
// runs the same agent again.
export const AgentUpgradeNotice = ({
  severity,
  agentId = null,
  workspace,
  isDefaultWorkspace,
  channel: controlledChannel,
}: {
  severity: BridgeVersionMismatch
  agentId?: string | null
  workspace: string | null
  isDefaultWorkspace: boolean
  channel?: CommandChannel
}) => {
  const [uncontrolledChannel, setUncontrolledChannel] =
    useState<CommandChannel>("npx")
  const channel = controlledChannel ?? uncontrolledChannel
  // Only a confirmed preset id gets a copyable --agent flag; unconfirmed links
  // and custom agents (--agent-command) instruct using previous flags.
  const preset = agentId ? chatAgentOf({ id: agentId }) : null
  const command = restartCommandOf(
    consoleUrlOf(window.location),
    preset,
    workspace,
    channel,
    isDefaultWorkspace,
  )
  const fallbackLauncher =
    channel === "standalone"
      ? `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs connect`
      : `npx ${MCP_PACKAGE}@${EXPECTED_MCP_VERSION} connect`
  return (
    <>
      <WarningIcon size={16} weight="duotone" />
      <Text>
        <strong>
          {severity === "major" ? "Update required" : "Update recommended"}
        </strong>
        <Detail>
          {messageOf(
            severity,
            command
              ? "restart with:"
              : `restart using ${fallbackLauncher} with your previous flags.`,
          )}
        </Detail>
        {command && <CopyableCommand key={channel} command={command} />}
        {controlledChannel === undefined && (
          <Detail>
            {channel === "npx"
              ? "Using the standalone file?"
              : "Run this from the folder containing the .mjs file."}{" "}
            <CommandChannelSwitch
              channel={channel}
              onChange={setUncontrolledChannel}
            />
          </Detail>
        )}
      </Text>
    </>
  )
}
