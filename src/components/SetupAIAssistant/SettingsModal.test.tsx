// @vitest-environment jsdom
import {
  configuredOpenAI,
  getByHook,
  modelServer,
  queryByHook,
  renderAISettings,
  storedSettings,
} from "./test/setupHarness"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import React, { useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { LocalAgentContext } from "../../utils/localAgent/LocalAgentContext"
import type {
  LocalAgentChannel,
  LocalAgentSnapshot,
} from "../../utils/localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../../utils/localAgent/localAgentModel"
import { Button } from "../Button"
import { SettingsModal } from "./SettingsModal"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import {
  CONNECTED_ELSEWHERE_ERROR,
  type MCPBridgeClientStatus,
} from "../../utils/mcp/MCPBridgeClient"
import { mcpClientOf, type McpClient } from "../../utils/mcp/mcpClients"
import type { PendingPairAgent } from "../../utils/mcp/mcpBridgeStorage"
import type { Permissions } from "../../utils/tools/permissions"

// The agent's permissions and paired identity as the bridge holds them;
// null leaves those fields as they are outside the provider.
const agentBridge = vi.hoisted(() => ({
  permissions: null as Permissions | null,
  pairedAgent: null as PendingPairAgent | null,
  status: null as MCPBridgeClientStatus | null,
  mcpClient: null as McpClient | null,
  lastError: null as string | null,
  setPermissions: vi.fn(),
  disconnect: vi.fn(),
}))
vi.mock("../../providers/MCPBridgeProvider", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../providers/MCPBridgeProvider")>()
  return {
    ...actual,
    useMCPBridge: () => {
      const outside = actual.useMCPBridge()
      return {
        ...outside,
        disconnect: agentBridge.disconnect,
        ...(agentBridge.status
          ? {
              status: agentBridge.status,
              url: "ws://127.0.0.1:1",
              token: "key",
              mcpClient: agentBridge.mcpClient,
              lastError: agentBridge.lastError,
            }
          : {}),
        ...(agentBridge.permissions
          ? {
              permissions: agentBridge.permissions,
              setPermissions: agentBridge.setPermissions,
            }
          : {}),
        ...(agentBridge.pairedAgent
          ? { pairedAgent: agentBridge.pairedAgent }
          : {}),
      }
    },
  }
})

beforeEach(() => {
  agentBridge.permissions = null
  agentBridge.pairedAgent = null
  agentBridge.status = null
  agentBridge.mcpClient = null
  agentBridge.lastError = null
  agentBridge.setPermissions.mockReset()
  agentBridge.disconnect.mockReset()
})

const pairedAgent: LocalAgentSnapshot = {
  info: { id: "fixture", label: "Test local agent", cwd: "/tmp" },
  state: "ready",
  error: null,
  config: null,
  questions: [],
  commands: [],
  acceptsImages: false,
}

const levels = [
  {
    level: "write",
    label: "Write",
    permissions: { grantSchemaAccess: true, read: true, write: true },
  },
  {
    level: "none",
    label: "None",
    permissions: { grantSchemaAccess: false, read: false, write: false },
  },
  {
    level: "read",
    label: "Read",
    permissions: { grantSchemaAccess: true, read: true, write: false },
  },
  {
    level: "schema",
    label: "Schema access",
    permissions: { grantSchemaAccess: true, read: false, write: false },
  },
]
const schemaPermissions = levels[3].permissions

it("shows the agent logo in color only while its settings tab is selected", async () => {
  // Given a connected Antigravity agent and the OpenAI tab selected
  modelServer()
  const snapshot = {
    ...pairedAgent,
    info: { ...pairedAgent.info, id: "antigravity", label: "Antigravity" },
  }
  const channel = {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    isTransportReady: () => true,
  } as unknown as LocalAgentChannel
  renderAISettings(
    <LocalAgentContext.Provider value={channel}>
      <SettingsModal open onOpenChange={() => undefined} />
    </LocalAgentContext.Provider>,
    configuredOpenAI,
  )
  const tab = screen.getByRole("tab", { name: /Antigravity/ })
  const logo = () => tab.querySelector('img[src*="antigravity-color"]')
  expect(logo()).toHaveStyle({ filter: "grayscale(1)" })

  // When the agent tab is selected
  await userEvent.click(tab)
  expect(logo()).toHaveStyle({ filter: "none" })

  // Then selecting a provider makes the logo grayscale again
  await userEvent.click(screen.getByRole("tab", { name: /OpenAI/ }))
  expect(logo()).toHaveStyle({ filter: "grayscale(1)" })
})

