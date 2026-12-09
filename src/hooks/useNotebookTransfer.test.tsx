// @vitest-environment jsdom
import React from "react"
import {
  act,
  fireEvent,
  render,
  within,
  type RenderResult,
} from "@testing-library/react"
import { renderComponent } from "../test/component"
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { useNotebookTransfer } from "./useNotebookTransfer"
import { trackEvent } from "../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../modules/ConsoleEventTracker/events"
import { authSessionState } from "../modules/OAuth2/authSessionState"
import {
  discardTransferSnapshot,
  requestTransferMonitor,
  stageTransferSnapshot,
} from "../utils/notebooks/notebookTransferState"
import { persistCellSnapshot } from "../scenes/Editor/Notebook/persistCellSnapshot"
import {
  createTransferCells,
  createTransferView,
  type NotebookTransferSource,
} from "../utils/notebooks/notebookTransfer"
import type { NotebookTransferRequest } from "./useNotebookTransfer"

const mocks = vi.hoisted(() => ({
  buffers: [],
  // The tab the store adds, or undefined at the tab limit; addOrReuseBuffer
  // returns it as added, or as reused when `reused` is set.
  addBuffer: vi.fn(),
  reused: false,
  addOrReuseBuffer: async (...args: unknown[]) => {
    const buffer = (await mocks.addBuffer(...args)) as unknown
    return buffer && { buffer, count: 1, reused: mocks.reused }
  },
  setActiveBuffer: vi.fn(),
  getById: vi.fn(),
  error: vi.fn(),
  info: vi.fn<[content: unknown, options?: unknown], void>(),
  editorBusy: false,
  // The live active tab id, as EditorProvider's getActiveBufferId reads it.
  activeBufferId: 1,
  getActiveBufferId: () => mocks.activeBufferId,
  // The script lock as EditorProvider's getter reads it.
  tabsLocked: false,
  getTabsDisabled: () => mocks.tabsLocked,
}))
vi.mock("../providers/EditorProvider", () => ({
  MAX_TABS: 100,
  useEditor: () => mocks,
}))
vi.mock("./useEditorBusy", () => ({
  useEditorBusy: () => () => mocks.editorBusy,
}))
vi.mock("../components", () => ({
  toast: { error: mocks.error, info: mocks.info },
}))
vi.mock("../components/Toast", () => ({
  toast: { error: mocks.error, info: mocks.info },
}))
vi.mock("../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../scenes/Editor/Notebook/persistCellSnapshot", () => ({
  persistCellSnapshot: vi.fn().mockResolvedValue(true),
}))
vi.mock("../store/buffers", () => ({
  bufferStore: {
    getById: mocks.getById,
  },
  MAX_BUFFER_NAME_LENGTH: 100,
}))
vi.mock("../utils/notebooks/notebookTransferState", async (original) => ({
  ...(await original<
    typeof import("../utils/notebooks/notebookTransferState")
  >()),
  markTransferSnapshotWritten: vi.fn(),
  requestTransferMonitor: vi.fn(),
  stageTransferSnapshot: vi.fn(),
}))
vi.mock("../utils/notebooks/notebookTransfer", () => ({
  createTransferCells: vi.fn(),
  createTransferView: vi.fn(),
}))
vi.mock("../scenes/Editor/Notebook/notebookUtils", () => ({
  buildPersistPayload: ({ cells }: { cells: unknown }) => ({ cells }),
}))

const request = {
  source: "result_grid" as const,
  queries: [{ sql: "select 1" }],
}
let renderer: RenderResult | undefined
const mount = () => {
  let hook!: ReturnType<typeof useNotebookTransfer>
  const Harness = () => {
    hook = useNotebookTransfer()
    return null
  }
  act(() => {
    renderer = render(<Harness />)
  })
  return () => hook
}
// Matches the canActivate check a switch is given.
const ANY_FUNCTION: unknown = expect.any(Function)

