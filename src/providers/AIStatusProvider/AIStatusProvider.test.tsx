// @vitest-environment jsdom
import React, { useState } from "react"
import { act } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  buildOperationSections,
  getSectionDuration,
} from "../../components/AIStatusIndicator/AssistantModes"
import { createModelToolsClient } from "../../utils/ai/aiAssistant"
import { dispatchMCPTool } from "../../utils/mcp/dispatchMCPTool"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import { createNotebookFreshness } from "../../utils/notebooks/notebookFreshness"
import { questClient } from "../../utils/questdb/queryClient"
import { DEFAULT_GRANTED } from "../../utils/tools/permissions"
import { MCP_META_TOOL_NAMES } from "../../utils/tools/tools"
import {
  LocalAgentChannel,
  registerLocalAgentChannel,
  unregisterLocalAgentChannel,
} from "../../utils/localAgent/localAgentChannel"
import type {
  AgentInboundMessage,
  AgentOutboundMessage,
  AgentUpdate,
} from "../../utils/localAgent/protocol"
import { runLocalAgentTurn } from "../../utils/localAgent/runLocalAgentTurn"
import { LocalAgentContext } from "../../utils/localAgent/LocalAgentContext"
import type { MCPBridgeClient } from "../../utils/mcp/MCPBridgeClient"
import {
  configuredOpenAI,
  renderAISettings,
} from "../../components/SetupAIAssistant/test/setupHarness"
import { LOCAL_AGENT_MODEL } from "../../utils/localAgent/localAgentModel"
import { AIOperationStatus, AIStatusProvider, useAIStatus } from "."

type Status = ReturnType<typeof useAIStatus>

const renderStatus = (settings?: Parameters<typeof renderAISettings>[1]) => {
  const probe: { current: Status | null } = { current: null }
  const Probe = () => {
    probe.current = useAIStatus()
    return null
  }
  renderAISettings(<Probe />, settings)
  return () => probe.current!
}

