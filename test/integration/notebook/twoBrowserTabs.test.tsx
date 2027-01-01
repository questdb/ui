// @vitest-environment jsdom
// Notebook edits made in different tabs sharing the same database.
import "fake-indexeddb/auto"
import React from "react"
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ToastContainer } from "../../../src/components/Toast"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import type { NotebookVariable } from "../../../src/store/notebook"
import {
  getNotebookGlobals,
  replaceNotebookGlobals,
} from "../../../src/store/notebookGlobals"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookVariablesState,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { importNotebookVariables } from "../../../src/scenes/Editor/Monaco/importTabs"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import { normalizeVariables } from "../../../src/scenes/Editor/Notebook/variables/normalizeVariables"
import { createListVariable } from "../../../src/scenes/Editor/Notebook/variables/variableDrafts"
import { enqueueBufferTask } from "../../../src/utils/notebooks/notebookBufferQueue"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import type { Client } from "../../../src/utils/questdb/client"
import { GlobalVariablesProvider } from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      bufferStore.update(id, patch),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const HERE = 9931
const OTHER = 9932
const [sym] = expressions({ sym: "'EURUSD'" })
const [local] = expressions({ sym: "'GBPUSD'" })
const [side] = expressions({ side: "'BUY'" })

const seed = (id: number, variables: NotebookVariable[]) =>
  seedNotebookBuffer(id, {
    cells: [{ id: "c", position: 0, value: "SELECT @sym, @side" }],
    settings: { variables },
  })
const variablesOf = async (id: number) =>
  (await db.buffers.get(id))?.notebookViewState?.settings?.variables
const byHook = (hook: string) => {
  const found = document.querySelector<HTMLElement>(`[data-hook="${hook}"]`)
  if (!found) throw new Error(`${hook} is not there`)
  return found
}

// Each tab has its own React tree. They share only the database.
const openTab = async (
  id: number,
  dialog = false,
  validateQuery = (query: string) =>
    Promise.resolve({ query, columns: [], timestamp: -1 }),
) => {
  let actions!: NotebookActions
  let pending = true
  const Probe = () => {
    actions = useNotebookActions()
    pending = useNotebookVariablesState().variablesPending
    return null
  }
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: {
      validateQuery,
      abort: () => undefined,
    },
  } as unknown as React.ContextType<typeof QuestContext>
  const initialState = (await db.buffers.get(id))!.notebookViewState!
  renderWithRedux(
    <QuestContext.Provider value={context}>
      <GlobalVariablesProvider>
        <NotebookProvider bufferId={id} initialState={initialState}>
          {dialog && <VariablesDialog />}
          <Probe />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  await waitFor(() => expect(pending).toBe(false))
  return () => actions
}

beforeEach(async () => {
  await db.open()
  await Promise.all([
    db.buffers.clear(),
    db.notebook_globals.clear(),
    db.notebook_options.clear(),
  ])
})

const viewOf = async () => (await db.buffers.get(HERE))!.notebookViewState!
const messages = () =>
  screen.queryAllByRole("alert").map(({ textContent }) => textContent)

// Stores what waits for the debounce, as leaving the page does.
const flush = () =>
  act(async () => {
    window.dispatchEvent(new Event("pagehide"))
    await enqueueBufferTask(HERE, () => undefined)
  })

it("writes only a changed time range, even with a pending cell edit", async () => {
  // Given a notebook with a time range
  const range = { from: "now-5m", to: "now" }
  await seedNotebookBuffer(HERE, {
    cells: [{ id: "c", position: 0, value: "SELECT 1" }],
    settings: { timeRange: range, layoutMode: "grid" },
  })
  const tab = await openTab(HERE)

  // When its preset is selected again, nothing is written
  const written = vi.fn()
  db.buffers.hook("updating", written)
  try {
    await act(() => tab().setTimeRange(range))
    expect(written).not.toHaveBeenCalled()
  } finally {
    db.buffers.hook("updating").unsubscribe(written)
  }

  // And when a different range is picked with an edit still pending
  const next = { from: "now-1h", to: "now" }
  act(() => tab().updateCell("c", { value: "SELECT 2" }))
  await act(() => tab().setTimeRange(next))

  // Then both are stored, and the debounced edit keeps the range
  const isStored = async () => {
    const { cells, settings } = await viewOf()
    expect(settings).toEqual({ timeRange: next, layoutMode: "grid" })
    expect(cells.map(({ value }) => value)).toEqual(["SELECT 2"])
  }
  await isStored()
  await flush()
  await isStored()
})

