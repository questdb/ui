// @vitest-environment jsdom
import "fake-indexeddb/auto"
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { db } from "../../../src/store/db"
import type {
  ListVariable,
  NotebookVariable,
} from "../../../src/store/notebook"
import { toast } from "../../../src/components/Toast"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import {
  applyNotebookStateTransition,
  withBoundNotebook,
} from "../../../src/utils/notebooks/notebookController"
import { useCellShortcuts } from "../../../src/scenes/Editor/Notebook/cellEditing/useCellShortcuts"
import { useNotebookState } from "../../../src/test/notebookState"
import { Button } from "../../../src/components/Button"
import { GlobalVariablesProvider } from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { VariablesBar } from "../../../src/scenes/Editor/Notebook/variables/bar/VariablesBar"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import { createListVariable } from "../../../src/scenes/Editor/Notebook/variables/variableDrafts"
import { darkTheme } from "../../../src/theme"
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

const saved = { name: "a", kind: "expression", value: "1" } as const

const button = (name: string | RegExp) => screen.getByRole("button", { name })
const byHook = (hook: string) =>
  document.querySelector<HTMLElement>(`[data-hook="${hook}"]`)!
const selectedRow = () =>
  document
    .querySelector('[data-hook="variable-row"] button[aria-pressed="true"]')
    ?.closest<HTMLElement>('[data-hook="variable-row"]')
const openDialog = async () => {
  fireEvent.click(button("Variables (1)"))
  return screen.findByRole("dialog")
}
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const setScope = (scope: "notebook" | "global") => {
  fireEvent.keyDown(byHook("variable-scope"), { key: "Enter" })
  fireEvent.click(byHook(`variable-scope-${scope}`))
}
const stubClipboard = (content = "") => {
  const clipboard = {
    content,
    readText: () => Promise.resolve(clipboard.content),
    writeText: (text: string) => {
      clipboard.content = text
      return Promise.resolve()
    },
  }
  vi.stubGlobal("isSecureContext", true)
  vi.stubGlobal("navigator", { ...navigator, clipboard })
  return clipboard
}

// A clipboard that answers when told to, as while the browser asks the user.
const holdClipboard = () => {
  stubClipboard()
  const read = Promise.withResolvers<string>()
  navigator.clipboard.readText = () => read.promise
  return read
}

const NotebookRoot = () => {
  const { cells, focusedCellId } = useNotebookState()
  const { setFocusedCell } = useNotebookActions()
  useCellShortcuts(focusedCellId)
  return (
    <div data-notebook-root="true">
      <VariablesDialog />
      <VariablesBar />
      <Button onClick={() => setFocusedCell("c")}>Focus cell</Button>
      <output data-testid="cells">{cells.map(({ id }) => id).join()}</output>
    </div>
  )
}

// The database answers a check only when told to, and one of a slow table never.
const setup = async (
  bufferId: number,
  variables: NotebookVariable[] = [saved],
  globals?: NotebookVariable[],
  options?: {
    queryRaw?: () => { queryId: string; promise: Promise<unknown> }
  },
) => {
  const checks: Array<{ sql: string; answer: () => void }> = []
  const validateQuery = (sql: string, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      )
      checks.push({
        sql,
        answer: () => {
          if (sql.includes("FROM slow")) return
          resolve(
            sql.includes("FROM gone")
              ? { query: sql, error: "table does not exist", position: 0 }
              : { query: sql, columns: [], timestamp: -1 },
          )
        },
      })
    })
  const initialState = {
    cells: [
      { id: "c", position: 0, value: "SELECT 1" },
      { id: "other", position: 1, value: "SELECT 2" },
    ],
    settings: { variables },
  }
  await seedNotebookBuffer(bufferId, initialState)
  await db.notebook_globals.clear()
  if (globals)
    await db.notebook_globals.put({
      id: "globals",
      variables: globals,
      revision: 1,
    })
  const context = {
    questExecution: new QueryExecutionManager(),
    quest: {
      validateQuery,
      abort: () => undefined,
      queryRaw:
        options?.queryRaw ??
        (() => ({
          queryId: "city",
          promise: Promise.resolve({
            type: "dql",
            columns: [{ name: "city", type: "STRING" }],
            dataset: [["Paris"]],
            count: 1,
          }),
        })),
    },
  } as unknown as React.ContextType<typeof QuestContext>
  let notebookActions!: NotebookActions
  const CaptureActions = () => {
    const actions = useNotebookActions()
    React.useEffect(() => {
      notebookActions = actions
    }, [actions])
    return null
  }
  const Globals = globals ? GlobalVariablesProvider : React.Fragment
  const { unmount } = renderWithRedux(
    <QuestContext.Provider value={context}>
      <Globals>
        <NotebookProvider bufferId={bufferId} initialState={initialState}>
          <CaptureActions />
          <NotebookRoot />
        </NotebookProvider>
      </Globals>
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
    unmount,
    getActions: () => notebookActions,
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
  expect(button("Stop")).toBeEnabled()
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull()

  // And when its own check answers, it applies its value
  act(() => next.answer())
  await closed()
  expect(await storedVariables()).toEqual([
    { ...saved, value: "3", valueAuthored: true },
  ])
})