describe("AIStatusProvider", () => {
  it("disables sending when the selected local agent is gone and no cloud model is enabled", () => {
    const status = renderStatus({
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
      providers: {
        openai: { ...configuredOpenAI.providers.openai, enabledModels: [] },
      },
    })
    expect(status().currentModel).toBeNull()
    expect(status().canUse).toBe(false)
  })

  it("answers on the API model while the selected local agent is offline, and on the agent once it is back", () => {
    // Given the local agent is selected but not connected
    let connect: (channel: LocalAgentChannel) => void = () => undefined
    const probe: { current: Status | null } = { current: null }
    const Probe = () => {
      probe.current = useAIStatus()
      return null
    }
    const Bridge = () => {
      const [channel, setChannel] = useState<LocalAgentChannel | null>(null)
      connect = setChannel
      return (
        <LocalAgentContext.Provider value={channel}>
          <AIStatusProvider>
            <Probe />
          </AIStatusProvider>
        </LocalAgentContext.Provider>
      )
    }
    renderAISettings(<Bridge />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
    })

    // Then the configured API model answers, with its own schema access
    expect(probe.current).toMatchObject({
      canUse: true,
      currentModel: "openai:gpt-5.4",
      apiKey: "test-openai-key",
      hasSchemaAccess: false,
    })

    // When the agent connects
    act(() =>
      connect(
        new LocalAgentChannel(
          {
            on: () => () => undefined,
            sendAgentMessage: () => true,
          } as unknown as MCPBridgeClient,
          {
            info: { id: "claude", label: "Claude Code", cwd: "/tmp" },
            onNotebookRead: () => undefined,
          },
        ),
      ),
    )

    // Then the agent answers again, without the user picking it
    expect(probe.current).toMatchObject({
      canUse: true,
      currentModel: LOCAL_AGENT_MODEL,
    })
  })

  it("exposes model and key as strings when the configured assistant is usable", () => {
    const current = renderStatus(configuredOpenAI)()
    expect(current.canUse).toBe(true)
    if (current.canUse) {
      const model: string = current.currentModel
      const key: string = current.apiKey
      expect(model).toContain("openai:")
      expect(key).not.toBe("")
    }
  })

  it("acquires Stop for a new turn despite a matching retained Processing step", () => {
    const status = renderStatus()
    act(() => {
      status().setStatus(AIOperationStatus.Processing)
      status().setStatus(null)
    })
    const previous = status().currentOperation[0]
    const nextSignal = status().getOperationSignal()
    act(() => status().setStatus(AIOperationStatus.Processing))
    expect(status().isOperationBlocking()).toBe(true)
    expect(status().currentOperation).toHaveLength(1)
    expect(status().currentOperation[0]).not.toBe(previous)
    act(() => status().abortOperation())
    expect(nextSignal.aborted).toBe(true)
  })

  it.each([
    {
      ending: { failed: "Invalid API key" },
      expected: { operationFailed: true, operationStoppedEarly: false },
    },
    {
      ending: { cancelled: "The reply stopped early." },
      expected: { operationFailed: false, operationStoppedEarly: true },
    },
  ])(
    "tells how a turn ended until the next one starts: $ending",
    ({ ending, expected }) => {
      const normal = { operationFailed: false, operationStoppedEarly: false }
      const status = renderStatus()
      act(() => {
        status().setStatus(AIOperationStatus.Processing)
        status().setStatus(null, ending)
      })
      expect(status()).toMatchObject(expected)
      act(() => status().setStatus(AIOperationStatus.Processing))
      expect(status()).toMatchObject(normal)
      act(() => status().setStatus(null))
      expect(status()).toMatchObject(normal)
    },
  )

  it("starts a retried answer over from the steps it showed before its first attempt", () => {
    // Given an attempt that showed a tool step and text before it failed
    const status = renderStatus()
    act(() => {
      status().setStatus(AIOperationStatus.Processing)
      status().setStatus(AIOperationStatus.RetrievingTables)
      status().setStatus(AIOperationStatus.GeneratingResponse)
    })

    // When the retry starts
    act(() => {
      status().setStatus(AIOperationStatus.Processing, { truncateTo: 1 })
    })

    // Then
    expect(status().currentOperation.map((entry) => entry.type)).toEqual([
      AIOperationStatus.Processing,
    ])
  })

  it("marks only the very step that failed, and adds a failed step when there is none", () => {
    // Given
    const status = renderStatus()
    act(() => {
      status().setStatus(AIOperationStatus.InvestigatingTable, {
        name: "trades",
      })
    })

    // When another table's lookup fails
    act(() => {
      status().setStatus(AIOperationStatus.InvestigatingTable, {
        name: "fx",
        failed: "Table not found",
      })
    })

    // Then
    expect(status().currentOperation.map((entry) => entry.args)).toEqual([
      { name: "trades" },
      { name: "fx", failed: "Table not found" },
    ])
  })

  it("updates a step in place to its new details", () => {
    // Given two runs of a command that started as "bash"
    const status = renderStatus()
    act(() => {
      status().setStatus(AIOperationStatus.UsingAgentTools, {
        name: "bash",
        callId: "a",
      })
      status().setStatus(AIOperationStatus.UsingAgentTools, {
        name: "bash",
        callId: "b",
      })
    })

    // When the first one's command arrives
    act(() => {
      status().setStatus(AIOperationStatus.UsingAgentTools, {
        name: "ls",
        callId: "a",
        replaces: { name: "bash", callId: "a" },
      })
    })

    // Then
    expect(status().currentOperation.map((entry) => entry.args)).toEqual([
      { name: "ls", callId: "a" },
      { name: "bash", callId: "b" },
    ])
  })

  it("times a repeated query until its own result arrives, even without a call id", () => {
    // Given a completed sample followed by a transient provider update
    const status = renderStatus()
    const query = AIOperationStatus.RunningQuery
    const args = { content: "SELECT x FROM long_sequence(100)" }
    vi.useFakeTimers({ toFake: ["Date"], now: 100_000 })
    act(() => {
      status().setStatus(query, args)
      vi.setSystemTime(100_200)
      status().setStatus(query, { ...args, ended: true })
      status().setStatus(AIOperationStatus.GeneratingResponse, {
        transient: true,
      })
    })

    // When the next sample uses the same SQL
    act(() => status().setStatus(query, args))
    const section = () =>
      buildOperationSections(status().currentOperation, query, true)[0]

    // Then the group spins rather than showing the first call's duration
    expect(section().state).toBe("active")
    expect(getSectionDuration(section(), undefined)).toBeNull()
    act(() => {
      vi.setSystemTime(105_000)
      status().setStatus(query, { ...args, failed: "Query timed out" })
    })
    expect(
      status().currentOperation.map((step) => [
        step.endedAt,
        step.args?.failed,
      ]),
    ).toEqual([
      [100_200, undefined],
      [105_000, "Query timed out"],
    ])
    expect(getSectionDuration(section(), undefined)).toBe("5s")
  })

  it("keeps separate records and outcomes for equal local query statuses", async () => {
    const status = renderStatus()
    const client = {
      on: () => () => undefined,
      sendAgentMessage: () => true,
    } as unknown as MCPBridgeClient
    const channel = new LocalAgentChannel(client, {
      info: { id: "test", label: "Sample agent", cwd: "/tmp" },
      onNotebookRead: () => undefined,
    })
    const conversationId = "sample-chat"
    const turn = channel.prompt({
      conversationId,
      text: "Run the sample twice",
      notebookRead: null,
      onUpdate: () => undefined,
      onToolStatus: (type, args) => status().setStatus(type, args),
    })
    try {
      const query = AIOperationStatus.RunningQuery
      const args = { content: "SELECT 1" }
      const captureReporter = () => {
        const turn = channel.captureToolRequest(client, conversationId)
        return turn?.stopped === false ? turn.setStatus : undefined
      }
      const reportFirst = captureReporter()
      const reportSecond = captureReporter()
      act(() => {
        reportFirst?.(query, args)
        reportFirst?.(query, { ...args, ended: true })
        status().setStatus(query, { transient: true })
        reportSecond?.(query, args)
        reportSecond?.(query, { ...args, failed: "Sample query failed" })
        // A duplicate terminal report must not add a step or rewrite either result.
        reportSecond?.(query, {
          ...args,
          failed: "Sample query failed",
          ended: true,
        })
        reportFirst?.(query, { ...args, failed: "Late report" })
      })
      const entries = status().currentOperation
      expect(entries).toHaveLength(2)
      expect(entries.map((entry) => entry.type)).toEqual([query, query])
      expect(entries.map((entry) => entry.args?.content)).toEqual([
        args.content,
        args.content,
      ])
      expect(entries.map((entry) => entry.args?.failed)).toEqual([
        undefined,
        "Sample query failed",
      ])
      expect(entries.every((entry) => entry.endedAt !== undefined)).toBe(true)
    } finally {
      channel.dispose()
      await turn
    }
  })

  it.each(
    MCP_META_TOOL_NAMES.flatMap((name) =>
      ["completed", "failed", "cancelled"].map((outcome) => ({
        name,
        outcome,
      })),
    ),
  )(
    "ends a $outcome $name step before the model's next reply",
    async ({ name, outcome }) => {
      // Given a metadata read that takes six milliseconds
      const status = renderStatus()
      const client = createModelToolsClient(questClient)
      const report = vi.fn(status().setStatus)
      const aborter = new AbortController()
      const error = new Error("Workspace unavailable")
      vi.useFakeTimers({ toFake: ["Date"], now: 100_000 })
      const read = () => {
        vi.setSystemTime(100_006)
        if (outcome === "failed") throw error
        if (outcome === "cancelled") aborter.abort()
        return null
      }

      // When the console resolves the call and the agent takes nine seconds
      // to start its answer
      await act(async () => {
        const result = dispatchMCPTool(
          {
            v: EXPECTED_MCP_VERSION,
            type: "tool_call",
            requestId: "request",
            name,
            arguments: {},
            deadlineMs: null,
          },
          {
            modelToolsClient: client,
            validateSql: client.validateSqlRaw,
            permissions: {
              get: () => DEFAULT_GRANTED,
              consumeDirty: () => false,
            },
            metaToolContext: {
              getActiveBufferId: () => null,
              getWorkspace: read,
              getDigest: read,
            },
            freshness: createNotebookFreshness(),
            signal: aborter.signal,
            setStatus: report,
          },
        )
        if (outcome === "failed") await expect(result).rejects.toBe(error)
        else await result
      })
      const [step] = status().currentOperation
      vi.setSystemTime(109_006)
      act(() => status().setStatus(AIOperationStatus.GeneratingResponse))

      // Then the same step keeps its own outcome and duration
      const callId = report.mock.calls[0][1]?.callId
      expect(callId).toBeTypeOf("string")
      expect(report).toHaveBeenCalledTimes(2)
      expect(report.mock.calls[1][1]?.callId).toBe(callId)
      expect(step).toEqual({
        type: AIOperationStatus.InspectingNotebook,
        timestamp: 100_000,
        endedAt: 100_006,
        args: {
          callId,
          ...(outcome === "failed" && {
            failed: "Notebook inspection failed.",
          }),
          ...(outcome === "cancelled" && {
            cancelled: "Notebook inspection cancelled.",
          }),
        },
      })
      expect(status().currentOperation).toHaveLength(2)
      const [inspection, reply] = buildOperationSections(
        status().currentOperation,
      )
      expect(getSectionDuration(inspection, reply)).toBe("6ms")
    },
  )

  it.each([
    { label: "tool lookup", id: "lookup", title: "tool_search 'x'" },
    { label: "review", id: "guardian_assessment:1", title: "Review" },
    {
      label: "query the user declined in the agent",
      id: "query",
      title: "mcp.questdb_console.run_query",
      error: "User declined",
    },
  ])(
    "stops showing a $label once it ends, while a command still runs",
    async ({ id, title, error = null }) => {
      // Given an agent that thinks while it runs a command
      const status = renderStatus()
      let deliver: (message: AgentOutboundMessage) => void = () => undefined
      let turnId = ""
      const client = {
        on: (_event: string, handler: typeof deliver) => {
          deliver = handler
          return () => undefined
        },
        canSendAgentMessage: () => true,
        sendAgentMessage: (message: AgentInboundMessage) => {
          if (message.type === "agent_prompt") turnId = message.turnId
          return true
        },
      } as unknown as MCPBridgeClient
      const channel = new LocalAgentChannel(client, {
        info: { id: "test", label: "Sample agent", cwd: "/tmp" },
        onNotebookRead: () => undefined,
      })
      registerLocalAgentChannel(channel)
      const turn = runLocalAgentTurn({
        channel,
        conversationId: "sample-chat",
        userMessage: "Build it",
        notebookRead: null,
        setStatus: (type, args) => status().setStatus(type, args),
        streaming: { onTextChunk: () => undefined },
      })
      const report = (update: AgentUpdate) =>
        act(() =>
          deliver({
            v: EXPECTED_MCP_VERSION,
            type: "agent_update",
            conversationId: "sample-chat",
            turnId,
            update,
          }),
        )
      const start = (toolCallId: string, title: string, toolKind: string) =>
        report({
          kind: "tool_call",
          toolCallId,
          title,
          name: null,
          toolKind,
          status: "in_progress",
          content: null,
        })
      const shown = () =>
        buildOperationSections(
          status().currentOperation,
          status().status,
          true,
        ).map(({ type, state }) => [type, state])
      try {
        start("command", "make build", "execute")
        act(() => status().setStatus(AIOperationStatus.Thinking))
        const running = [
          [AIOperationStatus.UsingAgentTools, "active"],
          [AIOperationStatus.Thinking, "active"],
        ]
        expect(shown()).toEqual(running)

        // When the other call starts and ends
        start(id, title, "other")
        expect(shown()).toHaveLength(3)
        report({
          kind: "tool_call_update",
          toolCallId: id,
          title: null,
          status: error ? "failed" : "completed",
          error,
          content: null,
        })

        // Then only the command and the thinking show, both still running
        expect(shown()).toEqual(running)
      } finally {
        unregisterLocalAgentChannel(channel)
        channel.dispose()
        await act(() => turn)
      }
    },
  )

  it("records when a step's tool finished, without adding a step", () => {
    // Given
    const status = renderStatus()
    act(() => {
      status().setStatus(AIOperationStatus.Processing)
      status().setStatus(AIOperationStatus.RunningQuery, { content: "q1" })
    })

    // When
    act(() => {
      status().setStatus(AIOperationStatus.RunningQuery, {
        content: "q1",
        ended: true,
      })
    })

    // Then
    const steps = status().currentOperation
    expect(steps).toHaveLength(2)
    expect(steps[1].args).toEqual({ content: "q1" })
    expect(steps[1].endedAt).toBeGreaterThanOrEqual(steps[1].timestamp)
  })

  it("increments operationId for each new turn, including steered Aborted to Processing", () => {
    // Given an idle provider
    const status = renderStatus()
    expect(status().operationId).toBe(0)

    // When Turn 1 runs, retries, and is steered
    act(() => status().setStatus(AIOperationStatus.Processing))
    expect(status().operationId).toBe(1)
    act(() => {
      status().setStatus(AIOperationStatus.RunningQuery, {
        content: "SELECT 1",
      })
      status().setStatus(AIOperationStatus.Processing, { truncateTo: 1 })
      status().steerOperation()
    })
    expect(status().status).toBe(AIOperationStatus.Aborted)
    expect(status().operationId).toBe(1)

    // When Turn 2 starts immediately from Aborted
    act(() => status().setStatus(AIOperationStatus.Processing))
    expect(status().operationId).toBe(2)

    // When steering and starting Turn 3 happen in the same batch
    act(() => {
      status().steerOperation()
      status().setStatus(AIOperationStatus.Processing)
    })
    expect(status().operationId).toBe(3)

    // Then completing keeps the turn's id until Turn 4 starts
    act(() => status().setStatus(null))
    expect(status().operationId).toBe(3)
    act(() => status().setStatus(AIOperationStatus.Processing))
    expect(status().operationId).toBe(4)
  })
})