const ReopenableSettings = () => {
  const [open, setOpen] = useState(true)
  return (
    <>
      <Button onClick={() => setOpen(true)}>Reopen settings</Button>
      {open && <SettingsModal open onOpenChange={setOpen} />}
    </>
  )
}

const selectPermission = async (level: string) => {
  await userEvent.click(getByHook("permissions-trigger"))
  await userEvent.click(getByHook(`permission-level-${level}`))
}

describe("AI permission settings", () => {
  it("saves permission scopes for the selected provider and restores them when reopened", async () => {
    // Given real settings with Schema access and a configured OpenAI provider
    modelServer()
    renderAISettings(<ReopenableSettings />, {
      ...configuredOpenAI,
      providers: {
        openai: {
          ...configuredOpenAI.providers.openai,
          ...schemaPermissions,
        },
      },
    })
    expect(getByHook("permissions-trigger")).toHaveTextContent("Schema access")

    // When the user saves Write, then None
    for (const choice of levels.slice(0, 2)) {
      await selectPermission(choice.level)
      expect(getByHook("permissions-trigger")).toHaveTextContent(choice.label)
      await userEvent.click(getByHook("ai-settings-save"))

      // Then storage contains the selected scopes and a new modal restores them
      await waitFor(() =>
        expect(storedSettings().providers?.openai).toMatchObject(
          choice.permissions,
        ),
      )
      await userEvent.click(
        screen.getByRole("button", { name: "Reopen settings" }),
      )
      expect(getByHook("permissions-trigger")).toHaveTextContent(choice.label)
    }

    // When the user cancels a Read draft
    await selectPermission("read")
    await userEvent.click(getByHook("ai-settings-cancel"))
    await userEvent.click(
      screen.getByRole("button", { name: "Reopen settings" }),
    )

    // Then the saved None permissions remain unchanged
    expect(storedSettings().providers?.openai).toMatchObject(
      levels[1].permissions,
    )
    expect(getByHook("permissions-trigger")).toHaveTextContent("None")
  })
})

it.each([configuredOpenAI.selectedModel, LOCAL_AGENT_MODEL])(
  "opens the saved provider from the Local Agent tab without changing the selected model (%s)",
  async (selectedModel) => {
    const server = modelServer()
    server.reply = () => Response.json({ data: [] })
    const channel = {
      getSnapshot: () => pairedAgent,
      subscribe: () => () => undefined,
      isTransportReady: () => true,
    } as unknown as LocalAgentChannel
    renderAISettings(
      <LocalAgentContext.Provider value={channel}>
        <SettingsModal open onOpenChange={() => undefined} />
      </LocalAgentContext.Provider>,
      { ...configuredOpenAI, selectedModel },
    )
    const user = userEvent.setup()
    if (selectedModel !== LOCAL_AGENT_MODEL) {
      await user.click(getByHook("ai-settings-provider-local-agent"))
    }
    expect(getByHook("ai-settings-local-agent")).toBeVisible()
    await user.click(getByHook("ai-settings-add-custom-provider"))

    fireEvent.change(getByHook("custom-provider-name-input"), {
      target: { value: "Custom Test Provider" },
    })
    fireEvent.change(getByHook("custom-provider-base-url-input"), {
      target: { value: "https://provider.example.invalid/v1" },
    })
    await user.click(getByHook("multi-step-modal-next-button"))
    await waitFor(() =>
      expect(getByHook("custom-provider-manual-model-input")).toBeVisible(),
    )
    fireEvent.change(getByHook("custom-provider-manual-model-input"), {
      target: { value: "test-model" },
    })
    await user.click(getByHook("custom-provider-add-model-button"))
    await user.click(screen.getByRole("button", { name: "Add Provider" }))

    expect(queryByHook("ai-settings-local-agent")).not.toBeInTheDocument()
    expect(getByHook("ai-settings-api-key")).toBeVisible()
    expect(screen.getByText("test-model")).toBeVisible()
    expect(storedSettings().selectedModel).toBe(selectedModel)
  },
)

