import "../../../test/stubBrowserGlobals"
import { describe, it, expect, beforeEach, vi } from "vitest"

import { __resetNotebookAIBridgeForTests } from "../notebookAIBridge"
import { NotebookToolError } from "../notebookToolError"
import {
  __resetNotebookControllerForTests,
  beginNotebookMount,
  cancelNotebookMount,
  forgetBuffer,
  getController,
  noteAgentSwitchedAway,
  noteNotebookOpening,
  noteNotebookRemoval,
  openNotebookEndReason,
  registerController,
  releaseArchivedBuffer,
  unregisterController,
  waitForController,
  type NotebookController,
} from "./"
import { __resetNotebookBufferQueuesForTests } from "../notebookBufferQueue"
import { getMountEpoch, mountOpenerSince } from "./bufferOwnership"
import { __resetNotebookDexieControllerForTests } from "./"
import { db } from "../../../store/db"
import { type NotebookViewState } from "../../../store/notebook"
import {
  __resetNotebookUndoHistoryForTests,
  isCellHeldByUndo,
  peekUndoEntry,
  recordUndoEntry,
} from "../../../scenes/Editor/Notebook/undo/notebookUndoHistory"
import { deleteCellSnapshot } from "../../../store/notebookResults"
import { removeNotebookCellLayouts } from "../../../scenes/Editor/Notebook/notebookColumnLayoutStore"

vi.mock("../../../store/notebookResults", async (importActual) => ({
  ...(await importActual<typeof import("../../../store/notebookResults")>()),
  deleteCellSnapshot: vi.fn(() => Promise.resolve()),
}))
vi.mock(
  "../../../scenes/Editor/Notebook/notebookColumnLayoutStore",
  async (importActual) => ({
    ...(await importActual<
      typeof import("../../../scenes/Editor/Notebook/notebookColumnLayoutStore")
    >()),
    removeNotebookCellLayouts: vi.fn(),
  }),
)

const emptyState: NotebookViewState = { cells: [] }

const makeController = (
  bufferId: number,
  overrides: Partial<NotebookController> = {},
): NotebookController => ({
  bufferId,
  kind: "live",
  syncVariableOptions: () => Promise.resolve([]),
  waitForVariableOptions: () => Promise.resolve([]),
  mutate: (transition) =>
    Promise.resolve(
      transition({
        cells: [],
        settings: {},
        maximizedCellId: null,
        focusedCellId: null,
        notebookMode: "edit",
        fullscreen: false,
      }).result,
    ),
  mutateWithResultStatus: (transition) =>
    Promise.resolve(
      transition(
        {
          cells: [],
          settings: {},
          maximizedCellId: null,
          focusedCellId: null,
          notebookMode: "edit",
          fullscreen: false,
        },
        () => "unrequested",
      ).result,
    ),
  readView: () => Promise.resolve(emptyState),
  runCell: () =>
    Promise.resolve({ success: true, queryCount: 1, results: ["success"] }),
  ...overrides,
})

beforeEach(async () => {
  vi.clearAllMocks()
  __resetNotebookControllerForTests()
  __resetNotebookUndoHistoryForTests()
  __resetNotebookAIBridgeForTests()
  __resetNotebookBufferQueuesForTests()
  __resetNotebookDexieControllerForTests()
  await db.buffers.clear()
})

describe("controller registry", () => {
  it.each([
    ["forgetBuffer", forgetBuffer],
    ["releaseArchivedBuffer", releaseArchivedBuffer],
  ] as const)("%s clears held undo rows and layouts", (_name, release) => {
    recordUndoEntry(42, {
      change: "remove",
      placements: [
        {
          cell: { id: "held", position: 0, value: "SELECT 1" },
          index: 1,
          afterCellId: "a",
        },
      ],
    })
    expect(isCellHeldByUndo(42, "held")).toBe(true)
    release(42)
    expect(peekUndoEntry(42)).toBeUndefined()
    expect(isCellHeldByUndo(42, "held")).toBe(false)
    expect(deleteCellSnapshot).toHaveBeenCalledWith(42, "held")
    expect(removeNotebookCellLayouts).toHaveBeenCalledWith(42, "held")
  })

  it("get returns the registered controller", () => {
    const c = makeController(42)
    registerController(c)
    expect(getController(42)).toBe(c)
  })

  it("unregister removes the controller", () => {
    registerController(makeController(42))
    unregisterController(42)
    expect(getController(42)).toBeUndefined()
  })

  it("re-register replaces the previous controller", async () => {
    const first = makeController(42, {
      readView: () => Promise.resolve({ cells: [], maximizedCellId: "first" }),
    })
    const second = makeController(42, {
      readView: () => Promise.resolve({ cells: [], maximizedCellId: "second" }),
    })
    registerController(first)
    registerController(second)
    await expect(
      getController(42)
        ?.readView()
        .then((v) => v.maximizedCellId),
    ).resolves.toBe("second")
  })
})

