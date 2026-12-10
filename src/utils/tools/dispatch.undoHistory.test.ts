import "../../test/stubBrowserGlobals"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NotebookCell } from "../../store/notebook"
import {
  __resetNotebookUndoHistoryForTests,
  peekUndoEntry,
  recordUndoEntry,
  subscribeUndoHistory,
} from "../../scenes/Editor/Notebook/undo/notebookUndoHistory"
import {
  __resetNotebookAIBridgeForTests,
  signalUserEdit,
} from "../notebooks/notebookAIBridge"
import {
  __resetNotebookControllerForTests,
  __resetNotebookDexieControllerForTests,
} from "../notebooks/notebookController"
import {
  __resetNotebookBufferQueuesForTests,
  bufferQueueDepth,
  enqueueBufferTask,
} from "../notebooks/notebookBufferQueue"
import { db } from "../../store/db"
import type { Permissions } from "./permissions"
import { dispatchTool } from "./dispatch"

const BUFFER_ID = 5
const ALL_GRANTED: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}
const dqlValidator = () =>
  Promise.resolve({ query: "", columns: [], timestamp: 0 })

const cell = (id: string): NotebookCell => ({
  id,
  position: 0,
  value: `SELECT '${id}'`,
})

const runAgentTool = (
  name: string,
  input: Record<string, unknown>,
  validate = dqlValidator,
) =>
  dispatchTool(
    name,
    input,
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    ALL_GRANTED,
    validate,
  )

beforeEach(async () => {
  __resetNotebookAIBridgeForTests()
  __resetNotebookUndoHistoryForTests()
  __resetNotebookControllerForTests()
  __resetNotebookDexieControllerForTests()
  __resetNotebookBufferQueuesForTests()
  await db.buffers.clear()
  await db.buffers.put({
    id: BUFFER_ID,
    label: "Notebook",
    value: "",
    position: 0,
    notebookViewState: { cells: [cell("a"), cell("b"), cell("c")] },
  })
})

describe("dispatch: the user's undo history after an agent edit", () => {
  it.each([
    ["delete_cell", { buffer_id: BUFFER_ID, cell_id: "b" }],
    ["move_cell_down", { buffer_id: BUFFER_ID, cell_id: "a" }],
    ["set_cell_mode", { buffer_id: BUFFER_ID, cell_id: "a", mode: "run" }],
    [
      "apply_notebook_state",
      {
        buffer_id: BUFFER_ID,
        cells: ["b", "a", "c"].map((id) => ({
          id,
          preserve_value: true,
          view: "editor",
        })),
      },
    ],
  ])("%s clears it and tells its undo toast", async (tool, input) => {
    // Given a user change on the notebook's undo history, whose undo toast
    // watches the history
    recordUndoEntry(BUFFER_ID, {
      change: "remove",
      placements: [{ cell: cell("x"), index: 3, afterCellId: "c" }],
    })
    const historyChanged = vi.fn()
    subscribeUndoHistory(BUFFER_ID, historyChanged)

    // When an agent tool changes the notebook
    const response = await runAgentTool(tool, input)

    // Then the history the edit may have broken is gone, and the toast is
    // told, so it closes
    expect(response.is_error).toBeFalsy()
    expect(peekUndoEntry(BUFFER_ID)).toBeUndefined()
    expect(historyChanged).toHaveBeenCalledTimes(1)
  })

  it("keeps the history when the agent's transition is rejected", async () => {
    recordUndoEntry(BUFFER_ID, {
      change: "remove",
      placements: [{ cell: cell("x"), index: 3, afterCellId: "c" }],
    })
    const before = peekUndoEntry(BUFFER_ID)
    const historyChanged = vi.fn()
    subscribeUndoHistory(BUFFER_ID, historyChanged)
    const response = await runAgentTool("delete_cell", {
      buffer_id: BUFFER_ID,
      cell_id: "unknown",
    })
    expect(response.is_error).toBe(true)
    expect(peekUndoEntry(BUFFER_ID)).toBe(before)
    expect(historyChanged).not.toHaveBeenCalled()
  })

  it("rejects a bulk apply if the user edits while its mutation is queued", async () => {
    // Given a bulk apply paused at SQL validation, after its notebook read
    const validation =
      Promise.withResolvers<Awaited<ReturnType<typeof dqlValidator>>>()
    const validate = vi.fn(() => validation.promise)
    const pending = runAgentTool(
      "apply_notebook_state",
      {
        buffer_id: BUFFER_ID,
        cells: [{ id: "a", value: "SELECT 1", mode: "draw" }],
      },
      validate,
    )
    await vi.waitFor(() => expect(validate).toHaveBeenCalled())

    // When the user saves an edit after validation but before the queued apply runs
    const gate = Promise.withResolvers<void>()
    const blocker = enqueueBufferTask(BUFFER_ID, () => gate.promise)
    const edited = [cell("a"), cell("c")]
    try {
      validation.resolve(await dqlValidator())
      await vi.waitFor(() => expect(bufferQueueDepth(BUFFER_ID)).toBe(2))
      signalUserEdit(BUFFER_ID)
      await db.buffers.update(BUFFER_ID, {
        notebookViewState: { cells: edited },
      })
    } finally {
      gate.resolve()
      await blocker
    }

    // Then the apply is stale and the saved user edit remains
    const result = await pending
    expect(result.is_error).toBe(true)
    expect(JSON.parse(result.content)).toMatchObject({ error_code: "stale" })
    expect((await db.buffers.get(BUFFER_ID))?.notebookViewState?.cells).toEqual(
      edited,
    )
  })
})