describe("the coding agent tab", () => {
  it("offers to connect a coding agent before one is connected", async () => {
    // Given an assistant set up with an API key, and no coding agent
    modelServer()
    renderAISettings(
      <SettingsModal open onOpenChange={() => undefined} />,
      configuredOpenAI,
    )

    // When
    await userEvent.click(getByHook("ai-settings-provider-local-agent"))

    // Then
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "AgentNot connected",
    )
    expect(getByHook("ai-settings-connect-agent")).toHaveTextContent(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect`,
    )
  })

  it.each([
    {
      client: "claude-code",
      name: "Claude Code",
      subject: "Claude Code",
      start: "Claude Code",
      flag: " --agent claude",
    },
    {
      client: "visual studio code",
      name: "VS Code",
      subject: "VS Code",
      start: "GitHub Copilot",
      flag: " --agent copilot",
    },
    {
      client: "claude-ai",
      name: "Claude Desktop",
      subject: "Claude Desktop",
      start: "your agent",
      flag: "",
    },
    {
      client: "zed",
      name: "Agent",
      subject: "Your agent",
      start: "your agent",
      flag: "",
    },
  ])(
    "says that the terminal agent $client is not in the chat, and how to chat",
    async ({ client, name, subject, start, flag }) => {
      // Given an agent that is connected from the terminal
      modelServer()
      agentBridge.status = "connected"
      agentBridge.mcpClient = mcpClientOf(client)
      renderAISettings(
        <SettingsModal open onOpenChange={() => undefined} />,
        configuredOpenAI,
      )

      // When
      const tab = getByHook("ai-settings-provider-local-agent")
      await userEvent.click(tab)

      // Then
      expect(tab).toHaveAccessibleName(`${name} Not in chat`)
      const panel = within(getByHook("ai-settings-connect-agent"))
      expect(
        panel.getByText(
          `${subject} is connected from your terminal. To chat here, start ${start} with this command.`,
        ),
      ).toBeVisible()
      expect(panel.getByRole("code").textContent).toBe(
        `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} connect ${window.location.origin}${flag}`,
      )
    },
  )

  it.each([
    {
      saved: "read",
      applied: [[{ grantSchemaAccess: true, read: true, write: false }]],
    },
    { saved: "write", applied: [] },
  ])(
    "applies the agent's $saved permission on Save Settings only when it changes",
    async ({ saved, applied }) => {
      // Given a connected agent that may write, its tab open
      modelServer().reply = () => Response.json({ data: [] })
      agentBridge.permissions = {
        grantSchemaAccess: true,
        read: true,
        write: true,
      }
      const channel = {
        getSnapshot: () => pairedAgent,
        subscribe: () => () => undefined,
        isTransportReady: () => true,
      } as unknown as LocalAgentChannel
      renderAISettings(
        <LocalAgentContext.Provider value={channel}>
          <SettingsModal open onOpenChange={() => undefined} />
        </LocalAgentContext.Provider>,
        { ...configuredOpenAI, selectedModel: LOCAL_AGENT_MODEL },
      )
      expect(getByHook("permissions-trigger")).toHaveTextContent("Write")

      // When
      await selectPermission(saved)
      await userEvent.click(getByHook("ai-settings-save"))

      // Then
      expect(agentBridge.setPermissions.mock.calls).toEqual(applied)
      expect(storedSettings().selectedModel).toBe(LOCAL_AGENT_MODEL)
    },
  )

  it("stages agent disconnect until Save Settings and discards it on Cancel or Escape", async () => {
    // Given a connected agent with Write permissions and a configured OpenAI provider
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.status = "connected"
    agentBridge.permissions = {
      grantSchemaAccess: true,
      read: true,
      write: true,
    }
    const channel = {
      getSnapshot: () => pairedAgent,
      subscribe: () => () => undefined,
      isTransportReady: () => true,
    } as unknown as LocalAgentChannel
    renderAISettings(
      <LocalAgentContext.Provider value={channel}>
        <ReopenableSettings />
      </LocalAgentContext.Provider>,
      { ...configuredOpenAI, selectedModel: LOCAL_AGENT_MODEL },
    )
    expect(getByHook("ai-settings-local-agent")).toBeVisible()
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "Test local agentConnected",
    )

    // When the user edits agent permissions and clicks Disconnect agent
    await selectPermission("read")
    await userEvent.click(getByHook("ai-settings-disconnect-agent"))

    // Then disconnect is staged in draft preview without calling disconnect yet
    expect(agentBridge.disconnect).not.toHaveBeenCalled()
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "AgentNot connected",
    )
    expect(getByHook("ai-settings-api-key")).toBeVisible()
    expect(getByHook("ai-settings-save")).toBeEnabled()
    await userEvent.click(getByHook("ai-settings-provider-local-agent"))
    expect(getByHook("ai-settings-connect-agent")).toBeVisible()
    expect(queryByHook("ai-settings-local-agent")).not.toBeInTheDocument()

    // When the user cancels and reopens settings
    await userEvent.click(getByHook("ai-settings-cancel"))
    await userEvent.click(
      screen.getByRole("button", { name: "Reopen settings" }),
    )

    // Then the staged disconnect is discarded and the agent remains connected
    expect(agentBridge.disconnect).not.toHaveBeenCalled()
    expect(agentBridge.setPermissions).not.toHaveBeenCalled()
    expect(getByHook("ai-settings-local-agent")).toBeVisible()
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "Test local agentConnected",
    )
    expect(getByHook("permissions-trigger")).toHaveTextContent("Write")

    // When the user clicks Disconnect agent and dismisses via Escape
    await userEvent.click(getByHook("ai-settings-disconnect-agent"))
    await userEvent.keyboard("{Escape}")
    await userEvent.click(
      screen.getByRole("button", { name: "Reopen settings" }),
    )

    // Then the staged disconnect is still discarded
    expect(agentBridge.disconnect).not.toHaveBeenCalled()
    expect(getByHook("ai-settings-local-agent")).toBeVisible()

    // When the user stages agent disconnect, edits OpenAI permissions, and saves
    await selectPermission("read")
    await userEvent.click(getByHook("ai-settings-disconnect-agent"))
    await selectPermission("read")
    await userEvent.click(getByHook("ai-settings-save"))

    // Then Save Settings invokes disconnect and commits the other saved edits
    expect(agentBridge.disconnect).toHaveBeenCalledTimes(1)
    expect(agentBridge.setPermissions).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(storedSettings().providers?.openai).toMatchObject({
        grantSchemaAccess: true,
        read: true,
        write: false,
      }),
    )
  })

  it.each([
    [
      "opens on the API provider tab after explicit disconnect when an API model can answer",
      null,
      configuredOpenAI.providers.openai.enabledModels,
      false,
    ],
    [
      "opens on the agent tab when a paired agent is offline beside an API model",
      { id: "codex", label: "Codex", cwd: "/tmp" },
      configuredOpenAI.providers.openai.enabledModels,
      true,
    ],
    [
      "opens on the agent tab after disconnect when no API model is usable",
      null,
      [],
      true,
    ],
  ])("%s", (_name, paired, enabledModels, opensAgentTab) => {
    // Given selectedModel is still local-agent while no agent is connected
    modelServer()
    agentBridge.pairedAgent = paired

    // When SettingsModal opens
    renderAISettings(<SettingsModal open onOpenChange={() => undefined} />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
      providers: {
        openai: {
          ...configuredOpenAI.providers.openai,
          enabledModels,
        },
      },
    })

    // Then it lands on the Agent tab only if paired or no API model can answer
    if (opensAgentTab) {
      expect(getByHook("ai-settings-connect-agent")).toBeVisible()
    } else {
      expect(queryByHook("ai-settings-connect-agent")).not.toBeInTheDocument()
      expect(getByHook("ai-settings-api-key")).toBeVisible()
    }
  })

  it.each([
    {
      state: "Connecting",
      status: "connecting",
      lastError: null,
      lede: "Connecting to Claude Code. To chat here, start Claude Code with this command.",
    },
    {
      state: "In another tab",
      status: "disconnected",
      lastError: CONNECTED_ELSEWHERE_ERROR,
      lede: "Claude Code is connected in another browser tab. Disconnect it there, then connect it here. To chat here, start Claude Code with this command.",
    },
  ] as const)(
    "keeps the command to chat for a terminal agent: $state",
    async ({ state, status, lastError, lede }) => {
      // Given
      modelServer()
      agentBridge.status = status
      agentBridge.lastError = lastError
      agentBridge.mcpClient = mcpClientOf("claude-code")
      renderAISettings(
        <SettingsModal open onOpenChange={() => undefined} />,
        configuredOpenAI,
      )

      // When
      const tab = getByHook("ai-settings-provider-local-agent")
      await userEvent.click(tab)

      // Then
      expect(tab).toHaveAccessibleName(`Claude Code ${state}`)
      const panel = within(getByHook("ai-settings-connect-agent"))
      expect(panel.getByText(lede)).toBeVisible()
      expect(panel.getByRole("code")).toHaveTextContent("--agent claude")
      expect(panel.queryByRole("button", { name: "Try again" })).toBeNull()
    },
  )

  it("says that another browser tab has the agent, and removes it only from this one", async () => {
    // Given a duplicated tab whose agent stays connected to the first one
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.pairedAgent = { id: "codex", label: "Codex", cwd: "/tmp/work" }
    agentBridge.status = "disconnected"
    agentBridge.lastError = CONNECTED_ELSEWHERE_ERROR

    // When
    renderAISettings(<ReopenableSettings />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
    })

    // Then the tab and its panel say so, without a command
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "CodexIn another tab",
    )
    expect(getByHook("ai-settings-connect-agent")).toHaveTextContent(
      /^Codex in another tabCodex is connected in another browser tab\. Disconnect it there, then connect it here\.Try againConnect a different agent$/,
    )

    // When the user looks at connecting a different one, and goes back
    const panel = within(getByHook("ai-settings-connect-agent"))
    await userEvent.click(getByHook("ai-settings-connect-different-agent"))
    expect(panel.getByRole("code").textContent).toMatch(/connect \S+$/)
    await userEvent.click(panel.getByRole("button", { name: "Back to Codex" }))
    expect(panel.queryByRole("code")).not.toBeInTheDocument()

    // When the user removes it here
    const remove = getByHook("ai-settings-disconnect-agent")
    expect(remove).toHaveTextContent("Remove from this tab")
    await userEvent.click(remove)
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "AgentNot connected",
    )
    await userEvent.click(getByHook("ai-settings-save"))

    // Then
    expect(agentBridge.disconnect).toHaveBeenCalledTimes(1)
  })

  it("shows the offline agent name, switch-agent option, and staged disconnect in Settings", async () => {
    // Given an offline paired Codex agent alongside a configured OpenAI provider
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.pairedAgent = { id: "codex", label: "Codex", cwd: "/tmp/work" }
    agentBridge.status = "disconnected"
    renderAISettings(<ReopenableSettings />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
    })

    // Then the sidebar tab names the offline agent and the panel has a heading and restart command
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "CodexDisconnected",
    )
    expect(
      screen.getByRole("heading", { name: "Codex disconnected" }),
    ).toBeVisible()
    expect(getByHook("ai-settings-connect-agent")).toHaveTextContent(
      '--agent codex --workspace "/tmp/work"',
    )

    // When the user chooses to connect a different agent
    await userEvent.click(getByHook("ai-settings-connect-different-agent"))

    // Then the generic connect command is shown, with a way back to restarting Codex
    expect(
      screen.getByRole("heading", {
        name: "Use your agent in the AI Assistant",
      }),
    ).toBeVisible()
    expect(getByHook("ai-settings-connect-agent")).not.toHaveTextContent(
      "--agent codex",
    )
    await userEvent.click(getByHook("ai-settings-restart-agent"))
    expect(
      screen.getByRole("heading", { name: "Codex disconnected" }),
    ).toBeVisible()

    // When the user stages disconnect and cancels, disconnect is not called
    await userEvent.click(getByHook("ai-settings-disconnect-agent"))
    expect(agentBridge.disconnect).not.toHaveBeenCalled()
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "AgentNot connected",
    )
    await userEvent.click(getByHook("ai-settings-cancel"))
    await userEvent.click(
      screen.getByRole("button", { name: "Reopen settings" }),
    )
    expect(agentBridge.disconnect).not.toHaveBeenCalled()
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "CodexDisconnected",
    )

    // When the user stages disconnect and saves, disconnect is committed
    await userEvent.click(getByHook("ai-settings-disconnect-agent"))
    await userEvent.click(getByHook("ai-settings-save"))
    expect(agentBridge.disconnect).toHaveBeenCalledTimes(1)
  })
})
