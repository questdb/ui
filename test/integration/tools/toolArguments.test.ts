import { textOf } from "../../../src/utils/mcp/types"
import "../../../src/test/stubBrowserGlobals"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest"

import { db } from "../../../src/store/db"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import {
  dispatchMCPTool,
  type DispatchContext,
} from "../../../src/utils/mcp/dispatchMCPTool"
import { createModelToolsClient } from "../../../src/utils/ai/aiAssistant"
import type { ToolSurface } from "../../../src/utils/ai/types"
import type { Client } from "../../../src/utils/questdb/client"
import type { Permissions } from "../../../src/utils/tools/permissions"
import {
  ALL_DEFINITIONS,
  RETIRED_MCP_TOOL_REPLACEMENTS,
  declaresBufferId,
  mutatesNotebook,
  mutatesWorkspace,
  requiresFreshNotebookRead,
} from "../../../src/utils/tools/tools"
import { createNotebookFreshness } from "../../../src/utils/notebooks/notebookFreshness"
import {
  INVALID_BUFFER_ID_MESSAGE,
  invalidBufferIdResult,
  notebookErrorHint,
} from "../../../src/utils/notebooks/notebookToolMessages"
import { classifyToolResult } from "../../../src/modules/ConsoleEventTracker/mcpToolEvents"
import { toolArgumentsError } from "../../../src/utils/tools/toolArguments"
import {
  __resetNotebookAIBridgeForTests,
  getBufferActionSeq,
  registerWorkspace,
  unregisterWorkspace,
  type NotebookWorkspaceController,
} from "../../../src/utils/notebooks/notebookAIBridge"

// Every tool the console agent or an MCP client can call, run on each surface
// it is offered on with one malformed argument at a time. The rows come from
// the tools' declared input schemas, so a new tool or parameter gets rows
// without editing this file.

type JsonType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "array"
  | "object"
  | "null"

type JsonSchema = {
  type?: JsonType | JsonType[]
  enum?: unknown[]
  anyOf?: JsonSchema[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  items?: JsonSchema
  minimum?: number
  exclusiveMinimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  pattern?: string
}

// The schema keywords the rows below vary. additionalProperties is not one:
// an argument the console does not declare is ignored, so a bridge whose
// catalog still sends it keeps working.
const VARIED_KEYWORDS = [
  "type",
  "enum",
  "anyOf",
  "properties",
  "required",
  "items",
  "minimum",
  "exclusiveMinimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
]
const IGNORED_KEYWORDS = ["description", "additionalProperties"]

const NOTEBOOK_ID = 1
const SQL_TAB_ID = 2
const CELL_ID = "x"
// The ids a call names: the stored notebook and its cell, so a well-formed
// call gets past the id lookups.
const ID_ARGUMENTS: Record<string, unknown> = {
  buffer_id: NOTEBOOK_ID,
  cell_id: CELL_ID,
  after_cell_id: CELL_ID,
  maximized_cell_id: CELL_ID,
  cell_to_focus: CELL_ID,
}
// A value every pattern in the catalog accepts, and one none accepts.
const MATCHING_PATTERN_SAMPLE = "5s"
const OFF_PATTERN_SAMPLE = "0s"
// The bounds and the units of the interval pattern.
const MATCHING_PATTERN_SAMPLES = ["50ms", MATCHING_PATTERN_SAMPLE, "60m"]
// One value of each JSON type but null.
const TYPE_SAMPLES: unknown[] = [true, 7, "x", [], {}]

const jsonTypeOf = (value: unknown): JsonType => {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value as "string" | "number" | "boolean" | "object"
}

const branchesOf = (schema: JsonSchema): JsonSchema[] =>
  schema.anyOf ?? [schema]

const typesOf = (schema: JsonSchema): JsonType[] =>
  branchesOf(schema).flatMap((branch) =>
    branch.type === undefined ? [] : [branch.type].flat(),
  )

const admits = (types: JsonType[], value: unknown): boolean => {
  const type = jsonTypeOf(value)
  return (
    types.includes(type) ||
    (type === "number" &&
      types.includes("integer") &&
      Number.isInteger(value as number))
  )
}

const acceptsNull = (schema: JsonSchema): boolean =>
  typesOf(schema).includes("null")

// The argument a caller may leave out: an optional one, or a nullable one
// (a strict-mode schema lists every argument as required and marks the
// optional ones nullable).
const isOmittable = (schema: JsonSchema, name: string): boolean =>
  !schema.required?.includes(name) ||
  acceptsNull(schema.properties?.[name] ?? {})

const validObject = (schema: JsonSchema): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(schema.properties ?? {})
      .filter(([name]) => !isOmittable(schema, name))
      .map(([name, property]) => [name, validValue(property, name)]),
  )

