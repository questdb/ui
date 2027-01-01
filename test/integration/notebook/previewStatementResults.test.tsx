// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"
import { queryHook, renderComponent } from "../../../src/test/component"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import { AIStatusProvider } from "../../../src/providers/AIStatusProvider"
import {
  EditorProvider,
  useEditor,
} from "../../../src/providers/EditorProvider"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import Menu from "../../../src/scenes/Editor/Menu"
import { Notebook } from "../../../src/scenes/Editor/Notebook"
import {
  loadNotebookColumnLayout,
  saveNotebookColumnLayout,
} from "../../../src/scenes/Editor/Notebook/notebookColumnLayoutStore"
import { queryKeyFor } from "../../../src/scenes/Editor/Notebook/queryKey"
import type { CellTime } from "../../../src/scenes/Editor/Notebook/variables/cellTime"
import {
  ConsoleChrome,
  FullscreenProvider,
} from "../../../src/scenes/Layout/fullscreen"
import { makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { loadCellSnapshot } from "../../../src/store/notebookResults"
import { StoreKey } from "../../../src/utils/localStorage/types"
import {
  Type,
  type ColumnDefinition,
  type DatasetType,
} from "../../../src/utils/questdb/types"
import {
  holdServer,
  ServerConnection,
  type HeldServer,
} from "./support/openNotebook"
import { stubVisibleCells } from "./support/stubVisibleCells"

vi.mock("@monaco-editor/react", async (original) => ({
  ...(await original<typeof import("@monaco-editor/react")>()),
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
})

const READ_A = "SELECT 11 AS n"
const READ_B = "SELECT 22 AS n"
const READ_EMPTY = "SELECT x FROM long_sequence(1) WHERE x = 2"
const READ_CAPPED = "SELECT x FROM long_sequence(2)"
const CELL_ID = "reads"

beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  stubVisibleCells()
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 400),
  )
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400)
  authSessionState.markNonSSOAuthenticated()
  localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
  await db.open()
  await db.buffers.clear()
  await db.notebook_results.clear()
  await db.editor_settings.clear()
})

const ActiveNotebook = () => {
  const { activeBuffer } = useEditor()
  return activeBuffer.notebookViewState ? <Notebook /> : null
}

const mount = async (
  statements: string[],
  responses: Partial<
    Record<
      string,
      {
        dataset: DatasetType[]
        count: number
        columns?: ColumnDefinition[]
        notice?: string
      }
    >
  > = {},
  chrome?: React.ReactNode,
  { restoredAt, cellTime }: { restoredAt?: number[]; cellTime?: CellTime } = {},
) => {
  const value = statements.join("; ")
  const id = await db.buffers.add(
    makeBuffer({
      label: "Statement results",
      position: 0,
      notebookViewState: {
        notebookMode: restoredAt ? "preview" : undefined,
        cells: [
          {
            id: CELL_ID,
            position: 0,
            value,
            autoRefresh: false,
            ...cellTime,
            lastRunStatus: restoredAt ? "success" : undefined,
          },
        ],
      },
    }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: id })
  if (restoredAt) {
    await db.notebook_results.put({
      bufferId: id,
      cellId: CELL_ID,
      savedAt: restoredAt[0],
      results: statements.map((query, i) => ({
        type: "dql",
        query,
        columns: [{ name: "n", type: "INT" }],
        dataset: [[i === 0 ? 11 : 22]],
        count: 1,
        fetchedAt: restoredAt[i],
      })),
    })
  }
  const server = holdServer()
  // Adapt the held transport's rows so a wrong selection is visible in the grid.
  const raw = server.quest.queryRaw.bind(server.quest)
  Object.assign(server.quest, {
    queryRaw(sql: string) {
      const { queryId, promise } = raw(sql, { cancellable: true })
      return {
        queryId,
        promise: promise.then((result) => {
          if (result.type !== Type.DQL) return result
          const { notice, ...rows } = responses[sql] ?? {
            dataset: [[sql === READ_A ? 11 : 22]],
          }
          return notice === undefined
            ? { ...result, ...rows }
            : {
                ...result,
                ...rows,
                type: Type.NOTICE,
                notice,
                position: undefined,
              }
        }),
      }
    },
  })
  server.answerValidations()
  renderComponent(
    <ServerConnection quest={server.quest}>
      <LocalStorageProvider>
        <EditorProvider>
          <AIConversationProvider>
            <AIStatusProvider>
              <FullscreenProvider>
                {chrome && <ConsoleChrome>{chrome}</ConsoleChrome>}
                <ActiveNotebook />
              </FullscreenProvider>
            </AIStatusProvider>
          </AIConversationProvider>
        </EditorProvider>
      </LocalStorageProvider>
    </ServerConnection>,
  )
  await screen.findByRole("button", { name: restoredAt ? "Edit" : "Preview" })
  return { id, server, value }
}

