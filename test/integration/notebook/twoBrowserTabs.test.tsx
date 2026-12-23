// @vitest-environment jsdom
// A notebook open in one browser tab while another tab replaces the globals.
import "fake-indexeddb/auto"
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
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