function validValue(schema: JsonSchema, name?: string): unknown {
  if (name === "buffer_id") return NOTEBOOK_ID
  if (acceptsNull(schema)) return null
  const branch = branchesOf(schema)[0]
  if (branch.enum) return branch.enum[0]
  const [type] = typesOf(branch)
  switch (type) {
    case "string":
      if (branch.pattern !== undefined) {
        if (!new RegExp(branch.pattern).test(MATCHING_PATTERN_SAMPLE)) {
          throw new Error(`No sample matches the pattern ${branch.pattern}`)
        }
        return MATCHING_PATTERN_SAMPLE
      }
      return "x".repeat(branch.minLength ?? 1)
    case "number":
    case "integer":
      return (
        branch.minimum ??
        (branch.exclusiveMinimum === undefined
          ? 1
          : branch.exclusiveMinimum + 1)
      )
    case "boolean":
      return false
    case "array":
      return []
    case "object":
      return validObject(branch)
    default:
      throw new Error(`No valid value for the schema ${JSON.stringify(schema)}`)
  }
}

type BadValue = { problem: string; value: unknown }

// Values the schema refuses: one of a type it does not accept, and one past
// each of its constraints.
const badValues = (schema: JsonSchema): BadValue[] => {
  const branches = branchesOf(schema)
  const wrongType = TYPE_SAMPLES.find(
    (sample) => !admits(typesOf(schema), sample),
  )
  const bad: BadValue[] = [
    { problem: `a ${jsonTypeOf(wrongType)}`, value: wrongType },
  ]
  for (const branch of branches) {
    const types = typesOf(branch)
    const candidates: BadValue[] = []
    if (branch.enum && types.includes("string")) {
      candidates.push({ problem: "outside its enum", value: "not_in_enum" })
    }
    if (branch.minimum !== undefined) {
      candidates.push({
        problem: "below its minimum",
        value: branch.minimum - 1,
      })
    }
    if (branch.exclusiveMinimum !== undefined)
      candidates.push({
        problem: "at its exclusive minimum",
        value: branch.exclusiveMinimum,
      })
    if (branch.maximum !== undefined) {
      candidates.push({
        problem: "above its maximum",
        value: branch.maximum + 1,
      })
    }
    if (types.includes("integer")) {
      candidates.push({
        problem: "a fraction",
        value: (branch.minimum ?? 0) + 0.5,
      })
    }
    if (branch.minLength !== undefined) {
      candidates.push({
        problem: "shorter than its minLength",
        value: "x".repeat(branch.minLength - 1),
      })
    }
    if (branch.maxLength !== undefined) {
      candidates.push({
        problem: "longer than its maxLength",
        value: "x".repeat(branch.maxLength + 1),
      })
    }
    if (branch.pattern !== undefined) {
      if (new RegExp(branch.pattern).test(OFF_PATTERN_SAMPLE)) {
        throw new Error(`The off-pattern sample matches ${branch.pattern}`)
      }
      candidates.push({ problem: "off its pattern", value: OFF_PATTERN_SAMPLE })
    }
    // A value another branch accepts is not malformed.
    const others = branches.filter((other) => other !== branch)
    bad.push(
      ...candidates.filter(
        ({ value }) => !others.some((other) => admits(typesOf(other), value)),
      ),
    )
  }
  return bad
}

type Malformed = { path: string; problem: string; value: unknown }