// The info toasts shown, as the user reads them: a toast with an action
// lists it in brackets.
const infoToasts = () =>
  mocks.info.mock.calls.map(([content]) => {
    if (typeof content === "string") return content
    const { container, unmount } = renderComponent(
      content as React.ReactElement,
    )
    const actions = within(container).queryAllByRole("button")
    const text = actions.reduce(
      (rest, action) => rest.replace(action.textContent ?? "", ""),
      container.textContent ?? "",
    )
    unmount()
    return actions.length > 0
      ? `${text} [${actions.map((action) => action.textContent).join(", ")}]`
      : text
  })

beforeEach(() => {
  vi.resetAllMocks()
  mocks.activeBufferId = 1
  mocks.reused = false
  mocks.tabsLocked = false
  mocks.editorBusy = false
  const buffer = {
    id: 42,
    label: "Notebook",
    value: "",
    position: 0,
    notebookViewState: { cells: [] },
  }
  mocks.addBuffer.mockResolvedValue(buffer)
  mocks.getById.mockResolvedValue(buffer)
  mocks.setActiveBuffer.mockResolvedValue(true)
  vi.mocked(createTransferCells).mockReturnValue([
    { id: "c1", position: 0, value: "select 1" },
  ])
  vi.mocked(createTransferView).mockImplementation((cells) => ({ cells }))
})
afterEach(() => {
  act(() => renderer?.unmount())
})

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe("notebook transfer telemetry", () => {
  it("aborts a pending creation on logout and ignores its late response after a new login", async () => {
    const pending = deferred<unknown>()
    mocks.addBuffer.mockReturnValue(pending.promise)
    const hook = mount()
    let transfer!: Promise<void>
    act(() => {
      transfer = hook().transfer({ ...request, monitor: true })
    })
    const [, options] = mocks.addBuffer.mock.calls[0] as [
      unknown,
      { signal: AbortSignal },
    ]
    const signal = options.signal
    expect(signal.aborted).toBe(false)
    authSessionState.endSession()
    expect(signal.aborted).toBe(true)
    authSessionState.markNonSSOAuthenticated()
    await act(async () => {
      pending.resolve({ id: 42 })
      await transfer
    })
    expect(mocks.getById).not.toHaveBeenCalled()
    expect(persistCellSnapshot).not.toHaveBeenCalled()
    expect(mocks.setActiveBuffer).not.toHaveBeenCalled()
    expect(requestTransferMonitor).not.toHaveBeenCalled()
    expect(trackEvent).not.toHaveBeenCalled()
    expect(mocks.error).not.toHaveBeenCalled()
    expect(hook().busy).toBe(false)
  })

  it("stops after an in-flight snapshot save when the session ends", async () => {
    const pending = deferred<boolean>()
    vi.mocked(createTransferCells).mockReturnValue([
      {
        id: "c1",
        position: 0,
        value: "select 1",
        result: { results: [], timestamp: 1, activeResultIndex: 0 },
      },
      {
        id: "c2",
        position: 1,
        value: "select 2",
        result: { results: [], timestamp: 1, activeResultIndex: 0 },
      },
    ])
    vi.mocked(persistCellSnapshot).mockReturnValue(pending.promise)
    const hook = mount()
    let transfer!: Promise<void>
    await act(async () => {
      transfer = hook().transfer({ ...request, monitor: true })
      await Promise.resolve()
    })
    expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    // Creation was committed before logout; subsequent work must not be reported.
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_CREATE,
      expect.objectContaining({ notebookId: 42 }),
    )
    vi.mocked(trackEvent).mockClear()
    authSessionState.endSession()
    await act(async () => {
      pending.resolve(true)
      await transfer
    })
    expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    // Staged before the first write; the session end discards staged copies.
    expect(stageTransferSnapshot).toHaveBeenCalledTimes(2)
    expect(requestTransferMonitor).not.toHaveBeenCalled()
    expect(mocks.setActiveBuffer).not.toHaveBeenCalled()
    expect(trackEvent).not.toHaveBeenCalled()
    expect(mocks.error).not.toHaveBeenCalled()
    expect(hook().busy).toBe(false)
  })

  it("stages every result before writing any, so a notebook opened mid-write finds them all", async () => {
    const firstWrite = deferred<boolean>()
    vi.mocked(createTransferCells).mockReturnValue(
      ["c1", "c2", "c3"].map((id, position) => ({
        id,
        position,
        value: `select ${position}`,
        result: { results: [], timestamp: 1, activeResultIndex: 0 },
      })),
    )
    vi.mocked(persistCellSnapshot)
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValue(true)
    const hook = mount()
    let transfer!: Promise<void>
    await act(async () => {
      transfer = hook().transfer({ ...request, compare: true })
      await Promise.resolve()
    })
    // The tab exists and the first write is still pending.
    expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
    expect(
      vi.mocked(stageTransferSnapshot).mock.calls.map(([s]) => s.cellId),
    ).toEqual(["c1", "c2", "c3"])
    await act(async () => {
      firstWrite.resolve(true)
      await transfer
    })
    expect(persistCellSnapshot).toHaveBeenCalledTimes(3)
    expect(stageTransferSnapshot).toHaveBeenCalledTimes(3)
  })

  it("skips a later transfer write if the user already closed that result", async () => {
    const firstWrite = deferred<boolean>()
    vi.mocked(createTransferCells).mockReturnValue(
      ["c1", "c2"].map((id, position) => ({
        id,
        position,
        value: `select ${position}`,
        result: { results: [], timestamp: 1, activeResultIndex: 0 },
      })),
    )
    vi.mocked(persistCellSnapshot)
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValue(true)
    const hook = mount()
    let transfer!: Promise<void>
    await act(async () => {
      transfer = hook().transfer({ ...request, compare: true })
      await Promise.resolve()
    })
    expect(persistCellSnapshot).toHaveBeenCalledTimes(1)

    discardTransferSnapshot(42, "c2")
    await act(async () => {
      firstWrite.resolve(true)
      await transfer
    })

    expect(persistCellSnapshot).toHaveBeenCalledTimes(1)
  })

  it("does not activate a target whose lookup completes after logout", async () => {
    const pending = deferred<unknown>()
    mocks.getById.mockReturnValue(pending.promise)
    const hook = mount()
    let transfer!: Promise<void>
    await act(async () => {
      transfer = hook().transfer(request)
      await Promise.resolve()
    })
    expect(mocks.getById).toHaveBeenCalledWith(42)
    vi.mocked(trackEvent).mockClear()
    authSessionState.endSession()
    await act(async () => {
      pending.resolve({ id: 42 })
      await transfer
    })
    expect(mocks.setActiveBuffer).not.toHaveBeenCalled()
    expect(trackEvent).not.toHaveBeenCalled()
    expect(mocks.error).not.toHaveBeenCalled()
    expect(hook().busy).toBe(false)
  })

  it("joins successful creation and transfer without duplicating generic opens", async () => {
    const hook = mount()
    await act(async () => {
      await hook().transfer(request)
    })
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_CREATE, {
      source: "result_grid",
      notebookId: 42,
    })
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_TRANSFER, {
      source: "result_grid",
      notebookId: 42,
      cellCount: 1,
      capturedResults: 0,
    })
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TAB_OPEN,
      expect.anything(),
    )
  })

  it("reports the tab limit without a misleading success or duplicate toast", async () => {
    mocks.addBuffer.mockResolvedValue(undefined)
    const hook = mount()
    await act(async () => {
      await hook().transfer(request)
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
      expect.objectContaining({ stage: "create", reason: "tab_limit" }),
    )
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER,
      expect.anything(),
    )
    expect(mocks.error).not.toHaveBeenCalled()
  })

  it("leaves the notebook in the tab bar when editor work started during the transfer", async () => {
    const saving = deferred<boolean>()
    vi.mocked(createTransferCells).mockReturnValue([
      {
        id: "c1",
        position: 0,
        value: "select 1",
        result: { results: [], timestamp: 1, activeResultIndex: 0 },
      },
    ])
    vi.mocked(persistCellSnapshot).mockReturnValueOnce(saving.promise)
    const hook = mount()
    let transfer!: Promise<void>
    act(() => {
      transfer = hook().transfer(request)
    })
    // A script or query starts while the results are saved: switching tabs
    // now would unmount the editor and abort it.
    mocks.editorBusy = true
    try {
      await act(async () => {
        saving.resolve(true)
        await transfer
      })
      expect(mocks.setActiveBuffer).not.toHaveBeenCalled()
      expect(mocks.info).toHaveBeenCalledTimes(1)
      expect(trackEvent).toHaveBeenCalledWith(
        ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
        expect.objectContaining({
          stage: "activate",
          reason: "editor_running",
        }),
      )
      expect(trackEvent).not.toHaveBeenCalledWith(
        ConsoleEvent.NOTEBOOK_TRANSFER,
        expect.anything(),
      )
      expect(mocks.error).not.toHaveBeenCalled()
      expect(hook().busy).toBe(false)
    } finally {
      mocks.editorBusy = false
    }
  })

  it("records disappearance before activation instead of reporting success", async () => {
    mocks.getById.mockResolvedValue(undefined)
    const hook = mount()
    await act(async () => {
      await hook().transfer(request)
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
      expect.objectContaining({
        notebookId: 42,
        stage: "activate",
        reason: "deleted",
      }),
    )
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER,
      expect.anything(),
    )
  })

  it("reports activation errors with stage and sanitized reason", async () => {
    mocks.setActiveBuffer.mockRejectedValue(
      new DOMException("private SQL", "QuotaExceededError"),
    )
    const hook = mount()
    await act(async () => {
      await hook().transfer(request)
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
      {
        notebookId: 42,
        source: "result_grid",
        stage: "activate",
        reason: "storage_quota",
      },
    )
    expect(trackEvent).not.toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER,
      expect.anything(),
    )
  })

  it("reports a soft result-save failure even when the live transfer succeeds", async () => {
    vi.mocked(createTransferCells).mockReturnValue([
      {
        id: "c1",
        position: 0,
        value: "select 1",
        result: { results: [], activeResultIndex: 0, timestamp: 1 },
      },
    ])
    vi.mocked(persistCellSnapshot).mockResolvedValue(false)
    const hook = mount()
    await act(async () => {
      await hook().transfer(request)
    })
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
      expect.objectContaining({
        notebookId: 42,
        stage: "persist_results",
        reason: "result_not_saved",
      }),
    )
    expect(trackEvent).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_TRANSFER,
      expect.objectContaining({ notebookId: 42 }),
    )
  })
})

