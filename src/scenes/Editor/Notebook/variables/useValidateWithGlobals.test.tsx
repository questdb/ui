// @vitest-environment jsdom
import "fake-indexeddb/auto"
import React, { useEffect, useRef } from "react"
import { act } from "@testing-library/react"
import "../../Monaco/questdb-sql/monacoPolyfill"
import * as monaco from "monaco-editor/esm/vs/editor/editor.api"
import { beforeEach, expect, it, vi } from "vitest"
import { QuestContext } from "../../../../providers/QuestProvider"
import { db } from "../../../../store/db"
import type { NotebookVariable } from "../../../../store/notebook"
import { renderWithRedux } from "../../../../test/renderWithRedux"
import { QueryExecutionManager } from "../../../../utils/questdb"
import { Type } from "../../../../utils/questdb/types"
import { useMonacoCellEditor } from "../cells/useMonacoCellEditor"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../NotebookProvider"
import { useValidateWithGlobals } from "./useValidateWithGlobals"
import { createListVariable } from "./variableDrafts"

vi.mock("../../../../providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: () => Promise.resolve(),
    takeNotebookBatch: () => undefined,
  }),
}))

const BUFFER_ID = 9072
const LIST_QUERY = "SELECT DISTINCT symbol FROM trades"
const SQL = "SELECT * FROM trades WHERE symbol IN @sym"
const UNDECLARED = "tried to use undeclared variable `@sym`"
const DECLARED = "@sym := ('BTC-USD', 'ETH-USD')"
const BROKEN_SQL = "SELECT missing FROM symbol_trades"
const INVALID_COLUMN = "Invalid column: missing"

const ROWS = {
  type: Type.DQL,
  query: LIST_QUERY,
  columns: [{ name: "symbol", type: "SYMBOL" }],
  dataset: [["BTC-USD"], ["ETH-USD"]],
  count: 2,
  timestamp: -1,
}
const FAILURE = {
  type: Type.ERROR,
  query: LIST_QUERY,
  error: "table busy",
  position: 0,
}

// A server that holds the list query until the test answers it, and knows no
// variable but the ones a check sends.
const server = {
  lists: [] as Array<(answer: object) => void>,
  checks: [] as Array<string | undefined>,
}
const quest = {
  queryRaw: () => ({
    queryId: "list",
    promise: new Promise((resolve) => server.lists.push(resolve)),
  }),
  validateQuery: (query: string, _signal?: AbortSignal, variables?: string) => {
    if (query === SQL || query === BROKEN_SQL) server.checks.push(variables)
    if (query === BROKEN_SQL)
      return Promise.resolve({ query, error: INVALID_COLUMN, position: 7 })
    return Promise.resolve(
      query === SQL && !variables
        ? { query, error: UNDECLARED, position: query.indexOf("@sym") }
        : { query, columns: [], timestamp: -1 },
    )
  },
  abort: () => undefined,
}

let actions: NotebookActions
let editor: monaco.editor.IStandaloneCodeEditor

const CellEditor = ({ sql }: { sql: string }) => {
  actions = useNotebookActions()
  const host = useRef<HTMLDivElement>(null)
  const { handleEditorMount } = useMonacoCellEditor({
    cellId: "c",
    editorMounted: true,
    onFocus: () => undefined,
    onSaveViewState: () => undefined,
    onRunAtCursor: () => undefined,
    onRunAll: () => undefined,
    validation: useValidateWithGlobals("c"),
    getVariableSuggestions: () => [],
  })
  useEffect(() => {
    editor = monaco.editor.create(host.current!, {
      value: sql,
      overviewRulerLanes: 0,
      minimap: { enabled: false },
    })
    handleEditorMount(editor, monaco)
    return () => editor.dispose()
  }, [])
  return <div ref={host} />
}