it.each<[string, (read: PromiseWithResolvers<string>) => void]>([
  ["edited", () => type("Value", "3")],
  ["imported", (read) => read.resolve("DECLARE @a := 3")],
])(
  "stops an Apply when the value is %s while the database checks it",
  async (_, change) => {
    // Given an import that waits for the clipboard, and an Apply waiting on the
    // database
    const read = holdClipboard()
    const { checkOf, answerAll, storedVariables } = await setup(9602)
    answerAll()
    await openDialog()
    fireEvent.click(button("Import from clipboard"))
    type("Value", "2")
    fireEvent.click(button("Apply"))
    await checkOf("2")

    // When the value changes before the check answers, and the database then
    // answers every check
    change(read)
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    await act(async () => {
      answerAll()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    // Then neither value is applied, and the dialog stays with the later one
    expect(await storedVariables()).toEqual([saved])
    expect(screen.getByRole("dialog")).toBeVisible()
    expect(screen.getByRole("dialog")).not.toHaveTextContent("Validating")
    expect(screen.getByLabelText("Value")).toHaveValue("3")

    // And once the user presses Apply again, that one is checked and applied
    fireEvent.click(button("Apply"))
    const second = await checkOf("3")
    act(() => second.answer())
    await closed()
    expect(await storedVariables()).toEqual([
      { ...saved, value: "3", valueAuthored: true },
    ])
  },
)

describe("a clipboard that answers after the dialog has closed", () => {
  type Clipboard = PromiseWithResolvers<string>
  const cancel = () => fireEvent.click(button("Cancel"))
  const values = (read: Clipboard) =>
    read.resolve("DECLARE @a := 7, @v := 7, @added := 7")
  const fails = (read: Clipboard) => read.reject(new Error("Not allowed"))

  const openVariables = async () => {
    fireEvent.click(button("Variables (2)"))
    await screen.findByRole("dialog")
  }
  // A list keeps its value, and an import says so.
  const setupImport = async () => {
    const told = [vi.spyOn(toast, "error"), vi.spyOn(toast, "info")]
    const read = holdClipboard()
    const notebook = await setup(9613, [saved, listOf({})])
    notebook.answerAll()
    await openVariables()
    fireEvent.click(button("Import from clipboard"))
    return {
      ...notebook,
      read,
      expectNotTold: () => {
        for (const toasts of told) expect(toasts).not.toHaveBeenCalled()
      },
    }
  }
  const settle = () =>
    act(() => new Promise((resolve) => setTimeout(resolve, 20)))

  it.each<[string, string, () => void, (read: Clipboard) => void]>([
    ["Cancel", "other values", cancel, values],
    ["Cancel", "no variables", cancel, (read) => read.resolve("SELECT 1")],
    [
      "Cancel",
      "those of a time range",
      cancel,
      (read) => read.resolve("DECLARE @timeTo := now()"),
    ],
    ["Cancel", "an error", cancel, fails],
    [
      "Escape",
      "other values",
      () => fireEvent.keyDown(document.activeElement!, { key: "Escape" }),
      values,
    ],
    [
      "an Apply",
      "other values",
      () => {
        type("Value", "2")
        fireEvent.click(button("Apply"))
      },
      values,
    ],
  ])(
    "changes nothing in the next one, after %s and with %s",
    async (_, __, close, end) => {
      // Given an import that still waits when the dialog closes
      const { checkOf, answerAll, storedVariables, read, expectNotTold } =
        await setupImport()
      const closed = () =>
        waitFor(() => {
          answerAll()
          expect(screen.queryByRole("dialog")).toBeNull()
        })
      close()
      await closed()

      // When it ends while the next dialog checks an Apply
      await openVariables()
      type("Value", "3")
      fireEvent.click(button("Apply"))
      await checkOf("3")
      end(read)
      await settle()

      // Then that Apply stores what the user has typed, and nobody is told
      expect(screen.getByLabelText("Value")).toHaveValue("3")
      await closed()
      expect(await storedVariables()).toEqual([
        { ...saved, value: "3", valueAuthored: true },
        listOf({}),
      ])
      expectNotTold()
    },
  )

  it.each(["dialog", "notebook"])(
    "tells nobody of its error while the %s is closed",
    async (closed) => {
      // Given an import that waits
      const { read, unmount, expectNotTold } = await setupImport()

      // When it fails after the user has left
      if (closed === "dialog") cancel()
      else unmount()
      fails(read)
      await settle()

      // Then there is no message
      expectNotTold()
    },
  )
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

// A click stores a value from query results without the mark that lets an agent
// without Read see it.
it.each([
  ["Fixed", "expression", "Value"],
  ["Textbox", "text", "Default value"],
] as const)(
  "has nothing to apply once a clicked value is typed again in the %s form",
  async (_, kind, label) => {
    // Given a value that a click set
    const clicked = { ...saved, kind }
    const { answerAll, storedVariables } = await setup(9611, [clicked])
    answerAll()
    await openDialog()

    // When the user edits it and puts it back
    type(label, "2")
    expect(button("Apply")).toBeEnabled()
    type(label, clicked.value)

    // Then that is no change, and with another one the value keeps its origin
    expect(button("Apply")).toBeDisabled()
    type("Description", "Desk")
    fireEvent.click(button("Apply"))
    await waitFor(() => {
      answerAll()
      expect(screen.queryByRole("dialog")).toBeNull()
    })
    expect(await storedVariables()).toEqual([
      { ...clicked, description: "Desk" },
    ])
  },
)

it("shows the value of a variable under its name, as it is typed", async () => {
  // Given a Fixed variable, selected, a Textbox and a list
  const { answerAll } = await setup(9621, [
    saved,
    { name: "city", kind: "text", value: "'Paris'" },
    listOf({ selected: [xetr] }),
  ])
  answerAll()
  fireEvent.click(button("Variables (3)"))
  const dialog = await screen.findByRole("dialog")
  expect(within(dialog).getByText("'Paris'")).toBeVisible()
  expect(within(dialog).getByText("Xetra")).toBeVisible()
  expect(selectedRow()).toHaveTextContent(/^@a1$/)

  // When the user types another value, then the list has it
  type("Value", "now()")
  expect(selectedRow()).toHaveTextContent(/^@anow\(\)$/)

  // And a blank one has no line
  type("Value", " ")
  expect(selectedRow()).toHaveTextContent(/^@a$/)
})

it.each([
  ["notebook", "global"],
  ["global", "notebook"],
] as const)(
  "keeps the place of a %s variable that is switched to %s and back",
  async (scope, other) => {
    // Given a variable that reads the one above it, and one below them
    const variables: NotebookVariable[] = [
      saved,
      { name: "b", kind: "expression", value: "@a + 1" },
      { name: "c", kind: "expression", value: "3" },
    ]
    const isShared = scope === "global"
    const { answerAll, storedVariables } = await setup(
      9617,
      isShared ? [] : variables,
      isShared ? variables : [],
    )
    fireEvent.click(await screen.findByRole("button", { name: /\(3\)/ }))
    await screen.findByRole("dialog")

    // When the user looks at the other scope
    fireEvent.click(screen.getByText("@b"))
    setScope(other)
    expect(button("Apply")).toBeEnabled()
    setScope(scope)

    // Then nothing has changed, and another edit is stored in the same order
    expect(button("Apply")).toBeDisabled()
    type("Description", "Next")
    fireEvent.click(button("Apply"))
    await waitFor(() => {
      answerAll()
      expect(screen.queryByRole("dialog")).toBeNull()
    })
    const [a, b, last] = variables
    expect(
      isShared
        ? (await db.notebook_globals.get("globals"))?.variables
        : await storedVariables(),
    ).toEqual([a, { ...b, description: "Next" }, last])
  },
)

it("keeps the place of a variable whose scope is switched and back around a delete", async () => {
  // Given a variable that reads the one above it, and one below them
  const reader: NotebookVariable = { ...saved, name: "b", value: "@a + 1" }
  const last: NotebookVariable = { ...saved, name: "c" }
  const { answerAll, storedVariables } = await setup(9619, [
    saved,
    reader,
    last,
  ])
  fireEvent.click(await screen.findByRole("button", { name: "Variables (3)" }))
  await screen.findByRole("dialog")

  // When the user deletes that one while @b has the other scope
  fireEvent.click(screen.getByText("@b"))
  setScope("global")
  fireEvent.click(button("Delete c"))
  setScope("notebook")
  fireEvent.click(button("Apply"))
  await waitFor(() => {
    answerAll()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // Then the reader is still below what it reads
  expect(await storedVariables()).toEqual([saved, reader])
})

it.each(["notebook", "global"] as const)(
  "keeps the origin of a clicked %s value when Enter in the bar tries it again",
  async (scope) => {
    // Given a value that a click set, and that cannot be used
    const clicked: NotebookVariable = { ...saved, kind: "text", value: "@none" }
    const { storedVariables } = await setup(
      9612,
      scope === "notebook" ? [clicked] : [],
      scope === "global" ? [clicked] : [],
    )
    const field = await screen.findByLabelText("@a")
    await waitFor(() => expect(field).toBeInvalid())
    const press = (value: string) =>
      act(async () => {
        fireEvent.change(field, { target: { value } })
        fireEvent.keyDown(field, { key: "Enter" })
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    const stored = async () =>
      scope === "notebook"
        ? storedVariables()
        : (await db.notebook_globals.get("globals"))?.variables

    // When the user presses Enter on it, then it stays as it is
    await press(clicked.value)
    expect(await stored()).toEqual([clicked])

    // And another value is one that the user wrote
    await press("2")
    expect(await stored()).toEqual([
      { ...clicked, value: "2", valueAuthored: true },
    ])
  },
)

it("requires Apply before copying All values fetched with different inputs", async () => {
  // Given a query list fetched for Paris
  const { answerAll } = await setup(9606, [
    { kind: "expression", name: "place", value: "'Paris'" },
    {
      ...createListVariable("city"),
      source: { type: "query", query: "SELECT @place AS city" },
    },
  ])
  await waitFor(() => {
    answerAll()
    expect(button("Variables (2)")).toHaveAttribute("aria-busy", "false")
  })
  fireEvent.click(button("Variables (2)"))
  expect(button("Copy")).toBeEnabled()

  // When only the draft input changes
  type("Value", "'Rome'")

  // Then the stale list cannot be copied alongside Rome
  expect(button("Copy")).toBeDisabled()
  type("Value", "'Paris'")
  expect(button("Copy")).toBeEnabled()
})

it("omits waiting declarations from Copy until their input has a value", async () => {
  // Given a saved expression waiting for a blank textbox
  await setup(9607, [
    { kind: "text", name: "rate", value: "" },
    { kind: "expression", name: "adjusted", value: "@rate + 1" },
  ])
  const trigger = await screen.findByRole("button", {
    name: "Variable errors Variables (2)",
  })

  // When reopening and then editing the draft
  fireEvent.click(trigger)

  // Then neither the saved nor the edited blank value yields a broken block
  expect(button("Copy")).toBeDisabled()
  fireEvent.click(within(screen.getByRole("dialog")).getByText("@rate"))
  type("Default value", "2")
  expect(button("Copy")).toBeEnabled()
  type("Default value", " ")
  expect(button("Copy")).toBeDisabled()
})

it("saves imported DECLARE values as written by the user, without those of a time range", async () => {
  // Given a DECLARE block in the clipboard, as Copy writes it for a notebook
  // with a time range
  const copied =
    "DECLARE @timeTo := now(), @timeFrom := dateadd('h', -1, @timeTo), " +
    "@timeFilter := interval(@timeFrom, @timeTo), @a := 7"
  stubClipboard(copied)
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

const listOf = (patch: Partial<ListVariable>): ListVariable => ({
  ...createListVariable("v"),
  label: "Venue",
  source: { type: "custom", entries: "'LSE', 'XETR' as Xetra" },
  multi: true,
  ...patch,
})
const [lse, xetr] = [
  { value: "'LSE'", label: "'LSE'" },
  { value: "'XETR'", label: "Xetra" },
]
it.each<[string, ListVariable, Partial<ListVariable>]>([
  [
    "variable-multi",
    listOf({ selected: [lse, xetr] }),
    { multi: false, selected: [lse] },
  ],
  ["variable-include-all", listOf({}), { includeAll: false, selected: [] }],
])(
  "cuts the selection only if %s stays off when the user applies it",
  async (option, list, cut) => {
    // Given a list whose selection needs that option
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const { answerAll, storedVariables } = await setup(9620, [list])
    answerAll()
    await openDialog()

    // When the user switches it off and on again, then there is nothing to apply
    fireEvent.click(byHook(option))
    expect(button("Apply")).toBeEnabled()
    fireEvent.click(byHook(option))
    expect(button("Apply")).toBeDisabled()

    // And off, only what a list without it can have is stored
    fireEvent.click(byHook(option))
    fireEvent.click(button("Apply"))
    await waitFor(() => {
      answerAll()
      expect(screen.queryByRole("dialog")).toBeNull()
    })
    expect(await storedVariables()).toEqual([{ ...list, ...cut }])
  },
)

const importKinds: [string, NotebookVariable][] = [
  [
    "Fixed",
    { name: "v", kind: "expression", value: "'LSE'", description: "Venue" },
  ],
  ["Textbox", { name: "v", kind: "text", value: "'LSE'", label: "Venue" }],
  ["picked list", listOf({ selected: [{ value: "'XETR'", label: "Xetra" }] })],
  ["All list", listOf({})],
  [
    "query list",
    listOf({ source: { type: "query", query: "SELECT city FROM t" } }),
  ],
  ["custom All list", listOf({ all: { mode: "custom", value: "'%' " } })],
  ["blank list", listOf({ selected: [] })],
  [
    "list without loaded values",
    listOf({ source: { type: "query", query: "SELECT @timeFrom" } }),
  ],
]
it.each(
  importKinds.flatMap(([kind, variable]) =>
    (["notebook", "global"] as const).map((scope) => ({
      kind,
      variable,
      scope,
    })),
  ),
)(
  "imports values into a $scope $kind without changing its definition or selection",
  async ({ variable, scope }) => {
    // Given a variable next to another one, and the block that Copy writes
    const info = vi.spyOn(toast, "info")
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const clipboard = stubClipboard()
    const { answerAll, storedVariables } = await setup(
      9608,
      scope === "global" ? [saved] : [saved, variable],
      scope === "global" ? [variable] : [],
    )
    await waitFor(() => {
      answerAll()
      expect(button(/Variables \(2\)/)).toHaveAttribute("aria-busy", "false")
    })
    fireEvent.click(button(/Variables \(2\)/))
    fireEvent.click(button("Copy"))
    await waitFor(() => expect(clipboard.content).toContain("@a := 1"))
    const importBlock = () =>
      act(async () => {
        fireEvent.click(button("Import from clipboard"))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

    // When the user imports that block
    await importBlock()

    // Then there is nothing to apply or to tell
    expect(button("Apply")).toBeDisabled()
    expect(info).not.toHaveBeenCalled()

    // And when a block has another value for it, in another case, and a new name
    clipboard.content = "DECLARE @a := 1, @V := 'XPAR', @added := 2"
    await importBlock()
    fireEvent.click(button("Apply"))
    await waitFor(() => {
      answerAll()
      expect(screen.queryByRole("dialog")).toBeNull()
    })

    // Then a value of this notebook changes, and one toast names what does not
    const taken = scope === "notebook" && variable.kind !== "list"
    expect(await storedVariables()).toEqual([
      saved,
      ...(scope === "global"
        ? []
        : taken
          ? [{ ...variable, value: "'XPAR'", valueAuthored: true }]
          : [variable]),
      { name: "added", kind: "expression", value: "2", valueAuthored: true },
    ])
    expect((await db.notebook_globals.get("globals"))?.variables).toEqual(
      scope === "global" ? [variable] : [],
    )
    expect(info.mock.calls.map(([message]) => message)).toEqual(
      taken ? [] : [expect.stringContaining("Not imported: @v.")],
    )
  },
)

it.each<[string, () => void | Promise<void>]>([
  [
    "moves the input up",
    () => fireEvent.keyDown(button(/^Reorder b/), { key: "ArrowUp" }),
  ],
  ["deletes the variable", () => fireEvent.click(button("Delete a"))],
  [
    "imports another value",
    async () => {
      stubClipboard("DECLARE @a := 7")
      fireEvent.click(button("Import from clipboard"))
      await waitFor(() =>
        expect(screen.getByLabelText("Value")).toHaveValue("7"),
      )
    },
  ],
  [
    "shares the input with all notebooks",
    () => {
      fireEvent.click(screen.getByText("@b"))
      setScope("global")
    },
  ],
])("drops the refusal of an Apply once the user %s", async (_, change) => {
  // Given an Apply refused because @a reads @b, which is below it
  const { answerAll } = await setup(9609)
  answerAll()
  await openDialog()
  type("Value", "@b + 1")
  fireEvent.click(button("Add variable"))
  type("Name", "b")
  type("Value", "2")
  fireEvent.click(button("Apply"))
  const refusals = () => screen.queryAllByText(/@b is not declared above/)
  await waitFor(() => {
    answerAll()
    expect(refusals()).toHaveLength(2)
  })

  // When the user does what it asks, or takes the variable away
  await change()

  // Then neither the form nor the footer repeats it
  expect(refusals()).toEqual([])
})

it.each([
  [
    "does not mark a shared list that waits for a time range",
    "@timeFrom",
    "global",
  ],
  [
    "marks a list of the notebook that waits for a time range",
    "@timeFrom",
    "notebook",
  ],
  ["marks a shared list that reads an unknown name", "@nosuch", "global"],
])("%s", async (behavior, reference, scope) => {
  // Given a notebook without a time range, that list and a shared Textbox
  vi.stubGlobal("matchMedia", () => ({ matches: false }))
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  const list = listOf({
    label: undefined,
    source: { type: "query", query: `SELECT ${reference}` },
  })
  const text: NotebookVariable = { name: "t", kind: "text", value: "1" }
  const { answerAll } = await setup(
    9610,
    scope === "notebook" ? [list] : [],
    scope === "global" ? [list, text] : [text],
  )
  const marked = behavior.startsWith("marks")
  const message =
    reference === "@nosuch" ? "@nosuch is not declared" : "Set a time range"
  const expectMark = async () => {
    await waitFor(() => {
      answerAll()
      expect(button(/Variables \(2\)/)).toHaveAttribute("aria-busy", "false")
    })
    expect(screen.queryAllByLabelText("Variable errors")).toHaveLength(
      marked ? 1 : 0,
    )
    fireEvent.click(button("@v"))
    const status = byHook("variable-list-status-v").querySelector("span")
    expect(status).toHaveTextContent(message)
    expect(status).toHaveStyle({
      color: darkTheme.color[marked ? "statusDanger" : "contentSecondary"],
    })
    fireEvent.click(button("@v"))
  }

  // Then the Variables button and the picker agree, and the picker says why
  await expectMark()

  // And when the user changes the Textbox, which the list does not read
  type("@t", "2")
  fireEvent.blur(screen.getByLabelText("@t"))
  await waitFor(async () => {
    answerAll()
    const stored = await db.notebook_globals.get("globals")
    expect(stored?.variables.at(-1)).toMatchObject({ value: "2" })
  })

  // Then nothing about the list changes
  await expectMark()

  // And the dialog opens at the marked list, and says why
  fireEvent.click(byHook("notebook-variables"))
  const dialog = await screen.findByRole("dialog")
  expect(selectedRow()).toHaveTextContent("@v")
  expect(byHook("variable-problem")).toHaveTextContent(message)
  expect(dialog.textContent?.includes(`@v: ${message}`)).toBe(marked)
})

describe("an Apply above a list that reads @region", () => {
  const top: NotebookVariable = { ...saved, name: "top" }
  const region: NotebookVariable = { ...saved, name: "region", value: "'EU'" }
  // What the picker says of the list, and its query.
  const lists = {
    "has values": ["1 value", "SELECT m FROM markets WHERE r = @region"],
    "has failed": ["does not exist", "SELECT m FROM gone WHERE r = @region"],
    "still loads": ["Loading values", "SELECT m FROM slow WHERE r = @region"],
    "reads an unknown name too": [
      "@nosuch is not declared",
      "SELECT m FROM markets WHERE x = @nosuch AND r = @region",
    ],
  }
  const rename = (from: string, to: string) => {
    fireEvent.click(screen.getByText(`@${from}`))
    type("Name", to)
  }
  const deleteSharedList = () =>
    fireEvent.click(screen.getAllByRole("button", { name: "Delete market" })[0])
  const changes = {
    "renames it": () => rename("region", "area"),
    "deletes it": () => fireEvent.click(button("Delete region")),
    "moves it below": () =>
      fireEvent.keyDown(button(/^Reorder region/), { key: "ArrowDown" }),
    "renames another": () => rename("top", "other"),
    "deletes another above it": () => fireEvent.click(button("Delete top")),
    "labels the one of the notebook": () => {
      fireEvent.click(
        within(screen.getByRole("dialog")).getAllByText("@market").at(-1)!,
      )
      type("Label", "Market")
    },
    "renames it, and another to @constructor": () => {
      rename("region", "area")
      rename("top", "constructor")
    },
    "renames it and deletes the shared list": () => {
      rename("region", "area")
      deleteSharedList()
    },
    "shares the list in place of the shared one": () => {
      deleteSharedList()
      fireEvent.click(within(screen.getByRole("dialog")).getByText("@market"))
      setScope("global")
    },
  }
  // The shared variables, and those of the notebook.
  const scopes = {
    shared: (list: ListVariable) => [[top, region, list], []],
    notebook: (list: ListVariable) => [[top, region], [list]],
    // It came with a copy of a shared list, and with what the list reads.
    imported: (list: ListVariable) => [
      [top, list],
      [region, list],
    ],
  }
  type Scope = keyof typeof scopes
  type State = keyof typeof lists
  type Change = keyof typeof changes

  // Returns the names that are stored before the Apply, and once it has ended.
  const apply = async (scope: Scope, state: State, change: Change) => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const [status, query] = lists[state]
    const market: ListVariable = {
      ...createListVariable("market"),
      source: { type: "query", query },
      selected: [{ value: "'M1'", label: "M1" }],
    }
    const [shared, own] = scopes[scope](market)
    const { answerAll, storedVariables } = await setup(9614, own, shared)
    const storedNames = async () => {
      const { variables } = (await db.notebook_globals.get("globals"))!
      return [...variables, ...(await storedVariables())!].map(
        ({ name }) => name,
      )
    }
    const before = await storedNames()
    const pickers = await screen.findAllByRole("button", { name: "@market" })
    fireEvent.click(pickers.at(-1)!)
    await waitFor(() => {
      answerAll()
      expect(byHook("variable-list-status-market")).toHaveTextContent(status)
    })
    fireEvent.click(pickers.at(-1)!)
    fireEvent.click(byHook("notebook-variables"))
    changes[change]()
    fireEvent.click(button("Apply"))
    await waitFor(() => {
      answerAll()
      if (screen.queryByRole("dialog")) expect(button("Apply")).toBeEnabled()
    })
    return { before, after: await storedNames() }
  }

  it.each<[Scope, State, Change]>([
    ["shared", "has values", "renames it"],
    ["shared", "has values", "deletes it"],
    ["shared", "has values", "moves it below"],
    ["shared", "has values", "renames it, and another to @constructor"],
    ["shared", "has failed", "renames it"],
    ["shared", "has failed", "deletes it"],
    ["shared", "has failed", "moves it below"],
    ["shared", "still loads", "renames it"],
    ["shared", "still loads", "deletes it"],
    ["shared", "still loads", "moves it below"],
    ["shared", "reads an unknown name too", "renames it"],
    ["notebook", "has failed", "renames it"],
    ["notebook", "has failed", "deletes it"],
    ["notebook", "still loads", "renames it"],
    ["notebook", "still loads", "deletes it"],
    ["imported", "has values", "renames it"],
    ["imported", "has failed", "renames it"],
    ["imported", "has failed", "renames it and deletes the shared list"],
    ["imported", "has values", "shares the list in place of the shared one"],
  ])(
    "is refused when the %s list %s and the user %s",
    async (scope, state, change) => {
      // Given that list below @region
      // When the user takes the name from above it
      const { before, after } = await apply(scope, state, change)

      // Then the dialog says so, whatever the list had, and nothing is stored
      expect(screen.getByRole("dialog")).toHaveTextContent(
        "@market: @region is not declared above this variable. Define it first, or move it up.",
      )
      expect(after).toEqual(before)

      // And it is at the list that lost the name, not at one of the same name
      const isShared = scope === "shared" || change.startsWith("shares")
      expect(selectedRow()).toHaveTextContent("@market")
      expect(selectedRow()).toHaveAttribute(
        "data-scope",
        isShared ? "global" : "notebook",
      )
    },
  )

  it.each<[Scope, State, Change, string]>([
    ["shared", "has failed", "renames another", "other, region, market"],
    ["shared", "has failed", "deletes another above it", "region, market"],
    [
      "shared",
      "reads an unknown name too",
      "renames another",
      "other, region, market",
    ],
    [
      "imported",
      "has values",
      "renames another",
      "other, market, region, market",
    ],
    [
      "imported",
      "has values",
      "labels the one of the notebook",
      "top, market, region, market",
    ],
  ])(
    "is stored when the %s list %s and the user %s",
    async (scope, state, change, expected) => {
      // Given a list with an error, of the notebook or beside its own
      // When the user changes what it does not read
      const { after } = await apply(scope, state, change)

      // Then that error does not keep the change from being stored
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(after.join(", ")).toBe(expected)
    },
  )
})

it.each<[string, () => void, string]>([
  ["describes another", () => type("Description", "Top"), "top, a, t, last"],
  [
    "deletes another above it",
    () => fireEvent.click(button("Delete top")),
    "a, t, last",
  ],
  [
    "moves it",
    () => fireEvent.keyDown(button(/^Reorder t\b/), { key: "ArrowDown" }),
    "top, a, last, t",
  ],
  [
    "describes what it reads",
    () => {
      fireEvent.click(screen.getByText("@a"))
      type("Description", "A")
    },
    "top, a, t, last",
  ],
  [
    "edits what it reads",
    () => {
      fireEvent.click(screen.getByText("@a"))
      type("Value", "2")
    },
    "refused",
  ],
  [
    "edits it",
    () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByText("@t"))
      type("Label", "Text")
    },
    "refused",
  ],
])(
  "ends an Apply after the user %s, beside a value whose fault only it finds",
  async (_, change, expected) => {
    // Given a Textbox that the server refuses, which opening does not ask about
    const text = "(SELECT m FROM gone WHERE r = @a)"
    const { answerAll, storedVariables } = await setup(9618, [
      { ...saved, name: "top" },
      saved,
      { name: "t", kind: "text", value: text },
      { ...saved, name: "last" },
    ])
    fireEvent.click(
      await screen.findByRole("button", { name: "Variables (4)" }),
    )
    await screen.findByRole("dialog")

    // When the user applies that change
    change()
    fireEvent.click(button("Apply"))
    await waitFor(() => {
      answerAll()
      if (screen.queryByRole("dialog")) expect(button("Apply")).toBeEnabled()
    })

    // Then the fault refuses it only at an edit, or at what reads an edit
    const names = (await storedVariables())?.map(({ name }) => name).join(", ")
    expect(screen.queryByRole("dialog") ? "refused" : names).toBe(expected)

    // And once it is stored, the Variables button has the mark of the fault
    expect(screen.queryAllByLabelText("Variable errors")).toHaveLength(
      expected === "refused" ? 0 : 1,
    )
  },
)

it("counts no variable that Override has just removed as a reader of an old name", async () => {
  // Given a shared @desk that two notebooks read: one only for its own @sym,
  // above its own @desk, and the other in a cell
  const variable = (name: string, value: string) => ({ ...saved, name, value })
  const [desk, own] = [variable("desk", "'US'"), variable("desk", "'own'")]
  const sym = variable("sym", "concat(@desk, '-1')")
  const seed = (id: number, sql: string, variables: NotebookVariable[]) =>
    seedNotebookBuffer(id, {
      cells: [{ id: "c", position: 0, value: sql }],
      settings: { variables },
    }).then(() => db.buffers.update(id, { label: `Notebook ${id}` }))
  await seed(9616, "SELECT @sym, @desk", [sym, own])
  await seed(9617, "SELECT @desk", [])
  const { answerAll } = await setup(9615, [], [desk])
  await screen.findByRole("button", { name: "Variables (1)" })
  await openDialog()

  // When it is renamed to @sym, and the @sym of the first notebook goes for it
  type("Name", "sym")
  fireEvent.click(button("Apply"))
  fireEvent.click(await screen.findByText("Override"))

  // Then the question is about the second notebook only
  const copy = await screen.findByText("Copy to those notebooks")
  const read = within(screen.getByRole("alertdialog")).getAllByRole("listitem")
  expect(read.map((item) => item.textContent)).toEqual([
    "@desk in Notebook 9617",
  ])

  // And only that one gets a copy
  fireEvent.click(copy)
  await waitFor(() => {
    answerAll()
    expect(screen.queryByRole("dialog")).toBeNull()
  })
  const variablesOf = async (id: number) =>
    (await db.buffers.get(id))?.notebookViewState?.settings?.variables
  expect(await variablesOf(9616)).toEqual([own])
  expect(await variablesOf(9617)).toEqual([desk])
  expect((await db.notebook_globals.get("globals"))?.variables).toEqual([
    { ...desk, name: "sym" },
  ])
})

describe("unshadowing a local variable", () => {
  it.each<[string, () => void]>([
    [
      "deletes it",
      () =>
        fireEvent.click(screen.getAllByRole("button", { name: "Delete a" })[1]),
    ],
    [
      "renames it",
      () => {
        fireEvent.click(
          within(screen.getByRole("dialog")).getAllByText("@a")[1],
        )
        type("Name", "a2")
      },
    ],
    [
      "moves it below its reader",
      () =>
        fireEvent.keyDown(
          screen.getAllByRole("button", { name: /^Reorder a\b/ })[1],
          { key: "ArrowDown" },
        ),
    ],
  ])(
    "refuses Apply when the user %s and exposes a failing global to a downstream reader",
    async (_, change) => {
      // Given a failing global @a shadowed by healthy local @a, and local @b reading @a
      const brokenGlobal: NotebookVariable = {
        name: "a",
        kind: "expression",
        value: "(SELECT 1 FROM gone)",
      }
      const localA: NotebookVariable = {
        name: "a",
        kind: "expression",
        value: "1",
      }
      const readerB: NotebookVariable = {
        name: "b",
        kind: "expression",
        value: "@a + 1",
      }
      const { answerAll, storedVariables } = await setup(
        9620,
        [localA, readerB],
        [brokenGlobal],
      )
      fireEvent.click(
        await screen.findByRole("button", { name: "Variables (3)" }),
      )
      await screen.findByRole("dialog")

      // When the user unshadows local @a and clicks Apply
      change()
      fireEvent.click(button("Apply"))
      await waitFor(() => {
        answerAll()
        expect(button("Apply")).toBeEnabled()
      })

      // Then Apply stays open with @b's error and persists nothing
      expect(screen.getByRole("dialog")).toHaveTextContent(
        "Cannot validate because @a failed.",
      )
      expect(selectedRow()).toHaveTextContent("@b")
      expect(await storedVariables()).toEqual([localA, readerB])
    },
  )
})

it("refuses Apply when an edited input breaks a previously waiting downstream variable", async () => {
  // Given a blank textbox @a and downstream @b waiting on @a
  const blankText: NotebookVariable = { name: "a", kind: "text", value: "" }
  const brokenReader: NotebookVariable = {
    name: "b",
    kind: "expression",
    value: "(SELECT 1 FROM gone WHERE x = @a)",
  }
  const { answerAll, storedVariables } = await setup(9621, [
    blankText,
    brokenReader,
  ])
  fireEvent.click(await screen.findByRole("button", { name: "Variables (2)" }))
  await screen.findByRole("dialog")

  // When the user supplies a value for @a and clicks Apply
  fireEvent.click(within(screen.getByRole("dialog")).getByText("@a"))
  type("Default value", "1")
  fireEvent.click(button("Apply"))
  await waitFor(() => {
    answerAll()
    expect(button("Apply")).toBeEnabled()
  })

  // Then Apply rejects @b's new server error instead of treating waiting as a prior failure
  expect(screen.getByRole("dialog")).toHaveTextContent("table does not exist")
  expect(selectedRow()).toHaveTextContent("@b")
  expect(await storedVariables()).toEqual([blankText, brokenReader])
})

it("preserves new global drafts on Reload globals and warns before discarding baseline global edits", async () => {
  // Given saved globals @g1 and @g2 and a local @loc
  const g1: NotebookVariable = { name: "g1", kind: "expression", value: "1" }
  const g2: NotebookVariable = { name: "g2", kind: "expression", value: "2" }
  const loc: NotebookVariable = { name: "loc", kind: "expression", value: "3" }
  const { answerAll } = await setup(9622, [loc], [g1, g2])
  fireEvent.click(await screen.findByRole("button", { name: "Variables (3)" }))
  const dialog = await screen.findByRole("dialog")

  // When the user edits @g1 and adds two new All-notebooks drafts (one colliding with a new remote global)
  fireEvent.click(within(dialog).getByText("@g1"))
  type("Value", "10")
  fireEvent.click(button("Add variable"))
  type("Name", "freshGlobal")
  type("Value", "100")
  setScope("global")
  fireEvent.click(button("Add variable"))
  type("Name", "taken")
  type("Value", "200")
  setScope("global")

  // And globals change elsewhere (bumping revision and introducing @TAKEN)
  const remoteTaken: NotebookVariable = {
    name: "TAKEN",
    kind: "expression",
    value: "99",
  }
  await db.notebook_globals.put({
    id: "globals",
    variables: [g1, { ...g2, value: "22" }, remoteTaken],
    revision: 2,
  })
  fireEvent.click(button("Apply"))

  // Then the footer explicitly warns that reloading discards unsaved global edits
  expect(
    await within(dialog).findByText(
      /Global variables changed elsewhere\. Reload globals to review and apply again\. Reloading discards unsaved global edits\./,
    ),
  ).toBeVisible()

  // When the user clicks Reload globals
  fireEvent.click(button("Reload globals"))
  await waitFor(() =>
    expect(
      within(byHook("variables-global-section")).getByText("@TAKEN"),
    ).toBeVisible(),
  )

  // Then the non-colliding new global stays in All notebooks, the colliding one demotes to This notebook,
  // and baseline @g1 reverts to its reloaded value
  expect(
    within(byHook("variables-global-section")).getByText("@freshGlobal"),
  ).toBeVisible()
  expect(
    within(byHook("variables-notebook-section")).getByText("@taken"),
  ).toBeVisible()
  expect(
    within(byHook("variables-global-section")).getByText("@g1"),
  ).toBeVisible()
  fireEvent.click(within(byHook("variables-global-section")).getByText("@g1"))
  expect(screen.getByLabelText("Value")).toHaveValue("1")

  // And removing the colliding draft lets Apply commit the preserved new global
  fireEvent.click(button("Delete taken"))
  fireEvent.click(button("Apply"))
  await waitFor(() => {
    answerAll()
    expect(screen.queryByRole("dialog")).toBeNull()
  })
  expect((await db.notebook_globals.get("globals"))?.variables).toEqual([
    g1,
    { ...g2, value: "22" },
    remoteTaken,
    {
      name: "freshGlobal",
      kind: "expression",
      value: "100",
      valueAuthored: true,
    },
  ])
})

it.each(["custom", "query"] as const)(
  "treats a %s list without All as waiting rather than a red error after Apply",
  async (source) => {
    // Given a notebook with a custom or query List variable that includes All
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const variable: ListVariable =
      source === "custom"
        ? {
            ...createListVariable("venue"),
            source: { type: "custom", entries: "'LSE', 'XETR'" },
          }
        : {
            ...createListVariable("venue"),
            source: { type: "query", query: "SELECT city FROM t" },
          }
    const { answerAll } = await setup(9623, [variable])
    await waitFor(() => {
      answerAll()
      expect(button("Variables (1)")).toHaveAttribute("aria-busy", "false")
    })

    // When the user unchecks Include All and clicks Apply
    await openDialog()
    fireEvent.click(byHook("variable-include-all"))
    fireEvent.click(button("Apply"))
    await waitFor(() => {
      answerAll()
      expect(screen.queryByRole("dialog")).toBeNull()
    })
    await waitFor(() =>
      expect(button("Variables (1)")).toHaveAttribute("aria-busy", "false"),
    )

    // Then the toolbar trigger does not display a red Variable errors icon
    expect(screen.queryByLabelText("Variable errors")).toBeNull()

    // And reopening the dialog shows a non-error info notice directing to the variables bar
    fireEvent.click(button("Variables (1)"))
    const dialog = await screen.findByRole("dialog")
    expect(byHook("variable-problem")).toBeNull()
    expect(byHook("variables-footer-message")).toHaveTextContent("")
    expect(byHook("variable-waiting-notice")).toHaveTextContent(
      /variables bar/i,
    )
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      /variables bar/i,
    )
  },
)

it("swaps Apply to Stop while validating and keeps draft edits intact when stopped", async () => {
  // Given a dialog with an edited value and a slow validation response
  const { checkOf, answerAll, storedVariables } = await setup(9624)
  answerAll()
  await openDialog()
  type("Value", "42")
  fireEvent.click(button("Apply"))
  const pending = await checkOf("42")

  // When Stop is visible in place of Apply and the user clicks Stop
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull()
  fireEvent.click(byHook("variables-stop-apply"))
  await act(async () => {
    pending.answer()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  // Then the dialog stays open with unsaved edits intact and nothing persisted
  expect(screen.getByRole("dialog")).toBeVisible()
  expect(screen.getByLabelText("Value")).toHaveValue("42")
  expect(button("Apply")).toBeEnabled()
  expect(await storedVariables()).toEqual([saved])
})

it("aborts an in-flight Apply on unmount during pre-commit IDB reads so passive cell edits are not overwritten", async () => {
  // Given a notebook with a local and global variable where Apply awaits readStoredGlobals before commit
  const g1: NotebookVariable = { name: "g1", kind: "expression", value: "1" }
  const { answerAll, unmount, storedVariables } = await setup(
    9625,
    [saved],
    [g1],
  )
  fireEvent.click(await screen.findByRole("button", { name: "Variables (2)" }))
  const dialog = await screen.findByRole("dialog")
  fireEvent.click(within(dialog).getByText("@g1"))
  type("Value", "10")
  fireEvent.click(within(dialog).getByText("@a"))
  type("Value", "2")

  const gate = Promise.withResolvers<void>()
  const originalGet = db.notebook_globals.get.bind(db.notebook_globals)
  const getSpy = vi
    .spyOn(db.notebook_globals, "get")
    .mockImplementationOnce(((key: string) =>
      gate.promise.then(() =>
        originalGet(key),
      )) as unknown as typeof db.notebook_globals.get)

  fireEvent.click(button("Apply"))
  await waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1))

  // When the notebook unmounts during the pre-commit IndexedDB read and a passive edit updates a cell
  unmount()
  const existing = await db.buffers.get(9625)
  await db.buffers.update(9625, {
    notebookViewState: {
      ...existing!.notebookViewState!,
      cells: [{ id: "c", position: 0, value: "SELECT 'newer passive edit'" }],
    },
  })
  gate.resolve()
  await act(async () => {
    for (let i = 0; i < 5; i++) {
      answerAll()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  })
  getSpy.mockRestore()

  // Then the unmounted Apply writes neither stale cells nor the unapplied variables
  const persisted = (await db.buffers.get(9625))?.notebookViewState
  expect(persisted?.cells[0].value).toBe("SELECT 'newer passive edit'")
  expect(await storedVariables()).toEqual([saved])
  expect((await db.notebook_globals.get("globals"))?.variables).toEqual([g1])
})

it("hides the Label input for Fixed variables and shows it for Textbox and List", async () => {
  // Given a dialog open on a Fixed variable
  const { answerAll } = await setup(9626)
  answerAll()
  await openDialog()

  // Then Label is hidden for Fixed
  expect(screen.queryByLabelText("Label")).toBeNull()

  // When switching to Textbox and List
  fireEvent.keyDown(byHook("variable-type"), { key: "Enter" })
  fireEvent.click(byHook("variable-type-text"))
  expect(screen.getByLabelText("Label")).toBeVisible()

  fireEvent.keyDown(byHook("variable-type"), { key: "Enter" })
  fireEvent.click(byHook("variable-type-custom"))
  expect(screen.getByLabelText("Label")).toBeVisible()

  // And switching back to Fixed hides Label again
  fireEvent.keyDown(byHook("variable-type"), { key: "Enter" })
  fireEvent.click(byHook("variable-type-fixed"))
  expect(screen.queryByLabelText("Label")).toBeNull()
})

it("drops hidden labels when converting to Fixed and does not keep Apply enabled", async () => {
  // Given a saved unlabeled Fixed variable and a saved labeled Textbox variable
  const labeledText: NotebookVariable = {
    name: "venue",
    kind: "text",
    value: "'LSE'",
    label: "Trading venue",
  }
  const { answerAll, storedVariables } = await setup(9627, [saved, labeledText])
  await waitFor(() => {
    answerAll()
    expect(button(/Variables \(2\)/)).toHaveAttribute("aria-busy", "false")
  })
  fireEvent.click(button(/Variables \(2\)/))

  // When switching the unlabeled Fixed variable to Textbox, typing a label, and switching back
  fireEvent.keyDown(byHook("variable-type"), { key: "Enter" })
  fireEvent.click(byHook("variable-type-text"))
  fireEvent.change(screen.getByLabelText("Label"), {
    target: { value: "Ghost label" },
  })
  fireEvent.keyDown(byHook("variable-type"), { key: "Enter" })
  fireEvent.click(byHook("variable-type-fixed"))

  // Then Apply returns to disabled because the hidden label does not apply to Fixed
  expect(button("Apply")).toBeDisabled()

  // When converting the labeled Textbox variable to Fixed and applying
  fireEvent.click(screen.getByRole("button", { name: /@venue/ }))
  fireEvent.keyDown(byHook("variable-type"), { key: "Enter" })
  fireEvent.click(byHook("variable-type-fixed"))
  fireEvent.click(button("Apply"))
  await waitFor(() => {
    answerAll()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // Then the persisted Fixed variable has no hidden label
  expect(await storedVariables()).toEqual([
    saved,
    { name: "venue", kind: "expression", value: "'LSE'" },
  ])
})

it("selects the first imported variable when importing into an empty dialog", async () => {
  // Given a notebook with no local or global variables and a DECLARE block in clipboard
  stubClipboard("DECLARE @symbol := 'BTC-USD', @limit := 100")
  await setup(9628, [], [])
  fireEvent.click(button("Variables"))
  const dialog = await screen.findByRole("dialog")
  expect(within(dialog).getByText("No variables yet")).toBeVisible()

  // When the user imports from clipboard
  fireEvent.click(button("Import from clipboard"))

  // Then the empty state clears and the first imported variable opens in the editor pane
  await waitFor(() =>
    expect(within(dialog).queryByText("No variables yet")).toBeNull(),
  )
  expect(screen.getByLabelText("Name")).toHaveValue("symbol")
  expect(screen.getByLabelText("Value")).toHaveValue("'BTC-USD'")
  expect(
    within(dialog).getByRole("button", { name: /@symbol/ }),
  ).toHaveAttribute("aria-pressed", "true")
  expect(
    within(dialog).getByRole("button", { name: /@limit/ }),
  ).toHaveAttribute("aria-pressed", "false")
})

it("renders VariableList row controls as sibling buttons without nested interactive elements", async () => {
  // Given an open VariablesDialog with two variables
  const city: NotebookVariable = {
    name: "city",
    kind: "text",
    value: "'Paris'",
  }
  const { answerAll } = await setup(9629, [saved, city])
  await waitFor(() => {
    answerAll()
    expect(button("Variables (2)")).toHaveAttribute("aria-busy", "false")
  })
  fireEvent.click(button("Variables (2)"))
  const dialog = await screen.findByRole("dialog")
  const list = byHook("variables-list")

  // When inspecting the variable rows and their buttons
  const rows = Array.from(list.querySelectorAll("[data-hook='variable-row']"))
  const buttons = Array.from(list.querySelectorAll("button"))

  // Then rows are non-interactive containers and no button is nested inside another interactive control
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row.tagName).not.toBe("BUTTON")
    expect(row).not.toHaveAttribute("role", "button")
    expect(row).not.toHaveAttribute("tabindex")
  }
  for (const btn of buttons) {
    expect(btn.parentElement?.closest('button, [role="button"]')).toBeNull()
  }

  // And sibling select and delete buttons still select and delete cleanly
  const selectCity = within(dialog).getByRole("button", { name: /@city/ })
  expect(selectCity).toHaveAttribute("aria-pressed", "false")
  fireEvent.click(selectCity)
  expect(selectCity).toHaveAttribute("aria-pressed", "true")
  expect(screen.getByLabelText("Name")).toHaveValue("city")
  fireEvent.click(button("Delete city"))
  expect(within(dialog).queryByRole("button", { name: /@city/ })).toBeNull()
})

it("keeps the error tooltip closed when errors appear after focusing the Variables trigger", async () => {
  // Given a healthy notebook with a Textbox variable and focus having visited the Variables trigger
  const a: NotebookVariable = { name: "a", kind: "text", value: "1" }
  const { answerAll } = await setup(9630, [a])
  await waitFor(() => {
    answerAll()
    expect(button("Variables (1)")).toHaveAttribute("aria-busy", "false")
  })
  const trigger = button("Variables (1)")
  fireEvent.focus(trigger)
  fireEvent.blur(trigger)

  // When a failing expression is entered in the variables bar while focus is elsewhere
  const input = byHook("variable-text-a")
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: "(SELECT 1 FROM gone)" } })
  fireEvent.keyDown(input, { key: "Enter" })
  await waitFor(() => {
    answerAll()
    expect(screen.getByLabelText("Variable errors")).toBeInTheDocument()
  })

  // Then the error icon shows without popping open the tooltip unprompted
  expect(screen.queryByRole("tooltip")).toBeNull()
})

it.each([false, true])(
  "detects and overrides an agent-added local in the open notebook on global-only Apply (withOtherConflict=%s)",
  async (withOtherConflict) => {
    // Given an open notebook with VariablesDialog open and optional conflicting other notebook
    await db.buffers.clear()
    const openBufferId = withOtherConflict ? 9632 : 9631
    const otherBufferId = 9633
    const { answerAll, storedVariables, getActions } = await setup(
      openBufferId,
      [saved],
      [],
    )
    await db.buffers.update(openBufferId, { label: "Open Notebook" })
    if (withOtherConflict) {
      await seedNotebookBuffer(otherBufferId, {
        cells: [{ id: "c", position: 0, value: "SELECT @foo" }],
        settings: {
          variables: [{ name: "foo", kind: "expression", value: "'other'" }],
        },
      })
      await db.buffers.update(otherBufferId, { label: "Other Notebook" })
    }
    await waitFor(() => {
      answerAll()
      expect(button("Variables (1)")).toHaveAttribute("aria-busy", "false")
    })
    await openDialog()

    // When an agent adds local @foo and unrelated @keep to the open notebook while dialog is open
    const agentLocalFoo: NotebookVariable = {
      name: "foo",
      kind: "expression",
      value: "'local'",
      valueAuthored: true,
    }
    const agentLocalKeep: NotebookVariable = {
      name: "keep",
      kind: "expression",
      value: "'stay'",
      valueAuthored: true,
    }
    const agentEdit = withBoundNotebook(openBufferId, (controller) =>
      controller.mutate((parts) =>
        applyNotebookStateTransition(
          parts,
          {
            variables: [
              ...(parts.settings.variables ?? []),
              agentLocalFoo,
              agentLocalKeep,
            ],
            cells: parts.cells.map((cell) => ({
              id: cell.id,
              preserveValue: true,
            })),
          },
          () => "unrequested",
        ),
      ),
    )
    await waitFor(async () => {
      answerAll()
      expect(
        (await storedVariables())?.some(({ name }) => name === "foo"),
      ).toBe(true)
    })
    await agentEdit

    // And the user adds global @foo without editing locals (global-only Apply)
    fireEvent.click(button("Add variable"))
    type("Name", "foo")
    type("Value", "'global'")
    setScope("global")
    fireEvent.click(button("Apply"))

    // Then OverrideLocalsDialog appears listing the open notebook (and other notebook when present)
    const alertDialog = await screen.findByRole("alertdialog")
    const items = within(alertDialog)
      .getAllByRole("listitem")
      .map((item) => item.textContent)
    expect(items).toEqual([
      withOtherConflict
        ? "@foo in Open Notebook, Other Notebook"
        : "@foo in Open Notebook",
    ])

    // When the user confirms Override
    fireEvent.click(
      within(alertDialog).getByRole("button", { name: "Override" }),
    )
    await waitFor(() => {
      answerAll()
      expect(screen.queryByRole("dialog")).toBeNull()
    })

    // Then the new global is saved, the shadowed open-notebook local is removed atomically
    // (preserving unrelated agent locals), other notebooks are cleaned, and declarations bind global @foo
    expect((await db.notebook_globals.get("globals"))?.variables).toEqual([
      {
        name: "foo",
        kind: "expression",
        value: "'global'",
        valueAuthored: true,
      },
    ])
    expect(await storedVariables()).toEqual([saved, agentLocalKeep])
    if (withOtherConflict) {
      expect(
        (await db.buffers.get(otherBufferId))?.notebookViewState?.settings
          ?.variables,
      ).toEqual([])
    }
    expect(getActions().getDeclareEntries()).toEqual([
      { name: "foo", value: "'global'" },
      { name: "a", value: "1" },
      { name: "keep", value: "'stay'" },
    ])
  },
)

it("reopens Override dialog when an agent adds a same-name local to the open notebook while Override is open for another notebook", async () => {
  // Given Notebook B with local @foo and open Notebook A without @foo
  const openBufferId = 9636
  const otherBufferId = 9637
  const { answerAll, storedVariables } = await setup(openBufferId, [saved])
  await db.buffers.update(openBufferId, { label: "Open Notebook" })
  await seedNotebookBuffer(otherBufferId, {
    cells: [{ id: "c", position: 0, value: "SELECT @foo" }],
    settings: {
      variables: [{ name: "foo", kind: "expression", value: "'other'" }],
    },
  })
  await db.buffers.update(otherBufferId, { label: "Other Notebook" })
  await waitFor(() => {
    answerAll()
    expect(button("Variables (1)")).toHaveAttribute("aria-busy", "false")
  })
  await openDialog()

  // When the user adds global @foo and clicks Apply so OverrideLocalsDialog opens for Other Notebook
  fireEvent.click(button("Add variable"))
  type("Name", "foo")
  type("Value", "'global'")
  setScope("global")
  fireEvent.click(button("Apply"))
  const firstAlert = await screen.findByRole("alertdialog")
  expect(
    within(firstAlert)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual(["@foo in Other Notebook"])

  // And while OverrideLocalsDialog is open, an agent adds local @foo to Open Notebook
  const agentEdit = withBoundNotebook(openBufferId, (controller) =>
    controller.mutate((parts) =>
      applyNotebookStateTransition(
        parts,
        {
          variables: [
            ...(parts.settings.variables ?? []),
            {
              name: "foo",
              kind: "expression",
              value: "'local'",
              valueAuthored: true,
            },
          ],
          cells: parts.cells.map((cell) => ({
            id: cell.id,
            preserveValue: true,
          })),
        },
        () => "unrequested",
      ),
    ),
  )
  await waitFor(async () => {
    answerAll()
    expect((await storedVariables())?.some(({ name }) => name === "foo")).toBe(
      true,
    )
  })
  await agentEdit

  // When the user clicks Override on the stale confirmation
  fireEvent.click(within(firstAlert).getByRole("button", { name: "Override" }))

  // Then OverrideLocalsDialog reopens listing both Open Notebook and Other Notebook
  await waitFor(() => {
    const refreshedAlert = screen.getByRole("alertdialog")
    expect(
      within(refreshedAlert)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["@foo in Open Notebook, Other Notebook"])
  })

  // And confirming the refreshed Override dialog saves global @foo and removes both locals
  fireEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Override",
    }),
  )
  await waitFor(() => {
    answerAll()
    expect(screen.queryByRole("dialog")).toBeNull()
  })
  expect((await db.notebook_globals.get("globals"))?.variables).toEqual([
    {
      name: "foo",
      kind: "expression",
      value: "'global'",
      valueAuthored: true,
    },
  ])
  expect(await storedVariables()).toEqual([saved])
  expect(
    (await db.buffers.get(otherBufferId))?.notebookViewState?.settings
      ?.variables,
  ).toEqual([])
})

it.each([
  ["notebook", "global"],
  ["global", "notebook"],
] as const)(
  "keeps query list preview, (without NULL) summary, and Label column across rename and %s to %s scope switch",
  async (initialScope, targetScope) => {
    // Given a saved 2-column query list with labelColumn and skipped NULLs alongside another variable
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    const queryList: ListVariable = {
      ...createListVariable("sym"),
      source: {
        type: "query",
        query: "SELECT sym, name FROM instruments",
        labelColumn: "name",
      },
    }
    const bufferId = initialScope === "notebook" ? 9634 : 9635
    const { answerAll } = await setup(
      bufferId,
      initialScope === "notebook" ? [saved, queryList] : [saved],
      initialScope === "global" ? [queryList] : [],
      {
        queryRaw: () => ({
          queryId: "instruments",
          promise: Promise.resolve({
            type: "dql",
            columns: [
              { name: "sym", type: "STRING" },
              { name: "name", type: "STRING" },
            ],
            dataset: [
              ["AAPL", "Apple"],
              [null, "Missing"],
            ],
            count: 2,
          }),
        }),
      },
    )
    await waitFor(() => {
      answerAll()
      expect(button("Variables (2)")).toHaveAttribute("aria-busy", "false")
    })
    fireEvent.click(button("Variables (2)"))
    const dialog = await screen.findByRole("dialog")
    fireEvent.click(within(dialog).getByRole("button", { name: /@sym/ }))

    // Verify initial cached preview, summary, and Label column
    expect(
      within(byHook("variable-options-preview")).getByText("Apple"),
    ).toBeVisible()
    expect(selectedRow()).toHaveTextContent("All (without NULL)")
    expect(
      screen.getByRole("button", { name: "label-column: name" }),
    ).toBeVisible()

    // When the user renames the saved query list
    type("Name", "symbol")

    // Then OptionsPreview, (without NULL), and Label column remain intact
    expect(
      within(byHook("variable-options-preview")).getByText("Apple"),
    ).toBeVisible()
    expect(selectedRow()).toHaveTextContent("All (without NULL)")
    expect(
      screen.getByRole("button", { name: "label-column: name" }),
    ).toBeVisible()

    // When the user switches the variable's scope
    setScope(targetScope)

    // Then OptionsPreview, (without NULL), and Label column remain intact
    expect(
      within(byHook("variable-options-preview")).getByText("Apple"),
    ).toBeVisible()
    expect(selectedRow()).toHaveTextContent("All (without NULL)")
    expect(
      screen.getByRole("button", { name: "label-column: name" }),
    ).toBeVisible()

    // And switching to another variable and back still preserves OptionsPreview and Label column
    fireEvent.click(within(dialog).getByRole("button", { name: /@a/ }))
    fireEvent.click(within(dialog).getByRole("button", { name: /@symbol/ }))
    expect(
      within(byHook("variable-options-preview")).getByText("Apple"),
    ).toBeVisible()
    expect(
      screen.getByRole("button", { name: "label-column: name" }),
    ).toBeVisible()
  },
)
