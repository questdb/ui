// @vitest-environment jsdom
import {
  configuredOpenAI,
  getByHook,
  modelServer,
  queryByHook,
  renderAISettings,
  storedSettings,
} from "./test/setupHarness"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import React, { useEffect, useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { LocalAgentContext } from "../../utils/localAgent/LocalAgentContext"
import type {
  LocalAgentChannel,
  LocalAgentSnapshot,
} from "../../utils/localAgent/localAgentChannel"
import { LOCAL_AGENT_MODEL } from "../../utils/localAgent/localAgentModel"
import { Button } from "../Button"
import { SettingsModal } from "./SettingsModal"
import {
  EXPECTED_MCP_VERSION,
  type BridgeVersionMismatch,
} from "../../utils/mcp/protocolVersion"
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
  versionMismatch: null as BridgeVersionMismatch | null,
  mcpClient: null as McpClient | null,
  lastError: null as string | null,
  setPermissions: vi.fn(),
  disconnect: vi.fn(),
  retry: vi.fn(),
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
        retry: agentBridge.retry,
        ...(agentBridge.status
          ? {
              status: agentBridge.status,
              versionMismatch: agentBridge.versionMismatch,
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
  agentBridge.versionMismatch = null
  agentBridge.mcpClient = null
  agentBridge.lastError = null
  agentBridge.setPermissions.mockReset()
  agentBridge.disconnect.mockReset()
  agentBridge.retry.mockReset()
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

const channel = {
  getSnapshot: () => pairedAgent,
  subscribe: () => () => undefined,
  isTransportReady: () => true,
} as unknown as LocalAgentChannel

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

const ReopenableSettings = () => {
  const [open, setOpen] = useState(true)
  return (
    <>
      <Button onClick={() => setOpen(true)}>Reopen settings</Button>
      {open && <SettingsModal open onOpenChange={setOpen} />}
    </>
  )
}

const DisconnectableAgentSettings = ({
  initiallyConnected = true,
}: {
  initiallyConnected?: boolean
}) => {
  const [open, setOpen] = useState(true)
  const [connected, setConnected] = useState(initiallyConnected)
  const [, setRevision] = useState(0)

  useEffect(() => {
    agentBridge.disconnect.mockImplementation(() => {
      agentBridge.status = null
      agentBridge.pairedAgent = null
      agentBridge.lastError = null
      setConnected(false)
      setRevision((count) => count + 1)
    })
  }, [])

  return (
    <LocalAgentContext.Provider value={connected ? channel : null}>
      <Button onClick={() => setOpen(true)}>Reopen settings</Button>
      {open && <SettingsModal open onOpenChange={setOpen} />}
    </LocalAgentContext.Provider>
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
  it.each([
    {
      client: "visual studio code",
      name: "VS Code",
      subject: "VS Code",
      start: "GitHub Copilot",
      flag: " --agent copilot",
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

  it("disconnects the agent immediately, stays on the Agent tab, and drops pending agent permission edits", async () => {
    // Given a connected agent with Write permissions and a configured OpenAI provider
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.status = "connected"
    agentBridge.permissions = {
      grantSchemaAccess: true,
      read: true,
      write: true,
    }
    renderAISettings(<DisconnectableAgentSettings />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
    })
    expect(getByHook("ai-settings-local-agent")).toBeVisible()
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "Test local agentConnected",
    )

    // When the user edits agent permissions and clicks Disconnect agent
    await selectPermission("read")
    await userEvent.click(getByHook("ai-settings-disconnect-agent"))

    // Then disconnect runs immediately without saving agent permissions and keeps the Agent tab active
    expect(agentBridge.disconnect).toHaveBeenCalledTimes(1)
    expect(agentBridge.setPermissions).not.toHaveBeenCalled()
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "AgentNot connected",
    )
    expect(getByHook("ai-settings-connect-agent")).toBeVisible()
    expect(queryByHook("ai-settings-local-agent")).not.toBeInTheDocument()
    expect(queryByHook("ai-settings-api-key")).not.toBeInTheDocument()

    // When the user cancels and reopens settings
    await userEvent.click(getByHook("ai-settings-cancel"))
    await userEvent.click(
      screen.getByRole("button", { name: "Reopen settings" }),
    )

    // Then the agent stays disconnected and the modal opens on the configured API provider
    expect(agentBridge.disconnect).toHaveBeenCalledTimes(1)
    expect(getByHook("ai-settings-api-key")).toBeVisible()

    // When the user edits OpenAI permissions and clicks Save Settings
    await selectPermission("read")
    await userEvent.click(getByHook("ai-settings-save"))

    // Then Save Settings commits OpenAI edits without disconnecting again or applying dropped agent permissions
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

  it("says that another browser tab has the agent, and removes it only from this one", async () => {
    // Given a duplicated tab whose agent stays connected to the first one
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.pairedAgent = { id: "codex", label: "Codex", cwd: "/tmp/work" }
    agentBridge.status = "disconnected"
    agentBridge.lastError = CONNECTED_ELSEWHERE_ERROR

    // When
    renderAISettings(
      <DisconnectableAgentSettings initiallyConnected={false} />,
      {
        ...configuredOpenAI,
        selectedModel: LOCAL_AGENT_MODEL,
      },
    )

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

    // Then disconnect runs immediately and leaves the Agent tab ready to connect
    expect(agentBridge.disconnect).toHaveBeenCalledTimes(1)
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "AgentNot connected",
    )
    expect(getByHook("ai-settings-connect-agent")).toBeVisible()
  })

  it("names the offline agent, and offers to restart it or connect a different one", async () => {
    // Given an offline paired Codex agent alongside a configured OpenAI provider
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.pairedAgent = { id: "codex", label: "Codex", cwd: "/tmp/work" }
    agentBridge.status = "disconnected"
    renderAISettings(<SettingsModal open onOpenChange={() => undefined} />, {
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
  })

  it("persists edited agent permissions on Save Settings even if the agent disconnects before Save", async () => {
    // Given a connected agent with Write permissions whose tab is open
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.status = "connected"
    agentBridge.pairedAgent = {
      id: "fixture",
      label: "Test local agent",
      cwd: "/tmp",
    }
    agentBridge.permissions = {
      grantSchemaAccess: true,
      read: true,
      write: true,
    }
    let dropBridge = () => undefined as void
    const DroppingAgentSettings = () => {
      const [connected, setConnected] = useState(true)
      dropBridge = () => {
        agentBridge.status = "disconnected"
        setConnected(false)
      }
      return (
        <LocalAgentContext.Provider value={connected ? channel : null}>
          <SettingsModal open onOpenChange={() => undefined} />
        </LocalAgentContext.Provider>
      )
    }
    renderAISettings(<DroppingAgentSettings />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
    })

    // When the user lowers permissions to Read and the agent drops before Save Settings
    await selectPermission("read")
    act(() => {
      dropBridge()
    })
    await userEvent.click(getByHook("ai-settings-save"))

    // Then the lowered permissions are saved rather than silently dropped
    expect(agentBridge.setPermissions).toHaveBeenCalledWith({
      grantSchemaAccess: true,
      read: true,
      write: false,
    })
  })

  it("shows permissions for an offline paired agent and commits edits before Try again", async () => {
    // Given a paired chat agent connected in another tab with Write permissions
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.pairedAgent = { id: "codex", label: "Codex", cwd: "/tmp/work" }
    agentBridge.status = "disconnected"
    agentBridge.lastError = CONNECTED_ELSEWHERE_ERROR
    agentBridge.permissions = {
      grantSchemaAccess: true,
      read: true,
      write: true,
    }
    renderAISettings(<SettingsModal open onOpenChange={() => undefined} />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
    })

    // When the user lowers permissions to Read and clicks Try again
    expect(getByHook("permissions-trigger")).toHaveTextContent("Write")
    await selectPermission("read")
    await userEvent.click(screen.getByRole("button", { name: "Try again" }))

    // Then the permission change is committed before reconnecting
    expect(agentBridge.setPermissions).toHaveBeenCalledWith({
      grantSchemaAccess: true,
      read: true,
      write: false,
    })
    expect(agentBridge.retry).toHaveBeenCalledOnce()
  })

  it("shows the upgrade notice and Outdated status for a minor version mismatch", () => {
    // Given a connected agent with a minor version mismatch
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.status = "connected"
    agentBridge.versionMismatch = "minor"
    agentBridge.pairedAgent = { id: "codex", label: "Codex", cwd: "/tmp/work" }
    const codexSnapshot: LocalAgentSnapshot = {
      ...pairedAgent,
      info: { id: "codex", label: "Codex", cwd: "/tmp/work" },
    }
    const codexChannel = {
      ...channel,
      getSnapshot: () => codexSnapshot,
    } as unknown as LocalAgentChannel

    // When SettingsModal renders the Agent tab
    renderAISettings(
      <LocalAgentContext.Provider value={codexChannel}>
        <SettingsModal open onOpenChange={() => undefined} />
      </LocalAgentContext.Provider>,
      { ...configuredOpenAI, selectedModel: LOCAL_AGENT_MODEL },
    )

    // Then the sidebar chip shows Outdated and the panel renders the shared warning notice
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "CodexOutdated",
    )
    const notice = getByHook("ai-settings-version-mismatch")
    expect(notice).toHaveTextContent("Update recommended")
    expect(notice).toHaveTextContent(EXPECTED_MCP_VERSION)
    expect(notice).toHaveTextContent("stop the process")
  })

  it("shows the shared danger upgrade notice for a major version mismatch including custom agents", () => {
    // Given a custom agent rejected with a major version mismatch
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.status = "disconnected"
    agentBridge.versionMismatch = "major"
    agentBridge.pairedAgent = {
      id: "custom-123",
      label: "Custom Agent",
      cwd: "/tmp/work",
    }

    // When SettingsModal renders the Agent tab
    renderAISettings(<SettingsModal open onOpenChange={() => undefined} />, {
      ...configuredOpenAI,
      selectedModel: LOCAL_AGENT_MODEL,
    })

    // Then the panel renders the shared danger upgrade notice with expected version and stop guidance
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "Custom AgentNeeds an update",
    )
    const notice = getByHook("ai-settings-version-mismatch")
    expect(notice).toHaveTextContent("Update required")
    expect(notice).toHaveTextContent(EXPECTED_MCP_VERSION)
    expect(notice).toHaveTextContent("Stop the process")
    expect(notice).toHaveTextContent("previous flags")
  })

  it("shows BridgeUpgradeNotice and disconnect when an MCP-mode bridge hits major version mismatch", async () => {
    // Given an API provider alongside a terminal MCP bridge rejected with 4004
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.status = "disconnected"
    agentBridge.versionMismatch = "major"
    agentBridge.mcpClient = mcpClientOf("claude-code")
    agentBridge.pairedAgent = null

    // When the user opens the Coding Agent tab in Assistant Settings
    renderAISettings(<SettingsModal open onOpenChange={() => undefined} />, {
      ...configuredOpenAI,
      selectedModel: "openai:gpt-5.4",
    })
    await userEvent.click(getByHook("ai-settings-provider-local-agent"))

    // Then the sidebar danger chip matches a BridgeUpgradeNotice panel with Disconnect
    expect(getByHook("ai-settings-provider-local-agent")).toHaveTextContent(
      "Claude CodeNeeds an update",
    )
    const notice = getByHook("ai-settings-version-mismatch")
    expect(notice).toHaveTextContent("Update required")
    expect(notice).toHaveTextContent(EXPECTED_MCP_VERSION)
    expect(notice).toHaveTextContent(
      `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION} upgrade`,
    )
    expect(getByHook("ai-settings-disconnect-agent")).toBeVisible()
  })

  it("hides Start again in Settings when a local agent error requires restarting connect", () => {
    // Given a connected local agent in an unrecoverable env-key error state
    modelServer().reply = () => Response.json({ data: [] })
    agentBridge.status = "connected"
    agentBridge.versionMismatch = null
    const error =
      "Check your Google AI Studio API key in GEMINI_API_KEY, then restart the connect command."
    const errorSnapshot: LocalAgentSnapshot = {
      ...pairedAgent,
      info: { id: "antigravity", label: "Antigravity", cwd: "/tmp/work" },
      state: "error",
      error,
      needsConnectRestart: true,
    }
    const errorChannel = {
      ...channel,
      getSnapshot: () => errorSnapshot,
    } as unknown as LocalAgentChannel

    // When SettingsModal renders the Agent tab
    renderAISettings(
      <LocalAgentContext.Provider value={errorChannel}>
        <SettingsModal open onOpenChange={() => undefined} />
      </LocalAgentContext.Provider>,
      {
        ...configuredOpenAI,
        selectedModel: LOCAL_AGENT_MODEL,
      },
    )

    // Then the error message is shown without a Start again action
    expect(getByHook("ai-settings-local-agent")).toHaveTextContent(error)
    expect(
      screen.queryByRole("button", { name: "Start again" }),
    ).not.toBeInTheDocument()
  })
})
