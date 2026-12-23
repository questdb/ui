// @vitest-environment jsdom
// Notebook edits made in different tabs sharing the same database.
import "fake-indexeddb/auto"
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import { ToastContainer } from "../../../src/components/Toast"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { expressions } from "../../../src/test/variables"
import { db } from "../../../src/store/db"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import type { NotebookVariable } from "../../../src/store/notebook"
import { getNotebookGlobals } from "../../../src/store/notebookGlobals"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookVariablesState,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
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
const openTab = async (id: number, dialog = false) => {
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
      validateQuery: (query: string) =>
        Promise.resolve({ query, columns: [], timestamp: -1 }),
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

const applyAndChoose = async (choice: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Apply" }))
  fireEvent.click(await screen.findByText(choice))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
}

beforeEach(async () => {
  await db.open()
  await Promise.all([
    db.buffers.clear(),
    db.notebook_globals.clear(),
    db.notebook_options.clear(),
  ])
})

it("writes only a changed time range, even with a pending cell edit", async () => {
  // Given two views and a newer query and layout in the first one
  const range = { from: "now-5m", to: "now" }
  const cells = [
    { id: "c", position: 0, value: "SELECT 1" },
    { id: "d", position: 1, value: "SELECT 3" },
  ]
  await seedNotebookBuffer(HERE, { cells, settings: { timeRange: range } })
  const first = await openTab(HERE)
  const second = await openTab(HERE)
  const view = async () => (await db.buffers.get(HERE))!.notebookViewState!
  act(() => {
    first().updateCell("c", { value: "SELECT 2" })
    first().updateSettings({ layoutMode: "grid" })
  })
  await waitFor(async () =>
    expect((await view()).cells[0].value).toBe("SELECT 2"),
  )

  // When the second view reselects its preset, nothing is written
  const written = vi.fn()
  db.buffers.hook("updating", written)
  try {
    await act(() => second().setTimeRange(range))
    expect(written).not.toHaveBeenCalled()
  } finally {
    db.buffers.hook("updating").unsubscribe(written)
  }

  // And when it picks a different range with a local edit still pending
  const next = { from: "now-1h", to: "now" }
  act(() => second().updateCell("d", { value: "SELECT 4" }))
  await act(() => second().setTimeRange(next))

  // Then the range and the debounced edit each preserve the peer's changes
  const settings = { timeRange: next, layoutMode: "grid" }
  expect((await view()).settings).toEqual(settings)
  expect((await view()).cells[0].value).toBe("SELECT 2")
  await waitFor(async () =>
    expect((await view()).cells[1].value).toBe("SELECT 4"),
  )
  expect((await view()).cells.map(({ value }) => value)).toEqual([
    "SELECT 2",
    "SELECT 4",
  ])
  expect((await view()).settings).toEqual(settings)
})

it("saves SQL even when both editors have measured the same cell", async () => {
  // Given two editors that mounted before either saved its view state
  await seed(HERE, [])
  const first = await openTab(HERE)
  const second = await openTab(HERE)
  const saved = async () =>
    (await db.buffers.get(HERE))!.notebookViewState!.cells[0]
  act(() => first().updateCell("c", { topHeight: 72 }))
  await waitFor(async () => expect((await saved()).topHeight).toBe(72))

  // When the other editor types SQL at a different width
  act(() => second().updateCell("c", { value: "SELECT 2", topHeight: 96 }))

  // Then the layout difference does not block storage of the only SQL edit
  await waitFor(async () => expect((await saved()).value).toBe("SELECT 2"))
})

it("keeps a conflicting SQL draft in the editor instead of overwriting saved SQL", async () => {
  // Given two writers editing the same cell
  await seed(HERE, [])
  const first = await openTab(HERE)
  const second = await openTab(HERE)
  renderWithRedux(<ToastContainer />)
  const saved = async () =>
    (await db.buffers.get(HERE))?.notebookViewState?.cells[0].value
  act(() => first().updateCell("c", { value: "SELECT 2" }))
  await waitFor(async () => expect(await saved()).toBe("SELECT 2"))

  // When the second writer changes the range and flushes a conflicting edit
  act(() => second().updateCell("c", { value: "SELECT 3" }))
  await act(() => second().setTimeRange({ from: "now-1h", to: "now" }))
  act(() => {
    window.dispatchEvent(new Event("pagehide"))
  })

  // Then the user is warned and neither version is overwritten
  expect(
    await screen.findByText(/notebook changed in another tab/i),
  ).toBeVisible()
  expect(await saved()).toBe("SELECT 2")
  expect(second().getCellsSnapshot()[0].value).toBe("SELECT 3")
})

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

it("keeps a peer's label when changing the value but refuses competing picks", async () => {
  // Given two tabs and a label saved in just one of them
  const desk: NotebookVariable = {
    kind: "text",
    name: "desk",
    value: "'US'",
    label: "Old",
  }
  await seed(HERE, [desk])
  const first = await openTab(HERE)
  const second = await openTab(HERE)
  const renamed = { ...desk, label: "New" }
  await act(() =>
    first().applyVariables(
      [renamed],
      [],
      { localVariables: [desk], timeRange: undefined, globalRevision: 0 },
      new AbortController().signal,
      () => undefined,
    ),
  )

  // When the stale bar edits only the text and its origin
  const edit = (tab: () => NotebookActions, value: string) =>
    act(() =>
      tab().updateVariable("desk", (v) => ({
        ...v,
        value,
        valueAuthored: true,
      })),
    )
  expect(await edit(second, "'EU'")).toBe(true)

  // Then both changes survive, even if the first tab submits another value
  const wanted = [{ ...renamed, value: "'EU'", valueAuthored: true }]
  expect(await variablesOf(HERE)).toEqual(wanted)
  expect(second().getVariables()).toEqual(wanted)
  expect(await edit(first, "'UK'")).toBe(false)
  expect(await variablesOf(HERE)).toEqual(wanted)
})

// What the user does in the first tab once the other one has written to its
// notebook.
const editsOf = (here: () => NotebookActions) => ({
  cell: () => here().updateCell("c", { value: "SELECT @sym" }),
  variable: () => here().setVariableValues({ side: "'SELL'" }),
})

it.each(["cell", "variable"] as const)(
  "keeps a global copied into the notebook when the user edits a %s there",
  async (edit) => {
    // Given a notebook that uses a global, open in this tab
    await db.notebook_globals.put({
      id: "globals",
      variables: [sym],
      revision: 1,
    })
    await seed(HERE, [side])
    await seed(OTHER, [])
    const here = await openTab(HERE)

    // When another tab deletes the global and copies it to its notebooks
    await openTab(OTHER, true)
    fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
    const dialog = await screen.findByRole("dialog")
    const row = within(dialog)
      .getByText("@sym")
      .closest<HTMLElement>("[data-hook='variable-row']")!
    fireEvent.click(
      row.querySelector<HTMLElement>("[data-hook='variable-delete']")!,
    )
    await applyAndChoose("Copy to those notebooks")
    expect(await variablesOf(HERE)).toEqual([sym, side])

    // Then this tab uses the copy
    await waitFor(() =>
      expect(here().getDeclareEntries()).toEqual([
        { name: "sym", value: "'EURUSD'" },
        { name: "side", value: "'BUY'" },
      ]),
    )

    // And its next save keeps it
    act(editsOf(here)[edit])
    const sold = { ...side, value: "'SELL'" }
    await waitFor(async () => {
      const view = (await db.buffers.get(HERE))?.notebookViewState
      if (edit === "cell") expect(view?.cells[0].value).toBe("SELECT @sym")
      else expect(view?.settings?.variables).toContainEqual(sold)
    })
    expect(await variablesOf(HERE)).toEqual([
      sym,
      edit === "cell" ? side : sold,
    ])
  },
)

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

it("does not bring back a variable another tab overrode with a global", async () => {
  // Given a notebook with its own @sym, open in this tab
  await seed(HERE, [local, side])
  await seed(OTHER, [sym])
  const here = await openTab(HERE)

  // When another tab makes its @sym global and overrides the local one
  await promoteSym()
  await applyAndChoose("Override")
  expect((await getNotebookGlobals())?.variables).toEqual([sym])

  // Then this tab reads the global, also after its next save
  await waitFor(() =>
    expect(here().getDeclareEntries()).toEqual([
      { name: "sym", value: "'EURUSD'" },
      { name: "side", value: "'BUY'" },
    ]),
  )
  act(editsOf(here).cell)
  await waitFor(async () =>
    expect(
      (await db.buffers.get(HERE))?.notebookViewState?.cells[0].value,
    ).toBe("SELECT @sym"),
  )
  expect(await variablesOf(HERE)).toEqual([side])
})

it.each([
  [
    "a variable",
    (other: NotebookActions) => other.setVariableValues({ sym: "'USDJPY'" }),
    { sym: "'USDJPY'", range: undefined },
  ],
  [
    "the time range",
    (other: NotebookActions) =>
      void other.setTimeRange({ from: "now-7d", to: "now" }),
    { sym: "'EURUSD'", range: { from: "now-7d", to: "now" } },
  ],
])(
  "applies variables on the second try after another tab changed %s",
  async (_, change, expected) => {
    // Given one notebook in two tabs
    await seed(HERE, [sym, side])
    const other = await openTab(HERE)
    const here = await openTab(HERE, true)
    const settingsOf = async () =>
      (await db.buffers.get(HERE))?.notebookViewState?.settings
    const applySide = async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
      const dialog = await screen.findByRole("dialog")
      fireEvent.click(within(dialog).getByText("@side"))
      fireEvent.change(within(dialog).getByLabelText("Value"), {
        target: { value: "'SELL'" },
      })
      fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    }

    // When the other one changes it, and the user applies variables here
    act(() => change(other()))
    await waitFor(async () =>
      expect(await settingsOf()).toMatchObject({
        variables: [{ value: expected.sym }, side],
      }),
    )
    await waitFor(async () =>
      expect((await settingsOf())?.timeRange).toEqual(expected.range),
    )
    act(editsOf(here).cell)
    await applySide()

    // Then the first Apply is refused, so as not to undo the change
    expect(
      await screen.findByText(/^Variables updated while this dialog was open/),
    ).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    await act(() => new Promise((r) => setTimeout(r, 50)))

    // And the next one starts from it
    await applySide()
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    const settings = await settingsOf()
    expect(settings?.variables).toMatchObject([
      { name: "sym", value: expected.sym },
      { name: "side", value: "'SELL'" },
    ])
    expect(settings?.timeRange).toEqual(expected.range)
    expect(here().getSettings().timeRange).toEqual(expected.range)
  },
)
