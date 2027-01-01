// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { VirtuosoMockContext } from "react-virtuoso"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { findHook, getHook, renderComponent } from "../../../src/test/component"
import {
  EditorProvider,
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { SettingContext } from "../../../src/providers/SettingsProvider/context"
import { SearchPanel } from "../../../src/scenes/Search/SearchPanel"
import {
  clearPendingReveal,
  getPendingReveal,
} from "../../../src/scenes/Editor/Notebook/cellReveal"
import {
  bufferStore,
  makeBuffer,
  type Buffer,
} from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { eventBus } from "../../../src/modules/EventBus"
import { EventType } from "../../../src/modules/EventBus/types"
import { __resetNotebookBufferQueuesForTests } from "../../../src/utils/notebooks/notebookBufferQueue"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
  getController,
} from "../../../src/utils/notebooks/notebookController"
import { __resetNotebookAIBridgeForTests } from "../../../src/utils/notebooks/notebookAIBridge"
import { clearStatementClassCache } from "../../../src/utils/tools/permissions"
import {
  holdServer,
  OpenNotebook,
  ServerConnection,
  type HeldServer,
} from "../notebook/support/openNotebook"

vi.mock("@monaco-editor/react", () => ({
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
}))
vi.mock(
  "../../../src/scenes/Editor/Monaco/questdb-sql/useSchemaCompletionProvider",
  () => ({ useSchemaCompletionProvider: () => undefined }),
)
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))
const toastInfo = vi.hoisted(() => vi.fn())
vi.mock("../../../src/components/Toast", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: toastInfo },
}))

// A Search result opens its tab, or previews it when the tab is closed. While
// a script holds the tabs (here the user's multi-statement run, handed to a
// notebook as its batch), Search follows the lock like the tab bar: the result
// neither switches nor previews, and the user is told a script is running.
// Switching away would unmount the notebook and stop its batch.

const FIRST = "select 1"
const SECOND = "select 2"
const SCRIPT_RUNNING = "A script is running. Open the tab once it finishes."

type Tabs = {
  notebook: number
  sql: number
  titled: number
  otherNotebook: number
  closed: number
}

// The running script's notebook (active), an SQL tab, an SQL tab matched by
// its name only, another notebook and a closed tab; all but the first match
// "needle".
const seedTabs = async (second = SECOND): Promise<Tabs> => {
  await db.buffers.clear()
  const notebook = await db.buffers.add(
    makeBuffer({
      label: "Script – notebook",
      position: 0,
      notebookViewState: {
        cells: [
          { id: "c1", position: 0, value: FIRST },
          { id: "c2", position: 1, value: second },
        ],
      },
    }),
  )
  const sql = await db.buffers.add(
    makeBuffer({ label: "B", value: "select 'needle' as b", position: 1 }),
  )
  const titled = await db.buffers.add(
    makeBuffer({ label: "needle log", value: "select 3", position: 2 }),
  )
  const otherNotebook = await db.buffers.add(
    makeBuffer({
      label: "Other",
      position: 3,
      notebookViewState: {
        cells: [{ id: "o1", position: 0, value: "select 'needle' as o" }],
      },
    }),
  )
  const closed = await db.buffers.add(
    makeBuffer({
      label: "Old",
      value: "select 'needle' as old",
      position: -1,
      archived: true,
      archivedAt: 1,
    }),
  )
  await bufferStore.setActiveId(notebook)
  return { notebook, sql, titled, otherNotebook, closed }
}

let editor: EditorContext
const Probe = () => {
  editor = useEditor()
  return <div data-hook="editor-ready">{editor.activeBuffer.label}</div>
}

