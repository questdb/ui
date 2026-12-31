// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
// NotebookProvider adds its script run summary to the query log.
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../src/store"
import { renderComponent } from "../../../src/test/component"
import {
  EditorProvider,
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookMode,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { db } from "../../../src/store/db"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { makeBuffer } from "../../../src/store/buffers"
import type {
  DqlQueryResult,
  NotebookViewState,
} from "../../../src/store/notebook"
import { useSelectTab } from "../../../src/hooks/useSelectTab"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { loadNotebookColumnLayout } from "../../../src/scenes/Editor/Notebook/notebookColumnLayoutStore"
import { queryKeyFor } from "../../../src/scenes/Editor/Notebook/queryKey"
import { ResultGridPanel } from "../../../src/scenes/Editor/Notebook/result-table/ResultGridPanel"
import { createResultGridViewportStore } from "../../../src/scenes/Editor/Notebook/result-table/resultGridViewportStore"
import { buildMonitoringDashboard } from "../../../src/utils/monitoring/dashboard"
import { monitoringTemplateId } from "../../../src/utils/monitoring/identity"
import {
  beginNotebookMount,
  getController,
  setNotebookModeTransition,
} from "../../../src/utils/notebooks/notebookController"
import { NotebookToolError } from "../../../src/utils/notebooks/notebookToolError"
import {
  bufferQueueDepth,
  enqueueBufferTask,
} from "../../../src/utils/notebooks/notebookBufferQueue"
import { signalUserEdit } from "../../../src/utils/notebooks/notebookAIBridge"

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
})
vi.mock("@monaco-editor/react", () => ({
  loader: { config: () => {}, init: () => new Promise(() => {}) },
}))
vi.mock(
  "../../../src/scenes/Editor/Monaco/questdb-sql/useSchemaCompletionProvider",
  () => ({ useSchemaCompletionProvider: () => {} }),
)
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
vi.mock("../../../src/components/Toast", () => ({ toast: { error: vi.fn() } }))

const DASHBOARD = 41
const OTHER = 99
const LABEL = "trades · monitoring"
const PANEL = "Live table health"

let editor!: EditorContext
let actions!: NotebookActions
let view!: NotebookViewState

// Edit and Preview mount different cell trees in Notebook. Preserve that
// remount boundary here while using the real grid and persistence.
const ModeGrid = (props: React.ComponentProps<typeof ResultGridPanel>) => {
  const mode = useNotebookMode()
  return <ResultGridPanel key={mode} {...props} />
}

const stored = () => db.buffers.get(DASHBOARD)
const panelId = () => view.cells.find((cell) => cell.name === PANEL)!.id
const storedPanelValue = async () =>
  (await stored())?.notebookViewState?.cells.find((c) => c.id === panelId())
    ?.value
// Mounts the dashboard as the console does: a seeded mount claim, then a live
// NotebookProvider (real persistence, real controller) inside EditorProvider.
const mount = async (result?: DqlQueryResult) => {
  const seed = await beginNotebookMount(DASHBOARD)
  if (seed instanceof NotebookToolError) throw seed
  const Actions = () => {
    actions = useNotebookActions()
    return null
  }
  const viewportStore = createResultGridViewportStore()
  let select!: ReturnType<typeof useSelectTab>
  const Harness = () => {
    editor = useEditor()
    select = useSelectTab()
    return (
      <>
        <span data-testid="active">{editor.activeBuffer.id}</span>
        {editor.activeBuffer.id === DASHBOARD && (
          <NotebookProvider bufferId={DASHBOARD} initialState={seed}>
            <Actions />
            {result && (
              <ModeGrid
                data={result}
                statementKey="health"
                runToken={1}
                isFocused={false}
                bufferId={DASHBOARD}
                cellId={panelId()}
                isRunning={false}
                onYieldFocus={() => {}}
                viewportStore={viewportStore}
                highlightConfig={undefined}
                cellColumns={result.columns}
                refreshIntervalMs={undefined}
              />
            )}
          </NotebookProvider>
        )}
      </>
    )
  }
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <LocalStorageProvider>
        <EditorProvider>
          <Harness />
        </EditorProvider>
      </LocalStorageProvider>
    </Provider>,
  )
  await waitFor(() =>
    expect(screen.getByTestId("active")).toHaveTextContent(String(DASHBOARD)),
  )
  await waitFor(() => expect(getController(DASHBOARD)?.kind).toBe("live"))
  return () => select(OTHER)
}

