// @vitest-environment jsdom
import "fake-indexeddb/auto"
import { renderComponent } from "../../test/component"
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { liveQuery } from "dexie"
import { QuestContext } from "../../providers/QuestProvider"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  useGlobalVariablesState,
  type GlobalVariablesActions,
  type GlobalVariablesState,
} from "../../scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { db } from "../../store/db"
import {
  getNotebookGlobals,
  replaceNotebookGlobals,
  whenGlobalsRead,
} from "../../store/notebookGlobals"
import {
  enqueueGlobalOptionsTask,
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  saveStoredOptions,
} from "../../store/notebookOptions"
import { keepListValues } from "../../scenes/Editor/Notebook/variables/keepListValues"
import type { NotebookVariable } from "../../store/notebook"
import {
  __resetNotebookAIBridgeForTests,
  registerNotebookAgentDeps,
} from "../notebooks/notebookAIBridge"
import {
  captureReadSeq,
  createNotebookFreshness,
  notebookGeneration,
} from "../notebooks/notebookFreshness"
import type { Client } from "../questdb/client"
import type { ModelToolsClient } from "../ai/aiAssistant"
import type { ValidateQueryResult } from "../questdb/types"
import { dispatchTool } from "./dispatch"
import { dispatchApplyGlobalVariables } from "./globalVariables"
import { ALL_DEFINITIONS, toolsForPermission } from "./tools"
import { DEFAULT_GRANTED } from "./permissions"
import { storedVariableToWire } from "./variablesWire"
import {
  prepareSharedVariables,
  readStoredGlobals,
  resolveHeadlessDeclareEntries,
} from "../notebooks/notebookVariableOptions"

const expression = (name: string, value: string): NotebookVariable => ({
  name,
  kind: "expression",
  value,
  valueAuthored: true,
})
const queryList = (name: string, query: string): NotebookVariable => ({
  name,
  kind: "list",
  source: { type: "query", query },
  sort: "none",
  multi: true,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
})
const valid = (query: string): ValidateQueryResult => ({
  query,
  columns: [{ name: "n", type: "INT" }],
  timestamp: -1,
})
const validate = vi.fn(
  (sql: string): Promise<ValidateQueryResult> =>
    Promise.resolve(
      sql.includes("@missing")
        ? { query: sql, error: "undeclared @missing", position: 0 }
        : sql.includes("INSERT")
          ? { query: sql, queryType: "INSERT" }
          : valid(sql),
    ),
)
const queryRaw = vi.fn((_sql: string, _options?: { variables?: string }) => ({
  queryId: "options",
  promise: Promise.resolve({
    type: "dql",
    columns: [{ name: "n", type: "INT" }],
    dataset: [[1]],
    count: 1,
  }),
}))
const invoke = (name: string, input: unknown, signal?: AbortSignal) =>
  dispatchTool(
    name,
    input,
    {} as ModelToolsClient,
    () => undefined,
    DEFAULT_GRANTED,
    validate,
    signal,
  )
const read = async () =>
  JSON.parse((await invoke("get_global_variables", {})).content) as {
    revision: number
    variables: unknown[]
  }
const apply = (
  variables: NotebookVariable[] | null,
  revision: number | null,
  signal?: AbortSignal,
) =>
  invoke(
    "apply_global_variables",
    {
      variables: variables?.map(storedVariableToWire) ?? null,
      expected_revision: revision,
      time_range: null,
    },
    signal,
  )

beforeEach(async () => {
  __resetNotebookAIBridgeForTests()
  await db.notebook_globals.clear()
  await db.notebook_options.clear()
  await db.buffers.clear()
  validate.mockClear()
  queryRaw.mockClear()
  registerNotebookAgentDeps({
    getQuest: () =>
      ({
        validateQuery: validate,
        queryRaw,
        abort: () => undefined,
      }) as unknown as Client,
  })
})

