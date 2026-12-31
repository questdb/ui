import type { MCPBridgeClient } from "../utils/mcp/MCPBridgeClient"
import { EXPECTED_MCP_VERSION } from "../utils/mcp/protocolVersion"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentPromptMessage,
  AgentTurnResult,
  AgentUpdate,
} from "../utils/localAgent/protocol"

const COMPLETED: AgentTurnResult = {
  outcome: "completed",
  stopReason: "end_turn",
  usage: null,
}

// Stands in for the bridge to a coding agent: it keeps what the console sends,
// and reports on the latest prompt unless a test names another one.
export const createFakeAgentBridge = () => {
  const sent: AgentInboundMessage[] = []
  let deliver: (msg: AgentOutboundMessage) => void = () => undefined
  const client = {
    canSendAgentMessage: () => true,
    on: (_event: "agentMessage", handler: typeof deliver) => {
      deliver = handler
      return () => undefined
    },
    sendAgentMessage: (msg: AgentInboundMessage) => {
      sent.push(msg)
      return true
    },
  } as unknown as MCPBridgeClient
  const prompts = () => sent.filter((msg) => msg.type === "agent_prompt")
  const lastPrompt = () => {
    const prompt = prompts().at(-1)
    if (!prompt) throw new Error("Expected a prompt")
    return prompt
  }
  const turnOf = ({ conversationId, turnId }: AgentPromptMessage) => ({
    v: EXPECTED_MCP_VERSION,
    conversationId,
    turnId,
  })
  return {
    client,
    prompts,
    lastPrompt,
    deliver: (msg: AgentOutboundMessage) => deliver(msg),
    update: (update: AgentUpdate, prompt = lastPrompt()) =>
      deliver({ ...turnOf(prompt), type: "agent_update", update }),
    endTurn: (result = COMPLETED, prompt = lastPrompt()) =>
      deliver({ ...turnOf(prompt), type: "agent_turn_end", result }),
  }
}
