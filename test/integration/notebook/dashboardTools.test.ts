import "../../../src/test/stubBrowserGlobals"
import Dexie from "dexie"
import type { NotebookVariable } from "../../../src/store/notebook"
import {
  GLOBAL_OPTIONS_OWNER,
  notebookOptionsOwner,
  saveStoredOptions,
} from "../../../src/store/notebookOptions"
import type { VariableValuesEntry } from "../../../src/scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import { expressions } from "../../../src/test/variables"
import { TIME_VARIABLE_NAMES } from "../../../src/scenes/Editor/Notebook/variables/timeRange"
import { READ_DETAILS_WITHHELD } from "../../../src/utils/tools/agentReadPolicy"
import type { Permissions } from "../../../src/utils/tools/permissions"
import { beforeEach, describe, it, expect, vi } from "vitest"
import {
  dispatchMCPTool,
  type DispatchContext,
} from "../../../src/utils/mcp/dispatchMCPTool"
import { EXPECTED_MCP_VERSION } from "../../../src/utils/mcp/protocolVersion"
import { textOf } from "../../../src/utils/mcp/types"
import { createNotebookFreshness } from "../../../src/utils/notebooks/notebookFreshness"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import type {
  ModelToolsClient,
  StatusCallback,
} from "../../../src/utils/ai/aiAssistant"
import { __resetNotebookAIBridgeForTests } from "../../../src/utils/notebooks/notebookAIBridge"
import {
  __resetNotebookControllerForTests,
  registerController,
  type NotebookController,
  type RunCellSummary,
} from "../../../src/utils/notebooks/notebookController"
import type { ViewParts } from "../../../src/utils/notebooks/notebookDexieView"
import type {
  NotebookCell,
  NotebookSettings,
} from "../../../src/store/notebook"
import { db } from "../../../src/store/db"
import { saveCellSnapshot } from "../../../src/store/notebookResults"
import {
  clearRenderReport,
  setRenderReport,
  visualReportSource,
} from "../../../src/scenes/Editor/Notebook/renderReports"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import {
  checkStatementsForAutoRun,
  checkStatementsForExecution,
  classifyStatements,
  clearStatementClassCache,
  type RunCellGate,
} from "../../../src/utils/tools/permissions"
import type {
  Table,
  ValidateQueryResult,
} from "../../../src/utils/questdb/types"
import { ALL_DEFINITIONS } from "../../../src/utils/tools/tools"
import { getBufferActionSeq } from "../../../src/utils/notebooks/notebookAIBridge"

const cell = (
  id: string,
  value = "SELECT 1",
  overrides: Partial<NotebookCell> = {},
): NotebookCell => ({ id, position: 0, value, ...overrides })

// Mounts a live controller for `bufferId` so dispatch routes mutations/reads to
// this in-memory state — the agent-facing behaviour under test — while letting a
// test control runCell's summary directly. Returns the live parts so a test can
// assert the committed effect and whether a gate blocked the write.
const mountLive = (
  bufferId: number,
  cells: NotebookCell[] = [],
  opts: {
    settings?: NotebookSettings
    maximizedCellId?: string | null
    runCell?: (
      cellId: string,
      signal?: AbortSignal,
      sql?: string,
    ) => Promise<RunCellSummary>
    // When set, the harness runner honors the gate contract the real runner
    // implements: classify the checked SQL, deny/skip on the barrier.
    validate?: (sql: string) => Promise<ValidateQueryResult>
    // Fires on each readView — lets a test simulate a user edit racing a read.
    onRead?: () => void
    // Fires when duplicate_cell flushes live chart snapshots.
    onFlush?: () => void
    // What the notebook reports once its query lists have loaded.
    variableValues?: VariableValuesEntry[]
  } = {},
) => {
  const state: { parts: ViewParts } = {
    parts: {
      cells,
      settings: opts.settings ?? {},
      maximizedCellId: opts.maximizedCellId ?? null,
      focusedCellId: null,
      notebookMode: "edit",
      fullscreen: false,
    },
  }
  const inner =
    opts.runCell ??
    (() =>
      Promise.resolve({ success: true, queryCount: 1, results: ["success"] }))
  const runCell = async (
    cellId: string,
    signal?: AbortSignal,
    sql?: string,
    gate?: RunCellGate,
    onCommitted?: () => void,
  ): Promise<RunCellSummary> => {
    if (gate !== undefined && sql !== undefined && opts.validate) {
      const stmts = await classifyStatements(sql, opts.validate)
      if (gate.kind === "explicit") {
        const decision = checkStatementsForExecution(stmts, gate.permissions)
        if (!decision.granted) {
          return {
            success: false,
            queryCount: 0,
            results: [],
            denied: decision.reason,
          }
        }
      } else {
        const decision = checkStatementsForAutoRun(stmts)
        if (decision.action === "skip") {
          return {
            success: false,
            queryCount: 0,
            results: [],
            skipped: decision.reason,
          }
        }
      }
    }
    const summary = await inner(cellId, signal, sql)
    if (summary.queryCount > 0) onCommitted?.()
    return summary
  }
  const controller: NotebookController = {
    bufferId,
    kind: "live",
    mutate: (transition) => {
      try {
        const out = transition(state.parts)
        state.parts = out.parts
        return Promise.resolve(out.result)
      } catch (error) {
        return Promise.reject(error)
      }
    },
    mutateWithResultStatus: (transition) =>
      controller.mutate((parts) => transition(parts, () => "unrequested")),
    readView: () => {
      opts.onRead?.()
      return Promise.resolve({
        cells: state.parts.cells,
        settings: state.parts.settings,
        maximizedCellId: state.parts.maximizedCellId ?? undefined,
      })
    },
    runCell: vi.fn(runCell),
    waitForVariableOptions: () => Promise.resolve(opts.variableValues ?? []),
    flushChartSnapshots: () => {
      opts.onFlush?.()
      return Promise.resolve()
    },
  }
  registerController(controller)
  return { state, runCell: controller.runCell }
}

const cellById = (state: { parts: ViewParts }, id: string) =>
  state.parts.cells.find((c) => c.id === id)

const makeClient = (
  overrides: Partial<ModelToolsClient> = {},
): ModelToolsClient => ({
  validateQuery: () => Promise.resolve({ valid: true }),
  validateSqlRaw: () =>
    Promise.resolve({ query: "", columns: [], timestamp: 0 }),
  runQueryRaw: () =>
    Promise.resolve({
      type: "dql" as const,
      columns: [],
      dataset: [],
      count: 0,
    }),
  createNotebook: vi.fn(() =>
    Promise.resolve({ bufferId: 1, label: "Notebook 1", activated: true }),
  ),
  duplicateNotebook: vi.fn(() =>
    Promise.resolve({
      bufferId: 2,
      label: "Notebook 1 (copy)",
      activated: true,
    }),
  ),
  archiveTab: vi.fn(async () => {}),
  restoreTab: vi.fn(async () => {}),
  activateTab: vi.fn(async () => {}),
  activateNotebook: vi.fn(() => Promise.resolve(true)),
  renameTab: vi.fn(async () => {}),
  deleteTab: vi.fn(async () => {}),
  ...overrides,
})

const noopStatus: StatusCallback = () => undefined

// Every agent surface supplies permissions and a validator; tests that do not
// exercise gating use the widest grant and a validator that classifies as DQL.
const ALL_GRANTED: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}
const SCHEMA_ONLY: Permissions = {
  grantSchemaAccess: true,
  read: false,
  write: false,
}
const dqlValidator = () =>
  Promise.resolve({ query: "", columns: [], timestamp: 0 })

// A default live controller for buffer 1 with an empty notebook, so reads
// (readBasics / cellValueOf) in gate-rejection and no-op tests have a bound
// notebook to consult. Tests needing specific cells or a runCell re-mount.
beforeEach(async () => {
  __resetNotebookControllerForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  clearStatementClassCache()
  await db.buffers.clear()
  await db.notebook_results.clear()
  // A backing Dexie row so buildSnapshot (get_notebook_state) can read meta.
  await db.buffers.put({
    id: 1,
    label: "nb-1",
    value: "",
    position: 0,
    notebookViewState: { cells: [] },
  })
  mountLive(1)
})

const call = (
  tool: string,
  input: Record<string, unknown>,
  permissions = ALL_GRANTED,
) =>
  dispatchTool(tool, input, makeClient(), noopStatus, permissions, dqlValidator)

const mcpClient = (permissions: Permissions) => {
  const ctx: DispatchContext = {
    modelToolsClient: makeClient(),
    freshness: createNotebookFreshness(),
    metaToolContext: {
      getActiveBufferId: () => 1,
      getWorkspace: () => null,
      getDigest: () => null,
    },
    permissions: { get: () => permissions, consumeDirty: () => false },
    validateSql: dqlValidator,
  }
  return async (name: string, args: Record<string, unknown>) => {
    const result = await dispatchMCPTool(
      {
        v: EXPECTED_MCP_VERSION,
        type: "tool_call",
        requestId: name,
        name,
        arguments: args,
        deadlineMs: 15_000,
      },
      ctx,
    )
    return {
      content: textOf(result.content[0]) ?? "",
      is_error: result.isError,
    }
  }
}

const parsed = (result: { content: string }) =>
  JSON.parse(result.content) as Record<string, unknown>

const NOTEBOOK = { buffer_id: 1 }
const CELL = { ...NOTEBOOK, cell_id: "c" }
const READING_SQL = "SELECT reading FROM measurements"
const validationArgs = { query: READING_SQL }

// Each public tool gets a valid call so a schema rejection cannot stand in
// for testing the handler. The registered catalog drives the cases below.
const readOffInputs: Record<string, Record<string, unknown>> = {
  get_global_variables: {},
  apply_global_variables: {
    // As a read without Read returns them: the hidden values are kept.
    variables: [
      { name: "region", value: null },
      { name: "venue", selected: null },
    ],
    expected_revision: 1,
    time_range: null,
  },
  set_cell_time_range: { ...CELL, time_shift: "-1d" },
  get_tables: {},
  get_table_schema: { table_name: "measurements" },
  get_table_details: { table_name: "measurements" },
  suggest_query: validationArgs,
  validate_query: validationArgs,
  get_questdb_toc: {},
  get_questdb_documentation: { category: "functions", items: ["abs"] },
  create_notebook: { label: "New notebook" },
  activate_notebook: NOTEBOOK,
  duplicate_notebook: NOTEBOOK,
  archive_tab: NOTEBOOK,
  delete_tab: NOTEBOOK,
  restore_tab: NOTEBOOK,
  activate_tab: NOTEBOOK,
  rename_tab: { ...NOTEBOOK, label: "Renamed notebook" },
  list_cells: NOTEBOOK,
  get_cell: { ...CELL, get_full_content: true },
  get_notebook_state: NOTEBOOK,
  add_cell: { ...NOTEBOOK, sql: READING_SQL, run: true },
  update_cell: { ...CELL, value: "SELECT reading * 2 FROM measurements" },
  delete_cell: CELL,
  move_cell_up: { ...CELL, cell_id: "next" },
  move_cell_down: CELL,
  duplicate_cell: CELL,
  run_cell: CELL,
  set_layout_mode: { ...NOTEBOOK, mode: "grid" },
  set_cell_layout: { ...CELL, x: 0, y: 0, w: 6 },
  set_cell_dimensions: { ...CELL, editor_height: 150, result_height: 300 },
  set_cell_mode: { ...CELL, mode: "draw" },
  set_cell_chart_config: { ...CELL, horizontal: true },
  set_cell_highlight_config: {
    ...CELL,
    highlight_config: { identity_columns: ["reading"], rules: [] },
  },
  get_cell_image: CELL,
  set_cell_visual: {
    ...CELL,
    visual: { type: "stat", columns: { value: "reading" } },
  },
  set_cell_custom_chart: {
    ...CELL,
    option_json: JSON.stringify({
      dataset: { id: "q0" },
      xAxis: {},
      yAxis: {},
      series: [
        {
          type: "line",
          datasetId: "q0",
          encode: { x: "reading", y: "reading" },
        },
      ],
    }),
  },
  set_cell_formats: { ...CELL, formats: [] },
  set_cell_interactions: {
    ...CELL,
    click: { variable: "reading", column: "reading" },
  },
  set_notebook_chart_sync: { ...NOTEBOOK, crosshair: "tooltip", zoom: true },
  set_cell_autorefresh: { ...CELL, value: "5s" },
  set_notebook_autorefresh: {
    ...NOTEBOOK,
    value: "5s",
    reset_cell_overrides: false,
  },
  set_cell_name: { ...CELL, name: "Measurements" },
  apply_notebook_state: {
    ...NOTEBOOK,
    cells: [{ id: "c", value: READING_SQL, mode: "run" }],
  },
  set_cell_maximized: CELL,
  set_notebook_mode: { ...NOTEBOOK, mode: "preview" },
  run_query: { sql: READING_SQL, limit: 10 },
  get_workspace_state: { include_user_events: true },
  get_recent_user_actions: {},
}