const mountHealthGrid = async () => {
  // Give the virtualizer a viewport in jsdom; assert rendered sizes, not
  // physical layout.
  for (const [key, size] of [
    ["offsetWidth", 800],
    ["offsetHeight", 400],
  ] as const) {
    vi.spyOn(HTMLElement.prototype, key, "get").mockReturnValue(size)
  }
  const query = view.cells.find((cell) => cell.name === PANEL)!.value.trim()
  const switchTab = await mount({
    type: "dql",
    query,
    columns: [{ name: "Rows", type: "LONG" }],
    dataset: [[12]],
    count: 1,
  })
  // Monitoring now opens in read-only Preview. Exercise the same grid and
  // resize flush after switching to Edit, where resizing is allowed.
  expect(
    screen.queryByRole("separator", { name: "Resize column Rows" }),
  ).not.toBeInTheDocument()
  act(() => {
    actions.setNotebookMode("edit")
  })
  await enqueueBufferTask(DASHBOARD, () => Promise.resolve())
  expect((await stored())?.templateId).toBe(monitoringTemplateId("table"))
  const resizer = await screen.findByRole("separator", {
    name: "Resize column Rows",
  })
  const width = () =>
    parseFloat(screen.getByRole("columnheader", { name: /Rows/ }).style.width)
  const savedWidth = () =>
    loadNotebookColumnLayout(DASHBOARD, panelId(), queryKeyFor(query))
      ?.columnSizing?.col_0
  return { switchTab, resizer, width, savedWidth }
}

const holdResizeDebounce = () => {
  const set = globalThis.setTimeout.bind(globalThis)
  const clear = globalThis.clearTimeout.bind(globalThis)
  const token = {} as ReturnType<typeof setTimeout>
  let pending: (() => void) | undefined
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (callback, delay, ...args) => {
      // Let Dexie and all other effects keep using real timers.
      if (
        delay !== 200 ||
        typeof callback !== "function" ||
        !new Error().stack?.includes("useColumnSizing.ts")
      ) {
        return set(callback, delay, ...args)
      }
      pending = () => callback(...args)
      return token
    },
  )
  vi.spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
    if (handle === token) pending = undefined
    else clear(handle)
  })
  return {
    isPending: () => pending !== undefined,
    getPending: () => pending,
    advance: () => {
      const commit = pending
      pending = undefined
      commit?.()
    },
  }
}

beforeEach(async () => {
  // The previous test's unmount flushes its pending debounced write through
  // this queue; let it land before re-seeding, or it overwrites the new seed.
  await enqueueBufferTask(DASHBOARD, () => Promise.resolve())
  vi.clearAllMocks()
  await db.buffers.clear()
  await db.editor_settings.clear()
  await db.notebook_results.clear()
  await db.ai_conversations.clear()
  view = buildMonitoringDashboard({
    name: "trades",
    kind: "table",
    telemetryEnabled: false,
  })
  await db.buffers.bulkPut([
    {
      id: DASHBOARD,
      ...makeBuffer({
        label: LABEL,
        position: 0,
        notebookViewState: view,
        templateId: monitoringTemplateId("table"),
        monitoring: {
          target: { kind: "table", name: "trades" },
        },
      }),
    },
    {
      id: OTHER,
      ...makeBuffer({
        label: "Other",
        position: 1,
        notebookViewState: { cells: [] },
      }),
    },
  ])
  await db.editor_settings.add({ key: "activeBufferId", value: DASHBOARD })
})

describe("switching a notebook to Preview", () => {
  it.each(["toolbar", "controller"] as const)(
    "shows the pending keyboard resize on the first Preview render via %s",
    async (route) => {
      // Given an Edit-mode grid with a visible but not yet committed resize
      const grid = await mountHealthGrid()
      const timer = holdResizeDebounce()
      const resizedWidth = grid.width() + 10
      act(() => grid.resizer.focus())
      fireEvent.keyDown(grid.resizer, { key: "ArrowRight" })
      expect(grid.width()).toBe(resizedWidth)
      expect(grid.savedWidth()).toBeUndefined()
      expect(timer.isPending()).toBe(true)

      // When Preview replaces Edit before the debounce fires
      await act(async () => {
        if (route === "toolbar") actions.setNotebookMode("preview")
        else {
          await getController(DASHBOARD)!.mutate((parts) =>
            setNotebookModeTransition(parts, "preview"),
          )
        }
      })

      // Then the first read-only grid sees the new width, without a remount
      expect(grid.resizer).not.toBeInTheDocument()
      expect(grid.savedWidth()).toBe(resizedWidth)
      expect(grid.width()).toBe(resizedWidth)
      expect(timer.isPending()).toBe(false)
    },
  )

  it("does not write a grid layout when no resize is pending", async () => {
    // Given an untouched dashboard grid in Edit
    const grid = await mountHealthGrid()
    const initialWidth = grid.width()
    const write = vi.spyOn(Storage.prototype, "setItem")
    try {
      // When switching to Preview without touching the grid
      await act(async () => {
        actions.setNotebookMode("preview")
        await enqueueBufferTask(DASHBOARD, () => Promise.resolve())
      })

      // Then the layout and reusable template stay untouched
      expect(grid.resizer).not.toBeInTheDocument()
      expect(grid.width()).toBe(initialWidth)
      expect(write).not.toHaveBeenCalledWith(
        "notebook.grid.layout",
        expect.anything(),
      )
      expect((await stored())?.templateId).toBe(monitoringTemplateId("table"))
    } finally {
      write.mockRestore()
    }
  })
})

