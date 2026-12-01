// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  findHook,
  getHook,
  queryHook,
  renderComponent,
} from "../../../test/component"
import { QuestContext } from "../../../providers"
import { db } from "../../../store/db"
import type { ValidateQueryResult } from "../../../utils/questdb/types"
import { clearStatementClassCache } from "../../../utils/tools/permissions"
import { IMPORT_CHECK_TIMEOUT_MS } from "../../../utils/notebooks/importRunPlan"
import type { ImportConfirmation } from "./tabs"

const mocks = vi.hoisted(() => ({
  toast: {
    success: vi.fn<[content: string], void>(),
    info: vi.fn<[content: string], void>(),
    error: vi.fn<[content: string], void>(),
    warning: vi.fn<[content: string], void>(),
  },
  runImportedNotebookCells: vi.fn(() => Promise.resolve()),
}))

vi.mock("../../../components/Toast", async (actual) => ({
  ...(await actual<object>()),
  toast: mocks.toast,
}))
vi.mock("../../../providers", async (actual) => ({
  ...(await actual<object>()),
  useEditor: () => ({
    activeBuffer: { id: 1 },
    buffers: [],
    setActiveBuffer: vi.fn(),
    addBuffer: vi.fn(),
    updateBuffer: vi.fn(),
    deleteBuffer: vi.fn(),
    closeBuffer: vi.fn(),
    restoreBuffer: vi.fn(),
    reorderBuffer: vi.fn(),
    clearArchivedBuffers: vi.fn(),
    tabsDisabled: false,
    runImportedNotebookCells: mocks.runImportedNotebookCells,
  }),
}))
vi.mock("../../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
// The SQL editor does not load in jsdom; the import reads only its line
// limit (MAX_CELL_LINES) from the editor's module.
vi.mock("./index", () => ({ LINE_NUMBER_HARD_LIMIT: 99_999 }))

import { Tabs } from "./tabs"

// /sql/validate held until the test answers it: a SELECT only reads,
// anything else writes. An aborted request fails, as a fetch does.
const heldServer = () => {
  const requests: Array<{
    sql: string
    signal?: AbortSignal
    answer: () => void
  }> = []
  const validateQuery = vi.fn(
    (sql: string, signal?: AbortSignal) =>
      new Promise<ValidateQueryResult>((resolve, reject) => {
        requests.push({
          sql,
          signal,
          answer: () =>
            resolve(
              (/^\s*select/i.test(sql)
                ? { query: sql, columns: [], timestamp: -1 }
                : { queryType: "INSERT" }) as unknown as ValidateQueryResult,
            ),
        })
        signal?.addEventListener("abort", () => reject(signal.reason))
      }),
  )
  return { validateQuery, requests }
}

// A notebook as the console exports it: "read" and "write" were showing a
// result, "never" had not run.
const NOTEBOOK_ROW = {
  label: "Imported notebook",
  value: "",
  position: 0,
  notebookViewState: {
    cells: [
      {
        id: "read",
        position: 0,
        value: "SELECT 7 AS answer;",
        paneView: "result",
        lastRunStatus: "success",
      },
      {
        id: "write",
        position: 1,
        value: "INSERT INTO t VALUES (1);",
        paneView: "result",
        lastRunStatus: "success",
      },
      { id: "never", position: 2, value: "SELECT 9;" },
    ],
    settings: { layoutMode: "list" },
  },
}
// A row the import skips: no view state of any kind.
const INVALID_ROW = { label: "Broken", value: "SELECT 1", position: 1 }

const exportFile = (rows: unknown[]) => {
  const text = JSON.stringify({
    formatName: "dexie",
    formatVersion: 1,
    data: {
      databaseName: "web-console",
      databaseVersion: db.verno,
      tables: [
        {
          name: "buffers",
          schema: "++id,label,position,archived,archivedAt",
          rowCount: rows.length,
        },
      ],
      data: [{ tableName: "buffers", inbound: true, rows }],
    },
  })
  const file = new File([text], "tabs.json", { type: "application/json" })
  // jsdom's File has no arrayBuffer(); a browser's has.
  Object.defineProperty(file, "arrayBuffer", {
    value: () => Promise.resolve(new TextEncoder().encode(text).buffer),
  })
  return file
}

// The user picks "Import tabs" in the editor options menu, then the file.
const importTabs = async (rows: unknown[]) => {
  fireEvent.keyDown(getHook("editor-tabs-menu-button"), { key: "Enter" })
  fireEvent.click(await findHook("editor-tabs-menu-import"))
  // The file input this click created: one an earlier import left behind
  // belongs to that import.
  const input = await waitFor(() => {
    const inputs = document.querySelectorAll<HTMLInputElement>(
      '[data-hook="editor-tabs-import-input"]',
    )
    expect(inputs.length).toBeGreaterThan(0)
    return inputs[inputs.length - 1]
  })
  fireEvent.change(input, { target: { files: [exportFile(rows)] } })
}

const renderTabs = (server: ReturnType<typeof heldServer>) =>
  renderComponent(
    <QuestContext.Provider
      value={{
        quest: {
          validateQuery: server.validateQuery,
        } as unknown as React.ContextType<typeof QuestContext>["quest"],
        questExecution: {} as React.ContextType<
          typeof QuestContext
        >["questExecution"],
        buildVersion: { type: "oss", version: "test" },
        commitHash: "test",
      }}
    >
      <Tabs />
    </QuestContext.Provider>,
  )

// What the user is told about the imported notebook's cells that were
// showing a result, once the server has checked them.
const CHECKED_NOTE =
  "1 cell that was showing a result will run when you open its notebook. " +
  "1 cell containing DDL/DML was not run automatically."

type Toasts = { success: string[]; info: string[] }

const toastsShown = (): Toasts => ({
  success: mocks.toast.success.mock.calls.map(([text]) => text),
  info: mocks.toast.info.mock.calls.map(([text]) => text),
})

// Every way the import confirms what it wrote, with the dialog or toasts
// that say so. A new kind fails to compile until it has a row here.
const CONFIRMATIONS = {
  summary: {
    rows: [NOTEBOOK_ROW, INVALID_ROW],
    checks: 2,
    dialog: ["1 tab imported", "1 tab skipped", "Broken"],
    toasts: { success: [], info: [] },
    note: CHECKED_NOTE,
  },
  imported: {
    rows: [NOTEBOOK_ROW],
    checks: 2,
    dialog: null,
    toasts: { success: ["Imported 1 tab successfully."], info: [] },
    note: CHECKED_NOTE,
  },
  nothing: {
    rows: [],
    checks: 0,
    dialog: null,
    toasts: {
      success: [],
      info: ["All tabs already exist. Nothing imported."],
    },
    note: "",
  },
} satisfies Record<
  ImportConfirmation,
  {
    rows: unknown[]
    // Requests to the server's check: one per cell that was showing a result.
    checks: number
    // The summary dialog's texts, when it opens.
    dialog: string[] | null
    toasts: Toasts
    // The toast on the imported cells, after the check ("" when none).
    note: string
  }
>

const confirmationCases = Object.entries(CONFIRMATIONS).map(
  ([confirmation, row]) => ({ confirmation, ...row }),
)

beforeEach(async () => {
  clearStatementClassCache()
  Object.values(mocks.toast).forEach((spy) => spy.mockReset())
  mocks.runImportedNotebookCells.mockClear()
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  await db.buffers.clear()
})

describe("importing tabs", () => {
  it.each(confirmationCases)(
    "confirms the import ($confirmation) while the server has not answered its check, then notes the cells",
    async ({ rows, checks, dialog, toasts, note }) => {
      // Given a server that has not answered any check of the SQL yet
      const server = heldServer()
      renderTabs(server)

      // When the user imports the file
      await importTabs(rows)

      // Then the import is confirmed while the server has answered nothing,
      // and every cell that was showing a result is sent to the check at once
      if (dialog) {
        const summary = await findHook("import-summary-dialog")
        for (const text of dialog) expect(summary).toHaveTextContent(text)
      } else {
        expect(queryHook("import-summary-dialog")).toBeNull()
      }
      await waitFor(() => expect(toastsShown()).toEqual(toasts))
      await waitFor(() => expect(server.requests).toHaveLength(checks))

      // And when the server answers, the note on the cells follows as a
      // toast of its own
      for (const request of server.requests) request.answer()
      await waitFor(() =>
        expect(toastsShown()).toEqual({
          success: toasts.success,
          info: note ? [...toasts.info, note] : toasts.info,
        }),
      )
    },
  )

  it("notes the cells as not checked when the server never answers", async () => {
    // Given a server that accepts the checks and never answers them. Testing
    // Library ends each wait on a setTimeout(0) it only advances under Jest,
    // so the faked clock also follows real time; the checks' deadline is
    // still reached only by the advance below.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
      shouldAdvanceTime: true,
    })
    const server = heldServer()
    renderTabs(server)

    // When the user imports a notebook whose cells were showing results
    await importTabs([NOTEBOOK_ROW])

    // Then the import is confirmed at once
    await waitFor(() =>
      expect(toastsShown()).toEqual(CONFIRMATIONS.imported.toasts),
    )
    await waitFor(() => expect(server.requests).toHaveLength(2))

    // And once the checks' deadline passes, they are aborted, the note says
    // the cells could not be checked, and nothing is asked to run
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS)
    })
    expect(server.requests.map(({ signal }) => signal?.aborted)).toEqual([
      true,
      true,
    ])
    await waitFor(() =>
      expect(toastsShown()).toEqual({
        success: CONFIRMATIONS.imported.toasts.success,
        info: [
          "2 cells could not be checked for DDL/DML and were not run automatically.",
        ],
      }),
    )
    expect(localStorage.getItem("notebook.importRuns")).toBeNull()
    expect(mocks.runImportedNotebookCells).not.toHaveBeenCalled()
  })
})
