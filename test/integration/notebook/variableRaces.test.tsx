// @vitest-environment jsdom
// Changes that wait for the server while something else is saved.
import "fake-indexeddb/auto"
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import type { Buffer } from "../../../src/store/buffers"
import type {
  ListVariable,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
} from "../../../src/store/notebook"
import {
  getNotebookGlobals,
  replaceNotebookGlobals,
} from "../../../src/store/notebookGlobals"
import {
  loadStoredOptions,
  notebookOptionsOwner,
} from "../../../src/store/notebookOptions"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import type { Client } from "../../../src/utils/questdb/client"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { VariablesBar } from "../../../src/scenes/Editor/Notebook/variables/bar/VariablesBar"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  type GlobalVariablesActions,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      db.buffers.update(id, patch).then(() => undefined),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const list = (
  name: string,
  query: string,
  patch: Partial<ListVariable> = {},
): ListVariable => ({
  name,
  kind: "list",
  source: { type: "query", query },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
  ...patch,
})

let actions: NotebookActions
let globals: GlobalVariablesActions
const Probe = () => {
  actions = useNotebookActions()
  globals = useGlobalVariablesActions()
  return null
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 50)))
const optionsOf = (id: number) => loadStoredOptions(notebookOptionsOwner(id))
// The lists a notebook loads when it opens are in use.
const listsLoaded = async (id: number, count = 1) => {
  await waitFor(async () => expect(await optionsOf(id)).toHaveLength(count))
  await settle()
}
const viewOf = async (id: number) =>
  (await db.buffers.get(id))?.notebookViewState
const variablesOf = async (id: number) =>
  (await viewOf(id))?.settings?.variables
const storedGlobals = async () => (await getNotebookGlobals())?.variables
const button = (name: string | RegExp) => screen.getByRole("button", { name })

// Mounts a notebook on a server that answers at once, except for the requests
// `hold` names, which wait for release().
const mount = async (
  bufferId: number,
  settings: NotebookSettings,
  {
    cells = [{ id: "c", position: 0, value: "SELECT 1" }],
    hold,
    fail,
    values = () => ["A", "B"],
  }: {
    cells?: NotebookCell[]
    hold?: (sql: string, variables: string) => boolean
    fail?: (sql: string) => string | undefined
    values?: (sql: string, variables: string) => string[]
  } = {},
) => {
  let holding = hold !== undefined
  const held: Array<() => void> = []
  const answer = <T,>(
    [sql, variables]: [string, string],
    value: T,
    signal?: AbortSignal,
  ) =>
    new Promise<T>((resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      )
      if (holding && hold?.(sql, variables)) held.push(() => resolve(value))
      else resolve(value)
    })
  const sent: string[] = []
  const quest = {
    validateQuery: (query: string, signal?: AbortSignal) => {
      sent.push(query)
      const error = fail?.(query)
      return answer(
        [query, ""],
        error
          ? { query, error, position: 0 }
          : { query, columns: [], timestamp: -1 },
        signal,
      )
    },
    queryRaw: (query: string, { variables = "" } = {}) => {
      sent.push(query)
      const dataset = values(query, variables).map((value) => [value])
      return {
        queryId: `q${sent.length}`,
        promise: answer([query, variables], {
          type: Type.DQL,
          columns: [{ name: "v", type: "SYMBOL" }],
          dataset,
          count: dataset.length,
          timestamp: -1,
        }),
      }
    },
    abort: () => undefined,
  }
  const initialState = { cells, settings }
  await seedNotebookBuffer(bufferId, initialState)
  const context = {
    questExecution: new QueryExecutionManager(),
    quest,
  } as unknown as React.ContextType<typeof QuestContext>
  const mounted = renderWithRedux(
    <QuestContext.Provider value={context}>
      <GlobalVariablesProvider>
        <NotebookProvider bufferId={bufferId} initialState={initialState}>
          <VariablesDialog />
          <VariablesBar />
          <Probe />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })
  return {
    ...mounted,
    quest,
    sent,
    held,
    release: () =>
      act(async () => {
        holding = false
        held.splice(0).forEach((resolve) => resolve())
        await new Promise((r) => setTimeout(r, 50))
      }),
  }
}

const putGlobals = (variables: NotebookVariable[]) =>
  db.notebook_globals.put({ id: "globals", variables, revision: 1 })

beforeEach(async () => {
  await db.open()
  await Promise.all([
    db.buffers.clear(),
    db.notebook_globals.clear(),
    db.notebook_options.clear(),
  ])
})