describe("waitForController", () => {
  it("resolves immediately when the controller is already registered", async () => {
    const c = makeController(42)
    registerController(c)
    await expect(waitForController(42, 100)).resolves.toBe(c)
  })

  it("resolves a pending wait as soon as the controller registers", async () => {
    const pending = waitForController(42, 500)
    setTimeout(() => registerController(makeController(42)), 10)
    await expect(pending).resolves.toMatchObject({ bufferId: 42 })
  })

  it("supports multiple concurrent waiters for the same bufferId", async () => {
    const a = waitForController(42, 500)
    const b = waitForController(42, 500)
    const controller = makeController(42)
    registerController(controller)
    const [resA, resB] = await Promise.all([a, b])
    expect(resA).toBe(controller)
    expect(resB).toBe(controller)
  })

  it("rejects with a typed activation_failed error after timeoutMs", async () => {
    // Given no controller ever registers
    // When the waiter times out
    const err: unknown = await waitForController(42, 20).catch(
      (e: unknown) => e,
    )
    // Then the model receives a typed, retryable error — not a generic failure
    expect(err).toBeInstanceOf(NotebookToolError)
    expect((err as NotebookToolError).code).toBe("activation_failed")
    expect((err as NotebookToolError).message).toMatch(
      /did not finish mounting within 20ms/,
    )
  })

  it("does not reject a waiter that already resolved before timeout fires", async () => {
    const pending = waitForController(42, 50)
    registerController(makeController(42))
    await pending
    // Wait past the original timeout to ensure no stale rejection fires.
    await new Promise((r) => setTimeout(r, 60))
    const second = waitForController(42, 50)
    await expect(second).resolves.toMatchObject({ bufferId: 42 })
  })
})

describe("openNotebookEndReason", () => {
  const BUFFER = 42
  const seedStoredNotebook = () =>
    db.buffers.put({
      id: BUFFER,
      label: "Notebook",
      value: "",
      position: 0,
      notebookViewState: emptyState,
    })

  it("says the user left a notebook whose tab was not removed", () => {
    // Given a notebook whose tab no removal noted
    // When its open notebook unmounts
    const reason = openNotebookEndReason(BUFFER)

    // Then its runs stop because the user left it
    expect(reason).toBe("notebook_left")
  })

  it.each(["notebook_deleted", "notebook_archived"] as const)(
    "names the %s removal noted before the console switched away",
    (removal) => {
      // Given the tab's removal is noted before the switch unmounts it
      noteNotebookRemoval(BUFFER, removal)

      // When its open notebook unmounts
      const reason = openNotebookEndReason(BUFFER)

      // Then its runs stop with the removal, whatever ran in between
      expect(reason).toBe(removal)
      expect(openNotebookEndReason(BUFFER + 1)).toBe("notebook_left")
    },
  )

  it("keeps a removal through the removal's own bookkeeping", () => {
    // Given a deleted and an archived tab, each noted, whose bookkeeping runs
    // before React's deferred teardown of the open notebook
    noteNotebookRemoval(BUFFER, "notebook_deleted")
    noteNotebookRemoval(BUFFER + 1, "notebook_archived")
    forgetBuffer(BUFFER)
    releaseArchivedBuffer(BUFFER + 1)

    // When either open notebook unmounts afterwards
    // Then its runs still stop with its removal
    expect(openNotebookEndReason(BUFFER)).toBe("notebook_deleted")
    expect(openNotebookEndReason(BUFFER + 1)).toBe("notebook_archived")
  })

  it("forgets an archive once the restored tab is mounted again", async () => {
    // Given a closed notebook, restored and opened again
    await seedStoredNotebook()
    noteNotebookRemoval(BUFFER, "notebook_archived")
    await beginNotebookMount(BUFFER)

    // When the user leaves it
    const reason = openNotebookEndReason(BUFFER)

    // Then its runs stop because the user left it, not because it was closed
    expect(reason).toBe("notebook_left")
  })

  it("names a removal that lands after the notebook began mounting", async () => {
    // Given a notebook whose mount has begun
    await seedStoredNotebook()
    await beginNotebookMount(BUFFER)

    // When its tab is deleted before the mounted notebook goes away
    noteNotebookRemoval(BUFFER, "notebook_deleted")

    // Then its runs stop with the deletion
    expect(openNotebookEndReason(BUFFER)).toBe("notebook_deleted")
  })

  it("names an agent's switch to another tab noted before the unmount", () => {
    // Given an agent's activate_tab or activate_notebook switching away from
    // the open notebook
    noteAgentSwitchedAway(BUFFER)

    // When its open notebook unmounts
    const reason = openNotebookEndReason(BUFFER)

    // Then its runs stop because the agent switched tabs, not because the
    // user left; another notebook is unaffected
    expect(reason).toBe("agent_switched")
    expect(openNotebookEndReason(BUFFER + 1)).toBe("notebook_left")
  })

  it.each(["notebook_deleted", "notebook_archived"] as const)(
    "keeps the %s removal when an agent's switch is noted after it",
    (removal) => {
      // Given a removed tab, then an agent's switch away from it
      noteNotebookRemoval(BUFFER, removal)
      noteAgentSwitchedAway(BUFFER)

      // When its open notebook unmounts
      // Then its runs stop with the removal
      expect(openNotebookEndReason(BUFFER)).toBe(removal)
    },
  )

  it("forgets an agent's switch once the notebook is mounted again", async () => {
    // Given a notebook an agent switched away from, then opened again
    await seedStoredNotebook()
    noteAgentSwitchedAway(BUFFER)
    await beginNotebookMount(BUFFER)

    // When the user leaves it
    const reason = openNotebookEndReason(BUFFER)

    // Then its runs stop because the user left it
    expect(reason).toBe("notebook_left")
  })
})

