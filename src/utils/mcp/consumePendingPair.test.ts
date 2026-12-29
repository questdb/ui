import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { consumePendingPairFromUrl } from "./consumePendingPair"
import { readPendingPair } from "./mcpBridgeStorage"

const makeStub = () => {
  const store = new Map<string, string>()
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
    clear: () => store.clear(),
  }
}

beforeEach(() => {
  ;(globalThis as { sessionStorage?: unknown }).sessionStorage = makeStub()
})

afterEach(() => {
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage
})

const VALID_TOKEN = "abcdefghijklmnopqrst1234"

describe("consumePendingPairFromUrl", () => {
  it("returns no_params when mcp-pair is absent", () => {
    const result = consumePendingPairFromUrl(
      { search: "?other=foo", pathname: "/", hash: "" },
      { replaceState: () => undefined },
    )
    expect(result).toEqual({ kind: "no_params" })
  })

  it("accepts ws://127.0.0.1, ws://localhost, ws://[::1] with port", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const result = consumePendingPairFromUrl(
        {
          search: `?mcp-pair=1&mcp-ws=ws://${host}:9876&mcp-token=${VALID_TOKEN}`,
          pathname: "/",
          hash: "",
        },
        { replaceState: () => undefined },
      )
      expect(result).toEqual({ kind: "consumed" })
    }
  })

  it("persists pendingPair and scrubs the URL", () => {
    const replace = vi.fn()
    const result = consumePendingPairFromUrl(
      {
        search: `?mcp-pair=1&mcp-ws=ws://127.0.0.1:9876&mcp-token=${VALID_TOKEN}&keep=me`,
        pathname: "/console",
        hash: "#frag",
      },
      { replaceState: replace },
    )
    expect(result).toEqual({ kind: "consumed" })
    const stored = readPendingPair()
    expect(stored?.url).toBe("ws://127.0.0.1:9876")
    expect(stored?.token).toBe(VALID_TOKEN)
    expect(replace).toHaveBeenCalledOnce()
    expect(replace).toHaveBeenCalledWith(null, "", "/console?keep=me#frag")
  })

  it("keeps the agent name and workspace of an agent bridge and scrubs them from the URL", () => {
    // Given
    const replace = vi.fn()
    const agent = new URLSearchParams({
      "mcp-agent": "Claude Code",
      "mcp-agent-cwd": "/Users/me/.questdb/mcp-bridge/workspace",
    })

    // When
    consumePendingPairFromUrl(
      {
        search: `?mcp-pair=1&mcp-ws=ws://127.0.0.1:9876&mcp-token=${VALID_TOKEN}&${agent.toString()}`,
        pathname: "/",
        hash: "",
      },
      { replaceState: replace },
    )

    // Then
    expect(readPendingPair()?.agent).toEqual({
      label: "Claude Code",
      cwd: "/Users/me/.questdb/mcp-bridge/workspace",
    })
    expect(replace).toHaveBeenCalledWith(null, "", "/")
  })

  const consumeAgent = (agent: Record<string, string>) =>
    consumePendingPairFromUrl(
      {
        search: `?mcp-pair=1&mcp-ws=ws://127.0.0.1:9876&mcp-token=${VALID_TOKEN}&${new URLSearchParams(agent).toString()}`,
        pathname: "/",
        hash: "",
      },
      { replaceState: () => undefined },
    )

  it("keeps the name of the coding agent that works from the terminal, and scrubs it from the URL", () => {
    // Given
    const replace = vi.fn()

    // When
    consumePendingPairFromUrl(
      {
        search: `?mcp-pair=1&mcp-ws=ws://127.0.0.1:9876&mcp-token=${VALID_TOKEN}&mcp-client=claude-code`,
        pathname: "/",
        hash: "",
      },
      { replaceState: replace },
    )

    // Then
    expect(readPendingPair()).toMatchObject({ mcpClient: "claude-code" })
    expect(readPendingPair()?.agent).toBeUndefined()
    expect(replace).toHaveBeenCalledWith(null, "", "/")
  })

  it("never reads an MCP client name next to a chat agent, and cuts a long one", () => {
    // When
    consumeAgent({ "mcp-agent": "Claude Code", "mcp-client": "claude-code" })
    const chat = readPendingPair()
    consumeAgent({ "mcp-client": "y".repeat(100) })
    const long = readPendingPair()

    // Then
    expect(chat?.mcpClient).toBeUndefined()
    expect(long?.mcpClient).toBe("y".repeat(64))
  })

  it("cuts an overlong agent name instead of dropping the agent", () => {
    // When
    consumeAgent({ "mcp-agent": "x".repeat(129), "mcp-agent-cwd": "/tmp" })

    // Then
    expect(readPendingPair()?.agent).toEqual({
      label: `${"x".repeat(127)}…`,
      cwd: "/tmp",
    })
  })

  it.each([
    ["at the Linux path limit", `/${"a".repeat(4095)}`],
    ["with a trailing space", "/tmp/agent "],
  ])("keeps the exact workspace path %s", (_, cwd) => {
    // Given a workspace to reuse when restarting the agent
    // When
    consumeAgent({ "mcp-agent": "Claude Code", "mcp-agent-cwd": cwd })

    // Then
    expect(readPendingPair()?.agent?.cwd).toBe(cwd)
  })

  it("marks control and direction-override characters instead of showing them", () => {
    // When
    consumeAgent({
      "mcp-agent": "Claude\u202eedoC",
      "mcp-agent-cwd": "/tmp\nevil",
    })

    // Then
    expect(readPendingPair()?.agent).toEqual({
      label: "Claude\uFFFDedoC",
      cwd: "/tmp\uFFFDevil",
    })
  })

  it("treats a link with only one agent parameter as an agent bridge and distinguishes omitted from explicit Agent", () => {
    // When mcp-agent is omitted
    consumeAgent({ "mcp-agent-cwd": "/tmp" })

    // Then the agent is marked with labelOmitted while falling back to "Agent" for display
    expect(readPendingPair()?.agent).toEqual({
      label: "Agent",
      cwd: "/tmp",
      labelOmitted: true,
    })

    // When mcp-agent is explicitly set to "Agent"
    consumeAgent({ "mcp-agent": "Agent", "mcp-agent-cwd": "/tmp" })

    // Then labelOmitted is absent so consent recognizes the explicit name
    expect(readPendingPair()?.agent).toEqual({
      label: "Agent",
      cwd: "/tmp",
    })
  })

  it.each([
    ["mcp-ws", null, "missing_field"],
    ["mcp-token", null, "missing_field"],
    ["mcp-ws", "ws://attacker.com:443", "invalid_ws"],
    ["mcp-token", "short", "invalid_token"],
  ])(
    "rejects a link whose %s is %s, and scrubs its pairing parameters from the URL",
    (param, value, reason) => {
      // Given a valid link with one broken parameter
      const replace = vi.fn()
      const query = new URLSearchParams({
        "mcp-pair": "1",
        "mcp-ws": "ws://127.0.0.1:9876",
        "mcp-token": VALID_TOKEN,
        "mcp-agent": "Claude Code",
        "mcp-agent-cwd": "/tmp/workspace",
        "mcp-client": "claude-code",
        keep: "me",
      })
      if (value === null) query.delete(param)
      else query.set(param, value)

      // When
      const result = consumePendingPairFromUrl(
        {
          search: `?${query.toString()}`,
          pathname: "/console",
          hash: "#section",
        },
        { replaceState: replace },
      )

      // Then
      expect(result).toEqual({ kind: "rejected", reason })
      expect(readPendingPair()).toBeNull()
      expect(replace).toHaveBeenCalledOnce()
      expect(replace).toHaveBeenCalledWith(null, "", "/console?keep=me#section")
    },
  )
})
