import React from "react"
import styled from "styled-components"
import { WarningIcon } from "@phosphor-icons/react"
import {
  EXPECTED_MCP_VERSION,
  type BridgeVersionMismatch,
} from "../../../utils/mcp/protocolVersion"
import {
  connectCommandOf,
  consoleUrlOf,
} from "../../../components/ConnectCodingAgent/connectCommand"
import { CopyableCommand } from "./CopyableCommand"
import { chatAgentOf } from "../../../utils/localAgent/chatAgents"

const Text = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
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
  agentLabel,
  agentId = null,
}: {
  severity: BridgeVersionMismatch
  agentLabel: string
  agentId?: string | null
}) => {
  // A custom agent (--agent-command) has no preset: no command runs it.
  const preset = chatAgentOf({ id: agentId ?? undefined, label: agentLabel })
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
            preset
              ? "restart with:"
              : "restart with the connect command you used before.",
          )}
        </Detail>
        {preset && (
          <CopyableCommand
            command={connectCommandOf(
              consoleUrlOf(window.location),
              "npx",
              preset.id,
            )}
          />
        )}
      </Text>
    </>
  )
}