describe("notebook transfer re-entry", () => {
  it("keeps a transfer in progress across a remount, so a reopened menu cannot start a second one", async () => {
    const pending = deferred<unknown>()
    mocks.addBuffer.mockReturnValue(pending.promise)
    authSessionState.markNonSSOAuthenticated()
    const first = mount()
    let transfer!: Promise<void>
    act(() => {
      transfer = first().transfer(request)
    })
    // The menu closes on select, unmounting the item; reopening mounts a new one.
    act(() => renderer?.unmount())
    const second = mount()
    expect(second().busy).toBe(true)
    await act(async () => {
      await second().transfer(request)
    })
    expect(mocks.addBuffer).toHaveBeenCalledTimes(1)
    await act(async () => {
      pending.resolve(undefined)
      await transfer
    })
    expect(second().busy).toBe(false)
    authSessionState.endSession()
  })
})

// Every transfer entry point, by its source. A new source fails to compile
// until it is listed here.
const TRANSFER_ENTRY_POINTS = {
  result_grid: {},
  result_chart: { queries: [{ sql: "select 1", mode: "draw" }] },
  result_monitor: { monitor: true },
  editor_split: {},
  editor_single: {},
  editor_run: { compare: true, runBatch: { stopAfterFailure: true } },
  shared_sql: {
    compare: true,
    runBatch: { sharedSql: "select 1; select 2", stopAfterFailure: false },
  },
} satisfies Record<
  NotebookTransferSource,
  Partial<Omit<NotebookTransferRequest, "source">>
