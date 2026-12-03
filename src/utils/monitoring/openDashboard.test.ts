// @vitest-environment jsdom
import "fake-indexeddb/auto"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../store/db"
import { bufferStore, makeBuffer, type Buffer } from "../../store/buffers"
import type {
  CellRunOutcome,
  runCellsAfterApply,
} from "../notebooks/runCellsAfterApply"
import type { RunCellSummary } from "../notebooks/notebookController"
import {
  openMonitoringDashboard,
  type MonitoringRequest,
} from "./openDashboard"
import { monitoringTemplateId } from "./identity"

vi.hoisted(() => {
  const { jsdom } = globalThis as typeof globalThis & {
    jsdom: { window: Window }
  }
  vi.stubGlobal("localStorage", jsdom.window.localStorage)
})
afterAll(() => db.close())

const runner = vi.hoisted(() => ({
  run: vi.fn<
    Parameters<typeof runCellsAfterApply>,
    ReturnType<typeof runCellsAfterApply>
  >(),
}))
vi.mock("../notebooks/runCellsAfterApply", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../notebooks/runCellsAfterApply")>()),
  runCellsAfterApply: runner.run,
}))

const request: MonitoringRequest = {
  target: { kind: "table", name: "trades" },
  telemetryEnabled: true,
}
// Adds the tab, as addOrReuseBuffer does when no open copy exists.
const add = vi.fn(async (partial?: Partial<Buffer>) => {
  const buffer = makeBuffer({
    ...partial,
    label: partial?.label ?? "Notebook",
    position: 0,
  })
  const id = await db.buffers.add(buffer)
  return { buffer: { ...buffer, id }, count: 1, reused: false }
})
const summary = (): RunCellSummary => ({
  success: true,
  queryCount: 1,
  results: [],
})
// A committed run stamps run history on its cells, as the real runner does.
const commitRuns = async (
  bufferId: number,
  cells: Array<{ cellId: string }>,
): Promise<CellRunOutcome[]> => {
  const ran = new Set(cells.map((c) => c.cellId))
  const view = (await db.buffers.get(bufferId))!.notebookViewState!
  await db.buffers.update(bufferId, {
    notebookViewState: {
      ...view,
      cells: view.cells.map((cell) =>
        ran.has(cell.id)
          ? { ...cell, lastRunStatus: "success" as const }
          : cell,
      ),
    },
  })
  return cells.map(({ cellId }) => ({ cellId, summary: summary() }))
}
beforeEach(async () => {
  await db.buffers.clear()
  add.mockClear()
  runner.run.mockReset().mockImplementation(commitRuns)
})