describe("global variable tools", () => {
  it("exposes both tools on AI and MCP with no notebook-id gate", () => {
    for (const surface of ["ai", "mcp"] as const) {
      const names = toolsForPermission(DEFAULT_GRANTED, surface).map(
        (t) => t.name,
      )
      expect(names).toContain("get_global_variables")
      expect(names).toContain("apply_global_variables")
    }
    const definition = ALL_DEFINITIONS.find(
      (d) => d.name === "apply_global_variables",
    )
    expect(definition?.inputSchema.properties.buffer_id).toBeUndefined()
    expect(definition?.inputSchema.required).toContain("expected_revision")
  })

  it("reads every global in reusable wire format, including conflicting names in saved notebooks", async () => {
    const list = queryList("g", "SELECT 1")
    await replaceNotebookGlobals([list, expression("other", "2")])
    await db.buffers.put({
      id: 1,
      label: "notebook",
      position: 0,
      value: "",
      notebookViewState: {
        cells: [],
        settings: { variables: [expression("g", "42")] },
      },
    })
    const snapshot = await read()
    expect(snapshot.revision).toBe(1)
    expect(snapshot.variables).toEqual([
      storedVariableToWire(list),
      storedVariableToWire(expression("other", "2")),
    ])
    expect(validate).not.toHaveBeenCalled()
    expect(queryRaw).not.toHaveBeenCalled()
  })

  it.each([
    {
      when: "before",
      labels: ["Other notebook"],
      message:
        'Variable rate: This variable is already defined in notebook "Other notebook".',
      hint: "Choose another name, or remove or rename the local variable in that notebook via apply_notebook_state, then retry.",
    },
    {
      when: "during",
      labels: ["Other notebook"],
      message:
        'Variable rate: This variable is already defined in notebook "Other notebook".',
      hint: "Choose another name, or remove or rename the local variable in that notebook via apply_notebook_state, then retry.",
    },
    {
      when: "before",
      labels: ["Trades", "FX"],
      message:
        'Variable rate: This variable is already defined in notebooks "Trades" and "FX".',
      hint: "Choose another name, or remove or rename the local variable in those notebooks via apply_notebook_state, then retry.",
    },
  ])(
    "rejects a global name saved in another notebook $when SQL validation ($labels)",
    async ({ when, labels, message, hint }) => {
      // Given
      const notebooks = labels.map((label, index) => ({
        id: index + 2,
        label,
        position: index,
        value: "",
        notebookViewState: {
          cells: [],
          settings: { variables: [expression("RATE", "2")] },
        },
      }))
      const seedNotebooks = () =>
        Promise.all(notebooks.map((notebook) => db.buffers.put(notebook)))
      if (when === "before") await seedNotebooks()
      else
        validate.mockImplementationOnce(async (sql) => {
          await seedNotebooks()
          return valid(sql)
        })

      // When
      const result = await apply([expression("rate", "5")], 0)

      // Then
      expect(result.is_error).toBe(true)
      expect(JSON.parse(result.content)).toEqual({
        error_code: "validation",
        message,
        hint,
      })
      expect(await getNotebookGlobals()).toBeNull()
      for (const notebook of notebooks) {
        expect(await db.buffers.get(notebook.id)).toEqual(notebook)
      }
      expect(validate).toHaveBeenCalledTimes(when === "before" ? 0 : 1)
    },
  )

  it("rejects repeated global names, ignoring case", async () => {
    // Given
    const variables = [expression("rate", "5"), expression("RATE", "2")]

    // When
    const result = await apply(variables, 0)

    // Then
    expect(result.is_error).toBe(true)
    expect((JSON.parse(result.content) as { message: string }).message).toBe(
      "Variable RATE: This variable is already defined.",
    )
    expect(await getNotebookGlobals()).toBeNull()
    expect(validate).not.toHaveBeenCalled()
  })

  it("preserves with null, creates/updates/deletes with full arrays, and clears with []", async () => {
    expect(
      (await apply([expression("g1", "1"), expression("g2", "2")], 0)).is_error,
    ).toBeFalsy()
    const snapshot = await read()
    const before = await getNotebookGlobals()
    const preserved = JSON.parse((await apply(null, null)).content) as unknown
    expect(preserved).toEqual({ applied: false })
    expect(await getNotebookGlobals()).toEqual(before)
    expect(
      (
        await apply(
          [expression("g1", "10"), expression("g3", "@g1 + 1")],
          snapshot.revision,
        )
      ).is_error,
    ).toBeFalsy()
    expect((await getNotebookGlobals())?.variables.map((v) => v.name)).toEqual([
      "g1",
      "g3",
    ])
    expect((await apply([], (await read()).revision)).is_error).toBeFalsy()
    expect((await read()).variables).toEqual([])
  })

  it("requires a revision for replacements and rejects stale clears", async () => {
    const missing = await apply([], null)
    expect(missing.is_error).toBe(true)
    expect(missing.content).toContain("state_not_fetched")
    await replaceNotebookGlobals([expression("user", "1")])
    const stale = await apply([], 0)
    expect(stale.is_error).toBe(true)
    expect(stale.content).toContain("state_stale")
    expect((await read()).variables).toHaveLength(1)
  })

  it("does not silently clear when the variables field is missing", async () => {
    await replaceNotebookGlobals([expression("keep", "1")])
    expect(
      (await invoke("apply_global_variables", { expected_revision: 1 }))
        .is_error,
    ).toBe(true)
    expect((await read()).variables).toHaveLength(1)
  })

  it.each([
    {
      variables: [expression("bad-name", "1")],
      message: "not a valid QuestDB identifier",
    },
    {
      variables: [expression("timeFrom", "1")],
      message:
        'variables[0].name "timeFrom" is reserved for the notebook time range (@timeFrom, @timeTo, @timeFilter). Set the notebook\'s time_range via apply_notebook_state instead.',
    },
    {
      variables: [expression("timeTo", "1")],
      message:
        'variables[0].name "timeTo" is reserved for the notebook time range (@timeFrom, @timeTo, @timeFilter). Set the notebook\'s time_range via apply_notebook_state instead.',
    },
    {
      variables: [expression("timeFilter", "1")],
      message:
        'variables[0].name "timeFilter" is reserved for the notebook time range (@timeFrom, @timeTo, @timeFilter). Set the notebook\'s time_range via apply_notebook_state instead.',
    },
    {
      variables: [expression("g", "1"), expression("g", "2")],
      message: "Variable g: This variable is already defined.",
    },
    {
      variables: [expression("g", "1, @injected := 2")],
      message: "Variable g shape check failed.",
    },
  ])(
    "rejects invalid definitions before any write or option execution",
    async ({ variables, message }) => {
      const before = await getNotebookGlobals()
      const result = await apply(variables, 0)
      expect(result.is_error).toBe(true)
      expect(
        (JSON.parse(result.content) as { message: string }).message,
      ).toContain(message)
      expect(await getNotebookGlobals()).toEqual(before)
      expect(queryRaw).not.toHaveBeenCalled()
    },
  )

  it("records a non-SELECT list error without executing the query", async () => {
    // Given
    const variables = [queryList("g", "INSERT INTO t VALUES (1)")]
    // When
    const result = await apply(variables, 0)
    // Then
    expect(result.is_error).toBeFalsy()
    expect(JSON.parse(result.content)).toMatchObject({
      variable_values: [
        {
          name: "g",
          error: expect.stringContaining("must be a SELECT") as string,
        },
      ],
    })
    expect(queryRaw).not.toHaveBeenCalled()
  })

  it("resolves a cold All list before its dependent expressions and notifies database subscribers", async () => {
    const changes: number[] = []
    const subscription = liveQuery(getNotebookGlobals).subscribe((row) =>
      changes.push(row?.revision ?? 0),
    )
    try {
      await vi.waitFor(() => expect(changes).toContain(0))
      const result = await apply(
        [
          queryList("a", "SELECT 1 AS n"),
          expression("b", "@a + 1"),
          expression("c", "@b + 1"),
        ],
        0,
      )
      expect(result.is_error).toBeFalsy()
      expect(
        validate.mock.calls.some(
          ([sql]) => sql.includes("@a := 1") && sql.includes("@c := @b + 1"),
        ),
      ).toBe(true)
      expect(queryRaw).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(changes).toContain(1))
      expect(
        (await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).map((row) => row.name),
      ).toEqual(["a"])
    } finally {
      subscription.unsubscribe()
    }
  })

  it("commits valid fetched values and reports dependent expression errors", async () => {
    await replaceNotebookGlobals([expression("keep", "1")])
    await saveStoredOptions({
      owner: GLOBAL_OPTIONS_OWNER,
      name: "cached",
      options: [{ value: "1", label: "1" }],
      fetchedAt: 1,
    })
    const result = await apply(
      [queryList("a", "SELECT 1 AS n"), expression("b", "@a + @missing")],
      1,
    )
    expect(result.is_error).toBeFalsy()
    // The reply repeats neither the definitions nor what the next read gives.
    expect(JSON.parse(result.content)).toEqual({
      applied: true,
      revision: 2,
      variable_values: [
        { name: "a", count: 1, fetched_at: expect.any(Number) as number },
        { name: "b", error: expect.stringContaining("@missing") as string },
      ],
    })
    expect(
      (await getNotebookGlobals())?.variables.map((variable) => variable.name),
    ).toEqual(["a", "b"])
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).map((row) => row.name),
    ).toEqual(["a"])
  })

  it.each([
    {
      what: "a value",
      value: "1",
      error: "The server did not check this value (HTTP 503).",
    },
    {
      what: "a long value",
      value: `'${"n".repeat(9_000)}'`,
      error: "This value is too long to send.",
    },
  ])(
    "saves $what whose check got HTTP 503, and says what that means",
    async ({ value, error }) => {
      // Given a server, or a proxy before it, that gives no verdict
      validate.mockRejectedValueOnce({ status: 503, statusText: "" })

      // When an agent adds it
      const result = await apply([expression("a", value)], 0)

      // Then
      expect(JSON.parse(result.content)).toEqual({
        applied: true,
        revision: 1,
        variable_values: [{ name: "a", error }],
      })
    },
  )

  it("rejects an edit that races validation, including a UI save", async () => {
    const baseline = (await read()).revision
    validate.mockImplementationOnce(async (sql) => {
      await replaceNotebookGlobals([expression("user", "42")])
      return valid(sql)
    })
    const result = await apply([expression("agent", "1")], baseline)
    expect(result.is_error).toBe(true)
    expect(result.content).toContain("state_stale")
    expect((await getNotebookGlobals())?.variables.map((v) => v.name)).toEqual([
      "user",
    ])
  })

  it("allows only one simultaneous replacement of the same revision", async () => {
    const results = await Promise.all([
      apply([expression("a", "1")], 0),
      apply([expression("b", "2")], 0),
    ])
    expect(results.filter((r) => !r.is_error)).toHaveLength(1)
    expect(
      results.filter((r) => r.content.includes("state_stale")),
    ).toHaveLength(1)
    expect((await read()).revision).toBe(1)
  })

  it.each([
    { store: "notebook_globals", isStored: false },
    { store: "notebook_options", isStored: true },
  ])(
    "stores the definitions whole, or says that the browser is full ($store)",
    async ({ store, isStored }) => {
      // Given shared variables, and a browser without room in one store
      const saved = [expression("keep", "1")]
      await replaceNotebookGlobals(saved)
      vi.spyOn(console, "warn").mockImplementation(() => undefined)
      const put = Reflect.get(IDBObjectStore.prototype, "put") as (
        ...args: unknown[]
      ) => IDBRequest<IDBValidKey>
      vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        if (this.name === store)
          throw new DOMException("The quota is exceeded.", "QuotaExceededError")
        return put.apply(this, args)
      })

      // When an agent without Read adds a list
      const list = queryList("a", "SELECT 1 AS n")
      const result = await dispatchTool(
        "apply_global_variables",
        {
          variables: [...saved, list].map(storedVariableToWire),
          expected_revision: 1,
          time_range: null,
        },
        {} as ModelToolsClient,
        () => undefined,
        { ...DEFAULT_GRANTED, read: false },
        validate,
      )

      // Then only the definitions decide: the values are read again next time
      expect(result.is_error === true, result.content).toBe(!isStored)
      if (!isStored) expect(result.content).toContain("persist_failed")
      expect((await getNotebookGlobals())?.variables).toEqual(
        isStored ? [...saved, list] : saved,
      )
      expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toEqual([])
    },
  )

  it.each([true, false])(
    "returns persist_failed instead of AbortError on a non-quota storage error (read: %s)",
    async (read) => {
      // Given saved globals and a non-quota IndexedDB write failure
      const saved = [expression("g1", "1")]
      await replaceNotebookGlobals(saved)
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
      const put = Reflect.get(IDBObjectStore.prototype, "put") as (
        ...args: unknown[]
      ) => IDBRequest<IDBValidKey>
      vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        if (this.name === "notebook_globals")
          throw new DOMException("Disk I/O error", "UnknownError")
        return put.apply(this, args)
      })

      // When apply_global_variables tries to replace the globals
      const result = await dispatchTool(
        "apply_global_variables",
        {
          variables: [storedVariableToWire(expression("g1", "2"))],
          expected_revision: 1,
          time_range: null,
        },
        {} as ModelToolsClient,
        () => undefined,
        { ...DEFAULT_GRANTED, read },
        validate,
      )

      // Then it returns structured persist_failed without blaming full storage or AbortError
      expect(result.is_error).toBe(true)
      const payload = JSON.parse(result.content) as {
        error_code: string
        message: string
      }
      expect(payload.error_code).toBe("persist_failed")
      expect(payload.message).toMatch(/browser storage error/i)
      expect(payload.message).toMatch(/nothing was changed/i)
      expect(payload.message).not.toMatch(/full|aborted/i)
      expect((await getNotebookGlobals())?.variables).toEqual(saved)
      expect(warn).toHaveBeenCalled()
    },
  )

  it("does not save an aborted validation", async () => {
    const controller = new AbortController()
    validate.mockImplementationOnce((sql) => {
      controller.abort()
      return Promise.resolve(valid(sql))
    })
    expect(
      (await apply([expression("a", "1")], 0, controller.signal)).is_error,
    ).toBe(true)
    expect(await getNotebookGlobals()).toBeNull()
  })

  it("uses a supplied range only for validation without writing a notebook range", async () => {
    const result = await invoke("apply_global_variables", {
      variables: [
        storedVariableToWire(
          queryList("a", "SELECT cast(@timeFrom as string) n"),
        ),
      ],
      expected_revision: 0,
      time_range: { from: "2025-01-01", to: "2025-01-02" },
    })
    expect(result.is_error).toBeFalsy()
    expect(queryRaw.mock.calls[0][1]?.variables).toContain("2025-01-01")
    expect(await db.buffers.count()).toBe(0)
  })

  it("invalidates affected global options and headless local dependents observe new globals", async () => {
    const list = queryList("local", "SELECT @g AS n")
    await replaceNotebookGlobals([expression("g", "1")])
    const quest = {
      validateQuery: validate,
      queryRaw,
      abort: () => undefined,
    } as unknown as Client
    const resolve = async () =>
      resolveHeadlessDeclareEntries({
        bufferId: 1,
        quest,
        settings: { variables: [list] },
        globals: await readStoredGlobals(),
        signal: new AbortController().signal,
      })
    await resolve()
    await saveStoredOptions({
      owner: GLOBAL_OPTIONS_OWNER,
      name: "g",
      options: [{ value: "1", label: "1" }],
      fetchedAt: 1,
    })
    expect((await apply([expression("g", "2")], 1)).is_error).toBeFalsy()
    expect(await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).toEqual([])
    await resolve()
    expect(queryRaw).toHaveBeenCalledTimes(2)
    expect(queryRaw.mock.calls[1][1]?.variables).toContain("@g := 2")
  })

  it("reads legacy rows at revision zero and advances them on replacement", async () => {
    await db.notebook_globals.put({
      id: "globals",
      variables: [expression("old", "1")],
    })
    expect((await read()).revision).toBe(0)
    expect((await apply([], 0)).is_error).toBeFalsy()
    expect((await read()).revision).toBe(1)
  })

  it.each(["stale", "failed"] as const)(
    "adopts freshly fetched options into a mounted provider when recovering a %s unchanged global",
    async (initialState) => {
      // Given a mounted provider with a stale or failed global list next to a healthy one
      const g = queryList("g", "SELECT v FROM t")
      const keep = queryList("keep", "SELECT v FROM steady")
      let failT = initialState === "failed"
      let tRows = ["BTC"]
      const listQueryRaw = vi.fn((sql: string) => ({
        queryId: "options",
        promise: Promise.resolve(
          sql.includes("FROM t")
            ? failT
              ? { type: "error", error: "t is busy" }
              : {
                  type: "dql",
                  columns: [{ name: "v", type: "SYMBOL" }],
                  dataset: tRows.map((row) => [row]),
                  count: tRows.length,
                }
            : {
                type: "dql",
                columns: [{ name: "v", type: "SYMBOL" }],
                dataset: [["USD"]],
                count: 1,
              },
        ),
      }))
      const quest = {
        validateQuery: validate,
        queryRaw: listQueryRaw,
        abort: () => undefined,
      } as unknown as Client
      registerNotebookAgentDeps({ getQuest: () => quest })
      await replaceNotebookGlobals([g, keep])

      let providerState!: GlobalVariablesState
      let providerActions!: GlobalVariablesActions
      const Probe = () => {
        providerState = useGlobalVariablesState()
        providerActions = useGlobalVariablesActions()
        return null
      }
      renderComponent(
        React.createElement(
          QuestContext.Provider,
          {
            value: { quest } as unknown as React.ContextType<
              typeof QuestContext
            >,
          },
          React.createElement(
            GlobalVariablesProvider,
            null,
            React.createElement(Probe),
          ),
        ),
      )

      const onSharedChanged = vi.fn()
      let detach!: () => void
      await waitFor(() => expect(providerActions).toBeDefined())
      act(() => {
        detach = providerActions.attachNotebook(1, {
          getTimeRange: () => undefined,
          onSharedChanged,
        })
      })
      try {
        if (initialState === "stale") {
          await waitFor(() => {
            expect(providerState.listOptions.g?.status).toBe("ready")
            expect(providerState.listOptions.keep?.status).toBe("ready")
          })
          failT = true
          act(() => providerActions.refreshOptions("g"))
          await waitFor(() => {
            expect(providerState.listOptions.g?.status).toBe("error")
            expect(
              providerState.listOptions.g?.options.map((o) => o.value),
            ).toEqual(["'BTC'"])
          })
          await waitFor(async () => {
            const rows = await loadStoredOptions(GLOBAL_OPTIONS_OWNER)
            expect(rows.find((row) => row.name === "g")?.stale).toBe(true)
          })
        } else {
          await waitFor(() => {
            expect(providerState.listOptions.g?.status).toBe("error")
            expect(providerState.listOptions.g?.options).toEqual([])
            expect(providerState.listOptions.keep?.status).toBe("ready")
          })
          expect(providerActions.getDeclareEntries()).toEqual([
            { name: "keep", value: "'USD'" },
          ])
        }

        // When QuestDB recovers and apply_global_variables keeps both globals at the same indices
        failT = false
        tRows = ["BTC", "ETH"]
        onSharedChanged.mockClear()
        listQueryRaw.mockClear()

        let result!: Awaited<ReturnType<typeof apply>>
        await act(async () => {
          result = await apply([g, keep], 1)
        })

        // Then the mounted provider adopts the fresh values, notifies notebooks, and skips healthy keep
        expect(result.is_error).toBeFalsy()
        expect(JSON.parse(result.content)).toEqual({
          applied: true,
          revision: 2,
          variable_values: [
            { name: "g", count: 2, fetched_at: expect.any(Number) as number },
          ],
        })
        expect(providerState.listOptions.g?.status).toBe("ready")
        expect(providerState.listOptions.g?.error).toBeUndefined()
        expect(
          providerState.listOptions.g?.options.map((o) => o.value),
        ).toEqual(["'BTC'", "'ETH'"])
        expect(providerState.errors).toEqual({})
        expect(providerActions.getDeclareEntries()).toEqual([
          { name: "g", value: "('BTC', 'ETH')" },
          { name: "keep", value: "'USD'" },
        ])
        expect(onSharedChanged).toHaveBeenCalled()
        expect(listQueryRaw).toHaveBeenCalledTimes(1)
        expect(listQueryRaw.mock.calls[0][0]).toBe("SELECT v FROM t")
      } finally {
        detach()
      }
    },
  )

  it.each([
    { kind: "Stop", reason: new DOMException("Aborted", "AbortError") },
    { kind: "deadline", reason: new Error("deadline exceeded") },
    { kind: "permission revocation", reason: new Error("permission revoked") },
  ])(
    "refuses global writes when $kind lands after the revision lookup inside replaceNotebookGlobals",
    async ({ reason }) => {
      // Given saved globals at revision 1, a fresh reader, and a signal that aborts
      // right after the transactional revision lookup before db.notebook_globals.put
      const saved = [expression("g", "1")]
      await replaceNotebookGlobals(saved)
      const otherFreshness = createNotebookFreshness(
        [[1, captureReadSeq(1)]],
        "chat-other",
      )
      const generationBefore = notebookGeneration()
      const controller = new AbortController()
      const originalGet = db.notebook_globals.get.bind(db.notebook_globals)
      let getCount = 0
      const getSpy = vi.spyOn(db.notebook_globals, "get").mockImplementation(((
        key: string,
      ) => {
        getCount += 1
        const result = originalGet(key)
        if (getCount === 2) {
          return result.then((row) => {
            controller.abort(reason)
            return row
          })
        }
        return result
      }) as typeof db.notebook_globals.get)
      const putSpy = vi.spyOn(db.notebook_globals, "put")

      try {
        // When apply_global_variables attempts to replace globals
        await expect(
          dispatchApplyGlobalVariables(
            {
              variables: [storedVariableToWire(expression("g", "2"))],
              expected_revision: 1,
              time_range: null,
            },
            validate,
            () => DEFAULT_GRANTED,
            controller.signal,
            "chat-writer",
          ),
        ).rejects.toMatchObject({ name: "AbortError" })

        // Then db.notebook_globals.put never runs, globals stay unchanged, and freshness stays intact
        expect(putSpy).not.toHaveBeenCalled()
        expect(await getNotebookGlobals()).toEqual({
          id: "globals",
          revision: 1,
          variables: saved,
        })
        expect(otherFreshness.assertFresh(1)).toBe("fresh")
        expect(notebookGeneration()).toBe(generationBefore)
      } finally {
        getSpy.mockRestore()
        putSpy.mockRestore()
      }
    },
  )

  it("does not write globals or invalidate freshness when read permission is revoked before commit", async () => {
    // Given saved globals at revision 1 and a read permission revoked during validation
    const saved = [expression("g", "1")]
    await replaceNotebookGlobals(saved)
    const otherFreshness = createNotebookFreshness(
      [[1, captureReadSeq(1)]],
      "chat-other",
    )
    const generationBefore = notebookGeneration()
    let canRead = true
    validate.mockImplementationOnce((sql) => {
      canRead = false
      return Promise.resolve(valid(sql))
    })
    const putSpy = vi.spyOn(db.notebook_globals, "put")

    try {
      // When apply_global_variables reaches the commit transaction after permission revocation
      await expect(
        dispatchApplyGlobalVariables(
          {
            variables: [storedVariableToWire(expression("g", "2"))],
            expected_revision: 1,
            time_range: null,
          },
          validate,
          () => ({ ...DEFAULT_GRANTED, read: canRead }),
          undefined,
          "chat-writer",
        ),
      ).rejects.toThrow()

      // Then no write occurs and notebook freshness is not invalidated
      expect(putSpy).not.toHaveBeenCalled()
      expect(await getNotebookGlobals()).toEqual({
        id: "globals",
        revision: 1,
        variables: saved,
      })
      expect(otherFreshness.assertFresh(1)).toBe("fresh")
      expect(notebookGeneration()).toBe(generationBefore)
    } finally {
      putSpy.mockRestore()
    }
  })

  it.each([
    { name: "QuotaExceededError", message: "The quota is exceeded." },
    { name: "UnknownError", message: "Disk I/O error" },
  ])(
    "produces zero freshness invalidation when a global write rolls back with $name",
    async ({ name, message }) => {
      // Given saved globals at revision 1 and an IndexedDB write failure on notebook_globals
      const saved = [expression("g", "1")]
      await replaceNotebookGlobals(saved)
      const otherFreshness = createNotebookFreshness(
        [[1, captureReadSeq(1)]],
        "chat-other",
      )
      const generationBefore = notebookGeneration()
      const warnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined)
      const originalPut = Reflect.get(IDBObjectStore.prototype, "put") as (
        ...args: unknown[]
      ) => IDBRequest<IDBValidKey>
      const putSpy = vi
        .spyOn(IDBObjectStore.prototype, "put")
        .mockImplementation(function (this: IDBObjectStore, ...args) {
          if (this.name === "notebook_globals")
            throw new DOMException(message, name)
          return originalPut.apply(this, args)
        })

      try {
        // When apply_global_variables fails to persist
        const result = await dispatchApplyGlobalVariables(
          {
            variables: [storedVariableToWire(expression("g", "2"))],
            expected_revision: 1,
            time_range: null,
          },
          validate,
          () => DEFAULT_GRANTED,
          undefined,
          "chat-writer",
        )

        // Then the tool returns persist_failed and freshness is untouched
        expect(result.is_error).toBe(true)
        expect(result.content).toContain("persist_failed")
        expect(await getNotebookGlobals()).toEqual({
          id: "globals",
          revision: 1,
          variables: saved,
        })
        expect(otherFreshness.assertFresh(1)).toBe("fresh")
        expect(notebookGeneration()).toBe(generationBefore)
      } finally {
        putSpy.mockRestore()
        warnSpy.mockRestore()
      }
    },
  )

  it("produces zero freshness invalidation on late conflict, stale revision, or failed UI pick", async () => {
    // Given saved globals at revision 1 and a mounted provider
    const saved = [expression("g", "1")]
    await replaceNotebookGlobals(saved)
    const quest = {
      validateQuery: validate,
      queryRaw,
      abort: () => undefined,
    } as unknown as Client
    let providerActions!: GlobalVariablesActions
    const Probe = () => {
      providerActions = useGlobalVariablesActions()
      return null
    }
    renderComponent(
      React.createElement(
        QuestContext.Provider,
        {
          value: { quest } as unknown as React.ContextType<typeof QuestContext>,
        },
        React.createElement(
          GlobalVariablesProvider,
          null,
          React.createElement(Probe),
        ),
      ),
    )
    await waitFor(() => expect(providerActions.getStored().revision).toBe(1))

    const freshness = createNotebookFreshness(
      [[1, captureReadSeq(1)]],
      "chat-other",
    )
    const generationBefore = notebookGeneration()

    // When a stale revision apply fails
    const staleResult = await dispatchApplyGlobalVariables(
      {
        variables: [storedVariableToWire(expression("g", "2"))],
        expected_revision: 0,
        time_range: null,
      },
      validate,
      () => DEFAULT_GRANTED,
      undefined,
      "chat-writer",
    )

    // And when a late local-name conflict rolls back inside storeChange
    validate.mockImplementationOnce(async (sql) => {
      await db.buffers.put({
        id: 2,
        label: "Other notebook",
        position: 0,
        value: "",
        notebookViewState: {
          cells: [],
          settings: { variables: [expression("rate", "1")] },
        },
      })
      return valid(sql)
    })
    const conflictResult = await dispatchApplyGlobalVariables(
      {
        variables: [
          storedVariableToWire(expression("g", "1")),
          storedVariableToWire(expression("rate", "5")),
        ],
        expected_revision: 1,
        time_range: null,
      },
      validate,
      () => DEFAULT_GRANTED,
      undefined,
      "chat-writer",
    )

    // And when a UI updateVariable write fails due to storage quota
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined)
    const originalPut = Reflect.get(IDBObjectStore.prototype, "put") as (
      ...args: unknown[]
    ) => IDBRequest<IDBValidKey>
    const putSpy = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === "notebook_globals")
          throw new DOMException("The quota is exceeded.", "QuotaExceededError")
        return originalPut.apply(this, args)
      })
    let picked = true
    try {
      await act(async () => {
        picked = await providerActions.updateVariable("g", (variable) =>
          variable.kind === "expression"
            ? { ...variable, value: "9" }
            : variable,
        )
      })
    } finally {
      putSpy.mockRestore()
      warnSpy.mockRestore()
    }

    // Then none of the failed writes invalidate freshness
    expect(staleResult.is_error).toBe(true)
    expect(conflictResult.is_error).toBe(true)
    expect(picked).toBe(false)
    expect(freshness.assertFresh(1)).toBe("fresh")
    expect(notebookGeneration()).toBe(generationBefore)
  })

  it("prevents stale revision N cache writes and live adoption from overwriting revision N+1", async () => {
    // Given a mounted provider with query list @g at revision 1
    const g1 = queryList("g", "SELECT 'V1' AS v")
    const g2 = queryList("g", "SELECT 'V2' AS v")
    const g3 = queryList("g", "SELECT 'V3' AS v")
    const listQueryRaw = vi.fn((sql: string) => {
      const value = sql.includes("'V3'")
        ? "V3"
        : sql.includes("'V2'")
          ? "V2"
          : "V1"
      return {
        queryId: "options",
        promise: Promise.resolve({
          type: "dql",
          columns: [{ name: "v", type: "SYMBOL" }],
          dataset: [[value]],
          count: 1,
        }),
      }
    })
    const quest = {
      validateQuery: validate,
      queryRaw: listQueryRaw,
      abort: () => undefined,
    } as unknown as Client
    registerNotebookAgentDeps({ getQuest: () => quest })
    await replaceNotebookGlobals([g1])

    let providerState!: GlobalVariablesState
    let providerActions!: GlobalVariablesActions
    const Probe = () => {
      providerState = useGlobalVariablesState()
      providerActions = useGlobalVariablesActions()
      return null
    }
    renderComponent(
      React.createElement(
        QuestContext.Provider,
        {
          value: { quest } as unknown as React.ContextType<typeof QuestContext>,
        },
        React.createElement(
          GlobalVariablesProvider,
          null,
          React.createElement(Probe),
        ),
      ),
    )

    await waitFor(() => {
      expect(providerState.listOptions.g?.status).toBe("ready")
      expect(providerState.listOptions.g?.options.map((o) => o.value)).toEqual([
        "'V1'",
      ])
    })

    // When revision 2 commits while global option persistence is blocked, and revision 3
    // commits before revision 2's cache write and live adoption can run
    let releaseQueue!: () => void
    const queueBarrier = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    void enqueueGlobalOptionsTask(() => queueBarrier)

    const rev2Promise = dispatchApplyGlobalVariables(
      {
        variables: [storedVariableToWire(g2)],
        expected_revision: 1,
        time_range: null,
      },
      validate,
      () => DEFAULT_GRANTED,
      undefined,
      "chat-a",
    )
    await waitFor(async () => {
      expect((await getNotebookGlobals())?.revision).toBe(2)
    })

    const rev3Promise = dispatchApplyGlobalVariables(
      {
        variables: [storedVariableToWire(g3)],
        expected_revision: 2,
        time_range: null,
      },
      validate,
      () => DEFAULT_GRANTED,
      undefined,
      "chat-b",
    )
    await waitFor(async () => {
      expect((await getNotebookGlobals())?.revision).toBe(3)
    })

    let results!: Array<{ content: string; is_error?: boolean }>
    await act(async () => {
      releaseQueue()
      results = await Promise.all([rev2Promise, rev3Promise])
    })

    // Then revision 3's options and live state prevail
    expect(results.every((r) => !r.is_error)).toBe(true)
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).find(
        (row) => row.name === "g",
      )?.options,
    ).toEqual([{ value: "'V3'", label: "V3" }])
    expect(providerState.listOptions.g?.options.map((o) => o.value)).toEqual([
      "'V3'",
    ])
    expect(providerActions.getDeclareEntries()).toEqual([
      { name: "g", value: "'V3'" },
    ])

    // And when a delayed revision 2 keepListValues and whenGlobalsRead finish strictly after revision 3
    const stalePrepared = await prepareSharedVariables(
      {
        quest,
        signal: new AbortController().signal,
        validateSql: validate,
        validateAll: true,
        changed: ["g"],
        force: new Set(["g"]),
      },
      [g2],
      undefined,
    )
    await keepListValues(GLOBAL_OPTIONS_OWNER, stalePrepared, false, {
      expectedGlobalsRevision: 2,
    })
    await act(async () => {
      await whenGlobalsRead(stalePrepared, 2)
    })

    // Then revision 3's cache and mounted live state remain untouched
    expect(
      (await loadStoredOptions(GLOBAL_OPTIONS_OWNER)).find(
        (row) => row.name === "g",
      )?.options,
    ).toEqual([{ value: "'V3'", label: "V3" }])
    expect(providerState.listOptions.g?.options.map((o) => o.value)).toEqual([
      "'V3'",
    ])
    expect(providerState.variables).toEqual([g3])
    expect(providerActions.getDeclareEntries()).toEqual([
      { name: "g", value: "'V3'" },
    ])
  })

  it("marks freshness stale on cross-tab and UI edits while keeping a local apply_global_variables writer fresh", async () => {
    // Given a mounted provider at revision 1 and freshness baselines for the writer, another chat, and MCP
    await replaceNotebookGlobals([expression("g", "1")])
    const quest = {
      validateQuery: validate,
      queryRaw,
      abort: () => undefined,
    } as unknown as Client
    let providerState!: GlobalVariablesState
    let providerActions!: GlobalVariablesActions
    const Probe = () => {
      providerState = useGlobalVariablesState()
      providerActions = useGlobalVariablesActions()
      return null
    }
    renderComponent(
      React.createElement(
        QuestContext.Provider,
        {
          value: { quest } as unknown as React.ContextType<typeof QuestContext>,
        },
        React.createElement(
          GlobalVariablesProvider,
          null,
          React.createElement(Probe),
        ),
      ),
    )
    await waitFor(() => {
      expect(providerActions.getStored().revision).toBe(1)
      expect(providerState.variables).toEqual([expression("g", "1")])
    })

    const writerFreshness = createNotebookFreshness(
      [[1, captureReadSeq(1)]],
      "chat-writer",
    )
    const otherFreshness = createNotebookFreshness(
      [[1, captureReadSeq(1)]],
      "chat-other",
    )
    const mcpFreshness = createNotebookFreshness([[1, captureReadSeq(1)]])

    // When a local apply_global_variables commits revision 2 and liveQuery observes it
    // before whenGlobalsRead finishes
    let releaseQueue!: () => void
    const queueBarrier = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    void enqueueGlobalOptionsTask(() => queueBarrier)

    const applyPromise = dispatchApplyGlobalVariables(
      {
        variables: [storedVariableToWire(expression("g", "2"))],
        expected_revision: 1,
        time_range: null,
      },
      validate,
      () => DEFAULT_GRANTED,
      undefined,
      "chat-writer",
    )

    await waitFor(() => {
      expect(providerState.variables).toEqual([expression("g", "2")])
    })
    expect(writerFreshness.assertFresh(1)).toBe("fresh")

    await act(async () => {
      releaseQueue()
      const result = await applyPromise
      expect(result.is_error).toBeFalsy()
    })

    // Then the writing chat remains fresh while other chats and MCP are invalidated
    expect(writerFreshness.assertFresh(1)).toBe("fresh")
    expect(otherFreshness.assertFresh(1)).toBe("not_fetched")
    expect(mcpFreshness.assertFresh(1)).toBe("not_fetched")

    // When another browser tab writes revision 3 directly to IndexedDB
    writerFreshness.recordRead(1, captureReadSeq(1))
    expect(writerFreshness.assertFresh(1)).toBe("fresh")
    await act(async () => {
      await replaceNotebookGlobals([expression("g", "3")], 2)
    })
    await waitFor(() => {
      expect(providerState.variables).toEqual([expression("g", "3")])
    })

    // Then the cross-tab update marks notebook freshness as stale
    expect(writerFreshness.assertFresh(1)).toBe("stale")

    // And when the user edits a global through GlobalVariablesProvider.updateVariable
    writerFreshness.recordRead(1, captureReadSeq(1))
    expect(writerFreshness.assertFresh(1)).toBe("fresh")
    await act(async () => {
      const updated = await providerActions.updateVariable("g", (variable) =>
        variable.kind === "expression" ? { ...variable, value: "4" } : variable,
      )
      expect(updated).toBe(true)
    })

    // Then the user edit also marks notebook freshness as stale
    expect(writerFreshness.assertFresh(1)).toBe("stale")
  })
})