it("saves a cell edit while a list still loads", async () => {
  // Given a notebook opened with a slow list query
  const slow = "SELECT slow FROM t"
  const server = await mount(
    9901,
    { variables: [list("sym", slow)] },
    { hold: (sql) => sql === slow },
  )
  await waitFor(() => expect(server.held).not.toHaveLength(0))

  // When the user edits a cell
  act(() => actions.updateCell("c", { value: "SELECT 2" }))

  // Then the edit is stored before the list has loaded
  await waitFor(async () =>
    expect((await viewOf(9901))?.cells[0].value).toBe("SELECT 2"),
  )
  expect(server.held).not.toHaveLength(0)

  // And once it has, both are
  await server.release()
  await listsLoaded(9901)
  expect((await viewOf(9901))?.cells[0].value).toBe("SELECT 2")
})

it("keeps a cell edit made while a picked value waits for a dependent list", async () => {
  // Given a list that depends on another
  const dependent = "SELECT v FROM t WHERE r = @region"
  let slow = false
  const server = await mount(
    9902,
    {
      variables: [list("region", "SELECT r FROM t"), list("sym", dependent)],
    },
    { hold: (sql) => slow && sql === dependent },
  )
  await listsLoaded(9902, 2)

  // When the user picks a region, and edits a cell before its lists loaded
  slow = true
  act(() => actions.setVariableValues({ region: "'A'" }))
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  act(() => actions.updateCell("c", { value: "SELECT 2" }))
  await waitFor(async () =>
    expect((await viewOf(9902))?.cells[0].value).toBe("SELECT 2"),
  )
  await server.release()

  // Then the pick is saved, and the edit with it
  await waitFor(async () =>
    expect((await variablesOf(9902))?.[0]).toMatchObject({
      selected: [{ value: "'A'", label: "A" }],
    }),
  )
  expect((await viewOf(9902))?.cells[0].value).toBe("SELECT 2")
})

it("keeps a global saved while a time range change waits for its lists", async () => {
  // Given a list that depends on the time range
  const byTime = "SELECT v FROM t WHERE @timeFilter"
  const [venue, region] = expressions({ venue: "'X'", region: "'EU'" })
  await putGlobals([venue])
  let slow = false
  const server = await mount(
    9903,
    {
      variables: [list("sym", byTime)],
      timeRange: { from: "now-1h", to: "now" },
    },
    { hold: (sql) => slow && sql === byTime },
  )
  await listsLoaded(9903)

  // When the range changes, and an agent adds a global before the list loaded
  slow = true
  act(() => {
    void actions.setTimeRange({ from: "now-1d", to: "now" })
  })
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  await act(() => replaceNotebookGlobals([venue, region], 1).then(() => {}))
  await waitFor(() => expect(globals.getVariables()).toHaveLength(2))
  await server.release()
  await waitFor(async () =>
    expect((await viewOf(9903))?.settings?.timeRange?.from).toBe("now-1d"),
  )

  // Then the console still has it, and so has storage after the next pick
  expect(globals.getVariables()).toEqual([venue, region])
  await act(() =>
    globals
      .updateVariable(
        "venue",
        (variable) => ({ ...variable, value: "'Y'" }) as NotebookVariable,
      )
      .then(() => undefined),
  )
  expect(await storedGlobals()).toEqual([{ ...venue, value: "'Y'" }, region])
})

it("loads a dependent list again for a global picked while an agent's change waits", async () => {
  // Given a list that depends on a global, whose values follow it
  const dependent = "SELECT v FROM t WHERE r = @region AND ts > @timeFrom"
  await putGlobals(expressions({ region: "'US'" }))
  let slow = false
  const server = await mount(
    9904,
    {
      variables: [list("sym", dependent)],
      timeRange: { from: "now-1h", to: "now" },
    },
    {
      hold: (sql, variables) =>
        slow && sql === dependent && variables.includes("'US'"),
      values: (_, variables) =>
        variables.includes("'EU'") ? ["DAX"] : ["SPX"],
    },
  )
  await listsLoaded(9904)
  const stored = async () =>
    (await optionsOf(9904)).map(({ options }) =>
      options.map(({ label }) => label),
    )
  expect(await stored()).toEqual([["SPX"]])

  // When an agent changes the time range, which loads the list again, and the
  // user picks another region before that answers
  slow = true
  const applying = dispatchTool(
    "apply_notebook_state",
    {
      buffer_id: 9904,
      variables: null,
      time_range: { from: "now-1d", to: "now" },
      cells: [{ id: "c", preserve_value: true }],
    },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read: true, write: true },
    server.quest.validateQuery,
  )
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  act(() => actions.setVariableValues({ region: "'EU'" }))
  await waitFor(async () =>
    expect((await storedGlobals())?.[0]).toMatchObject({ value: "'EU'" }),
  )
  await waitFor(async () => expect(await stored()).toEqual([["DAX"]]))
  await server.release()
  expect((await applying).is_error).toBeFalsy()
  await settle()

  // Then the list holds the values of the region picked
  expect((await viewOf(9904))?.settings?.timeRange?.from).toBe("now-1d")
  expect(await stored()).toEqual([["DAX"]])
  expect(
    actions.getDeclareEntries().find(({ name }) => name === "sym")?.value,
  ).toBe("'DAX'")
})

