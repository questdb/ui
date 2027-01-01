// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, waitFor } from "@testing-library/react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  findHook,
  getHook,
  queryHook,
  renderComponent,
} from "../../../test/component"
import { QuestContext } from "../../../providers"
import { db } from "../../../store/db"
import rootReducer from "../../../store/reducers"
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

// The tabs menu's "Convert to notebook" item reads the query state.
const renderTabs = (server: ReturnType<typeof heldServer>) =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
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
      </QuestContext.Provider>
    </Provider>,
  )

// The cells each imported notebook asks to run on its first open.
const storedRunRequests = () =>
  Object.values(
    JSON.parse(localStorage.getItem("notebook.importRuns") ?? "{}") as Record<
      string,
      string[]
    >,
  )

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
    runRequests: [["read"]],
  },
  imported: {
    rows: [NOTEBOOK_ROW],
    checks: 2,
    dialog: null,
    toasts: { success: ["Imported 1 tab successfully."], info: [] },
    runRequests: [["read"]],
  },
  nothing: {
    rows: [],
    checks: 0,
    dialog: null,
    toasts: {
      success: [],
      info: ["All tabs already exist. Nothing imported."],
    },
    runRequests: [],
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
    // The cells asked to run on first open, after the check.
    runRequests: string[][]
  }
>

const confirmationCases = [
  ...Object.entries(CONFIRMATIONS).map(([confirmation, row]) => ({
    confirmation,
    ...row,
  })),
  {
    ...CONFIRMATIONS.summary,
    confirmation: "summary of the variables alone",
    rows: [
      {
        ...NOTEBOOK_ROW,
        notebookViewState: {
          ...NOTEBOOK_ROW.notebookViewState,
          settings: {
            globals: [{ name: "venue", kind: "text", value: "'LSE'" }],
          },
        },
      },
    ],
    dialog: ["1 tab imported", "Imported as notebook variables: @venue"],
  },
]

beforeEach(async () => {
  clearStatementClassCache()
  Object.values(mocks.toast).forEach((spy) => spy.mockReset())
  mocks.runImportedNotebookCells.mockClear()
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  await db.buffers.clear()
})

describe("importing tabs", () => {
  it.each(confirmationCases)(
    "confirms the import ($confirmation) while the server has not answered its check, then asks the read-only cells to run on first open",
    async ({ rows, checks, dialog, toasts, runRequests }) => {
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
        expect(summary.querySelector("p div")).toBeNull()
        expect(summary.textContent?.includes("skipped")).toBe(
          dialog.includes("1 tab skipped"),
        )
      } else {
        expect(queryHook("import-summary-dialog")).toBeNull()
      }
      await waitFor(() => expect(toastsShown()).toEqual(toasts))
      await waitFor(() => expect(server.requests).toHaveLength(checks))

      // And when the server answers, the read-only cell is asked to run on
      // the notebook's first open, nothing runs now, and no toast follows the
      // confirmation
      for (const request of server.requests) request.answer()
      await waitFor(() => expect(storedRunRequests()).toEqual(runRequests))
      expect(mocks.runImportedNotebookCells).not.toHaveBeenCalled()
      expect(toastsShown()).toEqual(toasts)
    },
  )

  it("skips a notebook that cannot keep its variables, and imports the others", async () => {
    // Given a notebook whose own @base hides a shared one that @derived reads
    const fixed = (name: string, value: string) => ({
      name,
      kind: "expression",
      value,
    })
    const hiding = {
      ...NOTEBOOK_ROW,
      label: "Hiding",
      notebookViewState: {
        cells: [{ id: "c", position: 0, value: "SELECT @derived" }],
        settings: {
          variables: [fixed("base", "2")],
          globals: [fixed("base", "1"), fixed("derived", "@base + 1")],
        },
      },
    }
    renderTabs(heldServer())

    // When the file with both is imported
    await importTabs([hiding, NOTEBOOK_ROW])

    // Then the summary names the one that was left out, and why
    const dialog = await findHook("import-summary-dialog")
    expect(dialog).toHaveTextContent("1 tab imported")
    expect(dialog).toHaveTextContent("Hiding")
    expect(dialog).toHaveTextContent("@derived needs global @base")
    expect((await db.buffers.toArray()).map(({ label }) => label)).toEqual([
      "Imported notebook",
    ])
    expect(mocks.toast.error).not.toHaveBeenCalled()
  })

  it("asks no cell to run when the server never answers", async () => {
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

    // And once the checks' deadline passes, they are aborted, nothing is
    // asked to run, and no toast follows the confirmation
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_CHECK_TIMEOUT_MS)
    })
    expect(server.requests.map(({ signal }) => signal?.aborted)).toEqual([
      true,
      true,
    ])
    expect(toastsShown()).toEqual(CONFIRMATIONS.imported.toasts)
    expect(localStorage.getItem("notebook.importRuns")).toBeNull()
    expect(mocks.runImportedNotebookCells).not.toHaveBeenCalled()
  })
})