const resultFixtures = [
  { state: "full", values: [9123451], marker: "example diagnostic A" },
  { state: "full", values: [9234562, 9234563], marker: "example diagnostic B" },
  { state: "empty", values: [], marker: "example empty" },
  { state: "error", values: [], marker: "example run error" },
] as const

// A value picked from the results, and a query list that loaded them.
const pickedVariables = (
  expression: string,
  list: string,
  { values }: (typeof resultFixtures)[number],
): NotebookVariable[] => [
  { name: expression, kind: "expression", value: String(values[0] ?? 0) },
  {
    name: list,
    kind: "list",
    source: { type: "query", query: READING_SQL },
    sort: "none",
    multi: true,
    includeAll: true,
    all: { mode: "list" },
    selected: optionsOf(values.length > 0 ? values : [0]),
  },
]

const optionsOf = (values: readonly number[]) =>
  values.map((value) => ({ value: String(value), label: `reading ${value}` }))

const mountReadOffFixture = async (
  fixture: (typeof resultFixtures)[number],
) => {
  const { state, marker, values } = fixture
  await db.notebook_globals.put({
    id: "globals",
    variables: pickedVariables("region", "venue", fixture),
    revision: 1,
  })
  await db.notebook_options.clear()
  for (const [owner, name] of [
    [GLOBAL_OPTIONS_OWNER, "venue"],
    [notebookOptionsOwner(1), "pair"],
  ])
    await saveStoredOptions({
      owner,
      name,
      options: optionsOf(values),
      fetchedAt: values.length,
    })
  const dataset = values.map((value) => [value])
  const results = [
    state === "error"
      ? { type: "error" as const, query: READING_SQL, error: marker }
      : {
          type: "dql" as const,
          query: READING_SQL,
          columns: [{ name: "reading", type: "INT" }],
          dataset,
          count: dataset.length,
        },
  ]
  const status: "error" | "success" = state === "error" ? "error" : "success"
  const runCell = mountLive(
    1,
    [
      cell("c", READING_SQL, {
        result: { results, timestamp: 1, activeResultIndex: 0 },
        lastRunStatus: status,
        ...(state === "error" && { lastRunError: marker }),
      }),
      cell("next", "SELECT 2", { position: 1 }),
    ],
    {
      runCell: () =>
        Promise.resolve({
          success: state !== "error",
          queryCount: 1,
          results: [marker, ...values.map(String)],
        }),
      settings: { variables: pickedVariables("desk", "pair", fixture) },
      variableValues:
        state === "error"
          ? [{ name: "pair", error: marker }]
          : [{ name: "pair", count: values.length, fetched_at: 1 }],
    },
  ).runCell
  await db.notebook_results.clear()
  await saveCellSnapshot({
    bufferId: 1,
    cellId: "c",
    results,
    runToken: 1,
    savedAt: 1,
  })
  const client = makeClient({
    getTables: () => Promise.resolve([{ name: "measurements", type: "table" }]),
    getTableSchema: () =>
      Promise.resolve("CREATE TABLE measurements (reading INT)"),
    getTableDetails: () =>
      Promise.resolve({
        table_name: "measurements",
        table_row_count: BigInt(dataset.length),
        table_max_timestamp: marker,
      } as Table),
    validateQuery: () =>
      Promise.resolve({ valid: false, error: marker, position: values.length }),
  })
  return { client, runCell, status }
}

describe("Read-off responses across the tool catalog", () => {
  const tools = ALL_DEFINITIONS

  it("has a Read-off case for every public or compatibility tool", () => {
    expect(Object.keys(readOffInputs).sort()).toEqual(
      tools.map(({ name }) => name).sort(),
    )
  })

  it.each(tools)(
    "$name responds consistently across different query results",
    async ({ name, surfaces, category }) => {
      const args = readOffInputs[name]
      const runWithoutRead = async (
        surface: string,
        permissions: Permissions,
        fixture: (typeof resultFixtures)[number],
      ) => {
        const { client, runCell, status } = await mountReadOffFixture(fixture)
        if (surface === "ai") {
          const { content, is_error } = await dispatchTool(
            name,
            args,
            client,
            noopStatus,
            permissions,
            dqlValidator,
          )
          return {
            content,
            error: is_error === true,
            ran: vi.mocked(runCell).mock.calls.length > 0,
          }
        }

        const freshness = createNotebookFreshness()
        freshness.recordRead(1, getBufferActionSeq(1))
        const { content, isError } = await dispatchMCPTool(
          {
            v: EXPECTED_MCP_VERSION,
            type: "tool_call",
            requestId: name,
            name,
            arguments: args,
            deadlineMs: 15000,
          },
          {
            modelToolsClient: client,
            freshness,
            metaToolContext: {
              getActiveBufferId: () => 1,
              getWorkspace: () => null,
              getDigest: () => ({
                added: new Set(),
                deleted: new Set(),
                edited: new Set(),
                ran: new Map([["c", status]]),
                tabChanges: [],
              }),
            },
            permissions: { get: () => permissions, consumeDirty: () => false },
            validateSql: dqlValidator,
          },
        )
        expect(content.every(({ type }) => type === "text")).toBe(true)
        return {
          content: content.map(textOf).join("\n"),
          error: isError === true,
          ran: vi.mocked(runCell).mock.calls.length > 0,
        }
      }

      // Given public inputs and differing result values, counts and SQL outcomes.
      const id = vi
        .spyOn(crypto, "randomUUID")
        .mockReturnValue("00000000-0000-4000-8000-000000000001")
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url
          if (url.endsWith("/toc-list.json")) {
            return Promise.resolve(
              Response.json({ functions: ["abs"], operators: [], sql: [] }),
            )
          }
          if (url.endsWith("/functions-docs.json")) {
            return Promise.resolve(
              Response.json([
                {
                  path: "abs",
                  title: "abs",
                  headers: [],
                  url: "https://docs.invalid/abs.md",
                },
              ]),
            )
          }
          return Promise.resolve(new Response("# abs"))
        })
      try {
        for (const surface of surfaces) {
          // When the tool is called with either grant that lacks Read.
          for (const permissions of [
            SCHEMA_ONLY,
            { ...SCHEMA_ONLY, grantSchemaAccess: false },
          ]) {
            const deny =
              name === "run_query" ||
              name === "get_cell_image" ||
              (category === "schema" && !permissions.grantSchemaAccess)
            let expected: Awaited<ReturnType<typeof runWithoutRead>> | undefined
            for (const fixture of resultFixtures) {
              const reply = await runWithoutRead(surface, permissions, fixture)
              const context = `${name} (${surface}, schema=${permissions.grantSchemaAccess}, ${fixture.state}): ${reply.content}`

              // Then a genuine restriction denies the call. Otherwise it runs
              // the ordinary handler without exposing result-derived differences.
              expect(reply.error, context).toBe(deny)
              expect(reply.content.includes("PERMISSION_DENIED"), context).toBe(
                deny,
              )
              expect(reply.content, context).not.toContain(fixture.marker)
              for (const value of fixture.values)
                expect(reply.content, context).not.toContain(String(value))
              if (name === "run_cell" || name === "add_cell")
                expect(reply.ran, context).toBe(true)
              if (expected) expect(reply, context).toEqual(expected)
              else expected = reply
            }
          }
        }
      } finally {
        id.mockRestore()
        fetch.mockRestore()
      }
    },
  )
})

it.each(["get_questdb_toc", "get_questdb_documentation"])(
  "reports a public documentation request failure without asking for Read (%s)",
  async (name) => {
    // Given an unavailable documentation server.
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 503 }))
    try {
      // When a Schema-only agent requests public documentation.
      const reply = await call(name, readOffInputs[name], SCHEMA_ONLY)

      // Then the failure names the unavailable dependency and how to retry.
      expect(reply).toEqual({
        content:
          "QuestDB documentation request failed. Check the connection and retry.",
        is_error: true,
      })
    } finally {
      fetch.mockRestore()
    }
  },
)

it.each(["get_table_schema", "create_notebook"])(
  "keeps a tool failure intelligible when Read hides its details (%s)",
  async (name) => {
    // Given an operation that fails with a private diagnostic.
    const fail = () => Promise.reject(new Error("Example backend diagnostic"))
    const client = makeClient({ getTableSchema: fail, createNotebook: fail })

    // When it fails through either the dispatcher or the notebook handler.
    const reply = await dispatchTool(
      name,
      readOffInputs[name],
      client,
      noopStatus,
      SCHEMA_ONLY,
      dqlValidator,
    )
    // Then the outcome still says the tool failed.
    expect(reply).toEqual({
      content: `Tool execution failed. ${READ_DETAILS_WITHHELD}`,
      is_error: true,
    })
  },
)

