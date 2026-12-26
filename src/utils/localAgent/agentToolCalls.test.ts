import { describe, expect, it } from "vitest"
import sharedDefinitions from "../../consts/shared-definitions.json"
import type { AgentUpdate } from "./protocol"
import { classifyAgentToolCall, questdbToolName } from "./agentToolCalls"

const toolCall = (
  title: string,
  name: string | null = null,
  toolKind: string | null = "other",
): Extract<AgentUpdate, { kind: "tool_call" }> => ({
  kind: "tool_call",
  toolCallId: "call-1",
  title,
  name,
  toolKind,
  status: "pending",
  content: null,
})

describe("classifyAgentToolCall", () => {
  it("recognises a QuestDB tool however each agent names it", () => {
    // Given
    const calls = [
      toolCall("Get tables", "mcp__questdb_console__get_tables"),
      toolCall("mcp.questdb_console.get_tables"),
      toolCall("questdb_console_get_tables"),
    ]

    // Then
    expect(calls.map(classifyAgentToolCall)).toEqual([
      "questdb",
      "questdb",
      "questdb",
    ])
    expect(calls.map(questdbToolName)).toEqual([
      "get_tables",
      "get_tables",
      "get_tables",
    ])
  })

  it("leaves Cursor's unnamed MCP steps to the console's own status", () => {
    // When
    const kind = classifyAgentToolCall(toolCall("MCP: tool"))

    // Then
    expect(kind).toBe("questdb")
    expect(questdbToolName(toolCall("MCP: tool"))).toBeNull()
  })

  it.each(["2650da13", "abcdef12", "deadbeef"])(
    "reads Antigravity's tool name after the server suffix %s",
    (suffix) => {
      const call = toolCall(
        `Run mcp_questdb_console_${suffix}_get_workspace_state`,
      )
      expect(classifyAgentToolCall(call)).toBe("questdb")
      expect(questdbToolName(call)).toBe("get_workspace_state")
      expect(
        classifyAgentToolCall(
          toolCall(`Run mcp_files_${suffix}_get_workspace_state`),
        ),
      ).toBe("own")
    },
  )

  it("keeps the agent's own tools, housekeeping and reviews apart", () => {
    // Then
    expect(classifyAgentToolCall(toolCall("yarn test"))).toBe("own")
    expect(classifyAgentToolCall(toolCall("tool_search 'questdb'"))).toBe(
      "lookup",
    )
  })

  it.each([
    "execute",
    "edit",
    "delete",
    "move",
    "read",
    "search",
    "fetch",
  ] as const)(
    "classifies a call that names a QuestDB tool as questdb when tagged with %s",
    (toolKind) => {
      // Given
      const calls = [
        toolCall(
          "questdb_console: list_cells",
          "mcp__questdb_console__list_cells",
          toolKind,
        ),
        toolCall("Get tables", "questdb_console_get_tables", toolKind),
        toolCall("mcp.questdb_console.get_tables", null, toolKind),
        toolCall("questdb_console_list_cells", null, toolKind),
        toolCall("questdb_console-get_tables", null, toolKind),
        toolCall(
          "Run mcp_questdb_console_2650da13_get_workspace_state",
          null,
          toolKind,
        ),
      ]

      // When
      const kinds = calls.map(classifyAgentToolCall)
      const names = calls.map(questdbToolName)

      // Then
      expect(kinds).toEqual([
        "questdb",
        "questdb",
        "questdb",
        "questdb",
        "questdb",
        "questdb",
      ])
      expect(names).toEqual([
        "list_cells",
        "get_tables",
        "get_tables",
        "list_cells",
        "get_tables",
        "get_workspace_state",
      ])
    },
  )

  it.each([
    ["execute", "own"],
    ["edit", "own"],
    ["delete", "own"],
    ["move", "own"],
    ["read", "questdb"],
    ["search", "questdb"],
    ["fetch", "questdb"],
  ] as const)(
    "lets the kind %s decide a call that names no known QuestDB tool: %s",
    (toolKind, expected) => {
      // Given
      const calls = [
        toolCall("MCP: tool", null, toolKind),
        toolCall("Backup", "mcp__questdb_console__backup", toolKind),
      ]

      // When
      const kinds = calls.map(classifyAgentToolCall)

      // Then
      expect(kinds).toEqual([expected, expected])
    },
  )

  it.each([
    {
      label: "shell command reading a questdb_console log",
      call: toolCall("cat questdb_console.log"),
    },
    {
      label: "file read of a questdb_console config",
      call: toolCall("Read questdb_console_config.json", null, null),
    },
    {
      label: "file edit of a questdb_console SQL file",
      call: toolCall("Edit questdb_console.sql"),
    },
    {
      label: "grep mentioning a QuestDB MCP tool name",
      call: toolCall("grep mcp__questdb_console__run_query debug.log"),
    },
    {
      label: "command that starts with a QuestDB tool name",
      call: toolCall("mcp.questdb_console.get_tables --help", null, "execute"),
    },
    {
      label: "command that ends with a QuestDB tool name",
      call: toolCall("echo mcp.questdb_console.get_tables", null, "execute"),
    },
    {
      label: "named command tool with a QuestDB-like title",
      call: toolCall("mcp.questdb_console.get_tables", "Bash", "execute"),
    },
    {
      label: "anchored title with unknown questdb_console suffix",
      call: toolCall("questdb_console_backup"),
    },
    {
      label: "anchored Copilot title with unknown tool name",
      call: toolCall("questdb_console-backup"),
    },
    {
      label: "command that reads a file named like a Copilot tool",
      call: toolCall("cat questdb_console-get_tables.log", null, "execute"),
    },
    {
      label: "anchored Codex title with unknown tool name",
      call: toolCall("mcp.questdb_console.constructor"),
    },
    {
      label: "Antigravity title with unknown tool name",
      call: toolCall("Run mcp_questdb_console_2650da13_not_a_tool"),
    },
    {
      label: "non-QuestDB structured name with QuestDB-like title",
      call: toolCall("mcp.questdb_console.run_query", "Bash"),
    },
    {
      label: "non-QuestDB structured name with Cursor-like title",
      call: toolCall("MCP: tool", "Bash"),
    },
    {
      label: "non-QuestDB structured name without mcp prefix",
      call: toolCall("Backup", "questdb_console_backup"),
    },
    {
      label: "local read of a questdb_console file",
      call: toolCall("Read /repo/questdb_console_config.json", null, "read"),
    },
    {
      label: "local read tool with QuestDB-like title",
      call: toolCall("mcp.questdb_console.get_tables", "Read", "read"),
    },
    {
      label: "local search mentioning a QuestDB MCP tool name",
      call: toolCall("Search mcp__questdb_console__list_cells", null, "search"),
    },
    {
      label: "local search tool with Cursor-like title",
      call: toolCall("MCP: tool", "Grep", "search"),
    },
    {
      label: "local fetch of a questdb_console URL",
      call: toolCall(
        "Fetch https://example.com/questdb_console_get_tables",
        null,
        "fetch",
      ),
    },
  ])("classifies $label as own", ({ call }) => {
    // When
    const kind = classifyAgentToolCall(call)
    const name = questdbToolName(call)

    // Then
    expect(kind).toBe("own")
    expect(name).toBeNull()
  })

  it.each(sharedDefinitions.map(({ name }) => name))(
    "classifies known console tool %s across agent MCP formats",
    (tool) => {
      // Given
      const calls = [
        toolCall(tool, `mcp__questdb_console__${tool}`, "other"),
        toolCall(`mcp.questdb_console.${tool}`, null, null),
        toolCall(`questdb_console_${tool}`, null, "other"),
        toolCall(`questdb_console-${tool}`, null, "other"),
        toolCall(`Run mcp_questdb_console_2650da13_${tool}`, null, null),
      ]

      // When
      const kinds = calls.map(classifyAgentToolCall)
      const names = calls.map(questdbToolName)

      // Then
      expect(kinds).toEqual([
        "questdb",
        "questdb",
        "questdb",
        "questdb",
        "questdb",
      ])
      expect(names).toEqual([tool, tool, tool, tool, tool])
    },
  )
})