const openConsole = async (server: HeldServer, tabs: Tabs) => {
  const view = renderComponent(
    <SettingContext.Provider
      value={{
        settings: {},
        preferences: {},
        consoleConfig: {},
        warnings: [],
        refreshSettingsAndPreferences: () =>
          Promise.resolve({ settings: {}, preferences: {} }),
      }}
    >
      <ServerConnection quest={server.quest}>
        <EditorProvider>
          <OpenNotebook />
          <Probe />
          <VirtuosoMockContext.Provider
            value={{ viewportHeight: 1000, itemHeight: 32 }}
          >
            <SearchPanel open />
          </VirtuosoMockContext.Provider>
        </EditorProvider>
      </ServerConnection>
    </SettingContext.Provider>,
  )
  await findHook("editor-ready")
  await waitFor(() => expect(getController(tabs.notebook)).toBeDefined())
  return view
}

// The user's two-statement script, run as the notebook's batch, with its first
// statement in flight.
const startScript = async (server: HeldServer, tabs: Tabs, second = SECOND) => {
  await act(async () => {
    await editor.setActiveBuffer(
      (await bufferStore.getById(tabs.notebook)) as Buffer,
      {
        notebookBatch: {
          cells: [
            { id: "c1", sql: FIRST },
            { id: "c2", sql: second },
          ],
          stopAfterFailure: false,
        },
      },
    )
  })
  act(() => server.answerValidations())
  await waitFor(() => expect(server.queries).toEqual([FIRST]))
  expect(editor.getTabsDisabled()).toBe(true)
}

const search = async (query: string, summary = "4 results in 4 tabs") => {
  fireEvent.change(getHook("search-input"), { target: { value: query } })
  fireEvent.keyDown(getHook("search-input"), { key: "Enter" })
  await waitFor(() =>
    expect(getHook("search-summary")).toHaveTextContent(summary),
  )
  // The list draws its rows after the summary.
  await screen.findByRole("treeitem", { name: "Line 1: select 'needle' as b" })
}

const resultRow = (name: string | RegExp) =>
  screen.getByRole("treeitem", { name })
const results = () => screen.getByRole("tree")

// Every way the user opens a Search result, each on the kind of result it
// concerns.
const ACTIVATIONS: Array<{
  path: string
  activate: () => unknown
}> = [
  {
    path: "a click on an SQL tab's match",
    activate: () => fireEvent.click(resultRow("Line 1: select 'needle' as b")),
  },
  {
    path: "a click on an SQL tab's result group",
    activate: () => fireEvent.click(resultRow(/^B\s+- 1 result$/)),
  },
  {
    path: "a click on a tab matched by its name",
    activate: () => fireEvent.click(resultRow("needle log")),
  },
  {
    path: "a click on another notebook's cell match",
    activate: () => fireEvent.click(resultRow("SQL: select 'needle' as o")),
  },
  {
    path: "a click on a closed tab's match (preview)",
    activate: () =>
      fireEvent.click(resultRow("Line 1: select 'needle' as old")),
  },
  {
    path: "a double-click on an SQL tab's match",
    activate: () =>
      fireEvent.doubleClick(resultRow("Line 1: select 'needle' as b")),
  },
  {
    path: "a double-click on another notebook's cell match",
    activate: () =>
      fireEvent.doubleClick(resultRow("SQL: select 'needle' as o")),
  },
  {
    path: "a double-click on a closed tab's match (preview)",
    activate: () =>
      fireEvent.doubleClick(resultRow("Line 1: select 'needle' as old")),
  },
  {
    path: "the arrow key onto the first result",
    activate: () =>
      fireEvent.keyDown(results().firstChild as Element, {
        key: "ArrowDown",
      }),
  },
  {
    path: "Enter on the focused result",
    activate: async () => {
      const tree = results().firstChild as Element
      fireEvent.keyDown(tree, { key: "ArrowDown" })
      await act(async () => {})
      fireEvent.keyDown(tree, { key: "Enter" })
    },
  },
]

