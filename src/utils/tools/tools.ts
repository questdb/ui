import type { ToolDefinition, ToolSurface } from "../ai/types"
import type { Permissions, ToolCategory } from "./permissions"
import { RUN_QUERY_MAX_LIMIT } from "./runQuery"
import sharedDefinitions from "../../consts/shared-definitions.json"

export const ALL_DEFINITIONS: ToolDefinition[] =
  sharedDefinitions as unknown as ToolDefinition[]

// Fail fast if the JSON's numeric limit drifts from RUN_QUERY_MAX_LIMIT.
const runQueryLimit = ALL_DEFINITIONS.find((d) => d.name === "run_query")
  ?.inputSchema.properties.limit as { maximum?: number } | undefined
if (runQueryLimit?.maximum !== RUN_QUERY_MAX_LIMIT) {
  throw new Error(
    `shared-definitions.json: run_query.limit.maximum (${runQueryLimit?.maximum}) ` +
      `must equal RUN_QUERY_MAX_LIMIT (${RUN_QUERY_MAX_LIMIT})`,
  )
}

const _DEF_BY_NAME = new Map(ALL_DEFINITIONS.map((d) => [d.name, d]))

// Tools this console replaced that the MCP bridge at EXPECTED_MCP_VERSION
// still lists from its bundled catalog and forwards here. Each keeps its own
// dispatch case; everything else looked up by tool name (category, workspace
// mutation, console analytics event) answers for its replacement through
// resolveRetiredMcpToolName. Drop an entry once EXPECTED_MCP_VERSION names a
// bridge that no longer lists the tool.
export const RETIRED_MCP_TOOL_REPLACEMENTS: ReadonlyMap<string, string> =
  new Map([["delete_notebook", "archive_tab"]])

export const resolveRetiredMcpToolName = (name: string): string =>
  RETIRED_MCP_TOOL_REPLACEMENTS.get(name) ?? name

const definitionOf = (name: string): ToolDefinition | undefined =>
  _DEF_BY_NAME.get(resolveRetiredMcpToolName(name))

export const inputSchemaOf = (
  name: string,
): ToolDefinition["inputSchema"] | undefined => definitionOf(name)?.inputSchema

export const aiTools: ToolDefinition[] = ALL_DEFINITIONS.filter((d) =>
  d.surfaces.includes("ai"),
)
export const mcpTools: ToolDefinition[] = ALL_DEFINITIONS.filter((d) =>
  d.surfaces.includes("mcp"),
)

export const categoryFor = (name: string): ToolCategory =>
  definitionOf(name)?.category ?? "free"

export const mutatesNotebook = (name: string): boolean =>
  !!definitionOf(name)?.mutatesNotebook

export const mutatesWorkspace = (name: string): boolean =>
  !!definitionOf(name)?.mutatesWorkspace

export const createsNotebook = (name: string): boolean =>
  !!definitionOf(name)?.createsNotebook

export const declaresBufferId = (name: string): boolean =>
  definitionOf(name)?.inputSchema.properties.buffer_id !== undefined

export const requiresFreshNotebookRead = (name: string): boolean =>
  mutatesNotebook(name) && declaresBufferId(name)

export const MCP_META_TOOL_NAMES: readonly string[] = ALL_DEFINITIONS.filter(
  (d) => d.surfaces.length === 1 && d.surfaces[0] === "mcp",
).map((d) => d.name)

export const isMcpMetaToolName = (name: string): boolean =>
  MCP_META_TOOL_NAMES.includes(name)

export const toolsForPermission = (
  perms: Permissions,
  surface: ToolSurface = "ai",
): ToolDefinition[] => {
  const base = surface === "mcp" ? mcpTools : aiTools
  if (perms.read || perms.write) return base
  if (perms.grantSchemaAccess) {
    return base.filter((t) => t.category === "free" || t.category === "schema")
  }
  return base.filter((t) => t.category === "free")
}
