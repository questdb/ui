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
  it("leaves Cursor's unnamed MCP steps to the console's own status", () => {
    // When
    const kind = classifyAgentToolCall(toolCall("MCP: tool"))

    // Then
    expect(kind).toBe("questdb")
    expect(questdbToolName(toolCall("MCP: tool"))).toBeNull()
  })

  it.each([
    ["execute", "own"],
    ["edit", "own"],
    ["delete", "own"],
    ["move", "own"],
    [null, "own"],
    ["", "own"],
    ["read", "questdb"],
    ["search", "questdb"],
    ["fetch", "questdb"],
    ["other", "questdb"],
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
      label: "unknown double-underscore questdb_console tool",
      call: toolCall("Backup", "questdb_console__backup"),
    },
    {
      label: "triple-underscore questdb_console tool",
      call: toolCall("Tables", "questdb_console___get_tables"),
    },
    {
      label:
        "free-text title starting with search_tool without structured name",
      call: toolCall("search_tool --help", null, "execute"),
    },
    {
      label: "named Bash call with search_tool title",
      call: toolCall("search_tool --help", "Bash", "execute"),
    },
    {
      label: "local execute command whose title starts with tool_search",
      call: toolCall("tool_search --help", null, "execute"),
    },
    {
      label: "named edit call whose file path starts with tool_search",
      call: toolCall("tool_search.ts", "Edit", "edit"),
    },
    {
      label: "named non-lookup call with tool_search title",
      call: toolCall("tool_search", "Bash", "other"),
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
      label: "MCP-prefixed unknown tool with uppercase suffix",
      call: toolCall("Backup", "mcp__questdb_console__Backup", "read"),
    },
    {
      label: "MCP-prefixed unknown tool with hyphenated suffix",
      call: toolCall("Backup", "mcp__questdb_console__run-backup", "other"),
    },
    {
      label: "MCP-prefixed unknown tool with leading underscore suffix",
      call: toolCall("Backup", "mcp__questdb_console___backup", "other"),
    },
    {
      label: "MCP-prefixed unknown tool with digit suffix",
      call: toolCall("Backup", "mcp__questdb_console__backup1", "other"),
    },
    {
      label: "MCP-prefixed unknown tool with missing toolKind",
      call: toolCall("Backup", "mcp__questdb_console__backup", null),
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
        toolCall(tool, `mcp__questdb_console__${tool}`, "execute"),
        toolCall(tool, `mcp__questdb_console__${tool}`, null),
        toolCall(tool, `questdb_console_${tool}`, "execute"),
        toolCall(tool, `questdb_console__${tool}`, "execute"),
        toolCall(`mcp.questdb_console.${tool}`, null, "execute"),
        toolCall(`questdb_console_${tool}`, null, "execute"),
        toolCall(`questdb_console__${tool}`, null, "execute"),
        toolCall(`questdb_console-${tool}`, null, "execute"),
        toolCall(`Run mcp_questdb_console_2650da13_${tool}`, null, "execute"),
      ]

      // When
      const kinds = calls.map(classifyAgentToolCall)
      const names = calls.map(questdbToolName)

      // Then
      expect(kinds).toEqual(calls.map(() => "questdb"))
      expect(names).toEqual(calls.map(() => tool))
    },
  )

  it("classifies Grok Build's structured search_tool call and unnamed non-local tool_search call as lookup", () => {
    // When
    const structured = classifyAgentToolCall(
      toolCall("Search tools", "search_tool", "search"),
    )
    const unnamedSearch = classifyAgentToolCall(
      toolCall("tool_search query", null, "search"),
    )

    // Then
    expect(structured).toBe("lookup")
    expect(unnamedSearch).toBe("lookup")
  })
})
