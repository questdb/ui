// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import { VirtuosoMockContext } from "react-virtuoso"
import { beforeEach, expect, it, onTestFinished, vi } from "vitest"
import { renderComponent } from "../../../src/test/component"
import { eventBus } from "../../../src/modules/EventBus"
import { EventType } from "../../../src/modules/EventBus/types"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import { AIStatusProvider } from "../../../src/providers/AIStatusProvider"
import {
  EditorProvider,
  useEditor,
} from "../../../src/providers/EditorProvider"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import { Notebook } from "../../../src/scenes/Editor/Notebook"
import { SearchResults } from "../../../src/scenes/Search/SearchResults"
import { makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { StoreKey } from "../../../src/utils/localStorage/types"
import type { SearchMatch } from "../../../src/utils/textSearch"
import { holdServer, ServerConnection } from "./support/openNotebook"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))
vi.hoisted(() =>
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null),
)

const NAME = "Search notebook"
const FIRST = "SELECT 71 AS first"
const SECOND = "SELECT 72 AS second"
const OTHER = "SELECT 73 AS other"
const scrollIntoView = vi.fn(function (this: HTMLElement) {
  return this
})

beforeEach(async () => {
  scrollIntoView.mockClear()
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  // The fixture uses only IDs that need no escaping.
  if (!globalThis.CSS?.escape)
    vi.stubGlobal("CSS", { escape: (id: string) => id })
  const original = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollIntoView",
  )
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  })
  authSessionState.markNonSSOAuthenticated()
  localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
  await db.open()
  await db.buffers.clear()
  await db.editor_settings.clear()
  return () => {
    if (original)
      Object.defineProperty(Element.prototype, "scrollIntoView", original)
    else Reflect.deleteProperty(Element.prototype, "scrollIntoView")
  }
})

const ActiveNotebook = () => {
  const { activeBuffer } = useEditor()
  return activeBuffer.notebookViewState ? (
    <Notebook key={activeBuffer.id} />
  ) : null
}

const mount = async () => {
  const id = await db.buffers.add(
    makeBuffer({
      label: NAME,
      position: 0,
      notebookViewState: {
        notebookMode: "preview",
        cells: [
          { id: "sql", position: 0, value: `${FIRST};\n${SECOND}` },
          { id: "other", position: 1, value: OTHER },
        ],
      },
    }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: id })
  const hits: SearchMatch[] = [FIRST, SECOND, OTHER].map((text, index) => ({
    bufferId: id,
    bufferLabel: NAME,
    range: {
      startLineNumber: index === 1 ? 2 : 1,
      endLineNumber: index === 1 ? 2 : 1,
      startColumn: 1,
      endColumn: 7,
    },
    text: "SELECT",
    previewText: text,
    matchStartInPreview: 0,
    matchEndInPreview: 6,
    isNotebookMatch: true,
    cellId: index === 2 ? "other" : "sql",
    cellType: "sql",
    notebookField: "cell",
  }))
  const view = renderComponent(
    <ServerConnection quest={holdServer().quest}>
      <LocalStorageProvider>
        <EditorProvider>
          <AIConversationProvider>
            <AIStatusProvider>
              <ActiveNotebook />
              <VirtuosoMockContext.Provider
                value={{ viewportHeight: 400, itemHeight: 30 }}
              >
                <SearchResults
                  groupedMatches={new Map([[id, hits]])}
                  searchQuery="SELECT"
                  staleBuffers={[]}
                />
              </VirtuosoMockContext.Provider>
            </AIStatusProvider>
          </AIConversationProvider>
        </EditorProvider>
      </LocalStorageProvider>
    </ServerConnection>,
  )
  await screen.findByRole("button", { name: "Edit" })
  return view
}

const select = (text: string) =>
  act(async () => {
    // Search does an IndexedDB read before delivering the reveal. Wait for the
    // delivery without advancing the fake clock or relying on act's scheduling.
    const delivered = new Promise<void>((resolve) => {
      const stop = () =>
        eventBus.unsubscribe(EventType.NOTEBOOK_REVEAL_CELL, received)
      const received = () => {
        stop()
        resolve()
      }
      eventBus.subscribe(EventType.NOTEBOOK_REVEAL_CELL, received)
      onTestFinished(stop)
    })
    fireEvent.click(screen.getByRole("treeitem", { name: `SQL: ${text}` }))
    await delivered
  })
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))
const cellNode = (id: string) => {
  const node = document.querySelector<HTMLElement>(
    `[data-notebook-cell][data-cell-id="${id}"]`,
  )
  if (!node) throw new Error(`Notebook cell ${id} not mounted`)
  return node
}

it("gives successive Search matches in the same Preview cell two seconds from the latest selection", async () => {
  // Given two real Search rows for different SQL lines in the same mounted cell.
  await mount()
  const cell = cellNode("sql")
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  expect(cell).not.toHaveAttribute("data-revealed")

  // When the reader clicks both matches one second apart.
  await select(FIRST)
  expect(cell).toHaveAttribute("data-revealed", "true")
  await advance(1000)
  await select(SECOND)

  // Then both clicks center the same cell and keep the notebook in Preview.
  expect(scrollIntoView).toHaveNthReturnedWith(1, cell)
  expect(scrollIntoView).toHaveNthReturnedWith(2, cell)
  expect(scrollIntoView.mock.calls).toEqual([
    [{ block: "center" }],
    [{ block: "center" }],
  ])
  expect(cellNode("sql")).toBe(cell)
  expect(screen.getByRole("button", { name: "Edit" })).toBeVisible()
  expect(
    screen.queryByRole("button", { name: "Run cell" }),
  ).not.toBeInTheDocument()
  expect(cell.querySelector("mark, [data-revealed]")).toBeNull()

  // The whole-cell highlight survives the old deadline and ends at the new one.
  await advance(1999)
  expect(cell).toHaveAttribute("data-revealed", "true")
  await advance(1)
  expect(cell).not.toHaveAttribute("data-revealed")
})

it("expires unrelated Preview targets independently and clears the remaining highlight on unmount", async () => {
  // Given Search matches in two different Preview cells.
  const view = await mount()
  const first = cellNode("sql")
  const other = cellNode("other")
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })

  // When the reader jumps to another cell before the first highlight expires.
  await select(FIRST)
  await advance(1000)
  await select(OTHER)
  expect(first).toHaveAttribute("data-revealed", "true")
  expect(other).toHaveAttribute("data-revealed", "true")

  // Then the first expiry cannot clear the other cell, but unmount clears it now.
  await advance(1000)
  expect(first).not.toHaveAttribute("data-revealed")
  expect(other).toHaveAttribute("data-revealed", "true")
  view.unmount()
  expect(other).not.toHaveAttribute("data-revealed")
})
