// @vitest-environment jsdom
import React, { useState } from "react"
import { act } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  buildOperationSections,
  getSectionDuration,
} from "../../components/AIStatusIndicator/AssistantModes"
import { LocalAgentChannel } from "../../utils/localAgent/localAgentChannel"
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

  it("removes a lookup's step once it ends, while a command still runs", () => {
    // Given an agent that thinks while it runs a command
    const status = renderStatus()
    const lookup = { callId: "lookup", transient: true }
    const shown = () =>
      buildOperationSections(
        status().currentOperation,
        status().status,
        true,
      ).map(({ type, state }) => [type, state])
    act(() => {
      status().setStatus(AIOperationStatus.UsingAgentTools, {
        name: "make build",
        callId: "command",
      })
      status().setStatus(AIOperationStatus.Thinking)
    })
    const running = [
      [AIOperationStatus.UsingAgentTools, "active"],
      [AIOperationStatus.Thinking, "active"],
    ]
    expect(shown()).toEqual(running)

    // When a tool lookup starts and ends
    act(() => status().setStatus(AIOperationStatus.LoadingTools, lookup))
    expect(shown()).toHaveLength(3)
    act(() =>
      status().setStatus(AIOperationStatus.LoadingTools, {
        ...lookup,
        ended: true,
      }),
    )

    // Then only the command and the thinking show, both still running
    expect(shown()).toEqual(running)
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

    // Then completing keeps the turn's id until Turn 3 starts
    act(() => status().setStatus(null))
    expect(status().operationId).toBe(2)
    act(() => status().setStatus(AIOperationStatus.Processing))
    expect(status().operationId).toBe(3)
  })
})