// Malformed arguments of an object: each non-omittable property left out, each
// property given a bad value, and the same for every nested object and array
// item. `value` is the whole object with the one malformed field.
const malformedObjects = (schema: JsonSchema, prefix: string): Malformed[] => {
  const base = validObject(schema)
  return Object.entries(schema.properties ?? {}).flatMap(
    ([name, property]): Malformed[] => {
      const path = prefix === "" ? name : `${prefix}.${name}`
      const { [name]: _left, ...without } = base
      return [
        ...(isOmittable(schema, name)
          ? []
          : [{ path, problem: "missing", value: without }]),
        ...badValues(property).map(({ problem, value }) => ({
          path,
          problem,
          value: { ...base, [name]: value },
        })),
        ...malformedNested(property, path).map((nested) => ({
          ...nested,
          value: { ...base, [name]: nested.value },
        })),
      ]
    },
  )
}

const malformedNested = (schema: JsonSchema, path: string): Malformed[] =>
  branchesOf(schema).flatMap((branch): Malformed[] => {
    const types = typesOf(branch)
    if (types.includes("object") && branch.properties) {
      return malformedObjects(branch, path)
    }
    if (types.includes("array") && branch.items) {
      const itemPath = `${path}[0]`
      return [
        ...badValues(branch.items).map(({ problem, value }) => ({
          path: itemPath,
          problem,
          value: [value],
        })),
        ...malformedNested(branch.items, itemPath).map((nested) => ({
          ...nested,
          value: [nested.value],
        })),
      ]
    }
    return []
  })

// The values a schema accepts: each enum value, each type of each anyOf
// branch, null where it takes null, a number's and a string length's bounds,
// and the accepted variants of a nested object or array item.
function acceptedValues(schema: JsonSchema, name?: string): unknown[] {
  if (name !== undefined && name in ID_ARGUMENTS) {
    return [ID_ARGUMENTS[name], ...(acceptsNull(schema) ? [null] : [])]
  }
  return branchesOf(schema).flatMap((branch): unknown[] => {
    if (branch.enum) return branch.enum
    return typesOf(branch).flatMap((type): unknown[] => {
      switch (type) {
        case "null":
          return [null]
        case "boolean":
          return [true, false]
        case "string": {
          const { pattern, minLength, maxLength } = branch
          if (pattern !== undefined) {
            const offPattern = MATCHING_PATTERN_SAMPLES.filter(
              (sample) => !new RegExp(pattern).test(sample),
            )
            if (offPattern.length > 0) {
              throw new Error(
                `${offPattern.join(", ")} do not match ${pattern}`,
              )
            }
            return MATCHING_PATTERN_SAMPLES
          }
          return [
            "x".repeat(minLength ?? 1),
            ...(maxLength !== undefined ? ["x".repeat(maxLength)] : []),
            ...(minLength === undefined ? [""] : []),
          ]
        }
        case "number":
        case "integer": {
          const low =
            branch.minimum ??
            (branch.exclusiveMinimum === undefined
              ? 0
              : branch.exclusiveMinimum + 1)
          return [
            low,
            ...(branch.maximum !== undefined ? [branch.maximum] : []),
            ...(type === "number" ? [low + 0.5] : []),
          ]
        }
        case "array":
          return [
            [],
            ...(branch.items
              ? acceptedValues(branch.items).map((item) => [item])
              : []),
          ]
        case "object":
          return objectVariants(branch)
      }
    })
  })
}

// Arguments an object schema accepts: only the ones a caller must send, every
// one with null where it takes null, and one at a time at each value it
// accepts.
function objectVariants(schema: JsonSchema): Record<string, unknown>[] {
  const base = validObject(schema)
  const properties = Object.entries(schema.properties ?? {})
  return [
    base,
    Object.fromEntries(
      properties.map(([name, property]) => [
        name,
        acceptsNull(property) ? null : validValue(property, name),
      ]),
    ),
    ...properties.flatMap(([name, property]) =>
      acceptedValues(property, name).map((value) => ({
        ...base,
        [name]: value,
      })),
    ),
  ]
}

type Row = {
  surface: ToolSurface
  tool: string
  path: string
  problem: string
  args: unknown
}