describe("dispatchTool — dashboard tools", () => {
  it.each([1, 55])(
    "reports the root custom option error on both write paths after %i style notices",
    async (notices) => {
      // Given a chart with style warnings and an unsupported timeline view
      const initial = cell("c", "SELECT 1", { mode: "draw" })
      const { state } = mountLive(1, [initial])
      const json = JSON.stringify({
        timeline: {},
        series: [{ type: "bar", data: [1] }],
        graphic: Array.from({ length: notices }, () => ({
          type: "text",
          style: { fontFamily: "Arial", text: "Caption" },
        })),
      })

      // When the agent configures a cell directly or through the bulk apply
      const direct = await call("set_cell_custom_chart", {
        buffer_id: 1,
        cell_id: "c",
        option_json: json,
      })
      const bulk = await call("apply_notebook_state", {
        buffer_id: 1,
        cells: [
          {
            id: "c",
            value: "SELECT 1",
            mode: "draw",
            chart_config: { custom_option_json: json },
          },
        ],
      })

      // Then both tools reject the same unsupported option before changing it
      for (const reply of [direct, bulk]) {
        expect(reply.is_error).toBe(true)
        const { error_code, message } = parsed(reply)
        expect(error_code).toBe("validation")
        expect(message).toContain(
          "Timeline and media options are not supported",
        )
      }
      expect(state.parts.cells).toEqual([initial])
    },
  )

  it("round-trips notebook color scales through reads, patches and a full apply", async () => {
    // Given chart settings saved by the board, including dormant ramps on a point map
    const scatter = [
      { column: "humidity", color: "purple" },
      { column: "__proto__", color: "amber" },
    ] as const
    const { state } = mountLive(1, [
      cell("heatmap", "SELECT 1", {
        mode: "draw",
        chartConfig: {
          xColumn: "ts",
          queries: [{ type: "heatmap", yColumns: [], colorScale: "purple" }],
          scatterColorScales: [...scatter],
        },
      }),
      cell("map", "SELECT 2", {
        mode: "draw",
        chartConfig: {
          xColumn: null,
          queries: [null],
          visual: { type: "map", mapMode: "points", colorScale: "teal" },
        },
      }),
    ])
    const target = (id: string) => ({ buffer_id: 1, cell_id: id })
    const chartOf = async (id: string) =>
      parsed(await call("get_cell", target(id))).chart_config
    const preset = await chartOf("heatmap")
    const map = await chartOf("map")
    expect(preset).toMatchObject({
      queries: [{ type: "heatmap", color_scale: "purple" }],
      scatter_color_scales: scatter,
    })
    expect(map).toMatchObject({
      visual: { type: "map", map_mode: "points", color_scale: "teal" },
    })

    // When unrelated patches omit the Scatter scales or send null, they survive
    for (const patch of [
      { x_column: "bucket" },
      { scatter_color_scales: null },
    ]) {
      const result = await call("set_cell_chart_config", {
        ...target("heatmap"),
        ...patch,
      })
      expect(result.is_error, result.content).not.toBe(true)
      expect(await chartOf("heatmap")).toMatchObject({
        scatter_color_scales: scatter,
      })
    }
    const reject = await call("set_cell_chart_config", {
      ...target("heatmap"),
      scatter_color_scales: [
        { column: "humidity", color: "blue" },
        { column: "humidity", color: "red" },
      ],
    })
    expect(reject.is_error).toBe(true)
    expect(await chartOf("heatmap")).toMatchObject({
      scatter_color_scales: scatter,
    })
    const clear = await call("set_cell_chart_config", {
      ...target("heatmap"),
      scatter_color_scales: [],
      queries: [{ type: "heatmap", y_columns: [], color_scale: null }],
    })
    expect(clear.is_error, clear.content).not.toBe(true)
    expect(
      cellById(state, "heatmap")?.chartConfig?.scatterColorScales,
    ).toBeUndefined()
    expect(
      cellById(state, "heatmap")?.chartConfig?.queries[0]?.colorScale,
    ).toBeUndefined()
    const editMap = await call("set_cell_visual", {
      ...target("map"),
      visual: { type: "map", map_mode: "countries", color_scale: "olive" },
    })
    expect(editMap.is_error, editMap.content).not.toBe(true)
    expect(cellById(state, "map")?.chartConfig?.visual).toMatchObject({
      mapMode: "countries",
      colorScale: "olive",
    })

    // Then applying the earlier snapshots restores every saved choice and binding
    const restored = await call("apply_notebook_state", {
      buffer_id: 1,
      cells: [
        {
          id: "heatmap",
          mode: "draw",
          preserve_value: true,
          chart_config: preset,
        },
        { id: "map", mode: "draw", preserve_value: true, chart_config: map },
      ],
    })
    expect(restored.is_error, restored.content).not.toBe(true)
    expect(await chartOf("heatmap")).toEqual(preset)
    expect(await chartOf("map")).toEqual(map)
  })

  it.each(["AI", "MCP"] as const)(
    "round-trips named series, point, category and base colors through %s notebook tools",
    async (route) => {
      // Given two notebook charts with saved UI colors
      const { state } = mountLive(1, [
        cell("series", "SELECT 1; SELECT 2", {
          mode: "draw",
          chartConfig: {
            xColumn: "ts",
            queries: [
              {
                type: "band",
                yColumns: ["price"],
                seriesColors: [{ column: "price", color: "purple" }],
                roleColors: { band: "amber" },
                categoryColors: [
                  {
                    column: "station",
                    metric: "price",
                    value: "North",
                    color: "olive",
                  },
                ],
              },
              {
                type: "line",
                yColumns: ["price"],
                seriesColors: [{ column: "price", color: "teal" }],
              },
            ],
          },
        }),
        cell("map", "SELECT 1", {
          mode: "draw",
          chartConfig: {
            xColumn: null,
            queries: [null],
            visual: { type: "map", mapMode: "countries", pointColor: "pink" },
          },
        }),
        cell("profile", "SELECT 1; SELECT 2", {
          mode: "draw",
          chartConfig: {
            xColumn: null,
            queries: [null, null],
            visual: {
              type: "volumeProfile",
              source: 0,
              columns: { price: "price", value: "volume", group: "desk" },
              categoryColors: [
                { source: 0, column: "desk", value: null, color: "purple" },
                { source: 0, column: "desk", value: "", color: "orange" },
              ],
              barColors: [{ source: 1, color: "olive" }],
            },
          },
        }),
        cell("reading", "SELECT 81 AS value", {
          mode: "draw",
          chartConfig: {
            xColumn: null,
            queries: [null],
            visual: { type: "gauge", baseColor: "purple" },
          },
          formats: { value: { thresholds: [{ value: 80, tone: "warning" }] } },
        }),
      ])
      const dispatch = route === "AI" ? call : mcpClient(ALL_GRANTED)
      const target = (cell_id: string) => ({ buffer_id: 1, cell_id })
      const chartOf = async (id: string) =>
        parsed(await dispatch("get_cell", target(id))).chart_config as {
          queries: Record<string, unknown>[]
          visual?: Record<string, unknown>
        }
      if (route === "MCP") {
        const read = await dispatch("get_notebook_state", { buffer_id: 1 })
        expect(read.is_error, read.content).not.toBe(true)
      }
      const priorSeries = await chartOf("series")
      expect(priorSeries.queries).toMatchObject([
        {
          series_colors: [{ column: "price", color: "purple" }],
          role_colors: { band: "amber" },
          category_colors: [
            {
              column: "station",
              metric: "price",
              value: "North",
              color: "olive",
            },
          ],
        },
        { series_colors: [{ column: "price", color: "teal" }] },
      ])
      const priorMap = await chartOf("map")
      expect(priorMap.visual?.point_color).toBe("pink")
      const priorCell = parsed(await dispatch("get_cell", target("reading")))
      const priorReading = priorCell.chart_config as Awaited<
        ReturnType<typeof chartOf>
      >
      expect(priorReading.visual?.base_color).toBe("purple")
      const priorProfile = await chartOf("profile")
      expect(priorProfile.visual).toMatchObject({
        category_colors: [
          { source: 0, column: "desk", to: null, value: null, color: "purple" },
          { source: 0, column: "desk", to: null, value: "", color: "orange" },
        ],
        bar_colors: [{ source: 1, color: "olive" }],
      })

      // When sending an unrelated patch, and replacing saved hues via the chart and visual tools
      const xAxis = await dispatch("set_cell_chart_config", {
        ...target("series"),
        x_column: "time",
      })
      expect(xAxis.is_error, xAxis.content).not.toBe(true)
      expect((await chartOf("series")).queries).toEqual(priorSeries.queries)
      const set = await dispatch("set_cell_chart_config", {
        ...target("series"),
        queries: [
          {
            ...priorSeries.queries[0],
            series_colors: [],
            category_colors: null,
            role_colors: { band: null, range: null, box: null },
          },
          {
            ...priorSeries.queries[1],
            series_colors: [{ column: "price", color: "orange" }],
          },
        ],
      })
      expect(set.is_error, set.content).not.toBe(true)
      expect(cellById(state, "series")?.chartConfig?.queries).toEqual([
        {
          type: "band",
          yColumns: ["price"],
          categoryColors: [
            {
              column: "station",
              metric: "price",
              value: "North",
              color: "olive",
            },
          ],
        },
        {
          type: "line",
          yColumns: ["price"],
          seriesColors: [{ column: "price", color: "orange" }],
        },
      ])
      const replace = await dispatch("set_cell_visual", {
        ...target("map"),
        visual: {
          ...priorMap.visual,
          map_mode: "points",
          point_color: "olive",
        },
      })
      expect(replace.is_error, replace.content).not.toBe(true)
      expect(cellById(state, "map")?.chartConfig?.visual?.pointColor).toBe(
        "olive",
      )
      const patchReading = (visual: Record<string, unknown>) =>
        dispatch("set_cell_visual", { ...target("reading"), visual })
      const setBase = await patchReading({ type: "gauge", base_color: "pink" })
      expect(setBase.is_error, setBase.content).not.toBe(true)
      const patchMax = await patchReading({ type: "gauge", max: 90 })
      expect(patchMax.is_error, patchMax.content).not.toBe(true)
      expect((await chartOf("reading")).visual).toMatchObject({
        base_color: "pink",
        max: 90,
      })
      const invalidBase = await patchReading({
        type: "stat",
        base_color: "pink",
      })
      expect(invalidBase.is_error).toBe(true)
      expect(invalidBase.content).toContain("base_color")
      const clearBase = await patchReading({ type: "gauge", base_color: null })
      expect(clearBase.is_error, clearBase.content).not.toBe(true)
      expect((await chartOf("reading")).visual).toHaveProperty(
        "base_color",
        null,
      )
      expect(
        parsed(await dispatch("get_cell", target("reading"))).formats,
      ).toEqual(priorCell.formats)
      const clearPartitionPins = await dispatch("set_cell_chart_config", {
        ...target("series"),
        queries: [
          { ...priorSeries.queries[0], category_colors: [] },
          priorSeries.queries[1],
        ],
      })
      expect(clearPartitionPins.is_error, clearPartitionPins.content).not.toBe(
        true,
      )
      expect((await chartOf("series")).queries[0]).toHaveProperty(
        "category_colors",
        null,
      )

      const duplicate = await dispatch("duplicate_cell", target("profile"))
      expect(duplicate.is_error, duplicate.content).not.toBe(true)
      const copyId = parsed(duplicate).cellId as string
      expect(await chartOf(copyId)).toEqual(priorProfile)

      const unrelatedVisualPatch = await dispatch("set_cell_visual", {
        ...target("profile"),
        visual: { type: "volumeProfile", source: 1 },
      })
      expect(
        unrelatedVisualPatch.is_error,
        unrelatedVisualPatch.content,
      ).not.toBe(true)
      expect((await chartOf("profile")).visual).toMatchObject({
        category_colors: priorProfile.visual?.category_colors,
        bar_colors: priorProfile.visual?.bar_colors,
        source: 1,
      })
      const clearProfilePins = await dispatch("set_cell_visual", {
        ...target("profile"),
        visual: { type: "volumeProfile", category_colors: [] },
      })
      expect(clearProfilePins.is_error, clearProfilePins.content).not.toBe(true)
      const updated = await chartOf("profile")
      expect(updated.visual).toHaveProperty("category_colors", null)
      expect(updated.visual?.bar_colors).toEqual(
        priorProfile.visual?.bar_colors,
      )
      expect(await chartOf(copyId)).toEqual(priorProfile)
      const invalidProfile = await dispatch("set_cell_visual", {
        ...target("profile"),
        visual: {
          type: "sankey",
          category_colors: [
            { source: 0, column: "desk", value: "One", color: "olive" },
          ],
        },
      })
      expect(invalidProfile.is_error).toBe(true)
      expect(invalidProfile.content).toContain("category_colors")
      const invalid = await dispatch("set_cell_chart_config", {
        ...target("series"),
        queries: [
          { ...priorSeries.queries[0], role_colors: { box: "#abcd00" } },
          priorSeries.queries[1],
        ],
      })
      expect(invalid.is_error).toBe(true)
      expect(invalid.content).toContain("role_colors")

      // Then a bulk apply of the snapshots restores the original hues
      const applied = await dispatch("apply_notebook_state", {
        buffer_id: 1,
        cells: [
          {
            id: "series",
            mode: "draw",
            preserve_value: true,
            chart_config: priorSeries,
          },
          {
            id: "map",
            mode: "draw",
            preserve_value: true,
            chart_config: priorMap,
          },
          {
            id: "profile",
            mode: "draw",
            preserve_value: true,
            chart_config: priorProfile,
          },
          {
            id: "reading",
            mode: "draw",
            preserve_value: true,
            chart_config: priorReading,
            formats: priorCell.formats,
          },
        ],
      })
      expect(applied.is_error, applied.content).not.toBe(true)
      expect(await chartOf("series")).toEqual(priorSeries)
      expect(await chartOf("map")).toEqual(priorMap)
      expect(await chartOf("profile")).toEqual(priorProfile)
      expect(await chartOf("reading")).toEqual(priorReading)
      expect(cellById(state, "reading")?.formats).toEqual({
        value: { thresholds: [{ value: 80, tone: "warning" }] },
      })
    },
  )

  it("round-trips the inferred chart configuration after clearing a visual", async () => {
    await db.buffers.put({
      id: 2,
      label: "Dashboard",
      value: "",
      position: 1,
      notebookViewState: {
        cells: [cell("chart", "SELECT 1", { mode: "draw" })],
      },
    })
    const target = { buffer_id: 2, cell_id: "chart" }
    const set = await call("set_cell_visual", {
      ...target,
      visual: { type: "stat" },
    })
    expect(set.is_error).not.toBe(true)
    const clear = await call("set_cell_visual", { ...target, visual: null })
    expect(clear.is_error).not.toBe(true)
    const chart_config = parsed(await call("get_cell", target)).chart_config
    expect(chart_config).toMatchObject({ queries: [null] })
    const applied = await call("apply_notebook_state", {
      buffer_id: 2,
      cells: [
        { id: "chart", preserve_value: true, mode: "draw", chart_config },
      ],
    })
    expect(applied.is_error, applied.content).not.toBe(true)
  })

  it("round-trips dormant chart slots after an SQL edit without allowing new mismatches", async () => {
    // Given a chart with two configured statements and one temporarily removed
    const chartConfig: NotebookCell["chartConfig"] = {
      xColumn: "ts",
      queries: [
        { type: "line", yColumns: ["price"] },
        { type: "bar", yColumns: ["qty"] },
      ],
    }
    const { state } = mountLive(1, [
      cell("c", "SELECT 1; SELECT 2", { mode: "draw", chartConfig }),
    ])
    const target = { buffer_id: 1, cell_id: "c" }
    const edited = await call("update_cell", { ...target, value: "SELECT 1" })
    expect(edited.is_error, edited.content).not.toBe(true)
    const { chart_config } = parsed(await call("get_cell", target))
    const { visual, custom_option_json, ...preset } = chart_config as Record<
      string,
      unknown
    >

    // When the agent echoes its read and then attempts a new mismatched binding
    const patch = await call("set_cell_chart_config", { ...target, ...preset })
    const applied = await call("apply_notebook_state", {
      buffer_id: 1,
      cells: [{ id: "c", preserve_value: true, name: "Renamed", chart_config }],
    })
    const invalid = await call("set_cell_chart_config", {
      ...target,
      queries: [null, null],
    })

    // Then the saved slots survive while a new mismatch is rejected
    expect(patch.is_error, patch.content).not.toBe(true)
    expect(applied.is_error, applied.content).not.toBe(true)
    expect(invalid.is_error).toBe(true)
    expect(cellById(state, "c")).toMatchObject({ name: "Renamed", chartConfig })
    expect(visual).toBeNull()
    expect(custom_option_json).toBeNull()
  })

  it("allows reusing a legacy aggregate Footprint candle mapping on its existing cell", async () => {
    // Given one saved legacy Footprint and one newly created Draw cell
    const columns = {
      time: "ts",
      price: "p",
      buy: "buy",
      sell: "sell",
      open: "o",
      high: "h",
      low: "l",
      close: "c",
    }
    const chartConfig: NotebookCell["chartConfig"] = {
      xColumn: null,
      queries: [],
      visual: { type: "footprint", columns },
    }
    const { state } = mountLive(1, [
      cell("legacy", "SELECT 1", { mode: "draw", chartConfig }),
      cell("new", "SELECT 2", { mode: "draw" }),
    ])
    const { chart_config } = parsed(
      await call("get_cell", { buffer_id: 1, cell_id: "legacy" }),
    )
    const { visual } = chart_config as Record<string, unknown>
    const apply = (id: string) =>
      call("apply_notebook_state", {
        buffer_id: 1,
        cells: ["legacy", "new"].map((cellId) => ({
          id: cellId,
          preserve_value: true,
          chart_config:
            cellId === "legacy" || cellId === id ? chart_config : null,
        })),
      })
    // When the agent reuses the mapping on the existing chart and tries it on a new chart
    const kept = await apply("legacy")
    const direct = await call("set_cell_visual", {
      buffer_id: 1,
      cell_id: "new",
      visual,
    })
    const bulk = await apply("new")
    // Then the legacy mapping remains editable on its current cell
    expect(kept.is_error, kept.content).not.toBe(true)
    expect(cellById(state, "legacy")?.chartConfig).toEqual(chartConfig)
    for (const result of [direct, bulk]) {
      expect(result.is_error).toBe(true)
      expect(result.content).toContain("use individual trades")
    }
    expect(cellById(state, "new")?.chartConfig).toBeUndefined()
  })

  it.each([
    {
      tool: "set_cell_visual",
      chart: {
        visual: {
          type: "orderBook",
          order_book: { side: "side", ask_value: "sell", bid_value: "sell" },
        },
      },
      message: "two different, non-empty side values",
    },
    {
      tool: "set_cell_chart_config",
      chart: {
        queries: [
          {
            type: "candlestick",
            y_columns: [],
            ohlc: { open: "o", high: "o", low: "l", close: "c" },
          },
        ],
      },
      message: "four distinct",
    },
  ])(
    "rejects invalid chart mappings in $tool and bulk apply",
    async ({ tool, chart, message }) => {
      // Given an unconfigured Draw cell
      const { state } = mountLive(1, [cell("c", "SELECT 1", { mode: "draw" })])
      // When the agent tries the same mapping through the dedicated and bulk tools
      const direct = await call(tool, { buffer_id: 1, cell_id: "c", ...chart })
      const bulk = await call("apply_notebook_state", {
        buffer_id: 1,
        cells: [
          {
            id: "c",
            preserve_value: true,
            chart_config: { queries: [], ...chart },
          },
        ],
      })
      // Then both reject the configuration
      for (const result of [direct, bulk]) {
        expect(result.is_error).toBe(true)
        expect(result.content).toContain(message)
      }
      expect(cellById(state, "c")?.chartConfig).toBeUndefined()
    },
  )
  it.each(["line", "band"] as const)(
    "omits an unfinished fixed category %s from both structural reads",
    async (type) => {
      // Given a draft with only guide metadata and no endpoint or result
      mountLive(1, [
        cell("c", "SELECT 1", {
          chartConfig: {
            xColumn: "step",
            queries: [null],
            references: [{ type, kind: "category" }],
          },
        }),
      ])
      // When MCP reads the cell and the automatic notebook context
      const read = mcpClient(SCHEMA_ONLY)
      const details = await read("get_cell", { buffer_id: 1, cell_id: "c" })
      const context = await read("get_workspace_state", {})
      // Then the replace-only list is withheld while the chart stays editable
      expect(parsed(details).chart_config).toMatchObject({
        x_column: "step",
        queries: [null],
        references: null,
      })
      expect(context.content).toContain(
        'chart_config: {"x_column":"step","fit_x_axis_to_data":false,"queries":[null]}',
      )
    },
  )

  it("preserves hidden guides while applying left-axis edits", async () => {
    // Given an author-configured chart with no query results
    const guides = [
      { type: "line", value: 10 },
      { type: "band", kind: "category", from: null, to: "Planned" },
    ] satisfies NonNullable<NotebookCell["chartConfig"]>["references"]
    const savedAxis = { name: "Spread", min: -20, max: 20 }
    const replacementAxis = { name: "Range", min: 0, max: 80 }
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        chartConfig: {
          xColumn: "step",
          queries: [null],
          references: guides,
          leftAxis: savedAxis,
        },
      }),
    ])
    const target = { buffer_id: 1, cell_id: "c" }
    const details = parsed(await call("get_cell", target))
    const notebook = parsed(await call("get_notebook_state", { buffer_id: 1 }))
    expect(details.chart_config).toMatchObject({ references: null })
    expect(details.current_references).toEqual(guides)
    expect(notebook.cells).toMatchObject([
      { chart_config: { references: null }, current_references: guides },
    ])

    // When an agent edits the chart with only its structural configuration
    const dispatch = mcpClient(SCHEMA_ONLY)
    const read = await dispatch("get_notebook_state", { buffer_id: 1 })
    expect(read.is_error, read.content).not.toBe(true)
    const apply = (options: Record<string, unknown>) =>
      dispatch("apply_notebook_state", {
        buffer_id: 1,
        cells: [
          {
            id: "c",
            preserve_value: true,
            name: "Renamed",
            chart_config: {
              x_column: "step",
              queries: [null],
              horizontal: true,
              ...options,
            },
          },
        ],
      })
    for (const [options, expectedAxis] of [
      [{}, savedAxis],
      [{ references: null }, savedAxis],
      [{ left_axis: replacementAxis }, replacementAxis],
      [{ left_axis: null }, undefined],
    ] as const) {
      const applied = await apply(options)
      // Then both kinds of guide keep their order and the left axis follows the edit
      expect(applied.is_error, applied.content).not.toBe(true)
      expect(cellById(state, "c")).toMatchObject({
        name: "Renamed",
        chartConfig: { references: guides, horizontal: true },
      })
      expect(cellById(state, "c")?.chartConfig?.leftAxis).toEqual(expectedAxis)
    }

    // Explicit guide replacement and clearing keep their usual meaning.
    const cleared = await apply({ references: [] })
    expect(cleared.is_error, cleared.content).not.toBe(true)
    expect(cellById(state, "c")?.chartConfig?.references).toBeUndefined()
    const structural = [
      { type: "line", source: 0, kind: "category", value: "step" },
    ]
    const patch = await call(
      "set_cell_chart_config",
      { ...target, references: structural },
      SCHEMA_ONLY,
    )
    expect(patch.is_error, patch.content).not.toBe(true)
    expect(
      parsed(await call("get_cell", target, SCHEMA_ONLY)).chart_config,
    ).toMatchObject({ references: structural })
    expect(
      parsed(await call("get_notebook_state", { buffer_id: 1 }, SCHEMA_ONLY))
        .cells,
    ).toMatchObject([{ chart_config: { references: structural } }])
  })

  it("withholds order book side values chosen from the result without read and keeps them on write-back", async () => {
    // Given an order book whose ask value was chosen from the result and
    // whose bid value was typed by the author
    const visual = {
      type: "orderBook" as const,
      columns: { price: "price", size: "size" },
      book: {
        side: "side",
        askValue: "chosen-ask",
        bidValue: "typed-bid",
        fromResult: ["askValue" as const],
      },
    }
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        mode: "draw",
        chartConfig: { xColumn: null, queries: [], visual },
      }),
    ])
    const target = { buffer_id: 1, cell_id: "c" }

    // When agents with and without read access read the cell
    const sides = (chart: unknown) =>
      (chart as { visual: { order_book: Record<string, unknown> } }).visual
        .order_book
    const reader = mcpClient(SCHEMA_ONLY)
    const details = parsed(await reader("get_cell", target))
    const notebook = parsed(
      await reader("get_notebook_state", { buffer_id: 1 }),
    )
    const context = await reader("get_workspace_state", {})
    const withRead = parsed(await call("get_cell", target))

    // Then stored sides are visible only in the separate Read details.
    for (const chart of [
      details.chart_config,
      (notebook.cells as { chart_config: unknown }[])[0].chart_config,
    ])
      expect(sides(chart)).toMatchObject({
        side: "side",
        ask_value: null,
        bid_value: null,
      })
    expect(context.content).not.toContain("typed-bid")
    expect(context.content).not.toContain("chosen-ask")
    expect(sides(withRead.chart_config)).toMatchObject({
      ask_value: null,
      bid_value: null,
    })
    expect(withRead.current_order_book_sides).toEqual({
      ask_value: "chosen-ask",
      bid_value: "typed-bid",
    })

    // When the agent without read access writes the visual back as it read it
    const writeBack = [
      () =>
        reader("set_cell_visual", {
          ...target,
          visual: (details.chart_config as { visual: unknown }).visual,
        }),
      () =>
        reader("apply_notebook_state", {
          buffer_id: 1,
          cells: [
            {
              id: "c",
              preserve_value: true,
              chart_config: details.chart_config,
            },
          ],
        }),
    ]
    for (const write of writeBack) {
      const result = await write()
      // Then the chosen value and its origin stay as saved
      expect(result.is_error, result.content).not.toBe(true)
      expect(cellById(state, "c")?.chartConfig?.visual).toEqual(visual)
    }
  })

  it("preserves restricted Order Book and Guide settings when replayed after Read is granted", async () => {
    const references = [
      { type: "line" as const, kind: "category" as const, value: "planned" },
    ]
    const book = { side: "direction", askValue: "offer", bidValue: "bid" }
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        mode: "draw",
        chartConfig: {
          xColumn: null,
          queries: [],
          references,
          visual: { type: "orderBook", book },
        },
      }),
    ])
    const target = { buffer_id: 1, cell_id: "c" }
    const oldConfig = parsed(
      await call("get_cell", target, SCHEMA_ONLY),
    ).chart_config
    const replay = await call("apply_notebook_state", {
      buffer_id: 1,
      cells: [
        {
          id: "c",
          preserve_value: true,
          name: "Renamed",
          chart_config: oldConfig,
        },
      ],
    })
    expect(replay.is_error, replay.content).not.toBe(true)
    expect(cellById(state, "c")).toMatchObject({
      name: "Renamed",
      chartConfig: { references, visual: { book } },
    })
  })

  it.each(["set_cell_visual", "apply_notebook_state"])(
    "%s authorizes side edits from the request before inspecting the saved pair",
    async (tool) => {
      const apply = (
        order_book: Record<string, unknown>,
        perms = SCHEMA_ONLY,
      ) => {
        const visual = { type: "orderBook", order_book }
        return tool === "set_cell_visual"
          ? call(tool, { buffer_id: 1, cell_id: "c", visual }, perms)
          : call(
              tool,
              {
                buffer_id: 1,
                cells: [
                  {
                    id: "c",
                    preserve_value: true,
                    chart_config: { queries: [], visual },
                  },
                ],
              },
              perms,
            )
      }
      const denied = []
      for (const bidValue of ["bid", "offer"]) {
        const { state } = mountLive(1, [
          cell("c", "SELECT 1", {
            mode: "draw",
            chartConfig: {
              xColumn: null,
              queries: [],
              visual: {
                type: "orderBook",
                book: { side: "direction", askValue: "old", bidValue },
              },
            },
          }),
        ])
        const partial = await apply({ side: "direction", ask_value: "offer" })
        expect(partial.is_error).toBe(true)
        expect(partial.content).toContain(READ_DETAILS_WITHHELD)
        denied.push(partial.content)
        expect(cellById(state, "c")?.chartConfig?.visual?.book?.askValue).toBe(
          "old",
        )
        const replace = await apply({
          side: "direction",
          ask_value: "sell",
          bid_value: "buy",
        })
        expect(replace.is_error, replace.content).not.toBe(true)
        expect(cellById(state, "c")?.chartConfig?.visual?.book).toMatchObject({
          askValue: "sell",
          bidValue: "buy",
        })
        const clear = await apply({
          side: "direction",
          clear_ask_value: true,
          clear_bid_value: true,
        })
        expect(clear.is_error, clear.content).not.toBe(true)
        expect(cellById(state, "c")?.chartConfig?.visual?.book).toEqual({
          side: "direction",
        })
      }
      expect(denied[0]).toBe(denied[1])
    },
  )

  it("carries a clicked variable through a full-Read snapshot replay after Read is removed", async () => {
    const [clicked] = expressions({ country: "'US'" })
    const { state } = mountLive(1, [cell("c")], {
      settings: {
        variables: [
          clicked,
          {
            name: "limit",
            kind: "expression",
            value: "7",
            valueAuthored: true,
          },
        ],
      },
    })
    const snapshot = parsed(await call("get_notebook_state", { buffer_id: 1 }))
    expect(snapshot.current_variable_values).toEqual({ country: "'US'" })
    const variables = snapshot.variables as Array<{
      name: string
      value: string | null
    }>
    expect(variables[0]).toMatchObject({
      name: "country",
      value: null,
      authored: null,
    })
    const validate = vi.fn((_query: string) => dqlValidator())
    const replay = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        variables: [
          { name: "country" },
          { name: "limit", value: "8", authored: true },
        ],
        cells: [{ id: "c", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      SCHEMA_ONLY,
      validate,
    )
    expect(replay.is_error, replay.content).not.toBe(true)
    expect(validate.mock.calls).toEqual([["DECLARE\n  @limit := 8\nSELECT 1"]])
    expect(parsed(replay)).not.toHaveProperty("variables_not_validated")
    expect(state.parts.settings.variables).toEqual([
      clicked,
      { name: "limit", kind: "expression", value: "8", valueAuthored: true },
    ])
    const restricted = await call(
      "get_notebook_state",
      { buffer_id: 1 },
      SCHEMA_ONLY,
    )
    expect(restricted.content).not.toContain("'US'")
    expect(parsed(restricted).variables).toMatchObject([
      { name: "country", value: null },
      { name: "limit", value: "8", authored: true },
    ])
  })

  it("keeps run diagnostics behind Read through cell, notebook, workspace and run responses", async () => {
    const example = "Example runtime diagnostic"
    const { runCell } = mountLive(
      1,
      [
        cell("c", "SELECT 1", {
          lastRunStatus: "error",
          lastRunError: example,
        }),
      ],
      {
        runCell: () =>
          Promise.resolve({
            success: false,
            queryCount: 1,
            results: [`ERROR: ${example}`],
          }),
      },
    )
    for (const [tool, args] of [
      ["get_cell", { buffer_id: 1, cell_id: "c" }],
      ["list_cells", { buffer_id: 1 }],
      ["get_notebook_state", { buffer_id: 1 }],
      ["run_cell", { buffer_id: 1, cell_id: "c" }],
      ["add_cell", { buffer_id: 1, sql: "SELECT 2", run: true }],
      [
        "apply_notebook_state",
        { buffer_id: 1, cells: [{ id: "c", preserve_value: true }] },
      ],
    ] as const) {
      const restricted = await call(tool, args, SCHEMA_ONLY)
      expect(restricted.is_error, restricted.content).not.toBe(true)
      expect(restricted.content).toContain(READ_DETAILS_WITHHELD)
      expect(restricted.content).not.toContain(example)
      expect(parsed(restricted)).not.toHaveProperty("results_cleared")
      if (tool !== "list_cells") {
        const full = await call(tool, args)
        expect(full.content).toContain(example)
      }
    }
    expect(runCell).toHaveBeenCalled()
    const workspace = await mcpClient(SCHEMA_ONLY)("get_workspace_state", {})
    expect(workspace.content).toContain(READ_DETAILS_WITHHELD)
    expect(workspace.content).not.toContain(example)
  })

  it("round-trips chart references, rejects invalid bands and clears references on request", async () => {
    const { state } = mountLive(1, [
      cell("c", "SELECT 1 volume", { mode: "draw" }),
    ])
    const target = { buffer_id: 1, cell_id: "c" }
    const set = await call("set_cell_chart_config", {
      ...target,
      references: [
        { type: "band", kind: "number", from: 80, to: 40 },
        {
          type: "line",
          axis: "x",
          kind: "time",
          source: 0,
          value: "ts",
          labelColumn: "label",
        },
      ],
    })
    expect(set.is_error, set.content).not.toBe(true)
    const chart_config = parsed(await call("get_cell", target)).chart_config
    expect(chart_config).toMatchObject({
      references: [
        { type: "band", kind: "number", from: 80, to: 40 },
        {
          type: "line",
          axis: "x",
          kind: "time",
          source: 0,
          value: "ts",
          labelColumn: "label",
        },
      ],
    })
    expect(
      (
        await call("set_cell_chart_config", {
          ...target,
          references: [{ type: "band", kind: "number", from: null, to: null }],
        })
      ).is_error,
    ).toBe(true)
    await call("set_cell_chart_config", { ...target, references: [] })
    expect(cellById(state, "c")?.chartConfig?.references).toBeUndefined()
    const restored = await call("apply_notebook_state", {
      buffer_id: 1,
      cells: [{ id: "c", mode: "draw", preserve_value: true, chart_config }],
    })
    expect(restored.is_error, restored.content).not.toBe(true)
    expect(cellById(state, "c")?.chartConfig).toMatchObject({
      references: [
        { type: "band", kind: "number", from: 80, to: 40 },
        {
          type: "line",
          axis: "x",
          kind: "time",
          source: 0,
          value: "ts",
          labelColumn: "label",
        },
      ],
    })
  })

  it("round-trips visual and interaction settings through a closed notebook", async () => {
    await db.buffers.put({
      id: 2,
      label: "Closed dashboard",
      value: "",
      position: 1,
      notebookViewState: {
        cells: [cell("stat", "SELECT 1", { mode: "draw" })],
        settings: {
          variables: [{ name: "desk", kind: "expression", value: "'London'" }],
        },
      },
    })

    const target = { buffer_id: 2, cell_id: "stat" }
    const visual = { type: "stat", columns: { value: "volume" } }
    expect(
      (await call("set_cell_visual", { ...target, visual })).is_error,
    ).not.toBe(true)
    expect(
      (
        await call("set_cell_interactions", {
          ...target,
          click: { variable: "desk", column: "desk" },
        })
      ).is_error,
    ).not.toBe(true)

    const persisted = (await db.buffers.get(2))?.notebookViewState
    expect(persisted?.cells[0]).toMatchObject({
      mode: "draw",
      chartConfig: { visual },
      interactions: { click: { variable: "desk", column: "desk" } },
    })
    expect(persisted?.settings?.variables).toEqual(
      expressions({ desk: "'London'" }),
    )
    expect(parsed(await call("get_cell", target))).toMatchObject({
      chart_config: { visual },
      interactions: { click: { variable: "desk", column: "desk" } },
    })
  })

  it("set_cell_visual stores the visual and notes when the cell is not drawn", async () => {
    // Given a run-mode cell
    const { state } = mountLive(1, [cell("c", "SELECT 1; SELECT 2")])

    // When the agent sets an order book visual
    const result = await call("set_cell_visual", {
      buffer_id: 1,
      cell_id: "c",
      visual: {
        type: "orderBook",
        columns: { price: "px", size: null },
        min: null,
        max: null,
      },
    })

    // Then the visual is stored and the agent is told to switch to draw mode
    expect(cellById(state, "c")?.chartConfig?.visual).toEqual({
      type: "orderBook",
      columns: { price: "px" },
    })
    expect(parsed(result).note).toContain("draw")
  })

  it("set_cell_custom_chart stores the option and reports what it removed", async () => {
    // Given a draw cell
    const { state } = mountLive(1, [cell("c", "SELECT 1", { mode: "draw" })])

    // When the agent sends an option with a literal colour and a title link
    const result = await call("set_cell_custom_chart", {
      buffer_id: 1,
      cell_id: "c",
      option_json: JSON.stringify({
        title: { text: "x", link: "javascript:alert(1)" },
        series: [{ type: "bar", itemStyle: { color: "#f00" } }],
      }),
    })

    // Then the raw option is stored and both problems are reported
    expect(cellById(state, "c")?.chartConfig?.custom?.option).toBeDefined()
    const problems = parsed(result).problems as { path: string }[]
    expect(problems.map((p) => p.path)).toEqual(
      expect.arrayContaining(["title.link", "series[0].itemStyle.color"]),
    )
  })

  it("set_cell_custom_chart rejects invalid JSON", async () => {
    // Given / When
    mountLive(1, [cell("c", "SELECT 1", { mode: "draw" })])
    const result = await call("set_cell_custom_chart", {
      buffer_id: 1,
      cell_id: "c",
      option_json: "{not json",
    })

    // Then
    expect(result.is_error).toBe(true)
    expect(result.content).toContain("VALIDATION_ERROR")
  })

  it("set_cell_formats replaces formats", async () => {
    // Given
    const { state } = mountLive(1, [cell("c")])

    // When
    await call("set_cell_formats", {
      buffer_id: 1,
      cell_id: "c",
      formats: [
        {
          column: "price",
          kind: "price",
          decimals: 5,
          compact: null,
          prefix: null,
          suffix: null,
          thresholds: [{ value: 200, tone: "purple" }],
          base_tone: "amber",
          sign_tone: null,
          visual: null,
        },
      ],
    })

    // Then
    expect(cellById(state, "c")).toMatchObject({
      formats: {
        price: {
          kind: "price",
          decimals: 5,
          baseTone: "amber",
          thresholds: [{ value: 200, tone: "purple" }],
        },
      },
    })
  })

  it("shares an agent-authored expression as notebook configuration", async () => {
    // Given a notebook under authoring, without a result
    const { state } = mountLive(1, [cell("c")])
    const permissions = { grantSchemaAccess: false, read: false, write: false }
    // When the author gives a variable its starting expression
    const applied = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        variables: [{ name: "lookback", value: "7", authored: true }],
        cells: [{ id: "c", preserve_value: true }],
      },
      makeClient(),
      noopStatus,
      permissions,
      dqlValidator,
    )
    // Then a structural read includes the expression without internal provenance
    expect(applied.is_error).not.toBe(true)
    expect(state.parts.settings.variables).toEqual([
      { name: "lookback", kind: "expression", value: "7", valueAuthored: true },
    ])
    const snapshot = await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      makeClient(),
      noopStatus,
      permissions,
      dqlValidator,
    )
    expect(parsed(snapshot).variables).toMatchObject([
      { name: "lookback", value: "7", authored: true },
    ])
  })

  it("retains value provenance when a reader re-sends or renames saved expressions", async () => {
    // Given an authorized agent and a notebook with two older assignments
    const { state } = mountLive(1, [cell("c")])
    state.parts.settings.variables = [
      { name: "filter", kind: "expression", value: "7" },
      { name: "start", kind: "expression", value: "8" },
    ]
    // When it saves them with another setting, renaming one variable
    const applied = await call("apply_notebook_state", {
      buffer_id: 1,
      variables: [
        { name: "Filter", value: "7" },
        { name: "next", value: "8" },
        { name: "step", value: "2", authored: true },
      ],
      cells: [{ id: "c", preserve_value: true }],
    })
    // Then only the newly authored expression acquires the marker
    expect(applied.is_error).not.toBe(true)
    expect(state.parts.settings.variables).toEqual([
      ...expressions({ Filter: "7", next: "8" }),
      { name: "step", kind: "expression", value: "2", valueAuthored: true },
    ])
  })

  it("recognizes an existing click variable regardless of case", async () => {
    // Given variables whose authored spelling differs from their bindings
    const { state } = mountLive(1, [cell("c")])
    state.parts.settings.variables = [
      { name: "Desk", kind: "expression", value: "1" },
    ]
    // When the bindings are saved
    const response = await call("set_cell_interactions", {
      buffer_id: 1,
      cell_id: "c",
      click: { variable: "desk" },
    })
    // Then the authored variables are recognized without a creation advisory
    expect(parsed(response)).toEqual({ ok: true })
  })

  it("round-trips a click binding from an older chart with a drag binding", async () => {
    // Given a saved chart with both interactions
    const click = { variable: "desk" }
    const legacy = { click, brush: { from: "start", to: "end" } }
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", { mode: "draw", interactions: legacy }),
    ])
    // When the agent reuses the chart's bindings alongside its name change
    const { interactions } = parsed(
      await call("get_cell", { buffer_id: 1, cell_id: "c" }),
    )
    expect(interactions).toEqual({ click: { variable: "desk", column: null } })
    const applied = await call("apply_notebook_state", {
      buffer_id: 1,
      cells: [{ id: "c", preserve_value: true, name: "Summary", interactions }],
    })
    // Then the edit keeps the click binding
    expect(applied.is_error, applied.content).not.toBe(true)
    expect(cellById(state, "c")).toMatchObject({ name: "Summary" })
    expect(cellById(state, "c")?.interactions).toEqual({ click })
  })

  // Every place a tool takes a time range, from the catalog, so a new one needs
  // an entry in timeRangeCalls.
  const timeRangeInputs = ALL_DEFINITIONS.flatMap(({ name, inputSchema }) => {
    const { time_range, cells } = inputSchema.properties as Record<
      string,
      { items?: { properties?: object } } | undefined
    >
    return [
      ...(time_range ? [name] : []),
      ...("time_range" in (cells?.items?.properties ?? {})
        ? [`${name} cells`]
        : []),
    ]
  })
  type TimeRangeCall = {
    args: (range: { time_range?: unknown }) => Record<string, unknown>
    // The globals tool saves no range, it only checks the variables with one.
    saves?: "cell" | "notebook"
    // Takes a saved range back, even one that could not be set now.
    keepsSaved?: true
    // Leaves the range as it is when the call does not send one.
    keepsOmitted?: true
  }
  const keptCell = { id: "c", view: "editor", preserve_value: true }
  const timeRangeCalls: Record<string, TimeRangeCall> = {
    set_cell_time_range: {
      args: (range) => ({ ...CELL, ...range }),
      saves: "cell",
      keepsSaved: true,
    },
    apply_notebook_state: {
      args: (range) => ({ ...NOTEBOOK, cells: [keptCell], ...range }),
      saves: "notebook",
      keepsSaved: true,
      keepsOmitted: true,
    },
    "apply_notebook_state cells": {
      args: (range) => ({ ...NOTEBOOK, cells: [{ ...keptCell, ...range }] }),
      saves: "cell",
      keepsSaved: true,
      keepsOmitted: true,
    },
    apply_global_variables: {
      args: (range) => ({ variables: [], expected_revision: 0, ...range }),
    },
  }

  it.each(timeRangeInputs)(
    "%s takes only a time range that runs forward in UTC",
    async (input) => {
      const { args, saves, keepsSaved, keepsOmitted } = timeRangeCalls[input]
      const [tool] = input.split(" ")
      const mount = (timeRange: { from: string; to: string }) => {
        const cells = [cell("c", "SELECT 1", { timeRange })]
        const { state } = mountLive(1, cells, { settings: { timeRange } })
        return {
          send: async (range: { time_range?: unknown }) => {
            await db.notebook_globals.clear()
            return call(tool, args(range))
          },
          saved: () => ({
            cell: cellById(state, "c")?.timeRange,
            notebook: state.parts.settings.timeRange,
          }),
        }
      }
      // Given a cell and a notebook with a saved range
      const hour = { from: "now-1h", to: "now" }
      const both = { cell: hour, notebook: hour }
      const { send, saved } = mount(hour)

      // When a range ends before it starts, or as it starts, then it is refused
      const reversed = { from: "now", to: "now-1h" }
      for (const time_range of [
        reversed,
        { from: "now", to: "now-1d/d" },
        { from: "now", to: "now" },
        { from: "2025-09-12T09:00Z", to: "2025-09-12T10:00+02:00" },
      ]) {
        const { is_error, content } = await send({ time_range })
        expect(is_error, JSON.stringify(time_range)).toBe(true)
        expect(content).toContain("from before to in UTC")
        expect(saved()).toEqual(both)
        expect(await db.notebook_globals.count()).toBe(0)
      }

      // And an omitted one changes nothing where the tool allows that
      if (keepsOmitted) {
        expect((await send({})).is_error).toBeFalsy()
        expect(saved()).toEqual(both)
      }

      // And a forward one is saved, a whole day too, and null clears it
      for (const time_range of [
        { from: "now-1d/d", to: "now-1d/d" },
        { from: "2025-09-12T10:00+02:00", to: "2025-09-12T09:00Z" },
        null,
      ]) {
        const { is_error, content } = await send({ time_range })
        expect(is_error, content).toBeFalsy()
        expect(saved()).toEqual({
          ...both,
          ...(saves && { [saves]: time_range ?? undefined }),
        })
      }

      // And a saved range that ends before it starts stays when sent again
      const old = mount(reversed)
      const { is_error } = await old.send({ time_range: reversed })
      expect(!is_error).toBe(keepsSaved === true)
      expect(old.saved()).toEqual({ cell: reversed, notebook: reversed })
    },
  )

  it("set_cell_interactions stores a click binding", async () => {
    // Given
    const { state } = mountLive(1, [cell("c")])

    // When
    const result = await call("set_cell_interactions", {
      buffer_id: 1,
      cell_id: "c",
      click: { variable: "@symbol", column: "sym" },
    })

    // Then
    expect(cellById(state, "c")?.interactions).toEqual({
      click: { variable: "symbol", column: "sym" },
    })
    expect(parsed(result).note).toContain("@symbol")
  })

  it.each(TIME_VARIABLE_NAMES)(
    "retains a saved @%s click only while its local variable owns the name",
    async (variable) => {
      // Given a binding saved before time ranges reserved these names
      const click = { variable, column: "amount" }
      const variables = expressions({ [variable.toUpperCase()]: "1" })
      const cells = [
        cell("c", "SELECT 1 amount", { interactions: { click } }),
        cell("sibling"),
      ]
      const { state } = mountLive(1, cells, { settings: { variables } })
      const { interactions } = parsed(await call("get_cell", CELL))
      const apply = (settings: object) =>
        call("apply_notebook_state", {
          ...NOTEBOOK,
          cells: [
            { id: "c", preserve_value: true, interactions },
            { id: "sibling", preserve_value: true, name: "Summary" },
          ],
          ...settings,
        })

      // When the agent echoes the binding, then edits another cell
      const single = await call("set_cell_interactions", {
        ...CELL,
        ...(interactions as object),
      })
      const bulk = await apply({})

      // Then both saves retain it, but changing the mapping or its owner fails
      expect(single.is_error, single.content).toBeFalsy()
      expect(bulk.is_error, bulk.content).toBeFalsy()
      expect(cellById(state, "sibling")?.name).toBe("Summary")
      for (const refused of [
        await call("set_cell_interactions", {
          ...NOTEBOOK,
          cell_id: "sibling",
          click,
        }),
        await call("set_cell_interactions", {
          ...CELL,
          click: { ...click, column: "other" },
        }),
        await apply({ variables: [] }),
        await apply({ time_range: { from: "now-1h", to: "now" } }),
      ]) {
        expect(refused.is_error).toBe(true)
        expect(refused.content).toContain("declared by the notebook time range")
      }
      expect(cellById(state, "c")?.interactions).toEqual({ click })
      expect(state.parts.settings.timeRange).toBeUndefined()
      expect(state.parts.settings.variables).toEqual(variables)
    },
  )

  it.each(["individual tools", "bulk apply"])(
    "enforces chart click bindings through %s",
    async (path) => {
      const first = "SELECT desk, volume FROM market"
      const second = "SELECT region, volume FROM market"
      const { state } = mountLive(1, [
        cell("c", `${first}; ${second}`, {
          mode: "draw",
          chartConfig: {
            xColumn: "desk",
            singleQuery: 0,
            queries: [{ type: "pie", yColumns: ["volume"] }, null],
          },
          result: {
            activeResultIndex: 1,
            timestamp: 1,
            results: [
              [first, "desk"],
              [second, "region"],
            ].map(([query, column]) => ({
              type: "dql",
              query,
              columns: [
                { name: column, type: "SYMBOL" },
                { name: "volume", type: "DOUBLE" },
              ],
              dataset: [["North", 1]],
              count: 1,
            })),
          },
        }),
      ])
      const target = { buffer_id: 1, cell_id: "c" }
      const { chart_config } = parsed(await call("get_cell", target))
      const apply = (settings: Record<string, unknown>) =>
        call("apply_notebook_state", {
          buffer_id: 1,
          cells: [{ id: "c", preserve_value: true, chart_config, ...settings }],
        })
      const setClick = async (column: string | null) => {
        const click = { variable: "selection", column }
        return path === "bulk apply"
          ? apply({
              chart_config: parsed(await call("get_cell", target)).chart_config,
              interactions: { click },
            })
          : call("set_cell_interactions", { ...target, click })
      }
      const visual = { type: path === "bulk apply" ? "planTree" : "bullet" }

      const implicit = await setClick(null)
      expect(implicit.is_error).toBe(true)
      expect(implicit.content).toContain("Choose a result column")
      const otherQuery = await setClick("region")
      expect(otherQuery.is_error).toBe(true)
      expect(otherQuery.content).toContain("unavailable in the Pie source")
      expect(cellById(state, "c")?.interactions).toBeUndefined()

      const selected = await setClick("desk")
      expect(selected.is_error, selected.content).not.toBe(true)
      expect(cellById(state, "c")?.interactions).toEqual({
        click: { variable: "selection", column: "desk" },
      })

      const switched =
        path === "bulk apply"
          ? await apply({
              chart_config: { ...(chart_config as object), visual },
              interactions: {
                click: { variable: "selection", column: "desk" },
              },
            })
          : await call("set_cell_visual", { ...target, visual })
      expect(switched.is_error, switched.content).not.toBe(true)
      expect(cellById(state, "c")?.interactions).toBeUndefined()
      const unsupported = await setClick("desk")
      expect(unsupported.is_error).toBe(true)
      expect(unsupported.content).toContain("does not support click bindings")
    },
  )

  it.each([
    { column: "unknown", excluded: [] },
    { column: "volume", excluded: ["SELECT ts, volume FROM book"] },
  ])(
    "rejects a $column Line click column no drawn result returns",
    async ({ column, excluded }) => {
      // Given a Line chart with its returned results, any extra one excluded
      const statements = ["SELECT ts, price FROM trades", ...excluded]
      const value = statements.join("; ")
      const { state } = mountLive(1, [
        cell("c", value, {
          mode: "draw",
          chartConfig: {
            xColumn: "ts",
            queries: [
              { type: "line", yColumns: ["price"] },
              ...excluded.map(() => ({
                type: "line" as const,
                yColumns: ["volume"],
                enabled: false,
              })),
            ],
          },
          result: {
            timestamp: 1,
            activeResultIndex: 0,
            results: statements.map((query, i) => ({
              type: "dql" as const,
              query,
              columns: [
                { name: "ts", type: "TIMESTAMP" },
                { name: i === 0 ? "price" : "volume", type: "DOUBLE" },
              ],
              dataset: [["2026-01-01T00:00:00Z", 1]],
              count: 1,
            })),
          },
        }),
      ])
      const target = { buffer_id: 1, cell_id: "c" }
      const { chart_config } = parsed(await call("get_cell", target))
      const click = { variable: "chosen", column }
      // When both tool routes attempt to bind an absent column
      const direct = await call("set_cell_interactions", { ...target, click })
      const bulk = await call("apply_notebook_state", {
        buffer_id: 1,
        cells: [
          {
            id: "c",
            preserve_value: true,
            chart_config,
            interactions: { click },
          },
        ],
      })
      // Then neither changes the saved binding
      for (const result of [direct, bulk]) {
        expect(result.is_error).toBe(true)
        expect(parsed(result).message).toContain(
          `Column "${column}" is unavailable in the chart results.`,
        )
      }
      expect(cellById(state, "c")?.interactions).toBeUndefined()
    },
  )

  it.each([false, true])(
    "validates click and highlight writes from authored settings without observing result rows (rows=%s)",
    async (populated) => {
      const sql = "SELECT ts, amount FROM readings"
      const chartConfig = {
        xColumn: "ts",
        queries: [{ type: "line" as const, yColumns: ["amount"] }],
      }
      const grid = {
        identity_columns: [],
        rules: [
          {
            kind: "value",
            column: "amount",
            op: "contains",
            text: "ten",
            color: "red",
          },
        ],
      }
      const click = { column: "optional_value", variable: "selected" }
      const { state } = mountLive(1, [
        cell("c", sql, {
          mode: "draw",
          chartConfig,
          result: {
            timestamp: 1,
            activeResultIndex: 0,
            results: [
              {
                type: "dql",
                query: sql,
                columns: [
                  { name: "ts", type: "TIMESTAMP" },
                  { name: "amount", type: "DOUBLE" },
                ],
                dataset: populated ? [["2026-01-01T00:00:00Z", 10]] : [],
                count: populated ? 1 : 0,
              },
            ],
          },
        }),
      ])
      const target = { buffer_id: 1, cell_id: "c" }
      const wire = parsed(
        await call("get_cell", target, SCHEMA_ONLY),
      ).chart_config
      const direct = await call(
        "set_cell_interactions",
        { ...target, click },
        SCHEMA_ONLY,
      )
      const highlighted = await call(
        "set_cell_highlight_config",
        { ...target, highlight_config: grid },
        SCHEMA_ONLY,
      )
      const bulk = await call(
        "apply_notebook_state",
        {
          buffer_id: 1,
          cells: [
            {
              id: "c",
              preserve_value: true,
              chart_config: wire,
              interactions: { click },
              highlight_config: grid,
            },
          ],
        },
        SCHEMA_ONLY,
      )
      for (const result of [direct, highlighted, bulk]) {
        expect(result.is_error, result.content).not.toBe(true)
        expect(result.content).toContain(READ_DETAILS_WITHHELD)
      }
      expect(cellById(state, "c")?.interactions?.click).toEqual(click)
      expect(cellById(state, "c")?.highlightConfig?.rules).toHaveLength(1)
    },
  )

  it.each([
    [
      { crosshair: null, zoom: true },
      { crosshair: "tooltip", zoom: true },
    ],
    [
      { crosshair: "line", zoom: null },
      { crosshair: "line", zoom: true },
    ],
    [
      { crosshair: null, zoom: null },
      { crosshair: "tooltip", zoom: true },
    ],
    [
      { crosshair: "off", zoom: false },
      { crosshair: "off", zoom: false },
    ],
  ])(
    "applies only the non-null chart_sync settings from %j",
    async (input, expected) => {
      // Given a notebook with both kinds of time-chart links enabled
      const { state } = mountLive(1, [cell("c")], {
        settings: { chartSync: { crosshair: "tooltip", zoom: true } },
      })

      // When an agent applies the notebook and supplies a partial or explicit setting
      const result = await call("apply_notebook_state", {
        buffer_id: 1,
        cells: [{ id: "c", preserve_value: true }],
        chart_sync: input,
      })

      // Then each null field retains the live notebook's value
      expect(result.is_error, result.content).toBeFalsy()
      expect(state.parts.settings.chartSync).toEqual(expected)
    },
  )

  it("set_notebook_chart_sync stores the setting and clears it when off", async () => {
    // Given
    const { state } = mountLive(1, [cell("c")])

    // When
    await call("set_notebook_chart_sync", {
      buffer_id: 1,
      crosshair: "tooltip",
      zoom: true,
    })

    // Then
    expect(state.parts.settings.chartSync).toEqual({
      crosshair: "tooltip",
      zoom: true,
    })

    // When turned off
    await call("set_notebook_chart_sync", {
      buffer_id: 1,
      crosshair: "off",
      zoom: false,
    })

    // Then
    expect(state.parts.settings.chartSync).toBeUndefined()
  })

  it("set_cell_chart_config with queries replaces a visual", async () => {
    // Given a cell drawing a visual
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        mode: "draw",
        chartConfig: { xColumn: null, queries: [], visual: { type: "gauge" } },
      }),
    ])

    // When the agent configures preset series
    await call("set_cell_chart_config", {
      buffer_id: 1,
      cell_id: "c",
      x_column: null,
      queries: [
        {
          type: "events",
          y_columns: null,
          ohlc: null,
          partition_by_column: null,
          axis: null,
          enabled: null,
          name: null,
          events: { time: "ts", end: null, label: "what", tone: null },
        },
      ],
      right_axis: null,
    })

    // Then
    const config = cellById(state, "c")?.chartConfig
    expect(config?.visual).toBeUndefined()
    expect(config?.queries[0]).toMatchObject({
      type: "events",
      events: { time: "ts", label: "what" },
    })
  })

  it("copies every Events column role through a chart patch and a full notebook apply", async () => {
    // Given a chart whose Events statement maps four distinct columns
    const events = {
      time: "started_at",
      end: "ended_at",
      label: "incident",
      tone: "severity",
    }
    const sql = "SELECT ts, reading FROM metrics; SELECT * FROM incidents"
    const { state } = mountLive(1, [
      cell("source", sql, {
        mode: "draw",
        chartConfig: {
          xColumn: "ts",
          queries: [null, { type: "events", yColumns: [], events }],
        },
      }),
      cell("target", sql, { mode: "draw" }),
    ])
    const readChart = async (id: string) =>
      parsed(await call("get_cell", { buffer_id: 1, cell_id: id }))
        .chart_config as Record<string, unknown>

    // When a client copies the saved chart to a second cell
    const saved = await readChart("source")
    const query = { type: "events", y_columns: [], events }
    expect(saved.queries).toMatchObject([null, query])
    const patch = await call("set_cell_chart_config", {
      buffer_id: 1,
      cell_id: "target",
      ...saved,
    })
    expect(patch.is_error, patch.content).not.toBe(true)
    const copy = await readChart("target")
    expect(copy).toEqual(saved)

    // Then a full apply can restore the same chart in a new cell
    const applied = await call("apply_notebook_state", {
      buffer_id: 1,
      cells: [{ value: sql, mode: "draw", chart_config: copy }],
    })
    expect(applied.is_error, applied.content).not.toBe(true)
    expect(await readChart(state.parts.cells[0].id)).toEqual(saved)
  })

  it("get_cell returns the dashboard fields in the wire shape", async () => {
    // Given
    mountLive(1, [
      cell("c", "SELECT 1", {
        mode: "draw",
        chartConfig: {
          xColumn: null,
          queries: [],
          custom: { option: { series: [] } },
        },
        formats: { p: { kind: "price", decimals: 2 } },
        interactions: { click: { variable: "s" } },
      }),
    ])

    // When
    const result = await call("get_cell", {
      buffer_id: 1,
      cell_id: "c",
      get_full_content: null,
    })

    // Then
    const details = parsed(result)
    expect(details.chart_config).toMatchObject({
      custom_option_json: '{"series":[]}',
    })
    expect(details.interactions).toEqual({
      click: { variable: "s", column: null },
    })
    expect(details.formats).toMatchObject([
      { column: "p", kind: "price", decimals: 2 },
    ])
  })

  it("reuses saved chart and highlight settings and automatic charts from either read tool", async () => {
    const chartConfig: NotebookCell["chartConfig"] = {
      xColumn: "task",
      singleQuery: 0,
      queries: [
        {
          type: "rangeBar",
          yColumns: [],
          range: { start: "start", end: "end" },
          roleColors: { range: "purple" },
        },
      ],
      leftAxis: { name: "Time spread", min: -20, max: 20 },
      rightAxis: { min: 0 },
      references: [{ type: "line", value: 10 }],
    }
    const { state } = mountLive(1, [
      cell("saved", "SELECT 1", { mode: "draw", chartConfig }),
      cell("auto", "SELECT 2", { mode: "draw" }),
    ])
    const configured = await call("set_cell_highlight_config", {
      buffer_id: 1,
      cell_id: "saved",
      highlight_config: {
        identity_columns: ["end"],
        rules: [
          { kind: "value", column: "end", op: "gt", value: 20, color: "red" },
          {
            kind: "newRow",
            column: null,
            enabled: false,
            color: "blue",
            display: "always",
          },
        ],
      },
    })
    expect(configured.is_error, configured.content).not.toBe(true)
    const readCell = async (cell_id: string) =>
      parsed(await call("get_cell", { buffer_id: 1, cell_id }))
    const saved = await readCell("saved")
    const auto = await readCell("auto")
    const notebook = parsed(await call("get_notebook_state", { buffer_id: 1 }))
    expect(saved.chart_config).toMatchObject({
      queries: [
        { role_colors: { band: null, range: "purple", box: null }, ohlc: null },
      ],
      visual: null,
      left_axis: { name: "Time spread", min: -20, max: 20 },
      right_axis: { name: null, min: 0, max: null },
      references: [
        { type: "line", value: 10, from: null, to: null, source: null },
      ],
    })
    expect(saved.highlight_config).toMatchObject({
      rules: [
        {
          kind: "value",
          value: 20,
          steps: null,
          high_color: null,
          threshold: null,
        },
        {
          kind: "newRow",
          column: null,
          enabled: false,
          color: "blue",
          display: "always",
        },
      ],
    })
    expect(auto).toMatchObject({ mode: "draw", chart_config: null })
    expect(notebook.cells).toMatchObject([
      {
        chart_config: saved.chart_config,
        highlight_config: saved.highlight_config,
      },
      { mode: "draw", chart_config: null },
    ])

    for (const source of [
      [saved, auto],
      notebook.cells as Record<string, unknown>[],
    ]) {
      const applied = await call("apply_notebook_state", {
        buffer_id: 1,
        cells: source.map(({ id, mode, chart_config, highlight_config }) => ({
          id,
          mode,
          chart_config,
          highlight_config,
          preserve_value: true,
        })),
      })
      expect(applied.is_error, applied.content).not.toBe(true)
      expect(cellById(state, "saved")?.chartConfig).toEqual(chartConfig)
      expect((await readCell("saved")).highlight_config).toEqual(
        saved.highlight_config,
      )
      expect(cellById(state, "auto")?.mode).toBe("draw")
      expect(cellById(state, "auto")?.chartConfig).toBeUndefined()
    }

    // Older bridge clients send the chart config without the new axis field.
    const { left_axis: _omitted, ...olderChart } = saved.chart_config as Record<
      string,
      unknown
    >
    const oldClient = await call("apply_notebook_state", {
      buffer_id: 1,
      cells: [
        { id: "saved", preserve_value: true, chart_config: olderChart },
        { id: "auto", preserve_value: true, chart_config: null },
      ],
    })
    expect(oldClient.is_error, oldClient.content).not.toBe(true)
    expect(cellById(state, "saved")?.chartConfig?.leftAxis).toEqual(
      chartConfig.leftAxis,
    )
  })

  it("sets or clears either axis independently and rejects reversed limits through notebook tools", async () => {
    // Given saved bounds on both axes
    const { state } = mountLive(1, [
      cell("c", "SELECT 1", {
        mode: "draw",
        chartConfig: {
          xColumn: null,
          queries: [],
          leftAxis: { min: 0 },
          rightAxis: { min: 20, max: 80 },
        },
      }),
    ])
    const target = { buffer_id: 1, cell_id: "c" }
    // When an invalid patch is followed by a valid patch for the left side
    const invalid = await call("set_cell_chart_config", {
      ...target,
      left_axis: { min: 10, max: 0 },
    })
    const patch = await call("set_cell_chart_config", {
      ...target,
      left_axis: { min: -10, max: 10 },
      right_axis: null,
    })
    // Then the right limits stay saved and the left limits can be reset on their own
    expect(parsed(invalid).message).toContain("Minimum must be below maximum")
    expect(patch.is_error, patch.content).not.toBe(true)
    expect(cellById(state, "c")?.chartConfig).toMatchObject({
      leftAxis: { min: -10, max: 10 },
      rightAxis: { min: 20, max: 80 },
    })
    const cleared = await call("set_cell_chart_config", {
      ...target,
      left_axis: { name: null, min: null, max: null },
    })
    expect(cleared.is_error, cleared.content).not.toBe(true)
    expect(cellById(state, "c")?.chartConfig).toMatchObject({
      leftAxis: {},
      rightAxis: { min: 20, max: 80 },
    })
  })

  it.each([
    ["schema only", { grantSchemaAccess: true, read: false, write: false }],
    ["none", { grantSchemaAccess: false, read: false, write: false }],
  ])(
    "get_cell withholds what a chart drew from an agent with %s access",
    async (_label, permissions: Permissions) => {
      // Given a draw cell whose gauge drew a result value
      mountLive(1, [cell("g", "SELECT 1", { mode: "draw" })])
      setRenderReport(1, "g", {
        kind: "visual",
        status: "drawn",
        drawn: { type: "gauge", value: 987654.321 },
        problems: [
          {
            message: 'column "v" is missing',
            structural: true,
            severity: "error",
          },
        ],
      })

      try {
        // When an agent without 'read' reads the cell
        const result = await dispatchTool(
          "get_cell",
          { buffer_id: 1, cell_id: "g", get_full_content: null },
          makeClient(),
          noopStatus,
          permissions,
          dqlValidator,
        )

        // Then it sees the problem and why `drawn` is withheld, not the value
        expect(parsed(result).render_report).toMatchObject({
          read_withheld: READ_DETAILS_WITHHELD,
          problems: [],
        })
        expect(result.content).not.toContain("987654")

        // And an agent with 'read' sees the value
        const read = parsed(
          await call("get_cell", { buffer_id: 1, cell_id: "g" }),
        )
        expect(read.render_report).toMatchObject({
          drawn: { type: "gauge", value: 987654.321 },
        })
      } finally {
        clearRenderReport(1, "g")
      }
    },
  )

  it("reports a newer saved Gauge result as awaiting redraw in an inactive notebook", async () => {
    const bufferId = 82
    const sql = "select reading from metrics"
    const visual = { type: "gauge", columns: { value: "reading" } } as const
    const gauge = cell("gauge", sql, {
      mode: "draw",
      lastRunStatus: "success",
      chartConfig: { xColumn: null, queries: [], visual },
    })
    const run = (timestamp: number, reading: number) => ({
      timestamp,
      activeResultIndex: 0,
      results: [
        {
          type: "dql" as const,
          query: sql,
          columns: [{ name: "reading", type: "INT" }],
          dataset: [[reading]],
          count: 1,
        },
      ],
    })
    const save = ({ timestamp, results }: ReturnType<typeof run>) =>
      saveCellSnapshot({
        bufferId,
        cellId: gauge.id,
        runToken: timestamp,
        savedAt: timestamp,
        results,
      })
    await db.buffers.put({
      id: bufferId,
      label: "Inactive notebook",
      value: "",
      position: 1,
      notebookViewState: { cells: [gauge] },
    })
    const original = run(100, 10)
    await save(original)
    setRenderReport(bufferId, gauge.id, {
      kind: "visual",
      visualConfig: visual,
      visualSource: visualReportSource(
        [sql],
        { ...gauge, result: original },
        undefined,
        () => undefined,
      ),
      status: "drawn",
      drawn: { type: "gauge", value: 10 },
      problems: [],
    })

    try {
      const inspect = async () =>
        parsed(
          await call("get_cell", { buffer_id: bufferId, cell_id: gauge.id }),
        )
      expect(await inspect()).toMatchObject({
        last_run_status: "success",
        render_report: { status: "drawn", drawn: { value: 10 } },
      })
      await save(run(101, 20))
      expect(await inspect()).toMatchObject({
        last_run_status: "success",
        render_report: { status: "waiting", drawn: {} },
      })
    } finally {
      clearRenderReport(bufferId, gauge.id)
    }
  })

  it("get_cell says whether a chart is drawn, pending or why not", async () => {
    // Given a draw cell whose chart is waiting for its query
    mountLive(1, [cell("w", "SELECT 1", { mode: "draw" })])
    setRenderReport(1, "w", {
      kind: "chart",
      status: "waiting",
      drawn: {},
      problems: [],
    })

    try {
      // When an agent reads the cell
      const waiting = parsed(
        await call("get_cell", { buffer_id: 1, cell_id: "w" }),
      )

      // Then its report says the draw is pending, not that it has no rows
      expect(waiting.render_report).toMatchObject({
        kind: "chart",
        status: "waiting",
        problems: [],
      })

      // And once the query fails, the report says so
      setRenderReport(1, "w", {
        kind: "chart",
        status: "failed",
        drawn: {},
        problems: [
          { message: "Query failed: table does not exist", severity: "error" },
        ],
      })
      const failed = parsed(
        await call("get_cell", { buffer_id: 1, cell_id: "w" }),
      )
      expect(failed.render_report).toMatchObject({
        status: "failed",
        problems: [{ message: "Query failed: table does not exist" }],
      })
    } finally {
      clearRenderReport(1, "w")
    }
  })

  it("signals notebook freshness immediately after apply_notebook_state commits even if post-commit read fails", async () => {
    // Given an unmounted background notebook read by two distinct conversations
    await db.buffers.put({
      id: 2,
      label: "Background NB",
      value: "",
      position: 1,
      notebookViewState: {
        cells: [cell("c1", "SELECT 1")],
      },
    })
    const convA = createNotebookFreshness(undefined, "conv-a")
    const convB = createNotebookFreshness(undefined, "conv-b")
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: 2 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convA },
      "conv-a",
    )
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: 2 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convB },
      "conv-b",
    )
    expect(convA.assertFresh(2)).toBe("fresh")

    // When convB commits apply_notebook_state and the post-commit readBasics() fails transiently
    let committed = false
    const origUpdate = db.buffers.update.bind(db.buffers)
    const origGet = db.buffers.get.bind(db.buffers)
    const updateSpy = vi
      .spyOn(db.buffers, "update")
      .mockImplementation((...args) =>
        origUpdate(...args).then((res) => {
          committed = true
          return res
        }),
      )
    const getSpy = vi.spyOn(db.buffers, "get").mockImplementation((...args) => {
      if (committed && !Dexie.currentTransaction) {
        getSpy.mockRestore()
        return origGet(...args).then(() => {
          throw new Error("transient post-commit read error")
        })
      }
      return origGet(...args)
    })

    try {
      const outcome = await dispatchTool(
        "apply_notebook_state",
        {
          buffer_id: 2,
          cells: [{ id: "c1", value: "SELECT 2" }],
        },
        makeClient(),
        noopStatus,
        ALL_GRANTED,
        dqlValidator,
        undefined,
        { notebookFreshness: convB },
        "conv-b",
      )

      // Then the post-commit error is reported, yet convA's freshness is invalidated while convB stays fresh
      expect(outcome.is_error).toBe(true)
      expect(convA.assertFresh(2)).toBe("not_fetched")
      expect(convB.assertFresh(2)).toBe("fresh")
    } finally {
      updateSpy.mockRestore()
      getSpy.mockRestore()
    }
  })

  it("invalidates other writers' notebook freshness when run_cell executes a cell", async () => {
    // Given a notebook read by two distinct conversations
    mountLive(1, [
      cell("c1", "SELECT 1"),
      cell("md", "# Notes", { type: "markdown" }),
    ])
    const convA = createNotebookFreshness(undefined, "conv-a")
    const convB = createNotebookFreshness(undefined, "conv-b")
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convA },
      "conv-a",
    )
    await dispatchTool(
      "get_notebook_state",
      { buffer_id: 1 },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convB },
      "conv-b",
    )
    expect(convA.assertFresh(1)).toBe("fresh")

    // When convB calls run_cell on a markdown cell (skipped without running)
    const skipped = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "md" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convB },
      "conv-b",
    )

    // Then convA's freshness baseline stays fresh
    expect(skipped.is_error).not.toBe(true)
    expect(convA.assertFresh(1)).toBe("fresh")

    // When convB executes a SQL cell via run_cell
    const ran = await dispatchTool(
      "run_cell",
      { buffer_id: 1, cell_id: "c1" },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convB },
      "conv-b",
    )

    // Then convA's freshness is invalidated and stale edits are rejected, while convB stays fresh
    expect(ran.is_error).not.toBe(true)
    expect(convA.assertFresh(1)).toBe("not_fetched")
    expect(convB.assertFresh(1)).toBe("fresh")
    const staleWrite = await dispatchTool(
      "apply_notebook_state",
      {
        buffer_id: 1,
        cells: [
          { id: "c1", preserve_value: true },
          { id: "md", preserve_value: true },
        ],
      },
      makeClient(),
      noopStatus,
      ALL_GRANTED,
      dqlValidator,
      undefined,
      { notebookFreshness: convA },
      "conv-a",
    )
    expect(staleWrite.is_error).toBe(true)
    expect(staleWrite.content).toContain("STATE_NOT_FETCHED")
  })
})