describe("the opener of a notebook's mount", () => {
  const BUFFER = 42
  const OTHER = 43
  const seedStoredNotebooks = async () => {
    await db.buffers.bulkPut(
      [BUFFER, OTHER].map((id, position) => ({
        id,
        label: `Notebook ${id}`,
        value: "",
        position,
        notebookViewState: emptyState,
      })),
    )
  }
  // Who a background run started before the mount is told opened it.
  const openerOfMount = async (bufferId: number) => {
    const epoch = getMountEpoch(bufferId)
    await beginNotebookMount(bufferId)
    return mountOpenerSince(bufferId, epoch)
  }

  beforeEach(seedStoredNotebooks)

  it.each(["user", "agent"] as const)(
    "is the %s whose tab switch brought the notebook on screen",
    async (initiator) => {
      // Given a switch to the notebook
      noteNotebookOpening(BUFFER, initiator)

      // When the notebook mounts
      const opener = await openerOfMount(BUFFER)

      // Then the switch's initiator opened it
      expect(opener).toBe(initiator)
    },
  )

  it("is the user when no switch was noted", async () => {
    // Given no switch noted
    // When the notebook mounts
    // Then the user opened it
    expect(await openerOfMount(BUFFER)).toBe("user")
  })

  it("is the latest switch's initiator", async () => {
    // Given the agent's switch to the notebook, then the user's switch to
    // another tab before the notebook mounted
    noteNotebookOpening(BUFFER, "agent")
    noteNotebookOpening(OTHER, "user")

    // When the user brings the notebook back, so that it mounts
    // Then the user opened it
    expect(await openerOfMount(BUFFER)).toBe("user")
  })

  it("names the agent's switch for one mount only", async () => {
    // Given a notebook the agent's switch mounted, whose mount was abandoned
    noteNotebookOpening(BUFFER, "agent")
    expect(await openerOfMount(BUFFER)).toBe("agent")
    cancelNotebookMount(BUFFER)

    // When it mounts again without a switch (the user retries its load)
    const opener = await openerOfMount(BUFFER)

    // Then the user opened it
    expect(opener).toBe("user")
  })

  it("keeps the agent's switch to a notebook while another notebook mounts", async () => {
    // Given the agent's switch to the notebook
    noteNotebookOpening(BUFFER, "agent")

    // When another notebook mounts first, then the notebook
    const otherOpener = await openerOfMount(OTHER)
    const opener = await openerOfMount(BUFFER)

    // Then only the notebook is the agent's opening
    expect(otherOpener).toBe("user")
    expect(opener).toBe("agent")
  })
})