it("stores the whole notebook of the tab that saves last, without a word", async () => {
  // Given one notebook in two tabs
  await replaceNotebookGlobals(expressions({ region: "'EU'" }))
  await seedNotebookBuffer(HERE, {
    cells: [
      { id: "c", position: 0, value: "SELECT 1" },
      { id: "d", position: 1, value: "SELECT 2" },
    ],
    settings: { variables: [side] },
  })
  renderWithRedux(<ToastContainer />)
  const [one, two] = [await openTab(HERE), await openTab(HERE)]
  const stored = async () => {
    const { cells, settings } = await viewOf()
    return { cells: cells.map(({ value }) => value), ...settings }
  }

  // When the first one changes a cell, a variable, the range and a shared one
  const timeRange = { from: "now-1h", to: "now" }
  await act(async () => {
    one().updateCell("c", { value: "SELECT 11" })
    one().setVariableValues({ side: "'SELL'", region: "'US'" })
    await one().setTimeRange(timeRange)
  })
  await flush()
  const first = {
    cells: ["SELECT 11", "SELECT 2"],
    variables: expressions({ side: "'SELL'" }),
    timeRange,
  }
  expect(await stored()).toEqual(first)

  // Then only the shared one changes in the other tab
  await waitFor(() =>
    expect(two().getDeclareEntries()).toEqual([
      { name: "region", value: "'US'" },
      { name: "side", value: "'BUY'" },
    ]),
  )

  // And each save after that stores the notebook that its tab shows
  act(() => two().updateCell("d", { value: "SELECT 22" }))
  await flush()
  expect(await stored()).toEqual({
    cells: ["SELECT 1", "SELECT 22"],
    variables: [side],
  })
  act(() => one().updateCell("d", { value: "SELECT 222" }))
  await flush()
  const last = { ...first, cells: ["SELECT 11", "SELECT 222"] }
  expect(await stored()).toEqual(last)
  expect(messages()).toEqual([])

  // And a tab that opens it has all of that
  const again = await openTab(HERE)
  expect({
    cells: again()
      .getCellsSnapshot()
      .map(({ value }) => value),
    ...again().getSettings(),
  }).toEqual(last)
})

const accept = (query: string) =>
  Promise.resolve({ query, columns: [], timestamp: -1 })
const agentOf = (read: boolean) => async (name: string, input: object) => {
  let result!: Awaited<ReturnType<typeof dispatchTool>>
  await act(async () => {
    result = await dispatchTool(
      name,
      { buffer_id: HERE, ...input },
      {} as Parameters<typeof dispatchTool>[2],
      () => undefined,
      { grantSchemaAccess: true, read, write: false },
      accept,
    )
  })
  return JSON.parse(result.content) as Record<string, unknown>
}

it.each(
  [
    {
      what: "a notebook that another tab closed",
      meanwhile: () => db.buffers.update(HERE, { archived: true }),
      answer: {
        error_code: "archived",
        hint: expect.stringContaining("restore_tab") as string,
      },
    },
    {
      what: "a notebook that another tab deleted",
      meanwhile: () => db.buffers.delete(HERE),
      answer: {
        error_code: "deleted",
        hint: expect.stringContaining("no longer exists") as string,
      },
    },
  ].flatMap((testCase) => [true, false].map((read) => ({ read, ...testCase }))),
)(
  "tells an agent why it cannot change $what (Read: $read)",
  async ({ meanwhile, read, answer }) => {
    // Given the agent's tab, and a change that it does not know of
    await seed(HERE, [side])
    await openTab(HERE)
    await act(async () => {
      await meanwhile()
    })
    const before = await db.buffers.get(HERE)
    const quest = { validateQuery: accept }
    registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })

    // When the agent changes the variable, the time range and a cell
    const result = await agentOf(read)("apply_notebook_state", {
      variables: [{ name: "side", value: "'HOLD'" }],
      time_range: { from: "now-1h", to: "now" },
      cells: [{ id: "c", value: "SELECT 2" }],
    })

    // Then it learns the cause, without a value, and nothing is saved
    expect(result).toMatchObject(answer)
    expect(JSON.stringify(result)).not.toMatch(/SELL|BUY|7d/)
    expect(await db.buffers.get(HERE)).toEqual(before)
  },
)

it("saves the first cell and range of a new empty notebook", async () => {
  // Given a notebook with no saved cells or settings
  await seedNotebookBuffer(HERE, { cells: [] })
  const tab = await openTab(HERE)

  // When the first SQL and range are entered together
  const timeRange = { from: "now-1h", to: "now" }
  act(() => {
    tab().addCell(undefined, "SELECT 1")
  })
  await act(() => tab().setTimeRange(timeRange))

  // Then the resulting document has both changes
  const stored = (await db.buffers.get(HERE))!.notebookViewState!
  expect(stored.settings?.timeRange).toEqual(timeRange)
  expect(stored.cells.map(({ value }) => value)).toEqual(["SELECT 1"])
})

const promoteSym = async () => {
  await openTab(OTHER, true)
  fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
  await screen.findByRole("dialog")
  const scope = byHook("variable-scope")
  scope.focus()
  fireEvent.keyDown(scope, { key: "Enter" })
  fireEvent.click(await waitFor(() => byHook("variable-scope-global")))
}