const answer = (complete: () => void) =>
  act(() => Promise.resolve().then(complete))

const runSingleStatement = async (server: HeldServer, statement: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Run cell" }))
  await waitFor(() => expect(server.queries).toEqual([statement]))
  await answer(() => server.completeQuery(0))
}

it.each([
  { mode: "Preview", preview: true, fullscreen: false },
  { mode: "Fullscreen Preview", preview: true, fullscreen: true },
  { mode: "Edit", preview: false, fullscreen: false },
])(
  "keeps selected-cell slash local in $mode",
  async ({ preview, fullscreen }) => {
    // Given a two-column result and the real console Docs shortcut.
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
    const sql = "SELECT 11 AS a, 22 AS b"
    const { id, server } = await mount(
      [sql],
      {
        [sql]: {
          columns: [
            { name: "a", type: "INT" },
            { name: "b", type: "INT" },
          ],
          dataset: [[11, 22]],
          count: 1,
        },
      },
      <Menu />,
    )
    await runSingleStatement(server, sql)
    const docsLauncher = screen.getByRole("button", { name: /^Search \(/ })
    if (preview)
      await userEvent.click(screen.getByRole("button", { name: "Preview" }))
    if (fullscreen) {
      await userEvent.click(screen.getByRole("button", { name: "Fullscreen" }))
      await waitFor(() => expect(docsLauncher).not.toBeVisible())
    } else {
      expect(docsLauncher).toBeVisible()
    }
    const docsSearch = () => screen.queryByPlaceholderText("Search docs")
    const secondValue = await screen.findByRole("gridcell", { name: "22" })
    const grid = screen.getByRole("grid")
    await userEvent.click(secondValue)
    expect(grid).toHaveFocus()
    expect(secondValue).toHaveAttribute("aria-selected", "true")
    expect(secondValue).toHaveAttribute("aria-colindex", "2")

    // When the selected value's column receives the slash shortcut.
    await userEvent.keyboard("/")

    // Then Docs stays closed; only Edit moves the selected column.
    expect(docsSearch()).not.toBeInTheDocument()
    expect(grid).toHaveFocus()
    const selected = screen.getByRole("gridcell", {
      name: "22",
      selected: true,
    })
    expect(selected).toHaveAttribute("aria-colindex", preview ? "2" : "1")
    expect(loadNotebookColumnLayout(id, CELL_ID, queryKeyFor(sql))).toEqual(
      preview ? null : { columnOrder: ["col_1", "col_0"] },
    )

    // Without a selection the same key still opens Docs, even in Fullscreen.
    await userEvent.keyboard("{Escape}/")
    expect(docsSearch()).toHaveFocus()
  },
)

it.each([
  { shortcut: "Ctrl+B", keys: "{Control>}b{/Control}" },
  { shortcut: "Cmd+B", keys: "{Meta>}b{/Meta}" },
])(
  "preserves the saved width on $shortcut in Preview but resets it in Edit",
  async ({ keys }) => {
    // Given a saved width for the result about to be opened.
    const { id, server } = await mount([READ_A])
    const queryKey = queryKeyFor(READ_A)
    const layout = { columnSizing: { col_0: 313 } }
    saveNotebookColumnLayout(id, CELL_ID, queryKey, layout)
    await runSingleStatement(server, READ_A)
    const header = () => screen.getByRole("columnheader", { name: /^x int/ })
    expect(header()).toHaveStyle({ width: "313px" })
    const selectValue = async () => {
      const value = await screen.findByRole("gridcell", { name: "11" })
      await userEvent.click(value)
      expect(value).toHaveAttribute("aria-selected", "true")
      expect(screen.getByRole("grid")).toHaveFocus()
    }

    // When the reader selects the value in Preview and presses reset.
    await userEvent.click(screen.getByRole("button", { name: "Preview" }))
    await selectValue()
    await userEvent.keyboard(keys)

    // Then both the rendered and saved widths survive, including back in Edit.
    expect(header()).toHaveStyle({ width: "313px" })
    expect(loadNotebookColumnLayout(id, CELL_ID, queryKey)).toEqual(layout)
    await userEvent.click(screen.getByRole("button", { name: "Edit" }))
    expect(header()).toHaveStyle({ width: "313px" })

    // The same shortcut in Edit really does reset the grid and saved layout.
    await selectValue()
    await userEvent.keyboard(keys)
    expect(header()).not.toHaveStyle({ width: "313px" })
    expect(loadNotebookColumnLayout(id, CELL_ID, queryKey)).toBeNull()
  },
)

it.each([
  { name: "one statement", statements: [READ_A], tabCount: 0 },
  { name: "two statements", statements: [READ_A, READ_B], tabCount: 2 },
])(
  "shows $tabCount Preview tabs for $name without re-executing SQL",
  async ({ statements, tabCount }) => {
    // Given a notebook that has already run all its statements in Edit.
    const { id, server, value } = await mount(statements)
    fireEvent.click(screen.getByRole("button", { name: "Run cell" }))
    await waitFor(() => expect(server.queries).toEqual(statements))
    await answer(() => statements.forEach((_, i) => server.completeQuery(i)))
    if (tabCount > 0) fireEvent.click(screen.getByRole("tab", { name: READ_A }))
    expect(await screen.findByRole("gridcell", { name: "11" })).toBeVisible()
    await waitFor(async () => {
      expect(await loadCellSnapshot(id, CELL_ID)).toMatchObject({
        results: statements.map((query, i) => ({
          query,
          dataset: [[i === 0 ? 11 : 22]],
        })),
      })
    })
    const saved = await loadCellSnapshot(id, CELL_ID)

    // When the reader enters Preview and selects the second result if present.
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    expect(await screen.findByRole("gridcell", { name: "11" })).toBeVisible()
    expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(1)
    expect(screen.queryAllByRole("tab")).toHaveLength(tabCount)
    if (tabCount > 0) {
      const second = screen.getByRole("tab", { name: READ_B })
      second.focus()
      await userEvent.keyboard("{Enter}")
      expect(second).toHaveAttribute("aria-selected", "true")
      expect(await screen.findByRole("gridcell", { name: "22" })).toBeVisible()
      expect(
        screen.queryByRole("gridcell", { name: "11" }),
      ).not.toBeInTheDocument()
    }

    // Then only the viewed result changes; neither SQL nor rows are rewritten.
    expect(
      screen.queryByRole("button", { name: "Run cell" }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Freeze left column" }),
    ).not.toBeInTheDocument()
    expect(queryHook("success-notification")).toBeNull()
    await waitFor(async () => {
      expect(await loadCellSnapshot(id, CELL_ID)).toMatchObject({
        activeResultIndex: statements.length - 1,
        results: saved?.results,
        savedAt: saved?.savedAt,
      })
      expect((await db.buffers.get(id))?.notebookViewState).toMatchObject({
        notebookMode: "preview",
        cells: [{ value }],
      })
    })
    expect(server.queries).toEqual(statements)
  },
)

it("marks a cell's own time range in the header, read-only in Preview", async () => {
  // Given a six-hour count shifted back a day in Edit.
  const cellTime = {
    timeRange: { from: "now-6h", to: "now" },
    timeShift: "-1d",
  }
  const summary = "Last 6 hours, -1d"
  const label = `Cell time range: ${summary}`
  const sql = "SELECT count() FROM trades WHERE ts IN @timeFilter"
  const { server } = await mount([sql], {}, undefined, { cellTime })
  const request = vi.spyOn(server.quest, "queryRaw")
  await runSingleStatement(server, sql)
  expect(request.mock.calls[0][1]?.variables).toContain(
    "@timeTo := dateadd('d', -1, now())",
  )
  expect(screen.getByRole("button", { name: label }).textContent).toBe(summary)

  // When
  fireEvent.click(screen.getByRole("button", { name: "Preview" }))

  // Then
  expect(await screen.findByRole("gridcell", { name: "22" })).toBeVisible()
  const readOnly = screen.getByText(summary)
  expect(readOnly).toBeVisible()
  expect(readOnly).toHaveAttribute("title", label)
  expect(queryHook("notebook-preview-cell-header")).toContainElement(readOnly)
  expect(screen.queryByRole("button", { name: /Cell time range/ })).toBeNull()
  expect(server.queries).toHaveLength(1)
})

it.each([
  { width: 400, iconOnly: false },
  { width: 280, iconOnly: true },
])(
  "shows cell time text at $width px in Preview when space allows (iconOnly=$iconOnly)",
  async ({ width, iconOnly }) => {
    // Given a cell with a time shift rendered at a fixed header width
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, width, 400),
    )
    const cellTime = { timeShift: "-1d" }
    const label = "Cell time range: -1d"
    await mount([READ_A], {}, undefined, { cellTime })

    // When switching to Preview
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))

    // Then half-width Preview cards keep the text while narrow cards collapse to an icon
    if (iconOnly) {
      expect(screen.getByRole("img", { name: label })).toBeVisible()
      expect(screen.queryByText("-1d")).toBeNull()
    } else {
      expect(screen.getByText("-1d")).toBeVisible()
      expect(screen.queryByRole("img", { name: label })).toBeNull()
    }
  },
)