// The registered tools, and the retired names a bridge still forwards (they
// take their replacement's arguments).
const CALLABLE_TOOLS = [
  ...ALL_DEFINITIONS.map((definition) => ({
    name: definition.name,
    surfaces: definition.surfaces,
    schema: definition.inputSchema as JsonSchema,
  })),
  ...[...RETIRED_MCP_TOOL_REPLACEMENTS].map(([name, replacement]) => {
    const definition = ALL_DEFINITIONS.find((d) => d.name === replacement)
    if (!definition)
      throw new Error(`${name} retires into unknown ${replacement}`)
    return {
      name,
      surfaces: ["mcp"] as ToolSurface[],
      schema: definition.inputSchema as JsonSchema,
    }
  }),
]

const ROWS: Row[] = CALLABLE_TOOLS.flatMap(({ name, surfaces, schema }) =>
  surfaces.flatMap((surface) => [
    {
      surface,
      tool: name,
      path: "arguments",
      problem: "an array",
      args: [],
    },
    ...malformedObjects(schema, "").map(({ path, problem, value }) => ({
      surface,
      tool: name,
      path,
      problem,
      args: value,
    })),
  ]),
)

const ALL_GRANTED: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}

const makeWorkspace = () => ({
  createNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 3, label: "Notebook" }),
  ),
  duplicateNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 3, label: "n1 (copy)" }),
  ),
  archiveTab: vi.fn(() => Promise.resolve()),
  restoreTab: vi.fn(() => Promise.resolve()),
  activateTab: vi.fn(() => Promise.resolve()),
  renameTab: vi.fn(() => Promise.resolve()),
  deleteTab: vi.fn(() => Promise.resolve()),
  activateNotebook: vi.fn(() => Promise.resolve(true)),
})

let workspace: ReturnType<typeof makeWorkspace>
let fetchSpy: Mock<[], Promise<never>>

const STORED_TABS = [
  {
    id: NOTEBOOK_ID,
    label: "n1",
    value: "",
    position: 0,
    notebookViewState: {
      cells: [{ id: "x", position: 0, value: "SELECT 1" }],
      settings: { layoutMode: "list" as const },
    },
  },
  { id: SQL_TAB_ID, label: "Query 1", value: "SELECT 1", position: 1 },
]

// The notebook the rows target has been read, so the read-before-write gate
// lets a well-formed call through on both surfaces.
const freshNotebook = () => {
  const freshness = createNotebookFreshness()
  freshness.recordRead(NOTEBOOK_ID, getBufferActionSeq(NOTEBOOK_ID))
  return freshness
}

// The QuestDB client is the network boundary: every method a tool calls on it
// is recorded and throws, so no row reaches a server. The empty table list
// gives the console agent its schema tools.
let questRequests: Mock<unknown[], void>
const questClient = () =>
  new Proxy({} as Client, {
    get: (_client, method) =>
      typeof method === "string" && method !== "then"
        ? (...args: unknown[]) => {
            questRequests(method, ...args)
            throw new Error("network disabled in tests")
          }
        : undefined,
  })
const modelToolsClient = () => createModelToolsClient(questClient(), [])

const validateSql = () =>
  Promise.resolve({ query: "", columns: [], timestamp: -1 })

type Answer = { isError: boolean; text: string }

const DISPATCHERS: Record<
  ToolSurface,
  (tool: string, args: unknown) => Promise<Answer>
> = {
  // The console agent: the AI chat providers pass a tool context that tracks
  // the notebooks read this turn.
  ai: async (tool, args) => {
    const out = await dispatchTool(
      tool,
      args,
      modelToolsClient(),
      () => undefined,
      ALL_GRANTED,
      validateSql,
      undefined,
      { notebookFreshness: freshNotebook() },
    )
    return { isError: out.is_error === true, text: out.content }
  },
  mcp: async (tool, args) => {
    const ctx: DispatchContext = {
      modelToolsClient: modelToolsClient(),
      freshness: freshNotebook(),
      metaToolContext: {
        getActiveBufferId: () => null,
        getWorkspace: () => null,
        getDigest: () => null,
      },
      permissions: { get: () => ALL_GRANTED, consumeDirty: () => false },
      validateSql,
    }
    const out = await dispatchMCPTool(
      {
        v: "0.5.0",
        type: "tool_call",
        requestId: `r-${tool}`,
        name: tool,
        arguments: args as Record<string, unknown>,
        deadlineMs: 15_000,
      },
      ctx,
    )
    return { isError: out.isError === true, text: textOf(out.content[0]) }
  },
}