beforeEach(async () => {
  __resetNotebookControllerForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  __resetNotebookDexieControllerForTests()
  clearStatementClassCache()
  toastInfo.mockReset()
  clearPendingReveal()
  vi.stubGlobal(
    "matchMedia",
    () =>
      ({
        matches: false,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  )
  await db.open()
  await db.notebook_results.clear()
})

describe("a Search result opened while the user's script runs in a notebook", () => {
  it.each(ACTIVATIONS)(
    "$path neither switches nor previews, and the script runs on",
    async ({ activate }) => {
      // Given the notebook running the user's script, and Search listing
      // matches in other tabs
      const tabs = await seedTabs()
      const server = holdServer()
      const { unmount } = await openConsole(server, tabs)
      await startScript(server, tabs)
      await search("needle")

      // When the user opens a result
      await act(async () => {
        await activate()
      })
      // (the console either refuses, or switches through IndexedDB)
      await waitFor(() =>
        expect(
          toastInfo.mock.calls.length > 0 ||
            editor.getActiveBufferId() !== tabs.notebook,
        ).toBe(true),
      )

      // Then the notebook stays on screen, no closed tab is previewed, no
      // cell of another notebook waits to be revealed, and the user is told
      // a script is running
      expect(editor.getActiveBufferId()).toBe(tabs.notebook)
      expect(getHook("editor-ready")).toHaveTextContent("Script – notebook")
      expect((await bufferStore.getById(tabs.closed))?.isTemporary).not.toBe(
        true,
      )
      expect(toastInfo).toHaveBeenCalledWith(SCRIPT_RUNNING, {
        toastId: "script-running",
      })
      await act(async () => {})
      expect(getPendingReveal()).toBeNull()

      // And the script runs its next statement once the first one ends, and
      // nothing is aborted
      act(() => server.completeQuery(0))
      await waitFor(() => expect(server.queries).toEqual([FIRST, SECOND]))
      act(() => server.completeQuery(1))
      await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
      expect(vi.mocked(server.quest.abort)).not.toHaveBeenCalled()
      expect(editor.getActiveBufferId()).toBe(tabs.notebook)
      unmount()
    },
  )

  it("opens the result's tab once the script ends", async () => {
    // Given the user's script, run to its end
    const tabs = await seedTabs()
    const server = holdServer()
    const { unmount } = await openConsole(server, tabs)
    await startScript(server, tabs)
    await search("needle")
    act(() => server.completeQuery(0))
    await waitFor(() => expect(server.queries).toEqual([FIRST, SECOND]))
    act(() => server.completeQuery(1))
    await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))

    // When the user clicks a match in another tab
    act(() => {
      fireEvent.click(resultRow("Line 1: select 'needle' as b"))
    })

    // Then its tab opens, with no script notice
    await waitFor(() => expect(editor.getActiveBufferId()).toBe(tabs.sql))
    expect(toastInfo).not.toHaveBeenCalled()
    unmount()
  })

  it("still opens a match in the script's own notebook, which switches nothing", async () => {
    // Given the running script, whose second statement matches the search
    const own = "select 'needle' as own"
    const tabs = await seedTabs(own)
    const server = holdServer()
    const { unmount } = await openConsole(server, tabs)
    await startScript(server, tabs, own)
    await search("needle", "5 results in 5 tabs")
    const reveals = vi.fn()
    eventBus.subscribe(EventType.NOTEBOOK_REVEAL_CELL, reveals)

    // When the user clicks the match in the notebook on screen
    act(() => {
      fireEvent.click(resultRow("SQL: " + own))
    })

    // Then the match's cell is revealed, with no script notice
    await waitFor(() => expect(reveals).toHaveBeenCalledTimes(1))
    expect(toastInfo).not.toHaveBeenCalled()

    // And the script runs to its end on screen
    act(() => server.completeQuery(0))
    await waitFor(() => expect(server.queries).toEqual([FIRST, own]))
    act(() => server.completeQuery(1))
    await waitFor(() => expect(editor.getTabsDisabled()).toBe(false))
    expect(vi.mocked(server.quest.abort)).not.toHaveBeenCalled()
    expect(editor.getActiveBufferId()).toBe(tabs.notebook)
    eventBus.unsubscribe(EventType.NOTEBOOK_REVEAL_CELL, reveals)
    unmount()
  })
})