it("shows the selected restored grid's fetch time on the Preview clock", async () => {
  // Given two old results restored with auto-refresh off and different fetch times.
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"])
  const dates = ["2020-04-02T07:08:09.000Z", "2020-04-03T14:22:33.000Z"]
  const { server } = await mount([READ_A, READ_B], {}, undefined, {
    restoredAt: dates.map(Date.parse),
  })
  let lastRefresh = ""
  for (const [i, sql] of [READ_A, READ_B].entries()) {
    // When switching the result tab, including in Fullscreen.
    if (i === 1)
      fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }))
    fireEvent.click(await screen.findByRole("tab", { name: sql }))
    expect(
      await screen.findByRole("gridcell", { name: i === 0 ? "11" : "22" }),
    ).toBeVisible()

    // Then the clock dates the rows being displayed, not this session.
    const clock = screen.getByRole("button", { name: "Last refresh" })
    expect(clock.closest(".cell-toolbar")).toBeInTheDocument()
    expect(clock.closest("time")).toHaveAttribute("datetime", dates[i])
    expect(clock).toHaveTextContent(/^$/)
    fireEvent.focus(clock)
    const tooltip = await screen.findByRole("tooltip")
    const prefix =
      i === 0 ? "Last refresh: Apr 2, 2020 " : "Last refresh: Apr 3, 2020 "
    expect(tooltip.textContent).toContain(prefix)
    lastRefresh = tooltip.textContent.slice(prefix.length)
    fireEvent.blur(clock)
  }
  // The same result in Edit uses the same time, timezone and locale format.
  fireEvent.click(screen.getByRole("button", { name: "Edit" }))
  expect(await screen.findByRole("gridcell", { name: "22" })).toBeVisible()
  expect(await screen.findByText(`[${lastRefresh}]`)).toBeVisible()
  expect(server.queries).toEqual([])
})