// The JSON an answer carries, or its raw text when it is not JSON.
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

// A notebook mutation without a numeric buffer_id is refused by the
// read-before-write gate first, on each surface in its own words.
const readGateRefusal = (surface: ToolSurface): Answer =>
  surface === "ai"
    ? { isError: true, text: invalidBufferIdResult().content }
    : { isError: true, text: INVALID_BUFFER_ID_MESSAGE }

const refusedByReadGate = ({ tool, path }: Row): boolean =>
  requiresFreshNotebookRead(tool) &&
  (path === "buffer_id" || path === "arguments")

// The read-before-write gate's JSON answers carry their recovery in the
// message instead of a hint.
const READ_GATE_CODES = ["invalid_buffer_id", "state_not_fetched", "stale"]

// An error the agent can act on: an error_code with its recovery hint, a
// read-before-write refusal, or a gate denial (the answers MCP analytics
// counts as denied).
const isActionableError = (text: string): boolean => {
  const answer = parsed(text)
  if (typeof answer === "object" && answer !== null && "error_code" in answer) {
    const { error_code, hint } = answer as {
      error_code: unknown
      hint?: unknown
    }
    return (
      typeof hint === "string" || READ_GATE_CODES.includes(String(error_code))
    )
  }
  return (
    classifyToolResult({ content: [{ type: "text", text }], isError: true })
      .outcome === "denied"
  )
}

beforeEach(async () => {
  __resetNotebookAIBridgeForTests()
  fetchSpy = vi.fn(() => Promise.reject(new Error("network disabled in tests")))
  questRequests = vi.fn<unknown[], void>()
  vi.stubGlobal("fetch", fetchSpy)
  workspace = makeWorkspace()
  registerWorkspace(workspace)
  await db.buffers.clear()
  await db.buffers.bulkPut(STORED_TABS)
})

afterEach(() => {
  unregisterWorkspace()
  __resetNotebookAIBridgeForTests()
  vi.unstubAllGlobals()
})

