import "../../test/stubBrowserGlobals"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../store/db"
import type { ListVariable, NotebookViewState } from "../../store/notebook"
import { clearStatementClassCache } from "../tools/permissions"
import type { Client } from "../questdb/client"
import {
  __resetNotebookHeadlessRunsForTests,
  runHeadlessCell,
} from "./notebookHeadlessRun"

const BUFFER_ID = 9088
const SQL = "SELECT * FROM trades WHERE symbol = @symbol"
const EXPECTED_ERROR =
  "Invalid column: @symbol. Pick a value for @symbol in the variables bar."

const unselectedSymbol = (): ListVariable => ({
  name: "symbol",
  kind: "list",
  source: { type: "custom", entries: "'BTC', 'ETH'" },
  sort: "none",
  multi: false,
  includeAll: false,
  all: { mode: "list" },
  selected: [],
})

const seedNotebook = async (view: NotebookViewState) => {
  await db.buffers.put({
    id: BUFFER_ID,
    label: "Notebook",
    value: "",
    position: 0,
    notebookViewState: view,
  })
}

beforeEach(async () => {
  __resetNotebookHeadlessRunsForTests()
  clearStatementClassCache()
  await db.buffers.clear()
  await db.notebook_globals.clear()
  await db.notebook_options.clear()
})

describe("runHeadlessCell variable error explanations", () => {
  it.each([
    {
      path: "validation failure in the run barrier",
      validateResult: {
        query: SQL,
        error: "Invalid column: @symbol",
        position: 36,
      },
    },
    {
      path: "execution failure from queryRaw",
      validateResult: {
        query: SQL,
        columns: [],
        timestamp: -1,
      },
    },
  ])(
    "appends a selection hint for an unselected list variable on $path",
    async ({ validateResult }) => {
      // Given a stored notebook with an unselected custom list @symbol
      const view: NotebookViewState = {
        cells: [{ id: "c1", position: 0, value: SQL }],
        settings: { variables: [unselectedSymbol()] },
      }
      await seedNotebook(view)
      const quest = {
        validateQuery: vi.fn().mockResolvedValue(validateResult),
        queryRaw: vi.fn(() => ({
          queryId: "q1",
          promise: Promise.resolve({
            type: "error",
            query: SQL,
            error: "Invalid column: @symbol",
            position: 36,
          }),
        })),
        abort: vi.fn(),
      } as unknown as Client

      // When running the cell headlessly
      const summary = await runHeadlessCell(
        BUFFER_ID,
        {
          isBufferClaimed: () => false,
          getQuest: () => quest,
          getBufferSeq: () => 0,
          readView: () => Promise.resolve(view),
        },
        "c1",
      )

      // Then the summary error directs the user to pick a value in the variables bar
      expect(summary.results).toEqual([`ERROR: ${EXPECTED_ERROR}`])
    },
  )
})
