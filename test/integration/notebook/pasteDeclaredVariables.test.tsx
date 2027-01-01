// @vitest-environment jsdom
import "fake-indexeddb/auto"
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { db } from "../../../src/store/db"
import { bufferStore } from "../../../src/store/buffers"
import type { NotebookCell } from "../../../src/store/notebook"
import { toast } from "../../../src/components/Toast"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import { NotebookProvider } from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import {
  GlobalVariablesProvider,
  useGlobalVariablesState,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"
import { buildCellClipboardPayload } from "../../../src/scenes/Editor/Notebook/cellEditing/cellClipboardPayload"
import { useCellEditActions } from "../../../src/scenes/Editor/Notebook/cellEditing/useCellEditActions"
import { useNotebookState } from "../../../src/test/notebookState"
import { expressions } from "../../../src/test/variables"
import { seedNotebookBuffer } from "./support/seedNotebookBuffer"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: bufferStore.update,
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

const lastHour = { from: "now-1h", to: "now" }
const copyOf = (value: string, patch: Partial<NotebookCell> = {}) =>
  buildCellClipboardPayload(
    [
      {
        id: "source",
        position: 0,
        value,
        lastRunStatus: "success",
        result: {
          results: [
            { type: "dql", query: value, columns: [], dataset: [], count: 0 },
          ],
          activeResultIndex: 0,
          timestamp: 1,
        },
        ...patch,
      },
    ],
    {},
  )

let edits: ReturnType<typeof useCellEditActions>
let cells: NotebookCell[]
let globalNames: string[]
const Probe = () => {
  edits = useCellEditActions()
  cells = useNotebookState().cells
  globalNames = useGlobalVariablesState().variables.map(({ name }) => name)
  return null
}

const mount = async (bufferId: number, settings = {}) => {
  await db.notebook_globals.put({
    id: "globals",
    variables: expressions({ desk: "'fx'" }),
    revision: 1,
  })
  const initialState = {
    cells: [{ id: "a", position: 0, value: "SELECT 1" }],
    settings,
  }
  await seedNotebookBuffer(bufferId, initialState)
  const queryRaw = vi.fn((_sql: string, _options: { variables?: string }) => ({
    queryId: "q",
    promise: Promise.resolve({
      type: Type.DQL,
      columns: [{ name: "x", type: "INT" }],
      dataset: [[1]],
      count: 1,
      timestamp: -1,
    }),
  }))
  const quest = {
    queryRaw,
    validateQuery: (query: string) =>
      Promise.resolve({ query, columns: [], timestamp: -1 }),
    abort: () => undefined,
  }
  renderWithRedux(
    <QuestContext.Provider
      value={
        {
          questExecution: new QueryExecutionManager(),
          quest,
        } as unknown as React.ContextType<typeof QuestContext>
      }
    >
      <GlobalVariablesProvider>
        <NotebookProvider bufferId={bufferId} initialState={initialState}>
          <Probe />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  await waitFor(() => expect(globalNames).toEqual(["desk"]))
  return queryRaw
}

it.each([
  {
    declared: "a global",
    settings: {},
    copy: copyOf("SELECT * FROM t WHERE d = @desk"),
    sends: "@desk := 'fx'",
  },
  {
    declared: "the notebook's time range",
    settings: { timeRange: lastHour },
    copy: copyOf("SELECT * FROM t WHERE @timeFilter"),
    sends: "@timeFilter :=",
  },
  {
    declared: "its own time range",
    settings: {},
    copy: copyOf("SELECT * FROM t WHERE ts > @timeFrom", {
      timeRange: lastHour,
    }),
    sends: "@timeFrom :=",
  },
])(
  "runs a pasted cell whose variable is declared by $declared",
  async ({ settings, copy, sends }) => {
    // Given a notebook where the cell's variable has a value
    const warning = vi.spyOn(toast, "warning")
    const queryRaw = await mount(9801, settings)

    // When the user pastes the cell
    act(() => edits.pasteCells(copy, "a", "shortcut"))

    // Then it runs with that value, without a warning
    await waitFor(() => expect(queryRaw).toHaveBeenCalledOnce())
    expect(queryRaw.mock.calls[0][0]).toBe(copy.cells[0].cell.value)
    expect(queryRaw.mock.calls[0][1].variables).toContain(sends)
    expect(warning).not.toHaveBeenCalled()
  },
)

it("keeps a pasted chart drawn from a global, and opens the editor of one whose time range is missing", async () => {
  // Given a notebook with a global and no time range
  const warning = vi.spyOn(toast, "warning")
  await mount(9802)

  // When the user pastes a chart of each
  act(() => {
    edits.pasteCells(copyOf("SELECT @desk", { mode: "draw" }), "a", "shortcut")
    edits.pasteCells(
      copyOf("SELECT * FROM t WHERE @timeFilter", { mode: "draw" }),
      "a",
      "shortcut",
    )
  })

  // Then only the one that cannot run shows its SQL, and the user is told why
  const modeOf = (part: string) =>
    cells.find(({ value }) => value.includes(part))?.mode
  await waitFor(() => expect(cells).toHaveLength(3))
  expect(modeOf("@desk")).toBe("draw")
  expect(modeOf("@timeFilter")).toBeUndefined()
  expect(warning).toHaveBeenCalledOnce()
  expect(warning.mock.calls[0][0]).toContain("@timefilter")
})