const removeGlobalInDialog = async (name: string) => {
  fireEvent.click(button(/^Variables/))
  const dialog = await screen.findByRole("dialog")
  const row = within(dialog)
    .getByText(`@${name}`)
    .closest<HTMLElement>("[data-hook='variable-row']")!
  fireEvent.click(row.querySelector("[data-hook='variable-delete']")!)
  fireEvent.click(button("Apply"))
}

it("writes the copies of a removed global only with the change itself", async () => {
  // Given a global another notebook uses, and a slow check
  const [symbol, venue] = expressions({ symbol: "'EURUSD'", venue: "'LMAX'" })
  await putGlobals([symbol, venue])
  await seedNotebookBuffer(9906, {
    cells: [{ id: "x", position: 0, value: "SELECT @symbol" }],
    settings: { variables: [] },
  })
  let slow = false
  const server = await mount(9905, { variables: [] }, { hold: () => slow })
  await settle()

  // When the user removes it, copies it there, and cancels during the check
  await removeGlobalInDialog("symbol")
  slow = true
  fireEvent.click(await screen.findByText("Copy to those notebooks"))
  await waitFor(() => expect(server.held).not.toHaveLength(0))
  fireEvent.click(button("Cancel"))
  await server.release()

  // Then nothing changed anywhere
  expect(await storedGlobals()).toEqual([symbol, venue])
  expect(await variablesOf(9906)).toEqual([])

  // And when the user lets it finish, both change
  await removeGlobalInDialog("symbol")
  fireEvent.click(await screen.findByText("Copy to those notebooks"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(await storedGlobals()).toEqual([venue])
  expect(await variablesOf(9906)).toEqual([symbol])
})

it("keeps the dialog open with the reason when the server rejects a value", async () => {
  // Given a variable that works
  const [saved] = expressions({ a: "1" })
  const reason = "unbalanced 'case'"
  await mount(
    9907,
    { variables: [saved, ...expressions({ b: "2" })] },
    { fail: (sql) => (sql.includes("@a := case") ? reason : undefined) },
  )
  await settle()
  fireEvent.click(button(/^Variables/))
  await screen.findByRole("dialog")

  // When the user applies a value the server rejects
  fireEvent.change(screen.getByLabelText("Value"), {
    target: { value: "case when true then 1" },
  })
  fireEvent.click(screen.getByText("@b"))
  fireEvent.click(button("Apply"))

  // Then the dialog shows it on that variable, and the old value stays
  expect(await screen.findByText(`@a: ${reason}`)).toBeVisible()
  expect(screen.getByLabelText("Value")).toHaveValue("case when true then 1")
  expect((await variablesOf(9907))?.[0]).toEqual(saved)

  // And a corrected value applies
  fireEvent.change(screen.getByLabelText("Value"), { target: { value: "3" } })
  fireEvent.click(button("Apply"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect((await variablesOf(9907))?.[0]).toMatchObject({ value: "3" })
})

it("offers the values of a list that has nothing selected yet", async () => {
  // Given a list without All and without a selection
  await mount(9908, {
    variables: [
      list("sym", "SELECT v FROM t", { includeAll: false, selected: [] }),
    ],
  })
  const picker = await screen.findByRole("button", { name: "@sym" })
  await settle()

  // When the user opens its picker
  fireEvent.pointerDown(picker)
  fireEvent.click(picker)

  // Then it asks for a value and offers those of the query
  expect(await screen.findByText("Select at least one value.")).toBeVisible()
  expect(screen.queryByText("No matching values")).toBeNull()
  expect(
    (await loadStoredOptions(notebookOptionsOwner(9908)))[0].options,
  ).toEqual([
    { value: "'A'", label: "A" },
    { value: "'B'", label: "B" },
  ])
})
