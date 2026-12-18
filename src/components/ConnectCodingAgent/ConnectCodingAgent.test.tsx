// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  configuredOpenAI,
  getByHook,
  modelServer,
  queryByHook,
  renderAISettings,
} from "../SetupAIAssistant/test/setupHarness"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import { StoreKey } from "../../utils/localStorage/types"
import { connectCommandOf, consoleUrlOf } from "./connectCommand"
import type { PendingPairAgent } from "../../utils/mcp/mcpBridgeStorage"

// A chat agent paired in this tab whose connection is gone; null leaves the
// bridge as it is outside its provider: nothing paired.
const offlineBridge = vi.hoisted(() => ({
  pairedAgent: null as PendingPairAgent | null,
}))
vi.mock("../../providers/MCPBridgeProvider", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../providers/MCPBridgeProvider")>()
  return {
    ...actual,
    useMCPBridge: () => {
      const outside = actual.useMCPBridge()
      return offlineBridge.pairedAgent
        ? {
            ...outside,
            status: "disconnected" as const,
            pairedAgent: offlineBridge.pairedAgent,
          }
        : outside
    },
  }
})

beforeEach(() => {
  offlineBridge.pairedAgent = null
})

const thisConsole = () => consoleUrlOf(window.location)

describe("connectCommandOf", () => {
  it("connects the console at its own address, under the path it is served at", () => {
    // When
    const atRoot = consoleUrlOf({
      origin: "https://questdb.acme.io",
      pathname: "/",
    })
    const underPath = consoleUrlOf({
      origin: "https://questdb.acme.io",
      pathname: "/questdb/index.html",
    })

    // Then
    expect(atRoot).toBe("https://questdb.acme.io")
    expect(underPath).toBe("https://questdb.acme.io/questdb")
    expect(connectCommandOf(underPath, "npx")).toBe(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect https://questdb.acme.io/questdb`,
    )
    expect(connectCommandOf(underPath, "standalone")).toBe(
      `node mcp-server-questdb-${EXPECTED_MCP_VERSION}.mjs connect https://questdb.acme.io/questdb`,
    )
  })

  it("names the agent to run when it is known, and leaves it out otherwise", () => {
    expect(connectCommandOf("http://localhost:9000", "npx", "codex")).toBe(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent codex`,
    )
    expect(connectCommandOf("http://localhost:9000", "npx", "claude")).toBe(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000 --agent claude`,
    )
    expect(connectCommandOf("http://localhost:9000", "npx", "custom")).toBe(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect http://localhost:9000`,
    )
  })
})

describe("connecting a coding agent", () => {
  it("offers the coding agent first in the AI Assistant promo, and shows the command for this console", async () => {
    // Given
    modelServer()
    renderAISettings()
    await userEvent.click(getByHook("ai-assistant-settings-button"))
    await waitFor(() => expect(getByHook("ai-promo-modal")).toBeVisible())

    // When
    await userEvent.click(getByHook("ai-promo-connect-agent"))

    // Then
    await waitFor(() => expect(getByHook("connect-agent-dialog")).toBeVisible())
    expect(queryByHook("ai-promo-modal")).not.toBeInTheDocument()
    expect(getByHook("connect-agent-dialog")).toHaveTextContent(
      connectCommandOf(thisConsole(), "npx"),
    )

    // When the user runs the downloaded file instead, a help detail
    await userEvent.click(getByHook("connect-agent-troubles-toggle"))
    expect(getByHook("connect-agent-troubles")).toHaveTextContent(
      "Claude Code, Codex and Pi still need npm to install their adapters on first use.",
    )
    await userEvent.click(getByHook("connect-agent-channel-switch"))

    // Then
    expect(getByHook("connect-agent-dialog")).toHaveTextContent(
      connectCommandOf(thisConsole(), "standalone"),
    )
  })

  it.each([
    {
      source: "ai_promo",
      settings: undefined,
      open: async () => {
        await userEvent.click(getByHook("ai-assistant-settings-button"))
        await waitFor(() => expect(getByHook("ai-promo-modal")).toBeVisible())
        await userEvent.click(getByHook("ai-promo-connect-agent"))
      },
    },
    {
      source: "model_picker",
      settings: configuredOpenAI,
      open: async () => {
        await userEvent.click(getByHook("chat-model-picker"))
        await userEvent.click(getByHook("chat-model-picker-agent-connect"))
      },
    },
  ])(
    "starts an offline paired agent again in its workspace from the $source connect button",
    async ({ settings, open }) => {
      // Given a paired Claude Code that went offline, started in a workspace
      offlineBridge.pairedAgent = {
        id: "claude",
        label: "Claude Code",
        cwd: "/tmp/agent workspace",
      }
      modelServer()
      renderAISettings(undefined, settings)

      // When
      await open()

      // Then the dialog gives the command that restarts it where it was
      await waitFor(() =>
        expect(getByHook("connect-agent-dialog")).toBeVisible(),
      )
      expect(
        within(getByHook("connect-agent-dialog")).getByRole("code").textContent,
      ).toBe(
        `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect ${thisConsole()} --agent claude --workspace "/tmp/agent workspace"`,
      )
    },
  )

  it("closes the dialog on a click outside it", async () => {
    // Given
    modelServer()
    renderAISettings()
    await userEvent.click(getByHook("ai-assistant-settings-button"))
    await waitFor(() => expect(getByHook("ai-promo-modal")).toBeVisible())
    await userEvent.click(getByHook("ai-promo-connect-agent"))
    await waitFor(() => expect(getByHook("connect-agent-dialog")).toBeVisible())

    // When
    await userEvent.click(getByHook("connect-agent-overlay"))

    // Then
    await waitFor(() =>
      expect(queryByHook("connect-agent-dialog")).not.toBeInTheDocument(),
    )
  })

  it("invites an API key user to connect a coding agent from the model picker, until dismissed", async () => {
    // Given an assistant set up with an API key, and no coding agent
    modelServer()
    renderAISettings(undefined, configuredOpenAI)
    await userEvent.click(getByHook("chat-model-picker"))

    // When
    await userEvent.click(getByHook("chat-model-picker-agent-connect"))

    // Then the setup opens, and the picker closes
    await waitFor(() => expect(getByHook("connect-agent-dialog")).toBeVisible())
    expect(queryByHook("chat-model-picker-menu")).not.toBeInTheDocument()

    // When the user closes the setup and dismisses the invite
    await userEvent.click(getByHook("connect-agent-close"))
    await userEvent.click(getByHook("chat-model-picker"))
    await userEvent.click(getByHook("chat-model-picker-agent-dismiss"))

    // Then it is gone, also the next time the picker opens
    expect(
      queryByHook("chat-model-picker-agent-invite"),
    ).not.toBeInTheDocument()
    await userEvent.keyboard("{Escape}")
    await userEvent.click(getByHook("chat-model-picker"))
    expect(
      queryByHook("chat-model-picker-agent-invite"),
    ).not.toBeInTheDocument()
    expect(localStorage.getItem(StoreKey.LOCAL_AGENT_INVITE_DISMISSED)).toBe(
      "true",
    )
    expect(screen.getByRole("listbox", { name: "Models" })).toBeVisible()
  })
})
