import "../../../test/stubBrowserGlobals"
import { createElement } from "react"
import { act, create, type ReactTestRenderer } from "react-test-renderer"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { db } from "../../../store/db"
import { __resetNotebookBufferQueuesForTests } from "../../../utils/notebooks/notebookBufferQueue"
import { useImportRunsOnOpen } from "./useImportRunsOnOpen"

const BUFFER_ID = 3
// What the tab import stored for the notebook.
const STORED_REQUEST = JSON.stringify({ [BUFFER_ID]: ["read"] })

const NotebookOpen = ({
  bufferId,
  preview,
  run,
}: {
  bufferId: number
  preview: boolean
  run: (bufferId: number, cellIds: string[]) => Promise<void>
}) => {
  useImportRunsOnOpen(bufferId, preview, run)
  return null
}

const render = (preview: boolean, run = vi.fn(() => Promise.resolve())) => {
  let renderer!: ReactTestRenderer
  act(() => {
    renderer = create(
      createElement(NotebookOpen, { bufferId: BUFFER_ID, preview, run }),
    )
  })
  return { renderer, run }
}

beforeEach(async () => {
  __resetNotebookBufferQueuesForTests()
  localStorage.clear()
  await db.buffers.clear()
  await db.buffers.put({
    id: BUFFER_ID,
    label: "Imported",
    value: "",
    position: 0,
    notebookViewState: {
      cells: [{ id: "read", position: 0, value: "SELECT 1" }],
    },
  })
  localStorage.setItem("notebook.importRuns", STORED_REQUEST)
})

describe("useImportRunsOnOpen", () => {
  it("runs the import's cells when the notebook opens live, and only once", async () => {
    // Given an imported notebook whose import asked for a run
    // When it opens live, is left, and opens again
    const first = render(false)
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledTimes(1))
    act(() => first.renderer.unmount())
    const second = render(false)
    await act(() => Promise.resolve())

    // Then the first open ran the cell; the second ran nothing
    expect(first.run).toHaveBeenCalledWith(BUFFER_ID, ["read"])
    expect(second.run).not.toHaveBeenCalled()
  })

  it("runs nothing in a closed tab's preview and leaves the request for the live open", async () => {
    // Given an imported notebook whose import asked for a run
    // When the user previews it as a closed tab
    const preview = render(true)
    await act(() => Promise.resolve())

    // Then nothing runs and the request is kept
    expect(preview.run).not.toHaveBeenCalled()
    expect(localStorage.getItem("notebook.importRuns")).toBe(STORED_REQUEST)

    // And opening it live runs the cell
    act(() => preview.renderer.unmount())
    const live = render(false)
    await vi.waitFor(() =>
      expect(live.run).toHaveBeenCalledWith(BUFFER_ID, ["read"]),
    )
  })
})
