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

type ObjectSchema = {
  properties?: Record<string, ObjectSchema>
  items?: ObjectSchema
  required?: string[]
}

// MCP accepts omitted extension fields from old clients. Strict model tool
// schemas enumerate the same fields explicitly with null for the keep action.
const strictWriteSettings = (tool: ToolDefinition): ToolDefinition => {
  if (
    tool.name !== "set_cell_chart_config" &&
    tool.name !== "set_cell_visual" &&
    tool.name !== "apply_notebook_state"
  )
    return tool
  const inputSchema = structuredClone(tool.inputSchema)
  const root = inputSchema as ObjectSchema
  const apply = tool.name === "apply_notebook_state"
  const chart = apply
    ? root.properties?.cells?.items?.properties?.chart_config
    : root
  if (tool.name !== "set_cell_visual") chart?.required?.push("left_axis")
  const book = chart?.properties?.visual?.properties?.order_book
  book?.required?.push("clear_ask_value", "clear_bid_value")
  if (apply)
    root.properties?.variables?.items?.required?.push("value", "authored")
  return { ...tool, inputSchema }
}

export const aiTools: ToolDefinition[] = ALL_DEFINITIONS.filter((d) =>
  d.surfaces.includes("ai"),
).map(strictWriteSettings)
export const mcpTools: ToolDefinition[] = ALL_DEFINITIONS.filter((d) =>
  d.surfaces.includes("mcp"),
)

export const categoryFor = (name: string): ToolCategory =>
  _DEF_BY_NAME.get(name)?.category ?? "free"

export const mutatesNotebook = (name: string): boolean =>
  !!_DEF_BY_NAME.get(name)?.mutatesNotebook

export const createsNotebook = (name: string): boolean =>
  !!_DEF_BY_NAME.get(name)?.createsNotebook

export const declaresBufferId = (name: string): boolean =>
  _DEF_BY_NAME.get(name)?.inputSchema.properties.buffer_id !== undefined

export const requiresFreshNotebookRead = (name: string): boolean =>
  mutatesNotebook(name) && declaresBufferId(name)

// Answered by the MCP dispatcher itself, from the workspace, not by
// dispatchTool. Other MCP-only tools (get_cell_image) dispatch as usual.
export const MCP_META_TOOL_NAMES: readonly string[] = [
  "get_workspace_state",
  "get_recent_user_actions",
]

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