describe("agent and MCP tool arguments", () => {
  it("vary every schema keyword the tool catalog uses", () => {
    // Given every schema node of every tool's declared input
    const keywords = new Set<string>()
    const collect = (schema: JsonSchema) => {
      Object.keys(schema).forEach((keyword) => keywords.add(keyword))
      Object.values(schema.properties ?? {}).forEach(collect)
      if (schema.items) collect(schema.items)
      schema.anyOf?.forEach(collect)
    }
    ALL_DEFINITIONS.forEach((definition) =>
      collect(definition.inputSchema as JsonSchema),
    )

    // When they are checked against the keywords the rows vary
    const unvaried = [...keywords].filter(
      (keyword) =>
        !VARIED_KEYWORDS.includes(keyword) &&
        !IGNORED_KEYWORDS.includes(keyword),
    )

    // Then none is left out: a new keyword needs rows here and enforcement
    // in the dispatcher
    expect(unvaried).toEqual([])
  })

  it("cover every parameter of every tool on every surface it is offered on", () => {
    // Given the parameters each tool declares, per surface
    const expected = CALLABLE_TOOLS.flatMap(({ name, surfaces, schema }) =>
      surfaces.flatMap((surface) =>
        ["arguments", ...Object.keys(schema.properties ?? {})].map(
          (path) => `${surface} ${name} ${path}`,
        ),
      ),
    )

    // When the rows are listed by surface, tool and top-level argument
    const covered = new Set(
      ROWS.map(
        ({ surface, tool, path }) =>
          `${surface} ${tool} ${path.split(/[.[]/)[0]}`,
      ),
    )

    // Then each has at least one malformed-argument row
    expect(expected.filter((entry) => !covered.has(entry))).toEqual([])
  })

  // The check runs before every handler on both surfaces, so a call its
  // schema accepts must pass it: optional and nullable arguments left out or
  // null, each enum value and anyOf branch, the bounds, nested objects.
  it.each(
    CALLABLE_TOOLS.map(({ name, schema }): [string, JsonSchema] => [
      name,
      schema,
    ]),
  )("%s takes every argument value its schema accepts", (tool, schema) => {
    // Given each value the tool's schema accepts for each argument
    const variants = objectVariants(schema)

    // When the arguments are checked before dispatch
    const refused = variants.flatMap((args) => {
      const error = toolArgumentsError(tool, args)
      return error ? [`${JSON.stringify(args)} -> ${error.message}`] : []
    })

    // Then none is refused
    expect(refused).toEqual([])
  })

  it.each(
    ROWS.map((row): [string, Row] => [
      `${row.surface} ${row.tool} refuses ${row.path} as ${row.problem}`,
      row,
    ]),
  )("%s without touching the workspace", async (_title, row) => {
    // Given a workspace with notebook n1 and a SQL tab
    const before = await db.buffers.toArray()

    // When the tool is called with the one malformed argument
    const answer = await DISPATCHERS[row.surface](row.tool, row.args)

    // Then the agent gets a structured refusal with a recovery hint
    if (refusedByReadGate(row)) {
      expect(answer).toEqual(readGateRefusal(row.surface))
    } else {
      expect(answer.isError).toBe(true)
      expect(parsed(answer.text)).toMatchObject({
        error_code: "validation",
        hint: notebookErrorHint("validation"),
      })
      // The message opens with the argument it refuses
      expect(answer.text).toContain(`"message":"VALIDATION_ERROR: ${row.path} `)
    }
    // And nothing reached the workspace, the stored tabs, QuestDB or the
    // documentation site
    Object.values(workspace).forEach((operation) =>
      expect(operation).not.toHaveBeenCalled(),
    )
    expect(await db.buffers.toArray()).toEqual(before)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(questRequests).not.toHaveBeenCalled()
  })

  // Values the schema lets through that the tool itself refuses: an empty
  // text, an interval outside 50ms-60m, an empty cell list.
  const HANDLER_REFUSALS: Array<{ tool: string; path: string; args: unknown }> =
    [
      { tool: "suggest_query", path: "query", args: { query: "" } },
      { tool: "validate_query", path: "query", args: { query: "" } },
      {
        tool: "get_table_schema",
        path: "table_name",
        args: { table_name: "" },
      },
      {
        tool: "get_table_details",
        path: "table_name",
        args: { table_name: "" },
      },
      { tool: "run_query", path: "sql", args: { sql: "  ", limit: null } },
      {
        tool: "set_cell_autorefresh",
        path: "value",
        args: { buffer_id: NOTEBOOK_ID, cell_id: "x", value: "10ms" },
      },
      {
        tool: "set_notebook_autorefresh",
        path: "value",
        args: { buffer_id: NOTEBOOK_ID, value: "90m" },
      },
      {
        tool: "apply_notebook_state",
        path: "auto_refresh_default",
        args: {
          buffer_id: NOTEBOOK_ID,
          auto_refresh_default: "90m",
          cells: [{ value: "SELECT 1" }],
        },
      },
      {
        tool: "apply_notebook_state",
        path: "cells[0].auto_refresh",
        args: {
          buffer_id: NOTEBOOK_ID,
          cells: [{ value: "SELECT 1", auto_refresh: "10ms" }],
        },
      },
      {
        tool: "apply_notebook_state",
        path: "cells",
        args: { buffer_id: NOTEBOOK_ID, cells: [] },
      },
    ]

  it.each(
    HANDLER_REFUSALS.flatMap(({ tool, path, args }) =>
      (ALL_DEFINITIONS.find((d) => d.name === tool)?.surfaces ?? []).map(
        (surface): [string, ToolSurface, string, string, unknown] => [
          `${surface} ${tool} refuses ${path} ${JSON.stringify(args)}`,
          surface,
          tool,
          path,
          args,
        ],
      ),
    ),
  )("%s with a recovery hint", async (_title, surface, tool, path, args) => {
    // Given a workspace with notebook n1 and a SQL tab
    const before = await db.buffers.toArray()

    // When the tool is called with a value only it can judge
    const answer = await DISPATCHERS[surface](tool, args)

    // Then the agent gets the same structured refusal as for a malformed
    // argument, and nothing changed
    expect(answer.isError).toBe(true)
    expect(parsed(answer.text)).toMatchObject({
      error_code: "validation",
      hint: notebookErrorHint("validation"),
    })
    expect(answer.text).toContain(`"message":"VALIDATION_ERROR: ${path} `)
    expect(await db.buffers.toArray()).toEqual(before)
    expect(questRequests).not.toHaveBeenCalled()
  })

  // A buffer_id stays well-formed when the user closes the notebook after the
  // agent read it: every handler answers that the tab is closed, wherever it
  // reads the notebook.
  it.each(
    CALLABLE_TOOLS.filter(({ name }) => declaresBufferId(name)).flatMap(
      ({ name, surfaces, schema }) =>
        surfaces.map((surface): [string, ToolSurface, string, JsonSchema] => [
          `${surface} ${name}`,
          surface,
          name,
          schema,
        ]),
    ),
  )(
    "%s answers every well-formed call on a closed notebook with an error code and hint",
    async (_title, surface, tool, schema) => {
      // Given notebook n1 closed after the agent read it
      await db.buffers.update(NOTEBOOK_ID, { archived: true })

      // When the tool is called with each argument value its schema accepts
      const unactionable: string[] = []
      for (const args of objectVariants(schema)) {
        const answer = await DISPATCHERS[surface](tool, args)
        if (answer.isError && !isActionableError(answer.text)) {
          unactionable.push(`${JSON.stringify(args)} -> ${answer.text}`)
        }
      }

      // Then no answer is a bare error text without an error code
      expect(unactionable).toEqual([])
    },
  )
})