>
const entryPoints = Object.entries(TRANSFER_ENTRY_POINTS).map(
  ([source, extra]) => ({
    source: source as NotebookTransferSource,
    request: {
      ...request,
      ...extra,
      source: source as NotebookTransferSource,
      sourceBufferId: 1,
    } as NotebookTransferRequest,
    // The info toast for a notebook left in the background, by cause: one
    // "ready" toast with View whatever the cause. A batch that did not start
    // says so instead.
    background:
      "runBatch" in extra
        ? {
            moved: "Notebook was created. Its queries haven’t run.",
            lock: "Notebook was created. Its queries haven’t run.",
          }
        : {
            moved: "Notebook is ready. [View]",
            lock: "Notebook is ready. [View]",
          },
  }),
)
const readyEntryPoints = entryPoints.filter(
  ({ request }) => request.runBatch === undefined,
)

describe("notebook transfer activation", () => {
  // The user's tab when the transfer started is 1; they may switch tabs while
  // the notebook is created and its results are written.
  it.each(
    entryPoints.flatMap((entry) => [
      { ...entry, when: "before the activation", activeAtLookup: 2 },
      { ...entry, when: "while the activation waits", activeAtLookup: 1 },
    ]),
  )(
    "keeps the notebook in the background after the user switched tabs $when: $source",
    async ({ request, background, activeAtLookup }) => {
      // Given a transfer started on tab 1, whose notebook lookup is pending
      const lookup = deferred<unknown>()
      mocks.getById.mockReturnValue(lookup.promise)
      // The switch queue runs the activation after the user's own switch,
      // which leaves tab 2 active.
      mocks.setActiveBuffer.mockImplementation(
        (_buffer, options?: { canActivate?: () => boolean }) => {
          mocks.activeBufferId = 2
          return Promise.resolve(options?.canActivate?.() ?? true)
        },
      )
      const hook = mount()
      let transfer!: Promise<void>
      await act(async () => {
        transfer = hook().transfer(request)
        await Promise.resolve()
      })
      expect(mocks.getById).toHaveBeenCalledWith(42)

      // When the user switches to tab 2 before the lookup ends, or only
      // while the activation waits in the switch queue
      mocks.activeBufferId = activeAtLookup
      await act(async () => {
        lookup.resolve({ id: 42, label: "Notebook" })
        await transfer
      })

      // Then the notebook stays in the background, and the toast and the
      // failure event name the switch, not a running editor
      expect(infoToasts()).toEqual([background.moved])
      expect(trackEvent).toHaveBeenCalledWith(
        ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
        {
          source: request.source,
          notebookId: 42,
          stage: "activate",
          reason: "tab_changed",
        },
      )
      expect(mocks.activeBufferId).toBe(2)
      expect(trackEvent).not.toHaveBeenCalledWith(
        ConsoleEvent.NOTEBOOK_TRANSFER,
        expect.anything(),
      )
      expect(mocks.error).not.toHaveBeenCalled()
    },
  )

  // A script or query that starts while the notebook is created locks the
  // tabs: switching would unmount the editor and abort it.
  it.each(
    entryPoints.flatMap((entry) => [
      { ...entry, when: "before the activation", lockAtLookup: true },
      { ...entry, when: "while the activation waits", lockAtLookup: false },
    ]),
  )(
    "keeps the notebook in the background while running queries lock the tabs $when: $source",
    async ({ request, background, lockAtLookup }) => {
      // Given a transfer started on tab 1, whose notebook lookup is pending
      const lookup = deferred<unknown>()
      mocks.getById.mockReturnValue(lookup.promise)
      // The lock starts while the activation waits in the switch queue; the
      // user stays on tab 1.
      mocks.setActiveBuffer.mockImplementation(
        (_buffer, options?: { canActivate?: () => boolean }) => {
          mocks.editorBusy = true
          return Promise.resolve(options?.canActivate?.() ?? true)
        },
      )
      const hook = mount()
      let transfer!: Promise<void>
      await act(async () => {
        transfer = hook().transfer(request)
        await Promise.resolve()
      })
      expect(mocks.getById).toHaveBeenCalledWith(42)

      try {
        // When queries start running before the lookup ends, or only while
        // the activation waits
        mocks.editorBusy = lockAtLookup
        await act(async () => {
          lookup.resolve({ id: 42, label: "Notebook" })
          await transfer
        })

        // Then the notebook stays in the background, and the toast and the
        // failure event name the running queries
        expect(infoToasts()).toEqual([background.lock])
        expect(trackEvent).toHaveBeenCalledWith(
          ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
          {
            source: request.source,
            notebookId: 42,
            stage: "activate",
            reason: "editor_running",
          },
        )
        expect(mocks.activeBufferId).toBe(1)
        expect(trackEvent).not.toHaveBeenCalledWith(
          ConsoleEvent.NOTEBOOK_TRANSFER,
          expect.anything(),
        )
        expect(mocks.error).not.toHaveBeenCalled()
      } finally {
        mocks.editorBusy = false
      }
    },
  )

  // The new tab is in the tab bar while the results are written: a user who
  // opens it is already looking at the notebook, as the transfer would show it.
  it.each(
    entryPoints.flatMap((entry) => [
      { ...entry, when: "before the activation", activeAtLookup: 42 },
      { ...entry, when: "while the activation waits", activeAtLookup: 1 },
    ]),
  )(
    "treats the user opening the new notebook's tab $when as opening it: $source",
    async ({ request, activeAtLookup }) => {
      // Given a transfer started on tab 1, whose notebook lookup is pending
      const lookup = deferred<unknown>()
      mocks.getById.mockReturnValue(lookup.promise)
      // The switch queue runs the activation after the user's own switch to
      // the new tab, 42.
      mocks.setActiveBuffer.mockImplementation(
        (_buffer, options?: { canActivate?: () => boolean }) => {
          mocks.activeBufferId = 42
          return Promise.resolve(options?.canActivate?.() ?? true)
        },
      )
      const hook = mount()
      let transfer!: Promise<void>
      await act(async () => {
        transfer = hook().transfer(request)
        await Promise.resolve()
      })
      expect(mocks.getById).toHaveBeenCalledWith(42)

      // When the user opens the new tab before the lookup ends, or only while
      // the activation waits in the switch queue
      mocks.activeBufferId = activeAtLookup
      await act(async () => {
        lookup.resolve({ id: 42, label: "Notebook" })
        await transfer
      })

      // Then the transfer hands the notebook (and its batch, if any) to the
      // activation and counts as opened: no toast, no failure event
      expect(mocks.setActiveBuffer).toHaveBeenCalledWith(
        { id: 42, label: "Notebook" },
        expect.objectContaining(
          request.runBatch
            ? {
                focus: true,
                notebookBatch: {
                  ...request.runBatch,
                  cells: [{ id: "c1", sql: "select 1" }],
                },
              }
            : { focus: true },
        ),
      )
      expect(mocks.info).not.toHaveBeenCalled()
      expect(mocks.error).not.toHaveBeenCalled()
      expect(trackEvent).not.toHaveBeenCalledWith(
        ConsoleEvent.NOTEBOOK_TRANSFER_FAILED,
        expect.anything(),
      )
      expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.NOTEBOOK_TRANSFER, {
        source: request.source,
        notebookId: 42,
        cellCount: 1,
        capturedResults: 0,
      })
      expect(mocks.activeBufferId).toBe(42)
    },
  )

  it.each(entryPoints)(
    "brings the notebook to the front while the user's tab is still active: $source",
    async ({ request }) => {
      // Given a transfer started on tab 1, whose notebook lookup is pending
      const lookup = deferred<unknown>()
      mocks.getById.mockReturnValue(lookup.promise)
      mocks.setActiveBuffer.mockImplementation(
        (_buffer, options?: { canActivate?: () => boolean }) =>
          Promise.resolve(options?.canActivate?.() ?? true),
      )
      const hook = mount()
      let transfer!: Promise<void>
      await act(async () => {
        transfer = hook().transfer(request)
        await Promise.resolve()
      })

      // When the user visits tab 2 and returns to tab 1 before it ends
      mocks.activeBufferId = 2
      mocks.activeBufferId = 1
      await act(async () => {
        lookup.resolve({ id: 42, label: "Notebook" })
        await transfer
      })

      // Then the notebook is activated, with no info toast
      expect(mocks.setActiveBuffer).toHaveBeenCalledWith(
        { id: 42, label: "Notebook" },
        expect.objectContaining({ focus: true }),
      )
      expect(mocks.info).not.toHaveBeenCalled()
      expect(trackEvent).toHaveBeenCalledWith(
        ConsoleEvent.NOTEBOOK_TRANSFER,
        expect.objectContaining({ source: request.source, notebookId: 42 }),
      )
    },
  )
})