// Closing an unedited dashboard deletes it for good, so the close must see an
// edit that only the live notebook holds (the debounced save is still pending).
describe("closing an open monitoring dashboard", () => {
  it("archives a dashboard whose live edit is not persisted yet, keeping the edit", async () => {
    await mount()
    const original = await storedPanelValue()
    expect(original).toBeDefined()
    act(() => {
      actions.updateCell(panelId(), { value: "select 42" })
      signalUserEdit(DASHBOARD)
    })
    expect(await storedPanelValue()).toBe(original)
    expect((await stored())?.templateId).toBeDefined()

    await act(async () => {
      await editor.closeBuffer(DASHBOARD)
    })

    const archived = await stored()
    expect(archived?.archived).toBe(true)
    expect(archived).not.toHaveProperty("templateId")
    expect(await storedPanelValue()).toBe("select 42")
  })

  it("keeps the focused cell when it archives a live edit", async () => {
    const focused = view.cells.find((cell) => cell.name === PANEL)!.id
    await db.buffers.update(DASHBOARD, {
      notebookViewState: { ...view, focusedCellId: focused },
    })
    await mount()
    act(() => {
      actions.updateCell(panelId(), { value: "select 42" })
      signalUserEdit(DASHBOARD)
    })

    await act(async () => {
      await editor.closeBuffer(DASHBOARD)
    })

    const archived = await stored()
    expect(archived?.archived).toBe(true)
    expect(archived?.notebookViewState?.focusedCellId).toBe(focused)
  })

  it("keeps an edit made while checking whether a closing dashboard has a chat", async () => {
    await mount()
    let finishLookup!: (found: boolean) => void
    const lookup = vi
      .spyOn(aiConversationStore, "hasNotebookConversation")
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            finishLookup = resolve
          }),
      )
    try {
      let closing!: Promise<void>
      act(() => {
        closing = editor.closeBuffer(DASHBOARD)
      })
      await waitFor(() => expect(lookup).toHaveBeenCalledWith(DASHBOARD))
      act(() => {
        actions.updateCell(panelId(), { value: "select 42" })
        signalUserEdit(DASHBOARD)
      })
      expect(await storedPanelValue()).not.toBe("select 42")

      await act(async () => {
        finishLookup(false)
        await closing
      })
      expect((await stored())?.archived).toBe(true)
      expect(await storedPanelValue()).toBe("select 42")
    } finally {
      lookup.mockRestore()
    }
  })

  it("archives when the first chat message lands after the initial close check", async () => {
    // Given an empty chat and a close held at the live-view check
    await mount()
    const conversationId = "monitoring-chat"
    await aiConversationStore.saveMeta({
      id: conversationId,
      notebookBufferId: DASHBOARD,
      conversationName: "AI Assistant",
      updatedAt: Date.now(),
      hasMessages: false,
    })
    const live = getController(DASHBOARD)!
    const readView = live.readView.bind(live)
    let finishRead = () => {}
    const delay = new Promise<void>((resolve) => {
      finishRead = resolve
    })
    const viewRead = vi
      .spyOn(live, "readView")
      .mockImplementationOnce(async () => {
        await delay
        return readView()
      })

    let closing = Promise.resolve()
    try {
      // When the prompt is saved after close has observed the empty chat
      act(() => {
        closing = editor.closeBuffer(DASHBOARD)
      })
      await waitFor(() => expect(viewRead).toHaveBeenCalledTimes(1))
      await aiConversationStore.saveMessages(conversationId, [
        {
          id: "prompt",
          role: "user",
          content: "What does this chart show?",
          timestamp: Date.now(),
        },
      ])
    } finally {
      await act(async () => {
        finishRead()
        await closing
      })
    }

    // Then the deletion check sees the saved message and preserves the notebook
    expect((await stored())?.archived).toBe(true)
  })

  it("flushes the last keyboard resize on tab switch and waits for it before close", async () => {
    const grid = await mountHealthGrid()
    const timer = holdResizeDebounce()
    const initialWidth = grid.width()
    act(() => grid.resizer.focus())
    fireEvent.keyDown(grid.resizer, { key: "ArrowRight" })
    fireEvent.keyDown(grid.resizer, { key: "ArrowRight" })
    expect(grid.width()).toBe(initialWidth + 20)
    expect(timer.isPending()).toBe(true)
    expect(grid.savedWidth()).toBeUndefined()

    let finishWrite!: () => void
    const priorWrite = enqueueBufferTask(
      DASHBOARD,
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve
        }),
    )
    let closing: Promise<void> | undefined
    try {
      await act(async () => grid.switchTab())
      expect(screen.getByTestId("active")).toHaveTextContent(String(OTHER))
      expect(timer.isPending()).toBe(false)
      expect(grid.savedWidth()).toBe(initialWidth + 20)
      expect((await stored())?.templateId).toBeDefined()

      act(() => {
        closing = editor.closeBuffer(DASHBOARD)
      })
      await waitFor(() => expect(bufferQueueDepth(DASHBOARD)).toBe(3))
      expect((await stored())?.archived).not.toBe(true)
    } finally {
      await act(async () => {
        finishWrite()
        await priorWrite
        await closing
      })
    }

    expect((await stored())?.archived).toBe(true)
    expect((await stored())?.templateId).toBeUndefined()
    expect(grid.savedWidth()).toBe(initialWidth + 20)
  })

  it("flushes a pending keyboard resize when closing the active dashboard", async () => {
    const grid = await mountHealthGrid()
    const timer = holdResizeDebounce()
    const initialWidth = grid.width()
    fireEvent.keyDown(grid.resizer, { key: "ArrowRight" })
    expect(timer.isPending()).toBe(true)
    expect(grid.savedWidth()).toBeUndefined()

    await act(async () => editor.closeBuffer(DASHBOARD))

    expect(timer.isPending()).toBe(false)
    expect((await stored())?.archived).toBe(true)
    expect(grid.savedWidth()).toBe(initialWidth + 10)
  })

  it("commits a keyboard resize after the debounce when the grid stays open", async () => {
    const grid = await mountHealthGrid()
    const timer = holdResizeDebounce()
    const initialWidth = grid.width()
    fireEvent.keyDown(grid.resizer, { key: "ArrowRight" })
    expect(grid.savedWidth()).toBeUndefined()

    act(() => timer.advance())

    expect(screen.getByTestId("active")).toHaveTextContent(String(DASHBOARD))
    expect(grid.savedWidth()).toBe(initialWidth + 10)
    await waitFor(async () =>
      expect((await stored())?.templateId).toBeUndefined(),
    )
  })

  it("does not customize a dashboard when a keyboard resize leaves the width unchanged", async () => {
    // Given a pristine grid column already at the minimum width
    localStorage.setItem(StoreKey.MAX_COLUMN_WIDTH, "60")
    const grid = await mountHealthGrid()
    const timer = holdResizeDebounce()
    expect(grid.width()).toBe(60)

    // When the user tries to make the column narrower and lets the debounce run
    fireEvent.keyDown(grid.resizer, { key: "ArrowLeft" })
    act(() => timer.advance())

    // Then the layout was not saved and close still discards the template
    expect(grid.width()).toBe(60)
    expect(grid.savedWidth()).toBeUndefined()
    await act(async () => editor.closeBuffer(DASHBOARD))
    expect(await stored()).toBeUndefined()
  })

  it("does not replace a pending real resize with a no-op resize", async () => {
    // Given a change back down to the minimum width, still pending
    localStorage.setItem(StoreKey.MAX_COLUMN_WIDTH, "60")
    const grid = await mountHealthGrid()
    const timer = holdResizeDebounce()
    fireEvent.keyDown(grid.resizer, { key: "ArrowRight" })
    fireEvent.keyDown(grid.resizer, { key: "ArrowLeft" })

    // When another narrower keypress cannot move the handle
    const lastCommit = timer.getPending()
    fireEvent.keyDown(grid.resizer, { key: "ArrowLeft" })

    // Then the real change keeps its scheduled commit
    expect(lastCommit).toBeDefined()
    expect(timer.getPending()).toBe(lastCommit)
    await act(async () => editor.closeBuffer(DASHBOARD))
    expect(grid.savedWidth()).toBe(60)
    expect((await stored())?.archived).toBe(true)
  })

  it.each([false, true])(
    "still discards an untouched dashboard (empty chat: %s)",
    async (withEmptyChat) => {
      // Given a pristine dashboard, optionally with a chat but no sent message
      await mount()
      if (withEmptyChat) {
        await aiConversationStore.saveMeta({
          id: "empty-chat",
          notebookBufferId: DASHBOARD,
          conversationName: "AI Assistant",
          updatedAt: Date.now(),
          hasMessages: false,
        })
      }
      // When the user closes it
      await act(async () => editor.closeBuffer(DASHBOARD))
      // Then there is no dashboard to restore
      expect(await stored()).toBeUndefined()
    },
  )
})