describe("agent and MCP tools that change the workspace", () => {
  // The catalog flag a tool needs when its call reaches each workspace
  // operation: adding a notebook changes a notebook; switching, closing,
  // reopening, renaming or deleting a tab changes the user's workspace. Either
  // flag makes an AI chat turn unsafe to replay after the call. A new
  // operation fails to compile here until it is classified.
  const FLAG_OF_OPERATION: Record<
    keyof NotebookWorkspaceController,
    "mutatesNotebook" | "mutatesWorkspace"
  > = {
    createNotebook: "mutatesNotebook",
    duplicateNotebook: "mutatesNotebook",
    archiveTab: "mutatesWorkspace",
    restoreTab: "mutatesWorkspace",
    activateTab: "mutatesWorkspace",
    renameTab: "mutatesWorkspace",
    deleteTab: "mutatesWorkspace",
    activateNotebook: "mutatesWorkspace",
  }
  const FLAGS = { mutatesNotebook, mutatesWorkspace }

  it("carry the flag of every workspace operation they reach, on every surface", async () => {
    // Given a workspace with notebook n1 and a SQL tab
    const reached = new Set<string>()
    const unflagged: string[] = []

    // When every tool is called with well-formed arguments on each surface it
    // is offered on, from a fresh workspace each time
    for (const { name, surfaces, schema } of CALLABLE_TOOLS) {
      for (const surface of surfaces) {
        Object.values(workspace).forEach((operation) => operation.mockClear())
        await db.buffers.clear()
        await db.buffers.bulkPut(STORED_TABS)
        await DISPATCHERS[surface](name, validObject(schema))
        for (const [operation, calls] of Object.entries(workspace)) {
          if (calls.mock.calls.length === 0) continue
          reached.add(operation)
          const flag =
            FLAG_OF_OPERATION[operation as keyof NotebookWorkspaceController]
          if (!FLAGS[flag](name)) {
            unflagged.push(`${surface} ${name} reaches ${operation}: ${flag}`)
          }
        }
      }
    }

    // Then each tool that reaches an operation carries its flag, and every
    // operation is reached by some tool
    expect(unflagged).toEqual([])
    expect([...reached].sort()).toEqual(Object.keys(FLAG_OF_OPERATION).sort())
  })
})
