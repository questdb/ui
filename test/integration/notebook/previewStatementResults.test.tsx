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
import { Notebook } from "../../../src/scenes/Editor/Notebook"
import { makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { loadCellSnapshot } from "../../../src/store/notebookResults"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { Type, type DatasetType } from "../../../src/utils/questdb/types"
import { holdServer, ServerConnection } from "./support/openNotebook"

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
  // The one cell is on screen; provide layout signals jsdom cannot supply.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private callback: (
          entries: Partial<IntersectionObserverEntry>[],
        ) => void,
      ) {}
      observe(target: Element) {
        this.callback([{ target, isIntersecting: true }])
      }
      unobserve() {}
      disconnect() {}
    },
  )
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
    Record<string, { dataset: DatasetType[]; count: number }>
  > = {},
) => {
  const value = statements.join("; ")
  const id = await db.buffers.add(
    makeBuffer({
      label: "Statement results",
      position: 0,
      notebookViewState: {
        cells: [{ id: CELL_ID, position: 0, value, autoRefresh: false }],
      },
    }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: id })
  const server = holdServer()
  // Adapt the held transport's rows so a wrong selection is visible in the grid.
  const raw = server.quest.queryRaw.bind(server.quest)
  Object.assign(server.quest, {
    queryRaw(sql: string) {
      const { queryId, promise } = raw(sql, { cancellable: true })
      return {
        queryId,
        promise: promise.then((result) =>
          result.type === Type.DQL
            ? {
                ...result,
                ...(responses[sql] ?? {
                  dataset: [[sql === READ_A ? 11 : 22]],
                }),
              }
            : result,
        ),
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
              <ActiveNotebook />
            </AIStatusProvider>
          </AIConversationProvider>
        </EditorProvider>
      </LocalStorageProvider>
    </ServerConnection>,
  )
  await screen.findByRole("button", { name: "Preview" })
  return { id, server, value }
}

const answer = (complete: () => void) =>
  act(() => Promise.resolve().then(complete))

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
    expect(screen.getByRole("gridcell", { name: "11" })).toBeVisible()
    expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(1)
    expect(screen.queryAllByRole("tab")).toHaveLength(tabCount)
    if (tabCount > 0) {
      const second = screen.getByRole("tab", { name: READ_B })
      second.focus()
      await userEvent.keyboard("{Enter}")
      expect(second).toHaveAttribute("aria-selected", "true")
      expect(screen.getByRole("gridcell", { name: "22" })).toBeVisible()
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

it.each([
  { name: "a single statement", statements: [READ_EMPTY] },
  { name: "a multi-statement cell", statements: [READ_CAPPED, READ_EMPTY] },
])(
  "shows a settled empty result in Preview for $name",
  async ({ statements }) => {
    // Given a successful empty query in Edit, optionally beside a capped result.
    const { server } = await mount(statements, {
      [READ_EMPTY]: { dataset: [], count: 0 },
      [READ_CAPPED]: { dataset: [[1]], count: 2 },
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
      fireEvent.click(emptyTab())
    }
    expect(await screen.findByText(/^0 rows in/)).toBeVisible()

    // When the reader enters Preview with the empty result selected.
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))

    // Then the grid keeps its headers and presents success without details.
    expect(screen.getByText("No rows")).toBeVisible()
    expect(screen.getByRole("status")).toHaveTextContent("No rows")
    expect(screen.getByRole("columnheader", { name: "x int" })).toBeVisible()
    expect(screen.queryAllByRole("gridcell")).toHaveLength(0)

    if (hasChooser) {
      fireEvent.click(populatedTab())
      expect(populatedTab()).toHaveAttribute("aria-selected", "true")
      expect(screen.getByRole("gridcell", { name: "1" })).toBeVisible()
      expect(screen.queryByText("No rows")).not.toBeInTheDocument()
      expect(screen.queryByText("(truncated)")).not.toBeInTheDocument()
      fireEvent.click(emptyTab())
      expect(emptyTab()).toHaveAttribute("aria-selected", "true")
      expect(screen.getByText("No rows")).toBeVisible()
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
  expect(screen.getByRole("gridcell", { name: "11" })).toBeVisible()
  expect(server.queries).toEqual([READ_A, READ_B])
})