it.each([
  { name: "a single statement", statements: [READ_EMPTY] },
  { name: "a multi-statement cell", statements: [READ_CAPPED, READ_EMPTY] },
])(
  "shows a settled empty result in Preview for $name",
  async ({ statements }) => {
    // Given a successful empty query in Edit, optionally beside a capped result.
    const { server } = await mount(statements, {
      [READ_EMPTY]: { dataset: [], count: 0 },
      [READ_CAPPED]: {
        dataset: [[1]],
        count: 2,
        notice: "Loaded rows from editor.",
      },
    })
    const hasChooser = statements.length > 1
    const emptyTab = () =>
      screen.getByRole("tab", { name: /^SELECT x FROM long_sequence\(1\)/ })
    const populatedTab = () => screen.getByRole("tab", { name: READ_CAPPED })
    fireEvent.click(screen.getByRole("button", { name: "Run cell" }))
    await waitFor(() => expect(server.queries).toEqual(statements))
    await answer(() => statements.forEach((_, i) => server.completeQuery(i)))
    if (hasChooser) {
      fireEvent.click(populatedTab())
      expect(await screen.findByText("(truncated)")).toBeVisible()
      expect(screen.getByTitle("Loaded rows from editor.")).toBeInTheDocument()
      fireEvent.click(emptyTab())
    }
    expect(await screen.findByText(/^0 rows in/)).toBeVisible()

    // When the reader enters Preview with the empty result selected.
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))

    // Then the empty grid keeps its column headers without a status message.
    expect(screen.queryByText("No rows")).not.toBeInTheDocument()
    expect(screen.getByRole("columnheader", { name: "x int" })).toBeVisible()
    expect(screen.queryAllByRole("gridcell")).toHaveLength(0)

    if (hasChooser) {
      fireEvent.click(populatedTab())
      expect(populatedTab()).toHaveAttribute("aria-selected", "true")
      expect(await screen.findByRole("gridcell", { name: "1" })).toBeVisible()
      expect(screen.getByText("1 of 2 rows (truncated)")).toBeVisible()
      expect(screen.getByText("Loaded rows from editor.")).toBeVisible()
      fireEvent.click(emptyTab())
      expect(
        screen.queryByText("1 of 2 rows (truncated)"),
      ).not.toBeInTheDocument()
      expect(
        screen.queryByText("Loaded rows from editor."),
      ).not.toBeInTheDocument()
      expect(emptyTab()).toHaveAttribute("aria-selected", "true")
      expect(screen.queryByText("No rows")).not.toBeInTheDocument()
      expect(screen.getByRole("columnheader", { name: "x int" })).toBeVisible()
      expect(screen.queryAllByRole("gridcell")).toHaveLength(0)
    }
    expect(screen.queryByText(/^0 rows in/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^Execute:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^\[\d{1,2}:\d{2}:\d{2}/)).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Stop" }),
    ).not.toBeInTheDocument()
    expect(queryHook("loading-notification")).toBeNull()
    expect(server.queries).toEqual(statements)
  },
)