it("asks again before overriding a local added while the warning was open", async () => {
  // Given a promotion whose warning names just the first notebook
  await seed(HERE, [local, side])
  await seed(OTHER, [sym])
  await promoteSym()
  fireEvent.click(screen.getByRole("button", { name: "Apply" }))
  expect(await screen.findByRole("alertdialog")).toHaveTextContent(
    "@sym in Notebook",
  )

  // When another writer adds a same-name local and the old warning is confirmed
  const added = expressions({ SYM: "'USDJPY'" })
  await seed(9933, added)
  await db.buffers.update(9933, { label: "New notebook" })
  fireEvent.click(screen.getByRole("button", { name: "Override" }))

  // Then no change is saved until both notebooks have been confirmed
  expect(
    await screen.findByText("@sym in Notebook, New notebook"),
  ).toBeVisible()
  expect(screen.getByRole("alertdialog")).toHaveTextContent(
    "Local variables changed",
  )
  expect(await getNotebookGlobals()).toBeNull()
  expect(await variablesOf(OTHER)).toEqual([sym])
  expect(await variablesOf(HERE)).toEqual([local, side])
  expect(await variablesOf(9933)).toEqual(added)
  fireEvent.click(screen.getByRole("button", { name: "Override" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect((await getNotebookGlobals())?.variables).toEqual([sym])
  expect(await variablesOf(HERE)).toEqual([side])
  expect(await variablesOf(9933)).toEqual([])
})

it("blocks a stale promotion when another tab adds a global while OverrideLocalsDialog is open, and recovers on reload", async () => {
  // Given an Apply that asks before it overrides the variable of a notebook
  await seed(HERE, [local, side])
  await seed(OTHER, [sym])
  await seed(9933, [])
  await promoteSym()
  fireEvent.click(screen.getByRole("button", { name: "Apply" }))
  await screen.findByRole("alertdialog")

  // When another tab stores a shared @side, which a third notebook reads, and
  // the user confirms after that
  const theirs = expressions({ side: "'SELL'" })
  await act(() => replaceNotebookGlobals(theirs).then(() => undefined))
  fireEvent.click(screen.getByRole("button", { name: "Override" }))

  // Then no spurious demotion dialog opens, and nothing is overwritten
  const dialog = screen.getByRole("dialog")
  expect(
    await within(dialog).findByText(/Global variables changed elsewhere/),
  ).toBeVisible()
  expect(screen.queryByRole("alertdialog")).toBeNull()
  expect(within(dialog).getByRole("button", { name: "Apply" })).toBeDisabled()
  expect((await getNotebookGlobals())?.variables).toEqual(theirs)
  expect(await variablesOf(HERE)).toEqual([local, side])
  expect(await variablesOf(OTHER)).toEqual([sym])
  expect(await variablesOf(9933)).toEqual([])

  // When the user reloads globals, promotes @sym again and confirms Override
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Reload globals" }),
  )
  await waitFor(() =>
    expect(
      within(byHook("variables-global-section")).getByText("@side"),
    ).toBeVisible(),
  )
  fireEvent.click(
    within(byHook("variables-notebook-section")).getByText("@sym"),
  )
  const scope = byHook("variable-scope")
  scope.focus()
  fireEvent.keyDown(scope, { key: "Enter" })
  fireEvent.click(await waitFor(() => byHook("variable-scope-global")))
  fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
  fireEvent.click(await screen.findByRole("button", { name: "Override" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  // Then both globals are kept and only HERE's overridden @sym is removed
  expect((await getNotebookGlobals())?.variables).toEqual([...theirs, sym])
  expect(await variablesOf(HERE)).toEqual([side])
  expect(await variablesOf(OTHER)).toEqual([])
  expect(await variablesOf(9933)).toEqual([])
})

const PRICING = 9933
const REPLACED_ORDERS = 9934
const [desk, updatedDesk, sellSide] = expressions({
  desk: "'US'",
  updatedDesk: "'EU'",
  side: "'SELL'",
})
const euDesk: NotebookVariable = { ...updatedDesk, name: "desk" }

const seedLabeled = async (id: number, label: string, sql: string) => {
  await seedNotebookBuffer(id, {
    cells: [{ id: "c", position: 0, value: sql }],
    settings: { variables: [] },
  })
  await db.buffers.update(id, { label })
}

it.each(
  (
    [
      {
        what: "a reference added while the warning was open",
        pricingSql: "SELECT 1",
        meanwhile: () =>
          db.buffers.update(PRICING, {
            "notebookViewState.cells": [
              { id: "c", position: 0, value: "SELECT @desk" },
            ],
          }),
        updated: ["@desk in Orders, Pricing"],
        ordersId: HERE,
        afterOrders: (copy: boolean) => (copy ? [desk] : []),
        afterPricing: (copy: boolean) => (copy ? [desk] : []),
      },
      {
        what: "a notebook replaced with another of the same name",
        pricingSql: "SELECT 1",
        meanwhile: async () => {
          await db.buffers.delete(HERE)
          await seedLabeled(REPLACED_ORDERS, "Orders", "SELECT @desk")
        },
        updated: ["@desk in Orders"],
        ordersId: REPLACED_ORDERS,
        afterOrders: (copy: boolean) => (copy ? [desk] : []),
        afterPricing: () => [],
      },
    ] as const
  ).flatMap((scenario) =>
    (["Copy to those notebooks", "Remove anyway"] as const).map((answer) => ({
      ...scenario,
      answer,
    })),
  ),
)(
  "asks again before $answer after $what",
  async ({
    pricingSql,
    meanwhile,
    updated,
    ordersId,
    afterOrders,
    afterPricing,
    answer,
  }) => {
    // Given Editor, Orders reading @desk, Pricing, and shared @desk
    await replaceNotebookGlobals([desk])
    await seedLabeled(OTHER, "Editor", "SELECT 1")
    await seedLabeled(HERE, "Orders", "SELECT @desk")
    await seedLabeled(PRICING, "Pricing", pricingSql)
    await openTab(OTHER, true)
    fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
    const dialog = await screen.findByRole("dialog")

    // When the user deletes @desk and another tab changes notebook references
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete desk" }))
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "@desk in Orders",
    )
    await act(async () => {
      await meanwhile()
    })
    fireEvent.click(screen.getByText(answer))

    // Then nothing is saved until the updated reference list is confirmed
    const warning = await screen.findByRole("alertdialog")
    expect(warning).toHaveTextContent(
      "Global variables or the notebooks using them changed",
    )
    for (const line of updated) expect(warning).toHaveTextContent(line)
    expect((await getNotebookGlobals())?.variables).toEqual([desk])
    expect(await variablesOf(ordersId)).toEqual([])
    expect(await variablesOf(PRICING)).toEqual([])

    fireEvent.click(within(warning).getByText(answer))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    const isCopy = answer === "Copy to those notebooks"
    expect((await getNotebookGlobals())?.variables).toEqual([])
    expect(await variablesOf(ordersId)).toEqual(afterOrders(isCopy))
    expect(await variablesOf(PRICING)).toEqual(afterPricing(isCopy))
  },
)

it.each(
  (
    [
      {
        what: "a global added while DemoteGlobalsDialog was open",
        meanwhile: () => replaceNotebookGlobals([desk, sellSide]),
        expectedGlobals: [desk, sellSide],
      },
      {
        what: "a removed global changed while DemoteGlobalsDialog was open",
        meanwhile: () => replaceNotebookGlobals([euDesk]),
        expectedGlobals: [euDesk],
      },
    ] as const
  ).flatMap((scenario) =>
    (["Copy to those notebooks", "Remove anyway"] as const).map((answer) => ({
      ...scenario,
      answer,
    })),
  ),
)(
  "blocks $answer after $what without overwriting globals or prompting for unseen globals",
  async ({ meanwhile, expectedGlobals, answer }) => {
    // Given Editor, Orders reading @desk, Pricing reading @side, and shared @desk
    await replaceNotebookGlobals([desk])
    await seedLabeled(OTHER, "Editor", "SELECT 1")
    await seedLabeled(HERE, "Orders", "SELECT @desk")
    await seedLabeled(PRICING, "Pricing", "SELECT @side")
    await openTab(OTHER, true)
    fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
    const dialog = await screen.findByRole("dialog")

    // When the user deletes @desk, another tab mutates globals while the warning is open,
    // and the user confirms the stale warning
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete desk" }))
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "@desk in Orders",
    )
    await act(async () => {
      await meanwhile()
    })
    fireEvent.click(screen.getByText(answer))

    // Then no second confirmation loop opens and neither globals nor buffers change
    expect(
      await within(dialog).findByText(/Global variables changed elsewhere/),
    ).toBeVisible()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(within(dialog).getByRole("button", { name: "Apply" })).toBeDisabled()
    expect((await getNotebookGlobals())?.variables).toEqual(expectedGlobals)
    expect(await variablesOf(HERE)).toEqual([])
    expect(await variablesOf(PRICING)).toEqual([])
  },
)

const [g1, g2] = expressions({ g1: "1", g2: "10" })
const [loc] = expressions({ loc: "'before'" })

it.each(
  (
    [
      {
        what: "updates @g2",
        otherSql: "SELECT @g2",
        agentMutation: async (
          callGlobal: (variables: object[]) => Promise<void>,
        ) => {
          await callGlobal([
            { name: "g1", value: "1" },
            { name: "g2", value: "99" },
          ])
        },
        expectedGlobals: [g1, { name: "g2", kind: "expression", value: "99" }],
        expectedOtherLocals: [] as NotebookVariable[],
        afterReloadGlobals: [
          { name: "g1", kind: "expression", value: "2", valueAuthored: true },
          { name: "g2", kind: "expression", value: "99" },
        ],
      },
      {
        what: "adds referenced @gNew",
        otherSql: "SELECT @gNew",
        agentMutation: async (
          callGlobal: (variables: object[]) => Promise<void>,
        ) => {
          await callGlobal([
            { name: "g1", value: "1" },
            { name: "g2", value: "10" },
            { name: "gNew", value: "42" },
          ])
        },
        expectedGlobals: [
          g1,
          g2,
          { name: "gNew", kind: "expression", value: "42" },
        ],
        expectedOtherLocals: [] as NotebookVariable[],
        afterReloadGlobals: [
          { name: "g1", kind: "expression", value: "2", valueAuthored: true },
          g2,
          { name: "gNew", kind: "expression", value: "42" },
        ],
      },
      {
        what: "deletes @g2 and another notebook defines local @g2",
        otherSql: "SELECT @g2",
        agentMutation: async (
          callGlobal: (variables: object[]) => Promise<void>,
        ) => {
          await callGlobal([{ name: "g1", value: "1" }])
          await db.buffers.update(PRICING, {
            "notebookViewState.settings": {
              variables: expressions({ g2: "999" }),
            },
          })
        },
        expectedGlobals: [g1],
        expectedOtherLocals: expressions({ g2: "999" }),
        afterReloadGlobals: [
          { name: "g1", kind: "expression", value: "2", valueAuthored: true },
        ],
      },
    ] as const
  ).flatMap((scenario) =>
    (
      ["while the dialog is open", "while validation is in flight"] as const
    ).map((timing) => ({ ...scenario, timing })),
  ),
)(
  "blocks stale global Apply when an agent $what $timing, and reloads globals without losing local edits",
  async ({
    otherSql,
    agentMutation,
    expectedGlobals,
    expectedOtherLocals,
    afterReloadGlobals,
    timing,
  }) => {
    // Given Main Notebook with local @loc, Other Notebook, and globals @g1, @g2 at rev 1
    await replaceNotebookGlobals([g1, g2])
    await seedNotebookBuffer(OTHER, {
      cells: [{ id: "c", position: 0, value: "SELECT @g1, @loc" }],
      settings: { variables: [loc] },
    })
    await db.buffers.update(OTHER, { label: "Main Notebook" })
    await seedLabeled(PRICING, "Other Notebook", otherSql)
    let hold = false
    const held: (() => void)[] = []
    await openTab(OTHER, true, (query) =>
      hold
        ? new Promise((resolve) =>
            held.push(() => resolve({ query, columns: [], timestamp: -1 })),
          )
        : Promise.resolve({ query, columns: [], timestamp: -1 }),
    )
    const quest = { validateQuery: accept } as unknown as Client
    registerNotebookAgentDeps({ getQuest: () => quest })
    const callGlobal = async (variables: object[]) => {
      const result = await agentOf(true)("apply_global_variables", {
        variables,
        expected_revision: 1,
      })
      expect(result).toMatchObject({ applied: true, revision: 2 })
    }

    // When the user opens VariablesDialog, edits both @loc and @g1, and the agent mutates globals
    fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
    const dialog = await screen.findByRole("dialog")
    fireEvent.click(
      within(byHook("variables-notebook-section")).getByText("@loc"),
    )
    fireEvent.change(within(dialog).getByLabelText("Value"), {
      target: { value: "'edited'" },
    })
    fireEvent.click(within(byHook("variables-global-section")).getByText("@g1"))
    fireEvent.change(within(dialog).getByLabelText("Value"), {
      target: { value: "2" },
    })

    if (timing === "while the dialog is open") {
      await agentMutation(callGlobal)
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
    } else {
      hold = true
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
      await waitFor(() => expect(held).not.toHaveLength(0))
      await agentMutation(callGlobal)
      act(() => {
        hold = false
        held.splice(0).forEach((release) => release())
      })
    }

    // Then no spurious modal opens and neither globals nor any notebook's locals change
    expect(
      await within(dialog).findByText(/Global variables changed elsewhere/),
    ).toBeVisible()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(within(dialog).getByRole("button", { name: "Apply" })).toBeDisabled()
    const storedBeforeReload = await getNotebookGlobals()
    expect(storedBeforeReload?.revision).toBe(2)
    expect(normalizeVariables(storedBeforeReload?.variables)).toEqual(
      expectedGlobals,
    )
    expect(await variablesOf(OTHER)).toEqual([loc])
    expect(await variablesOf(PRICING)).toEqual(expectedOtherLocals)

    // When the user clicks Reload globals, local edits stay intact and re-applying @g1 succeeds
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Reload globals" }),
    )
    await waitFor(() =>
      expect(within(dialog).getByLabelText("Value")).toHaveValue("1"),
    )
    expect(
      within(byHook("variables-notebook-section")).getByText("'edited'"),
    ).toBeVisible()
    fireEvent.change(within(dialog).getByLabelText("Value"), {
      target: { value: "2" },
    })
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

    // Then the agent's changes, the user's @g1 edit, and the preserved local edit all commit
    const storedAfterReload = await getNotebookGlobals()
    expect(storedAfterReload?.revision).toBe(3)
    expect(normalizeVariables(storedAfterReload?.variables)).toEqual(
      afterReloadGlobals,
    )
    expect(await variablesOf(OTHER)).toEqual([
      { ...loc, value: "'edited'", valueAuthored: true },
    ])
    expect(await variablesOf(PRICING)).toEqual(expectedOtherLocals)
  },
)

// What gives a notebook, which reads the shared @desk, its own @sym. Each one
// stores what is not set in its own way: as undefined, or not at all.
const inDialog = async (edit: (dialog: HTMLElement) => unknown) => {
  await openTab(HERE, true)
  fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
  const dialog = await screen.findByRole("dialog")
  await edit(dialog)
  fireEvent.click(screen.getByRole("button", { name: "Apply" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
}
const store = (variables: unknown) =>
  db.buffers.update(HERE, {
    "notebookViewState.settings": {
      variables: variables as NotebookVariable[],
    },
  })
const WRITERS: [string, () => unknown][] = [
  [
    "the dialog",
    () =>
      inDialog((dialog) => {
        fireEvent.click(screen.getByRole("button", { name: "Add variable" }))
        const type = (label: string, value: string) =>
          fireEvent.change(within(dialog).getByLabelText(label), {
            target: { value },
          })
        type("Name", "sym")
        type("Value", local.value)
      }),
  ],
  [
    // Its SQL editor does not run here.
    "the dialog, as a list,",
    () =>
      store([
        {
          ...createListVariable("sym"),
          source: { type: "query", query: "SELECT 1" },
        },
      ]),
  ],
  [
    "a clipboard import",
    () =>
      inDialog(async (dialog) => {
        vi.stubGlobal("isSecureContext", true)
        vi.stubGlobal("navigator", {
          ...navigator,
          clipboard: {
            readText: () => Promise.resolve(`DECLARE @sym := ${local.value}`),
          },
        })
        fireEvent.click(
          screen.getByRole("button", { name: "Import from clipboard" }),
        )
        await within(dialog).findByText("@sym")
        vi.unstubAllGlobals()
      }),
  ],
  [
    "a click",
    async () => {
      const tab = await openTab(HERE)
      act(() => tab().setVariableValues({ sym: local.value }))
      await waitFor(async () => expect(await variablesOf(HERE)).toHaveLength(1))
    },
  ],
  [
    "a file",
    () => store(importNotebookVariables({ variables: [local] }, []).variables),
  ],
  [
    "an agent",
    () => {
      const quest = { validateQuery: accept } as unknown as Client
      registerNotebookAgentDeps({ getQuest: () => quest })
      return agentOf(true)("apply_notebook_state", {
        variables: [{ name: "sym", value: local.value }],
        cells: [{ id: "c", preserve_value: true }],
      })
    },
  ],
  [
    "an earlier version",
    () => store([{ name: "sym", value: local.value, label: "" }]),
  ],
  ["the first version, as a map,", () => store({ sym: local.value })],
]
const COPY = "Copy to those notebooks"
const REMOVE = "Remove anyway"

describe("one Apply that replaces @sym of another notebook and takes @desk from it", () => {
  // Answers the first question, about @sym. The one about @desk is then open.
  const renameAndOverride = async (write: () => unknown) => {
    const [desk] = expressions({ desk: "'US'" })
    await replaceNotebookGlobals([desk])
    await seed(OTHER, [])
    await seedNotebookBuffer(HERE, {
      cells: [{ id: "c", position: 0, value: "SELECT @desk, @sym" }],
    })
    await write()
    expect(normalizeVariables(await variablesOf(HERE))).toMatchObject([
      { name: "sym" },
    ])
    cleanup()
    await openTab(OTHER, true)
    fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
    const dialog = await screen.findByRole("dialog")
    fireEvent.change(within(dialog).getByLabelText("Name"), {
      target: { value: "sym" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    fireEvent.click(await screen.findByText("Override"))
    await screen.findByText(COPY)
    return desk
  }

  it.each(
    WRITERS.flatMap(([who, write]) =>
      [COPY, REMOVE].map((answer) => [who, answer, write] as const),
    ),
  )(
    "is stored at once when %s wrote it and the answer is %s",
    async (_, answer, write) => {
      // Given a shared @desk that is renamed to the name in the other notebook
      const desk = await renameAndOverride(write)

      // When the user has answered both questions
      fireEvent.click(screen.getByText(answer))

      // Then neither is asked again, and both answers are carried out
      await waitFor(() => {
        expect(screen.queryByRole("alertdialog")).toBeNull()
        expect(screen.queryByRole("dialog")).toBeNull()
      })
      expect((await getNotebookGlobals())?.variables).toEqual([
        { ...desk, name: "sym" },
      ])
      expect(await variablesOf(HERE)).toEqual(answer === COPY ? [desk] : [])
    },
  )

  it.each([COPY, REMOVE])(
    "is refused when that @sym changes before the answer %s",
    async (answer) => {
      // Given both questions, about @sym as it was then
      const desk = await renameAndOverride(() => store([local]))

      // When another tab gives it a label, and the user answers
      const changed = [{ ...local, label: "Pair" }]
      await store(changed)
      fireEvent.click(screen.getByText(answer))

      // Then the user is asked again, and nothing is stored
      await waitFor(() =>
        expect(screen.getByRole("alertdialog")).toHaveTextContent(
          "Local variables changed in another notebook",
        ),
      )
      expect((await getNotebookGlobals())?.variables).toEqual([desk])
      expect(await variablesOf(HERE)).toEqual(changed)
    },
  )
})

const editedView = {
  cells: [{ id: "c", position: 0, value: "SELECT 2" }],
  settings: {
    variables: [sellSide],
    timeRange: { from: "now-1h", to: "now" },
    layoutMode: "grid" as const,
  },
}

it.each([
  {
    what: "edited the open notebook",
    tabBChange: () =>
      db.buffers.update(HERE, { notebookViewState: editedView }),
    expectedView: editedView,
  },
  {
    what: "deleted the open notebook",
    tabBChange: () => db.buffers.delete(HERE),
    expectedView: undefined,
  },
])(
  "stores a global-only dialog Apply without touching the open notebook after another tab $what",
  async ({ tabBChange, expectedView }) => {
    // Given a notebook with a local variable and a shared @env open in Tab A
    const [env] = expressions({ env: "'prod'" })
    await replaceNotebookGlobals([env])
    await seedNotebookBuffer(HERE, {
      cells: [{ id: "c", position: 0, value: "SELECT 1" }],
      settings: { variables: [side] },
    })
    const tabA = await openTab(HERE, true)

    // When Tab B changes or deletes the notebook, and Tab A applies a global-only edit
    await act(async () => {
      await tabBChange()
    })
    fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
    const dialog = await screen.findByRole("dialog")
    fireEvent.click(within(dialog).getByText("@env"))
    fireEvent.change(within(dialog).getByLabelText("Value"), {
      target: { value: "'staging'" },
    })
    const bufferWrites = vi.fn()
    db.buffers.hook("updating", bufferWrites)
    try {
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    } finally {
      db.buffers.hook("updating").unsubscribe(bufferWrites)
    }

    // Then the global edit is stored and adopted, and Tab B's buffer state stays intact
    const staging: NotebookVariable = {
      name: "env",
      kind: "expression",
      value: "'staging'",
      valueAuthored: true,
    }
    expect(bufferWrites).not.toHaveBeenCalled()
    expect((await getNotebookGlobals())?.variables).toEqual([staging])
    expect((await db.buffers.get(HERE))?.notebookViewState).toEqual(
      expectedView,
    )
    expect(tabA().getDeclareEntries()).toEqual([
      { name: "env", value: "'staging'" },
      { name: "side", value: "'BUY'" },
    ])

    // And a no-op Apply writes neither the buffer nor globals
    const noopWrites = vi.fn()
    db.buffers.hook("updating", noopWrites)
    db.notebook_globals.hook("updating", noopWrites)
    try {
      let outcome!: Awaited<ReturnType<NotebookActions["applyVariables"]>>
      await act(async () => {
        outcome = await tabA().applyVariables(
          [side],
          [staging],
          new AbortController().signal,
          () => undefined,
        )
      })
      expect(outcome).toEqual({ kind: "stored" })
      expect(noopWrites).not.toHaveBeenCalled()
    } finally {
      db.buffers.hook("updating").unsubscribe(noopWrites)
      db.notebook_globals.hook("updating").unsubscribe(noopWrites)
    }
  },
)

const [foo] = expressions({ foo: "'GBPUSD'" })
const addLocalSym = (dialog: HTMLElement) => {
  fireEvent.click(within(dialog).getByRole("button", { name: "Add variable" }))
  fireEvent.change(within(dialog).getByLabelText("Name"), {
    target: { value: "SYM" },
  })
  fireEvent.change(within(dialog).getByLabelText("Value"), {
    target: { value: "'GBPUSD'" },
  })
}

it.each([
  {
    what: "rejects an added local colliding with a global created while the dialog is open",
    initialGlobals: [] as NotebookVariable[],
    initialLocals: [side],
    concurrentTiming: "open" as const,
    edit: addLocalSym,
    rejectedName: "SYM",
    expectedGlobals: [sym],
    expectedLocals: [side],
    expectedEntries: [
      { name: "sym", value: "'EURUSD'" },
      { name: "side", value: "'BUY'" },
    ],
  },
  {
    what: "rejects a renamed local colliding with a global created while the dialog is open",
    initialGlobals: [] as NotebookVariable[],
    initialLocals: [foo],
    concurrentTiming: "open" as const,
    edit: (dialog: HTMLElement) => {
      fireEvent.change(within(dialog).getByLabelText("Name"), {
        target: { value: "sym" },
      })
    },
    rejectedName: "sym",
    expectedGlobals: [sym],
    expectedLocals: [foo],
    expectedEntries: [
      { name: "sym", value: "'EURUSD'" },
      { name: "foo", value: "'GBPUSD'" },
    ],
  },
  {
    what: "rejects an added local colliding with a global created mid-Apply on retry",
    initialGlobals: [] as NotebookVariable[],
    initialLocals: [side],
    concurrentTiming: "inflight" as const,
    edit: addLocalSym,
    rejectedName: "SYM",
    expectedGlobals: [sym],
    expectedLocals: [side],
    expectedEntries: [
      { name: "sym", value: "'EURUSD'" },
      { name: "side", value: "'BUY'" },
    ],
  },
  {
    what: "keeps an existing grandfathered shadowing local editable and saveable",
    initialGlobals: [sym],
    initialLocals: [local],
    concurrentTiming: "none" as const,
    edit: (dialog: HTMLElement) => {
      fireEvent.click(
        within(byHook("variables-notebook-section")).getByText("@sym"),
      )
      fireEvent.change(within(dialog).getByLabelText("Value"), {
        target: { value: "'USDJPY'" },
      })
    },
    rejectedName: null,
    expectedGlobals: [sym],
    expectedLocals: [{ ...local, value: "'USDJPY'", valueAuthored: true }],
    expectedEntries: [{ name: "sym", value: "'USDJPY'" }],
  },
  {
    what: "allows demoting a global variable to local scope in the same dialog",
    initialGlobals: [sym],
    initialLocals: [] as NotebookVariable[],
    concurrentTiming: "none" as const,
    edit: async () => {
      const scope = byHook("variable-scope")
      scope.focus()
      fireEvent.keyDown(scope, { key: "Enter" })
      fireEvent.click(await waitFor(() => byHook("variable-scope-notebook")))
    },
    rejectedName: null,
    expectedGlobals: [] as NotebookVariable[],
    expectedLocals: [sym],
    expectedEntries: [{ name: "sym", value: "'EURUSD'" }],
  },
])(
  "$what",
  async ({
    initialGlobals,
    initialLocals,
    concurrentTiming,
    edit,
    rejectedName,
    expectedGlobals,
    expectedLocals,
    expectedEntries,
  }) => {
    // Given a notebook with the initial global and local variables
    if (initialGlobals.length > 0) await replaceNotebookGlobals(initialGlobals)
    await seed(HERE, initialLocals)
    let hold = false
    const held: (() => void)[] = []
    const tab = await openTab(HERE, true, (query) =>
      hold
        ? new Promise((resolve) =>
            held.push(() => resolve({ query, columns: [], timestamp: -1 })),
          )
        : Promise.resolve({ query, columns: [], timestamp: -1 }),
    )
    fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
    const dialog = await screen.findByRole("dialog")

    // When the dialog edits variables, optionally racing with a concurrent global @sym
    if (concurrentTiming === "open") {
      await act(() => replaceNotebookGlobals([sym]).then(() => undefined))
    }
    await edit(dialog)
    const bufferWrites = vi.fn()
    db.buffers.hook("updating", bufferWrites)
    try {
      if (concurrentTiming === "inflight") hold = true
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
      if (concurrentTiming === "inflight") {
        await waitFor(() => expect(held).not.toHaveLength(0))
        await act(async () => {
          await replaceNotebookGlobals([sym])
          hold = false
          held.splice(0).forEach((release) => release())
        })
      }

      // Then colliding new/renamed locals stay rejected in the open dialog, while
      // grandfathered shadowing locals and intentional demotions commit cleanly
      if (rejectedName) {
        expect(
          await waitFor(() => byHook("variable-problem")),
        ).toHaveTextContent("This variable is already defined.")
        expect(screen.getByRole("dialog")).toBeVisible()
        expect(screen.getByRole("dialog")).toHaveTextContent(
          `@${rejectedName}: This variable is already defined.`,
        )
        expect(byHook("variable-name")).toHaveValue(rejectedName)
        expect(bufferWrites).not.toHaveBeenCalled()
      } else {
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
      }
    } finally {
      db.buffers.hook("updating").unsubscribe(bufferWrites)
    }

    const storedGlobals = await getNotebookGlobals()
    expect(await variablesOf(HERE)).toEqual(expectedLocals)
    expect(storedGlobals?.variables ?? []).toEqual(expectedGlobals)
    if (rejectedName) expect(storedGlobals?.revision).toBe(1)
    await waitFor(() =>
      expect(tab().getDeclareEntries()).toEqual(expectedEntries),
    )
  },
)

describe("global-only Apply against concurrent local variables in the open notebook", () => {
  it("rejects a global-only Apply when an agent added a colliding local before prepare", async () => {
    // Given an open notebook where an agent adds local @foo before global-only Apply prepares
    await seed(HERE, [side])
    const tab = await openTab(HERE)
    const quest = { validateQuery: accept } as unknown as Client
    registerNotebookAgentDeps({ getQuest: () => quest })
    await agentOf(true)("apply_notebook_state", {
      variables: [
        { name: "side", value: "'BUY'" },
        { name: "foo", value: "'local'" },
      ],
      cells: [{ id: "c", preserve_value: true }],
    })

    // When a global-only Apply tries to add global @foo without overriding local @foo
    const own = tab().getVariables() ?? []
    await expect(
      tab().applyVariables(
        own,
        expressions({ foo: "'global'" }),
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toThrow(/@foo: This variable is already defined/)

    // Then global @foo is not committed and local @foo remains unchanged
    expect(await getNotebookGlobals()).toBeNull()
    expect(await variablesOf(HERE)).toEqual([
      side,
      { name: "foo", kind: "expression", value: "'local'" },
    ])
  })

  it("rejects a global-only Apply when a colliding local is added to the open notebook during prepare", async () => {
    // Given an open notebook and a slow validation for a global-only Apply adding @foo
    await seed(HERE, [side])
    let hold = false
    const held: (() => void)[] = []
    const tab = await openTab(HERE, false, (query) =>
      hold
        ? new Promise((resolve) =>
            held.push(() => resolve({ query, columns: [], timestamp: -1 })),
          )
        : Promise.resolve({ query, columns: [], timestamp: -1 }),
    )

    // When global-only Apply is mid-validation and local @foo is declared in the open notebook
    hold = true
    const applying = tab().applyVariables(
      tab().getVariables() ?? [],
      expressions({ foo: "'global'" }),
      new AbortController().signal,
      () => undefined,
    )
    await waitFor(() => expect(held).not.toHaveLength(0))
    act(() => tab().setVariableValues({ foo: "'local'" }))
    await waitFor(async () =>
      expect((await variablesOf(HERE))?.map(({ name }) => name)).toEqual([
        "side",
        "foo",
      ]),
    )
    act(() => {
      hold = false
      held.splice(0).forEach((release) => release())
    })

    // Then commit refuses with LocalVariablesChangedError and commits neither global nor override
    await expect(applying).rejects.toThrow(/Local variables changed/)
    expect(await getNotebookGlobals()).toBeNull()
    expect((await variablesOf(HERE))?.map(({ name }) => name)).toEqual([
      "side",
      "foo",
    ])
  })

  it("removes a confirmed overridden local on the open notebook during global-only Apply", async () => {
    // Given an open notebook with agent-added local @foo and a confirmed override for HERE
    await seed(HERE, [side])
    const tab = await openTab(HERE)
    const quest = { validateQuery: accept } as unknown as Client
    registerNotebookAgentDeps({ getQuest: () => quest })
    await agentOf(true)("apply_notebook_state", {
      variables: [
        { name: "side", value: "'BUY'" },
        { name: "foo", value: "'local'" },
      ],
      cells: [{ id: "c", preserve_value: true }],
    })
    const localFoo = (await variablesOf(HERE))!.find(
      ({ name }) => name === "foo",
    )!

    // When global-only Apply commits with HERE confirmed in overridden
    let outcome!: Awaited<ReturnType<NotebookActions["applyVariables"]>>
    await act(async () => {
      outcome = await tab().applyVariables(
        tab().getVariables() ?? [],
        expressions({ foo: "'global'" }),
        new AbortController().signal,
        () => undefined,
        {
          copiesRemoved: false,
          overridden: [
            {
              name: "foo",
              notebooks: ["Notebook"],
              targets: [{ bufferId: HERE, variable: localFoo }],
            },
          ],
          demoted: [],
        },
      )
    })

    // Then global @foo commits and local @foo is removed from both storage and live state
    expect(outcome).toEqual({ kind: "stored" })
    expect((await getNotebookGlobals())?.variables).toEqual(
      expressions({ foo: "'global'" }),
    )
    expect(await variablesOf(HERE)).toEqual([side])
    expect(tab().getVariables()).toEqual([side])
    expect(tab().getDeclareEntries()).toEqual([
      { name: "foo", value: "'global'" },
      { name: "side", value: "'BUY'" },
    ])
  })
})