const openCell = async (sql: string, variables: NotebookVariable[]) => {
  const initialState = {
    cells: [{ id: "c", position: 0, value: sql }],
    settings: { variables },
  }
  await db.buffers.put({
    id: BUFFER_ID,
    label: "Notebook",
    position: 0,
    value: "",
    notebookViewState: initialState,
  })
  renderWithRedux(
    <QuestContext.Provider
      value={
        {
          quest,
          questExecution: new QueryExecutionManager(),
        } as unknown as React.ContextType<typeof QuestContext>
      }
    >
      <NotebookProvider bufferId={BUFFER_ID} initialState={initialState}>
        <CellEditor sql={sql} />
      </NotebookProvider>
    </QuestContext.Provider>,
  )
}

const symbolList = (query: string): NotebookVariable => ({
  ...createListVariable("sym"),
  source: { type: "query", query },
})

const marks = () =>
  monaco.editor
    .getModelMarkers({ resource: editor.getModel()!.uri })
    .map(({ message }) => message)

// Past the debounce of the editor's check.
const moveCursor = (column: number) =>
  act(async () => {
    editor.setPosition({ lineNumber: 1, column })
    await vi.advanceTimersByTimeAsync(300)
  })

const answerList = (answer: object) =>
  act(async () => {
    await vi.waitFor(() => expect(server.lists).toHaveLength(1))
    server.lists.pop()!(answer)
    await vi.waitFor(() => expect(actions.hasPendingValues(SQL)).toBe(false))
    await vi.advanceTimersByTimeAsync(300)
  })

beforeEach(async () => {
  // Monaco only asks the canvas for the pixel ratio.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    {} as never,
  )
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  server.lists = []
  server.checks = []
  await db.notebook_options.clear()
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})

it.each([
  {
    list: "loads after the first check",
    failsFirst: false,
    marked: [],
    checks: [DECLARED],
  },
  {
    list: "fails to load and is then refreshed",
    failsFirst: true,
    marked: [UNDECLARED],
    checks: [undefined, DECLARED],
  },
])(
  "leaves no mark on a statement whose list $list",
  async ({ failsFirst, marked, checks }) => {
    // Given a cell that uses a query list set to All
    await openCell(SQL, [symbolList(LIST_QUERY)])
    if (failsFirst) await answerList(FAILURE)

    // When the user moves in the statement before the list has values
    await moveCursor(5)
    await moveCursor(9)
    expect(marks()).toEqual(marked)
    if (failsFirst) act(() => actions.refreshVariableOptions("sym"))
    await answerList(ROWS)

    // Then the list's values clear it without another edit or cursor move
    expect(marks()).toEqual([])
    expect(server.checks).toEqual(checks)
  },
)

it("checks a marked statement once more for a change of values it does not name", async () => {
  // Given a marked statement on a view, and a list that reads another variable
  await openCell(BROKEN_SQL, [
    { name: "venue", kind: "expression", value: "'X'" },
    symbolList(`${LIST_QUERY} WHERE venue = @venue`),
  ])
  await answerList(ROWS)
  await moveCursor(5)
  expect(marks()).toEqual([INVALID_COLUMN])

  // When the user changes that variable, and the list takes long to follow
  act(() => actions.setVariableValues({ venue: "'Y'" }))
  await act(() => vi.advanceTimersByTimeAsync(600))
  await answerList({ ...ROWS, dataset: [["SOL-USD"]], count: 1 })
  await act(() => vi.advanceTimersByTimeAsync(600))

  // Then one new check carries both new values
  expect(server.checks).toEqual([
    `@venue := 'X'\n, ${DECLARED}`,
    "@venue := 'Y'\n, @sym := 'SOL-USD'",
  ])
  expect(marks()).toEqual([INVALID_COLUMN])
})

it("hints to pick a value in the variables bar for an unselected list variable", async () => {
  // Given a cell referencing a single-select list created without All (selected: [])
  await openCell(SQL, [
    {
      ...createListVariable("sym"),
      source: { type: "custom", entries: "'BTC-USD', 'ETH-USD'" },
      includeAll: false,
      selected: [],
    },
  ])

  // When JIT validation runs
  await moveCursor(5)

  // Then the Monaco marker directs the user to pick a value in the variables bar
  expect(marks()).toEqual([
    `${UNDECLARED}. Pick a value for @sym in the variables bar.`,
  ])
})