describe("opening a monitoring dashboard", () => {
  it("coalesces five concurrent clicks and reuses persisted state on later clicks", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => openMonitoringDashboard(request, add)),
    )
    expect(add).toHaveBeenCalledTimes(1)
    expect(new Set(results.map((r) => r?.buffer.id)).size).toBe(1)
    expect((await openMonitoringDashboard(request, add))?.outcome).toBe(
      "reused",
    )
    expect(await db.buffers.count()).toBe(1)
  })

  it("opens a fresh dashboard once the previous one was edited, keeping the edited one", async () => {
    const first = await openMonitoringDashboard(request, add)
    const view = structuredClone(first!.buffer.notebookViewState!)
    view.cells[1].value = "select 42"
    await bufferStore.update(first!.buffer.id!, {
      label: "My investigation",
      notebookViewState: view,
    })
    const reopened = await openMonitoringDashboard(request, add)
    expect(reopened?.outcome).toBe("created")
    expect(reopened?.buffer.id).not.toBe(first?.buffer.id)
    expect(reopened?.buffer.label).toBe("trades · monitoring")
    const mine = await db.buffers.get(first!.buffer.id!)
    expect(mine?.label).toBe("My investigation")
    expect(mine?.notebookViewState?.cells[1].value).toBe("select 42")
    expect(mine).not.toHaveProperty("templateId")
  })

  it("never restores an archived dashboard, even an unedited one", async () => {
    const first = await openMonitoringDashboard(request, add)
    // Archives detach the dashboard; a row archived with its association
    // (stored before that rule) must not be revived either.
    await db.buffers.update(first!.buffer.id!, { archived: true, position: -1 })
    const reopened = await openMonitoringDashboard(request, add)
    expect(reopened?.outcome).toBe("created")
    expect(reopened?.buffer.id).not.toBe(first?.buffer.id)
    expect((await db.buffers.get(first!.buffer.id!))?.archived).toBe(true)
  })

  it("runs a created dashboard's grid cells once, as the console's automatic run", async () => {
    const onProgress = vi.fn()
    const created = await openMonitoringDashboard(request, add, onProgress)
    expect(onProgress).toHaveBeenCalledTimes(1)
    expect(runner.run).toHaveBeenCalledTimes(1)
    const [bufferId, cells, signal, gate] = runner.run.mock.calls[0]
    expect(bufferId).toBe(created?.buffer.id)
    // Monitoring passes its session's cancellation to the shared runner.
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal?.aborted).toBe(false)
    expect(gate).toEqual({ kind: "autoRun", initiator: "user" })
    // Grid SQL cells only: charts draw themselves, markdown is prose.
    const view = created!.buffer.notebookViewState!
    const grids = view.cells.filter(
      (cell) => cell.type !== "markdown" && cell.mode !== "draw",
    )
    expect(grids.length).toBeGreaterThan(0)
    expect(cells).toEqual(grids.map((cell) => ({ cellId: cell.id })))

    // Reusing the open dashboard runs nothing and reports no creation.
    expect(
      (await openMonitoringDashboard(request, add, onProgress))?.outcome,
    ).toBe("reused")
    expect(runner.run).toHaveBeenCalledTimes(1)
    expect(onProgress).toHaveBeenCalledTimes(1)
  })

  // The tab is in the tab bar while the first runs are in flight. A result
  // dropped because the tab was opened, left or switched away from then
  // would leave its cell empty for good (its auto-refresh starts only once
  // it has a result), so those cells run once more: the console's retry set.
  const FIRST_RUN_ENDINGS: Array<{
    ending: string
    summary: Partial<RunCellSummary>
    retried: boolean
  }> = [
    {
      ending: "the user opened the tab",
      summary: { unverified: true, interruption: "mounted" },
      retried: true,
    },
    {
      ending: "the agent's tab tool opened the tab",
      summary: { unverified: true, interruption: "agent_opened" },
      retried: true,
    },
    {
      ending: "the user changed the open notebook",
      summary: { unverified: true, interruption: "user_changed" },
      retried: true,
    },
    {
      ending: "the user left the open tab",
      summary: { cancelled: "notebook_left" },
      retried: true,
    },
    {
      ending: "the agent switched away from the open tab",
      summary: { cancelled: "agent_switched" },
      retried: true,
    },
    {
      ending: "the user edited the cell",
      summary: { unverified: true, interruption: "cell_changed" },
      retried: false,
    },
    {
      ending: "the user pressed Stop",
      summary: { cancelled: "cancelled" },
      retried: false,
    },
  ]

  it.each(FIRST_RUN_ENDINGS)(
    "runs a cell again only when its first run's result was dropped: $ending",
    async ({ summary: ending, retried }) => {
      // Given a first run of the first grid cell that ends so
      runner.run.mockImplementationOnce((_bufferId, cells) =>
        Promise.resolve(
          cells.map(
            ({ cellId }, index): CellRunOutcome => ({
              cellId,
              summary: {
                ...summary(),
                ...(index === 0 ? { success: false, ...ending } : {}),
              },
            }),
          ),
        ),
      )

      // When the dashboard is created
      const created = await openMonitoringDashboard(request, add)

      // Then that cell alone runs once more, and its final outcome is
      // reported
      const [, firstCells] = runner.run.mock.calls[0]
      expect(runner.run.mock.calls.map(([, cells]) => cells)).toEqual(
        retried ? [firstCells, [firstCells[0]]] : [firstCells],
      )
      expect(created?.runs).toHaveLength(firstCells.length)
      const first = created!.runs![0]
      expect("summary" in first && first.summary.success).toBe(retried)
    },
  )

  it("isolates kinds and names", async () => {
    const first = await openMonitoringDashboard(request, add)
    const ids = [first?.buffer.id]
    for (const target of [
      { ...request.target, kind: "matview" as const },
      { ...request.target, name: "trades_renamed" },
    ]) {
      ids.push(
        (await openMonitoringDashboard({ ...request, target }, add))?.buffer.id,
      )
    }
    expect(new Set(ids).size).toBe(3)
  })

  it("reuses the dashboard for a re-created table with the same name", async () => {
    const first = await openMonitoringDashboard(request, add)
    const again = await openMonitoringDashboard(request, add)
    expect(again?.outcome).toBe("reused")
    expect(again?.buffer.id).toBe(first?.buffer.id)
  })

  it("opens a new dashboard for a table re-created under another case", async () => {
    const first = await openMonitoringDashboard(request, add)
    const recreated = await openMonitoringDashboard(
      { ...request, target: { ...request.target, name: "TRADES" } },
      add,
    )
    expect(recreated?.outcome).toBe("created")
    expect(recreated?.buffer.id).not.toBe(first?.buffer.id)
    const sql = recreated!.buffer
      .notebookViewState!.cells.filter((c) => c.type !== "markdown")
      .map((c) => c.value)
    expect(sql.every((value) => value.includes("'TRADES'"))).toBe(true)
  })

  it("opens a new dashboard after a rename, whose SQL targets the new name", async () => {
    await openMonitoringDashboard(request, add)
    const renamed = await openMonitoringDashboard(
      { ...request, target: { ...request.target, name: "trades_v2" } },
      add,
    )
    expect(renamed?.outcome).toBe("created")
    expect(renamed?.buffer.label).toBe("trades_v2 · monitoring")
    const sql = renamed!.buffer
      .notebookViewState!.cells.filter((c) => c.type !== "markdown")
      .map((c) => c.value)
    expect(sql.every((value) => value.includes("'trades_v2'"))).toBe(true)
  })

  it("does not adopt an independent copy or an ordinary notebook with the same name", async () => {
    const first = await openMonitoringDashboard(request, add)
    const copy = makeBuffer({
      label: first!.buffer.label,
      notebookViewState: first!.buffer.notebookViewState,
      position: 1,
    })
    const copyId = await db.buffers.add(copy)
    expect(copy.templateId).toBeUndefined()
    await db.buffers.delete(first!.buffer.id!)
    const next = await openMonitoringDashboard(request, add)
    expect(next?.buffer.id).not.toBe(copyId)
    expect(next?.outcome).toBe("created")
  })

  it("marks a created dashboard with its template, not its table", async () => {
    const created = await openMonitoringDashboard(request, add)
    const stored = await db.buffers.get(created!.buffer.id!)
    // The template id goes to template telemetry, which carries no names;
    // it names the template's version, so a new structure is not reused.
    expect(stored?.templateId).toBe("monitoring:table:v1")
    expect(stored?.monitoring).toEqual({
      target: { kind: "table", name: "trades" },
    })
  })

  it("runs nothing when another console tab added the table's dashboard meanwhile", async () => {
    // Given another console tab that adds the dashboard after this one read
    // the stored tabs (no Web Lock serializes them on a plain-http console),
    // so this one's add returns that open copy
    let theirs: Buffer | undefined
    const reuse = vi.fn(async () => {
      const added = await add({
        label: "trades · monitoring",
        templateId: monitoringTemplateId("table"),
        monitoring: { target: request.target },
      })
      theirs = added.buffer
      return { ...added, reused: true }
    })

    // When this console tab opens it
    const opened = await openMonitoringDashboard(request, reuse)

    // Then it is the open copy addOrReuseBuffer returned, and its first runs
    // are left to the console tab that added it
    expect(opened).toEqual({ buffer: theirs, outcome: "reused" })
    expect(await db.buffers.count()).toBe(1)
    expect(runner.run).not.toHaveBeenCalled()
  })

  it("allows a retry after creation fails", async () => {
    const fail = vi.fn().mockRejectedValue(new Error("storage failed"))
    await expect(openMonitoringDashboard(request, fail)).rejects.toThrow(
      "storage failed",
    )
    expect((await openMonitoringDashboard(request, add))?.outcome).toBe(
      "created",
    )
  })
})
