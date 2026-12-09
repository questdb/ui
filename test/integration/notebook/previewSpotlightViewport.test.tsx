// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen } from "@testing-library/react"
import { expect, it, onTestFinished, vi } from "vitest"
import {
  findHook,
  queryHook,
  renderComponent,
} from "../../../src/test/component"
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
import { saveCellSnapshot } from "../../../src/store/notebookResults"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { Type } from "../../../src/utils/questdb/types"
import { holdServer, ServerConnection } from "./support/openNotebook"

vi.mock("@monaco-editor/react", async (original) => ({
  ...(await original<typeof import("@monaco-editor/react")>()),
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))
vi.hoisted(() =>
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null),
)

const ActiveNotebook = () => {
  const { activeBuffer } = useEditor()
  return activeBuffer.notebookViewState ? (
    <Notebook key={activeBuffer.id} />
  ) : null
}

it("restores a SQL sibling's result offset after a Fullscreen Markdown spotlight hides it", async () => {
  // Given a Fullscreen notebook with Markdown spotlighted and an existing SQL result.
  const sql = "SELECT x FROM long_sequence(120)"
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  // Keep the SQL sibling in the hydration band whenever its view is present.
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
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400)
  // jsdom does not implement the element scroll API called by the virtualizer.
  const scrollTo = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollTo",
  )
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    value(this: HTMLElement, { top, left }: ScrollToOptions) {
      if (top !== undefined) this.scrollTop = top
      if (left !== undefined) this.scrollLeft = left
    },
  })
  onTestFinished(() => {
    if (scrollTo)
      Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollTo)
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
  })
  authSessionState.markNonSSOAuthenticated()
  localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
  await db.open()
  await db.buffers.clear()
  await db.notebook_results.clear()
  await db.editor_settings.clear()
  const id = await db.buffers.add(
    makeBuffer({
      label: "Spotlight notebook",
      position: 0,
      notebookViewState: {
        fullscreen: true,
        maximizedCellId: "notes",
        cells: [
          { id: "notes", position: 0, type: "markdown", value: "# Notes" },
          { id: "rows", position: 1, value: sql, lastRunStatus: "success" },
        ],
      },
    }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: id })
  await saveCellSnapshot({
    bufferId: id,
    cellId: "rows",
    savedAt: Date.now(),
    results: [
      {
        type: Type.DQL,
        query: sql,
        columns: [{ name: "x", type: "INT" }],
        dataset: Array.from({ length: 120 }, (_, i) => [i + 1]),
        count: 120,
      },
    ],
  })
  const server = holdServer()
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
  const preview = await screen.findByRole("button", { name: "Preview" })
  expect(screen.getByRole("button", { name: "Restore" })).toBeVisible()
  expect(queryHook("grid-viewport")).toBeNull()
  fireEvent.click(preview)
  const original = await findHook("grid-viewport")
  // Seed a scroll at the DOM event boundary; jsdom does not measure geometry.
  original.scrollTop = 180
  fireEvent.scroll(original)

  // When Edit shows only the Markdown cell and Preview brings back its sibling.
  fireEvent.click(screen.getByRole("button", { name: "Edit" }))
  expect(screen.getByRole("button", { name: "Restore" })).toBeVisible()
  expect(original).not.toBeInTheDocument()
  expect(queryHook("grid-viewport")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Preview" }))

  // Then the actual replacement grid resumes without executing the query again.
  const returned = await findHook("grid-viewport")
  expect(returned).not.toBe(original)
  expect(returned.scrollTop).toBe(180)
  expect(server.queries).toEqual([])
})
