import type { AgentOutboundMessage } from "../../../../src/utils/localAgent/protocol"

// The server says that the agent has a turn's message before anything else the
// agent reports of the turn. An end that follows no such report has to say so.
export const dispatchedFirst = <T extends object>(
  deliver: (message: T | AgentOutboundMessage) => void,
) => {
  const dispatched = new Set<string>()
  return (message: T | AgentOutboundMessage) => {
    const report = message as Partial<AgentOutboundMessage>
    const isFromAgent =
      report.type === "agent_update" ||
      (report.type === "agent_turn_end" &&
        report.result?.outcome === "completed" &&
        report.result.dispatched !== false)
    if (isFromAgent) {
      const { v, conversationId, turnId } = report as {
        v: string
        conversationId: string
        turnId: string
      }
      if (!dispatched.has(turnId))
        deliver({
          v,
          conversationId,
          turnId,
          type: "agent_update",
          update: { kind: "dispatched" },
        })
      dispatched.add(turnId)
    }
    deliver(message)
  }
}