describe("ready notebook toast", () => {
  // Why the notebook stayed in the background: the user moved to another tab,
  // or the editor became busy, while it was created.
  const CAUSES = [
    { cause: "moved", leave: () => (mocks.activeBufferId = 2) },
    { cause: "lock", leave: () => (mocks.editorBusy = true) },
  ]
  // What View finds when the user clicks it, and what it does: what a click
  // on the tab in the tab bar does.
  const VIEWS = [
    {
      view: "an open notebook",
      stored: { id: 42, label: "Notebook", position: 3 },
      locked: false,
      switched: true,
      notice: [],
    },
    {
      view: "an open notebook while a script locks the tabs",
      stored: { id: 42, label: "Notebook", position: 3 },
      locked: true,
      switched: false,
      notice: ["A script is running. Open the tab once it finishes."],
    },
    {
      view: "a notebook the user closed",
      stored: { id: 42, label: "Notebook", position: 3, archived: true },
      locked: false,
      switched: false,
      notice: [],
    },
    {
      view: "a deleted notebook",
      stored: undefined,
      locked: false,
      switched: false,
      notice: [],
    },
  ]

  it.each(
    readyEntryPoints.flatMap((entry) =>
      CAUSES.flatMap((cause) =>
        VIEWS.map((view) => ({ ...entry, ...cause, ...view })),
      ),
    ),
  )(
    "View on $view after the user $cause: $source switches: $switched",
    async ({ request, leave, stored, locked, switched, notice }) => {
      // Given a notebook left in the background, with its ready toast
      const hook = mount()
      await act(async () => {
        const transfer = hook().transfer(request)
        leave()
        await transfer
      })
      mocks.editorBusy = false
      expect(infoToasts()).toEqual(["Notebook is ready. [View]"])
      const [[toastContent]] = mocks.info.mock.calls
      mocks.info.mockClear()
      mocks.setActiveBuffer.mockReset().mockResolvedValue(true)
      mocks.getById.mockReset().mockResolvedValue(stored)
      mocks.tabsLocked = locked

      // When the user clicks View
      const { getByRole } = renderComponent(toastContent as React.ReactElement)
      await act(async () => {
        fireEvent.click(getByRole("button", { name: "View" }))
        await Promise.resolve()
      })

      // Then the notebook's tab is selected as the tab bar selects it: only
      // an open notebook, and only while no script locks the tabs
      expect(mocks.getById).toHaveBeenCalledWith(42)
      expect(mocks.setActiveBuffer.mock.calls).toEqual(
        switched ? [[stored, { canActivate: ANY_FUNCTION }]] : [],
      )
      expect(mocks.info.mock.calls.map(([text]) => text)).toEqual(notice)
    },
  )
})

