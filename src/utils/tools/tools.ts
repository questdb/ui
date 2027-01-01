import type { ToolDefinition, ToolSurface } from "../ai/types"
import type { Permissions, ToolCategory } from "./permissions"
import { RUN_QUERY_MAX_LIMIT } from "./runQuery"
import sharedDefinitions from "../../consts/shared-definitions.json"

// The shared catalog uses local references for repeated chart fields.
// Expand from each tool's own root before validating or exposing that schema.
const expandSchema = (node: unknown, root: unknown): unknown => {
  if (Array.isArray(node))
    return (node as unknown[]).map((item) => expandSchema(item, root))
  if (node === null || typeof node !== "object") return node
  const schema = node as Record<string, unknown>
  if (typeof schema.$ref === "string") {
    const pointer = schema.$ref
    if (!pointer.startsWith("#/"))
      throw new Error(`Unexpected tool schema reference: ${pointer}`)
    const target = pointer
      .slice(2)
      .split("/")
      .reduce<unknown>((value, part) => {
        const key = part.replaceAll("~1", "/").replaceAll("~0", "~")
        if (
          value === null ||
          typeof value !== "object" ||
          !Object.hasOwn(value, key)
        )
          throw new Error(`Invalid tool schema reference: ${pointer}`)
        return (value as Record<string, unknown>)[key]
      }, root)
    return expandSchema(target, root)
  }
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [
      key,
      expandSchema(value, root),
    ]),
  )
}

export const ALL_DEFINITIONS: ToolDefinition[] = (
  sharedDefinitions as unknown as ToolDefinition[]
).map((definition) => ({
  ...definition,
  inputSchema: expandSchema(
    definition.inputSchema,
    definition.inputSchema,
  ) as ToolDefinition["inputSchema"],
}))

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
  new Map()

export const resolveRetiredMcpToolName = (name: string): string =>
  RETIRED_MCP_TOOL_REPLACEMENTS.get(name) ?? name

const definitionOf = (name: string): ToolDefinition | undefined =>
  _DEF_BY_NAME.get(resolveRetiredMcpToolName(name))

export const inputSchemaOf = (
  name: string,
): ToolDefinition["inputSchema"] | undefined => definitionOf(name)?.inputSchema

type ObjectSchema = {
  properties?: Record<string, ObjectSchema>
  items?: ObjectSchema
  anyOf?: ObjectSchema[]
  required?: string[]
}

// MCP accepts omitted extension fields from old clients. Strict model tool
// schemas require them, so no text may tell an agent to leave one out.
const strictWriteSettings = (tool: ToolDefinition): ToolDefinition => {
  if (
    tool.name !== "set_cell_chart_config" &&
    tool.name !== "set_cell_visual" &&
    tool.name !== "apply_notebook_state" &&
    tool.name !== "apply_global_variables"
  )
    return tool
  const inputSchema = structuredClone(tool.inputSchema)
  const root = inputSchema as ObjectSchema
  const variable = root.properties?.variables?.items
  if (variable) variable.required = Object.keys(variable.properties ?? {})
  if (tool.name === "apply_global_variables") return { ...tool, inputSchema }
  const apply = tool.name === "apply_notebook_state"
  const chart = apply
    ? root.properties?.cells?.items?.properties?.chart_config
    : root
  if (tool.name !== "set_cell_visual")
    chart?.required?.push("left_axis", "fit_x_axis_to_data")
  for (const query of chart?.properties?.queries?.items?.anyOf ?? [])
    query.required?.push("volume")
  const book = chart?.properties?.visual?.properties?.order_book
  book?.required?.push("clear_ask_value", "clear_bid_value")
  if (apply) {
    root.required?.push("time_range")
    root.properties?.cells?.items?.required?.push("time_range", "time_shift")
  }
  return { ...tool, inputSchema }
}

export const aiTools: ToolDefinition[] = ALL_DEFINITIONS.filter((d) =>
  d.surfaces.includes("ai"),
).map(strictWriteSettings)
export const mcpTools: ToolDefinition[] = ALL_DEFINITIONS.filter((d) =>
  d.surfaces.includes("mcp"),
)
// The tools the console lists in its hello to the bridge. Chat agents get
// exactly this list, so they get every AI Assistant tool; terminal agents
// list the bridge's own copy of mcpTools.
export const bridgeTools: ToolDefinition[] = ALL_DEFINITIONS.filter(
  (d) => d.surfaces.includes("ai") || d.surfaces.includes("mcp"),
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