it("keeps Preview tabs read-only while a statement runs and when it fails", async () => {
  // Given a two-statement cell whose second read is still pending.
  const { server } = await mount([READ_A, READ_B])
  fireEvent.click(screen.getByRole("button", { name: "Run cell" }))
  await waitFor(() => expect(server.queries).toEqual([READ_A, READ_B]))
  await answer(() => server.completeQuery(0))
  expect(await screen.findByRole("tab", { name: READ_B })).toBeVisible()

  // When the reader enters Preview and chooses the pending statement.
  fireEvent.click(screen.getByRole("button", { name: "Preview" }))
  const pending = screen.getByRole("tab", { name: READ_B })
  fireEvent.click(pending)
  expect(pending).toHaveAttribute("aria-selected", "true")

  // Then the chooser does not restore the result pane's run controls or spinners.
  expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument()
  expect(queryHook("loading-notification")).toBeNull()
  const spinner = queryHook("result-tab-loading")
  if (spinner) expect(spinner).not.toBeVisible()

  // A completed failure is still readable without a fetch-time indicator.
  await answer(() => server.completeQuery(1, "Statement failed"))
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Query failed: Statement failed",
  )
  expect(queryHook("error-notification")).not.toHaveTextContent(
    /\[\d{1,2}:\d{2}:\d{2}/,
  )
  fireEvent.click(screen.getByRole("tab", { name: READ_A }))
  expect(await screen.findByRole("gridcell", { name: "11" })).toBeVisible()
  expect(server.queries).toEqual([READ_A, READ_B])
})
