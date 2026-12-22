// @vitest-environment jsdom
import "fake-indexeddb/auto"
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { db } from "../../../src/store/db"
import type { NotebookVariable } from "../../../src/store/notebook"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import {
  NotebookProvider,
  useNotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useCellShortcuts } from "../../../src/scenes/Editor/Notebook/cellEditing/useCellShortcuts"
import { useNotebookState } from "../../../src/test/notebookState"
import { Button } from "../../../src/components/Button"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: () => Promise.resolve(),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const saved: NotebookVariable = { name: "a", kind: "expression", value: "1" }

const button = (name: string) => screen.getByRole("button", { name })
const openDialog = async () => {
  fireEvent.click(button("Variables (1)"))
  return screen.findByRole("dialog")
}
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

const NotebookRoot = () => {
  const { cells, focusedCellId } = useNotebookState()
  const { setFocusedCell } = useNotebookActions()
  useCellShortcuts(focusedCellId)
  return (
    <div data-notebook-root="true">
      <VariablesDialog />
      <Button onClick={() => setFocusedCell("c")}>Focus cell</Button>
      <output data-testid="cells">{cells.map(({ id }) => id).join()}</output>
    </div>
  )
}

// Mounts the dialog of a notebook holding @a = 1. The database answers a check
// only when told to.
const setup = async (bufferId: number) => {
  const checks: Array<{ sql: string; answer: () => void }> = []
  const validateQuery = (sql: string, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      )
      checks.push({
        sql,
        answer: () => resolve({ query: sql, columns: [], timestamp: -1 }),
      })
    })
  await seedNotebookBuffer(bufferId, {
    cells: [],
    settings: { variables: [saved] },
  })
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: { validateQuery, abort: () => undefined },
  } as unknown as React.ContextType<typeof QuestContext>
  renderWithRedux(
    <QuestContext.Provider value={context}>
      <NotebookProvider
        bufferId={bufferId}
        initialState={{
          cells: [
            { id: "c", position: 0, value: "SELECT 1" },
            { id: "other", position: 1, value: "SELECT 2" },
          ],
          settings: { variables: [saved] },
        }}
      >
        <NotebookRoot />
      </NotebookProvider>
    </QuestContext.Provider>,
  )
  const checkOf = async (value: string) =>
    waitFor(() => {
      const check = checks.find(({ sql }) => sql.includes(`@a := ${value}`))
      if (!check) throw new Error(`@a := ${value} was not checked`)
      return check
    })
  return {
    checkOf,
    // The mount checks the saved value before any Apply can start.
    answerAll: () => act(() => checks.forEach(({ answer }) => answer())),
    storedVariables: async () =>
      (await db.buffers.get(bufferId))?.notebookViewState?.settings?.variables,
  }
}
const closed = () =>
  waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

it("drops an Apply cancelled before the database answered, also once the dialog reopens", async () => {
  // Given an Apply waiting on the database, cancelled
  const { checkOf, answerAll, storedVariables } = await setup(9601)
  answerAll()
  await openDialog()
  type("Value", "2")
  fireEvent.click(button("Apply"))
  const cancelled = await checkOf("2")
  fireEvent.click(button("Cancel"))
  await closed()

  // When the dialog opens again and applies another value, and then the first
  // check answers
  await openDialog()
  type("Value", "3")
  fireEvent.click(button("Apply"))
  const next = await checkOf("3")
  await act(async () => {
    cancelled.answer()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  // Then the cancelled Apply writes nothing, and the new one still waits
  expect(await storedVariables()).toEqual([saved])
  expect(button("Apply")).toBeDisabled()

  // And when its own check answers, it applies its value
  act(() => next.answer())
  await closed()
  expect(await storedVariables()).toEqual([
    { ...saved, value: "3", valueAuthored: true },
  ])
})

it("checks and applies a value edited while the database checked the one before it", async () => {
  // Given an Apply waiting on the database
  const { checkOf, answerAll, storedVariables } = await setup(9602)
  answerAll()
  await openDialog()
  type("Value", "2")
  fireEvent.click(button("Apply"))
  const first = await checkOf("2")

  // When the user edits the value before the check answers
  type("Value", "3")
  const second = await checkOf("3")
  await act(async () => {
    first.answer()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  // Then the value before the edit is not applied
  expect(await storedVariables()).toEqual([saved])
  expect(screen.getByRole("dialog")).toBeVisible()

  // And once the edit passes, it is applied
  act(() => second.answer())
  await closed()
  expect(await storedVariables()).toEqual([
    { ...saved, value: "3", valueAuthored: true },
  ])
})

it("leaves the cell behind it alone when Delete is pressed", async () => {
  // Given a notebook with a focused cell and the dialog open
  const { answerAll } = await setup(9605)
  answerAll()
  fireEvent.click(screen.getByText("Focus cell"))
  button("Variables (1)").focus()
  const dialog = await openDialog()

  // When the user presses Delete
  fireEvent.keyDown(document.activeElement!, { key: "Delete" })

  // Then the cell stays, and focus is in the dialog
  expect(dialog).toContainElement(document.activeElement as HTMLElement)
  expect(screen.getByTestId("cells")).toHaveTextContent(/^c,other$/)

  // And once the dialog closes, the key deletes the cell again
  fireEvent.click(button("Cancel"))
  await closed()
  await waitFor(() => expect(button("Variables (1)")).toHaveFocus())
  fireEvent.keyDown(document.activeElement!, { key: "Delete" })
  await waitFor(() =>
    expect(screen.getByTestId("cells")).toHaveTextContent(/^other$/),
  )
})

it("keeps the origin of an expression when only its name changes", async () => {
  // Given an older assignment with no stored provenance
  const { answerAll, storedVariables } = await setup(9603)
  answerAll()
  await openDialog()

  // When the user renames it, leaving the expression as it was
  type("Name", "renamed")
  fireEvent.click(button("Apply"))
  await waitFor(() => {
    answerAll()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // Then the saved expression retains its original provenance
  expect(await storedVariables()).toEqual([{ ...saved, name: "renamed" }])
})

it("saves imported DECLARE values as written by the user, without those of a time range", async () => {
  // Given a DECLARE block in the clipboard, as Copy writes it for a notebook
  // with a time range
  const copied =
    "DECLARE @timeTo := now(), @timeFrom := dateadd('h', -1, @timeTo), " +
    "@timeFilter := interval(@timeFrom, @timeTo), @a := 7"
  vi.stubGlobal("isSecureContext", true)
  vi.stubGlobal("navigator", {
    ...navigator,
    clipboard: { readText: () => Promise.resolve(copied) },
  })
  const { answerAll, storedVariables } = await setup(9604)
  answerAll()
  await openDialog()

  // When the user imports and applies it
  fireEvent.click(button("Import from clipboard"))
  await waitFor(() => expect(screen.getByLabelText("Value")).toHaveValue("7"))
  fireEvent.click(button("Apply"))
  await waitFor(() => {
    answerAll()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // Then an agent without Read may see it, like a typed value
  expect(await storedVariables()).toEqual([
    { ...saved, value: "7", valueAuthored: true },
  ])
})
