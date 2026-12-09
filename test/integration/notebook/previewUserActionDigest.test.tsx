// @vitest-environment jsdom
import React from "react"
import type { EditorProps } from "@monaco-editor/react"
import { act, fireEvent, screen } from "@testing-library/react"
import { beforeEach, expect, it, onTestFinished, vi } from "vitest"
import { renderComponent } from "../../../src/test/component"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import { AIConversationProvider } from "../../../src/providers/AIConversationProvider"
import {
  applyUserActionToDigest,
  createEmptyDigest,
} from "../../../src/providers/AIConversationProvider/userActionDigest"
import { AIStatusProvider } from "../../../src/providers/AIStatusProvider"
import {
  EditorProvider,
  useEditor,
} from "../../../src/providers/EditorProvider"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import { Notebook } from "../../../src/scenes/Editor/Notebook"
import { makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { StoreKey } from "../../../src/utils/localStorage/types"
import {
  getBufferActionSeq,
  on,
  type UserActionEvent,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { enqueueBufferTask } from "../../../src/utils/notebooks/notebookBufferQueue"
import {
  deleteCellTransition,
  getController,
} from "../../../src/utils/notebooks/notebookController"
import { holdServer, ServerConnection } from "./support/openNotebook"

vi.mock("@monaco-editor/react", async (original) => ({
  ...(await original<typeof import("@monaco-editor/react")>()),
  Editor: ({ defaultValue, onChange }: EditorProps) => (
    <textarea
      aria-label="SQL editor"
      defaultValue={defaultValue}
      onChange={(e) =>
        onChange?.(e.currentTarget.value, {
          changes: [],
          eol: "\n",
          versionId: 1,
          isUndoing: false,
          isRedoing: false,
          isFlush: false,
          isEolChange: false,
        })
      }
    />
  ),
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))
vi.hoisted(() =>
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null),
)

const START_SQL = "SELECT 1"
const SECOND_SQL = "SELECT 2"
const EDITED_SQL = "SELECT 42"

beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  // Keep the fixture's cells in the mount band without asserting geometry.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private callback: (
          entries: Partial<IntersectionObserverEntry>[],
        ) => void,
      ) {}
      observe(target: Element) {
        queueMicrotask(() => {
          if (target.isConnected)
            this.callback([{ target, isIntersecting: true }])
        })
      }
      unobserve() {}
      disconnect() {}
    },
  )
  authSessionState.markNonSSOAuthenticated()
  localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
  await db.open()
  await db.buffers.clear()
  await db.editor_settings.clear()
})

const ActiveNotebook = () => {
  const { activeBuffer } = useEditor()
  return activeBuffer.notebookViewState ? (
    <Notebook key={activeBuffer.id} />
  ) : null
}

const mount = async (values = [START_SQL]) => {
  const id = await db.buffers.add(
    makeBuffer({
      label: "SQL edits",
      position: 0,
      notebookViewState: {
        cells: values.map((value, position) => ({
          id: `sql-${position}`,
          value,
          position,
        })),
      },
    }),
  )
  await db.editor_settings.add({ key: "activeBufferId", value: id })
  // Use the same subscription and reducer as MCP. Also count the raw update
  // events because the digest's Set would hide duplicate notifications.
  let digest = createEmptyDigest()
  const updates: UserActionEvent[] = []
  onTestFinished(
    on("user-action", (event) => {
      if (event.bufferId !== id) return
      digest = applyUserActionToDigest(digest, event)
      if (event.kind === "user_updated_cell") updates.push(event)
    }),
  )
  const view = renderComponent(
    <ServerConnection quest={holdServer().quest}>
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
  for (const value of values) await screen.findByDisplayValue(value)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  return { id, view, updates, edited: () => [...digest.edited] }
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
const edit = (input: HTMLElement, value: string) =>
  fireEvent.change(input, { target: { value } })
const switchMode = async (id: number, name: "Edit" | "Preview") =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }))
    await enqueueBufferTask(id, () => undefined)
  })
const savedCells = async (id: number) =>
  (await db.buffers.get(id))?.notebookViewState?.cells

it("reports one saved SQL edit per burst after the Edit cell unmounts in Preview", async () => {
  // Given an existing Edit cell and an empty pending digest.
  const { id, updates, edited } = await mount()
  const input = screen.getByRole("textbox", { name: "SQL editor" })
  const beforeEdit = getBufferActionSeq(id)

  // When the user types twice and switches to Preview before the debounce.
  edit(input, "SELECT 4")
  const afterFirstEdit = getBufferActionSeq(id)
  expect(afterFirstEdit).toBeGreaterThan(beforeEdit)
  await advance(100)
  edit(input, EDITED_SQL)
  expect(getBufferActionSeq(id)).toBeGreaterThan(afterFirstEdit)
  await advance(50)
  await switchMode(id, "Preview")

  // Then the Edit input is gone and the final SQL is saved. The digest still
  // waits for the last keystroke's deadline, not the first edit or the swap.
  expect(input).not.toBeInTheDocument()
  expect(await savedCells(id)).toMatchObject([
    { id: "sql-0", value: EDITED_SQL },
  ])
  const afterModeChange = getBufferActionSeq(id)
  await advance(449)
  expect(edited()).toEqual([])
  expect(updates).toEqual([])
  await advance(1)
  expect(edited()).toEqual(["sql-0"])
  expect(getBufferActionSeq(id)).toBe(afterModeChange)
  await advance(500)
  expect(updates).toEqual([
    { kind: "user_updated_cell", bufferId: id, cellId: "sql-0" },
  ])
})

it("cancels the deleted cell's pending edit without changing another cell's deadline", async () => {
  // Given two cells edited 100 ms apart before a round trip through Preview.
  const { id, updates, edited } = await mount([START_SQL, SECOND_SQL])
  edit(screen.getByDisplayValue(START_SQL), EDITED_SQL)
  await advance(100)
  edit(screen.getByDisplayValue(SECOND_SQL), "SELECT 22")
  await switchMode(id, "Preview")
  await switchMode(id, "Edit")

  // When the first cell is removed from the mounted notebook.
  await act(async () => {
    const controller = getController(id)
    if (controller?.kind !== "live") throw new Error("Notebook is not mounted")
    await controller.mutate((parts) => deleteCellTransition(parts, id, "sql-0"))
  })

  // Then only the surviving cell is saved and reported at its own deadline.
  expect(await savedCells(id)).toMatchObject([
    { id: "sql-1", value: "SELECT 22" },
  ])
  await advance(499)
  expect(updates).toEqual([])
  await advance(1)
  expect(updates).toEqual([
    { kind: "user_updated_cell", bufferId: id, cellId: "sql-1" },
  ])
  expect(edited()).toEqual(["sql-1"])
})

it("drops the pending edit notification on notebook unmount, not the persisted SQL", async () => {
  // Given a recent edit even after switching to Preview.
  const { id, view, updates, edited } = await mount()
  edit(screen.getByDisplayValue(START_SQL), EDITED_SQL)
  await switchMode(id, "Preview")

  // When the entire notebook unmounts before the burst settles.
  view.unmount()
  await advance(500)

  // Then there is no late digest event from this notebook.
  expect(updates).toEqual([])
  expect(edited()).toEqual([])
  expect(await savedCells(id)).toMatchObject([
    { id: "sql-0", value: EDITED_SQL },
  ])
})