describe("Run all notebook reuse", () => {
  const SCRIPT = "select 1;\nselect 2;"
  const runAll: NotebookTransferRequest = {
    source: "editor_run",
    queries: [{ sql: "select 1" }, { sql: "select 2" }],
    sourceBufferId: 1,
    compare: true,
    runBatch: { stopAfterFailure: true },
    runAllScript: SCRIPT,
  }
  // The notebook an earlier Run all of SCRIPT created, with its own cells.
  const earlier = {
    id: 42,
    label: "Script – notebook",
    value: "",
    position: 1,
    notebookViewState: {
      cells: [
        { id: "earlier-1", position: 0, value: "select 1" },
        { id: "earlier-2", position: 1, value: "select 2" },
      ],
    },
    runAllSource: { bufferId: 1, script: SCRIPT },
  }

  it.each([
    {
      name: "a Run all",
      request: runAll,
      link: { runAllSource: { bufferId: 1, script: SCRIPT } },
      options: {
        tabLimitMessage:
          "Tab limit reached (100). Run all needs a free tab for its notebook. Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space.",
      },
    },
    {
      name: "a run of selected queries",
      request: { ...runAll, runAllScript: undefined },
      link: {},
      options: {},
    },
    {
      name: "a shared link",
      request: {
        ...runAll,
        source: "shared_sql" as const,
        runAllScript: undefined,
        runBatch: { sharedSql: SCRIPT, stopAfterFailure: false },
      },
      link: {},
      options: {},
    },
  ])(
    "asks the store for the Run all notebook only for $name",
    async ({ request: transferRequest, link, options }) => {
      // Given a transfer
      const hook = mount()

      // When it runs
      await act(async () => {
        await hook().transfer(transferRequest)
      })

      // Then only a Run all keeps its source tab and exact script on the
      // notebook, and names Run all at the tab limit
      const [[notebook, addOptions]] = mocks.addBuffer.mock.calls as [
        [Record<string, unknown>, Record<string, unknown>],
      ]
      expect(notebook.runAllSource).toEqual(link.runAllSource)
      expect(addOptions.tabLimitMessage).toEqual(options.tabLimitMessage)
    },
  )

  it.each([
    { opened: "from the script's tab", activeAtLookup: 1 },
    {
      opened: "after the user opened it during the transfer",
      activeAtLookup: 42,
    },
  ])(
    "runs the earlier notebook's own cells there $opened",
    async ({ activeAtLookup }) => {
      // Given the store returns the earlier Run all's notebook
      vi.mocked(createTransferCells).mockReturnValue([
        { id: "new-1", position: 0, value: "select 1" },
        { id: "new-2", position: 1, value: "select 2" },
      ])
      mocks.reused = true
      mocks.addBuffer.mockResolvedValue(earlier)
      const lookup = deferred<unknown>()
      mocks.getById.mockReturnValue(lookup.promise)
      mocks.setActiveBuffer.mockImplementation(
        (_buffer, options?: { canActivate?: () => boolean }) =>
          Promise.resolve(options?.canActivate?.() ?? true),
      )
      const hook = mount()

      // When the Run all transfers its script
      let transfer!: Promise<void>
      await act(async () => {
        transfer = hook().transfer(runAll)
        await Promise.resolve()
      })
      mocks.activeBufferId = activeAtLookup
      await act(async () => {
        lookup.resolve(earlier)
        await transfer
      })

      // Then the earlier notebook comes to the front with a batch of its own
      // cells; it is not reported as created and nothing is written to it
      expect(mocks.setActiveBuffer).toHaveBeenCalledWith(
        earlier,
        expect.objectContaining({
          focus: true,
          notebookBatch: {
            stopAfterFailure: true,
            cells: [
              { id: "earlier-1", sql: "select 1" },
              { id: "earlier-2", sql: "select 2" },
            ],
          },
        }),
      )
      expect(trackEvent).not.toHaveBeenCalledWith(
        ConsoleEvent.NOTEBOOK_CREATE,
        expect.anything(),
      )
      expect(stageTransferSnapshot).not.toHaveBeenCalled()
      expect(persistCellSnapshot).not.toHaveBeenCalled()
      expect(mocks.info).not.toHaveBeenCalled()
      expect(mocks.error).not.toHaveBeenCalled()
    },
  )

  it("says the queries have not run in the earlier notebook left in the background", async () => {
    // Given the store returns the earlier Run all's notebook, and the user
    // moves to another tab before it comes to the front
    mocks.reused = true
    mocks.addBuffer.mockResolvedValue(earlier)
    mocks.getById.mockImplementation(() => {
      mocks.activeBufferId = 2
      return Promise.resolve(earlier)
    })
    const hook = mount()

    // When the Run all transfers its script
    await act(async () => {
      await hook().transfer(runAll)
    })

    // Then the notebook stays in the background and the toast does not
    // claim it was created
    expect(mocks.setActiveBuffer).not.toHaveBeenCalled()
    expect(infoToasts()).toEqual([
      "The queries haven’t run in Script – notebook.",
    ])
  })
})
