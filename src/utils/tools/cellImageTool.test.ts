import { describe, expect, it, vi } from "vitest"
import type { EChartsType } from "echarts"
import type { NotebookCell } from "../../store/notebook"
import { HTML_VISUAL_TYPES } from "../../scenes/Editor/Notebook/visuals/visualCatalog"
import type { VisualType } from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import {
  visualReportSource,
  reportFrameVersion,
  type RenderReport,
  type ReportFrameVersion,
} from "../../scenes/Editor/Notebook/renderReports"
import { cellImage, type CellImageDeps } from "./cellImageTool"

const drawCell = (over: Partial<NotebookCell> = {}) =>
  ({
    id: "c",
    value: "SELECT 1",
    position: 0,
    mode: "draw",
    chartConfig: { xColumn: null, queries: [] },
    ...over,
  }) as NotebookCell

const instance = {} as EChartsType
const picture = { data: "QUJD", width: 800, height: 400 }
const report = {
  kind: "chart" as const,
  status: "drawn" as const,
  drawn: { series: 1 },
  problems: [],
  at: Date.now(),
}

const stat = drawCell({
  chartConfig: { xColumn: null, queries: [], visual: { type: "stat" } },
})
const statSource = visualReportSource(
  [stat.value],
  stat,
  undefined,
  () => undefined,
)

const deps = (
  over: Partial<CellImageDeps> & { cell?: NotebookCell } = {},
): CellImageDeps => {
  const { cell = drawCell(), ...rest } = over
  const view = { cells: [cell] }
  return {
    readView: () => Promise.resolve(view),
    liveView: () => view,
    savedFrameVersion: () => Promise.resolve(undefined),
    chartOf: () => instance,
    bringIntoView: () => () => undefined,
    waitForChart: () => Promise.resolve(instance),
    settle: () => Promise.resolve(),
    picture: () => picture,
    reportOf: () => report,
    ...rest,
  }
}

describe("get_cell_image", () => {
  it("pictures a drawn chart with its render report", async () => {
    // Given / When
    const result = await cellImage(1, "c", deps())

    // Then
    expect(result.picture).toBe(picture)
    expect(result.body).toMatchObject({
      picture: true,
      width: 800,
      height: 400,
      render_report: { kind: "chart", drawn: { series: 1 } },
    })
  })

  it("brings a cell scrolled away into view, waits for it to draw in, and puts the scroll back", async () => {
    // Given a cell with no chart until it is in view
    const restore = vi.fn()
    const settle = vi.fn(() => Promise.resolve())
    const d = deps({
      chartOf: () => null,
      bringIntoView: vi.fn(() => restore),
      settle,
    })

    // When
    const result = await cellImage(1, "c", d)

    // Then
    expect(d.bringIntoView).toHaveBeenCalledWith("c")
    expect(settle).toHaveBeenCalledWith(instance, undefined)
    expect(restore).toHaveBeenCalledOnce()
    expect(result.body.picture).toBe(true)
  })

  it("says the cell draws no chart when its chart is replaced while it settles", async () => {
    // Given a chart disposed while it draws in (e.g. a theme change)
    const replaced = { isDisposed: () => true } as unknown as EChartsType
    const picture = vi.fn()
    const d = deps({
      chartOf: () => null,
      waitForChart: () => Promise.resolve(replaced),
      picture,
    })

    // When
    const result = await cellImage(1, "c", d)

    // Then no picture is taken of it, and the agent is told why
    expect(picture).not.toHaveBeenCalled()
    expect(result.picture).toBeNull()
    expect(result.body).toMatchObject({ picture: false })
  })

  it.each([
    undefined,
    report,
    {
      ...report,
      kind: "visual" as const,
      drawn: { type: "stat", tiles: 5 },
      visualConfig: { type: "stat" as const, columns: { value: "old" } },
    },
    {
      ...report,
      kind: "visual" as const,
      drawn: { type: "stat", tiles: 5 },
      visualConfig: { type: "stat" as const },
    },
  ])(
    "reveals a current HTML visual even when a different chart report is cached (%s)",
    async (cached) => {
      // Given no matching report with execution provenance
      const restore = vi.fn()
      let revealed = false
      const d = deps({
        cell: stat,
        reportOf: () =>
          revealed
            ? {
                ...report,
                kind: "visual",
                drawn: { type: "stat", tiles: 1 },
                visualConfig: { type: "stat" },
                visualSource: statSource,
              }
            : cached,
        bringIntoView: vi.fn(() => {
          revealed = true
          return restore
        }),
        waitForChart: vi.fn(),
      })
      // When the agent asks what the cell draws
      const result = await cellImage(1, "c", d)

      // Then it gets the report produced after the reveal
      expect(d.bringIntoView).toHaveBeenCalledWith("c")
      expect(d.waitForChart).not.toHaveBeenCalled()
      expect(restore).toHaveBeenCalledOnce()
      expect(result.body).toMatchObject({
        picture: false,
        render_report: { kind: "visual", drawn: { type: "stat", tiles: 1 } },
      })
    },
  )

  it.each(["drawn", "waiting"] as const)(
    "reports a %s HTML visual after waiting for its draw",
    async (expectedStatus) => {
      vi.useFakeTimers()
      try {
        // Given a Stat visual whose report says its draw is pending
        const pending = {
          ...report,
          kind: "visual" as const,
          status: "waiting" as const,
          drawn: { type: "stat" },
          visualConfig: { type: "stat" as const },
          visualSource: statSource,
        }
        let current: RenderReport = pending
        const d = deps({
          cell: stat,
          reportOf: () => current,
          bringIntoView: vi.fn(() => {
            if (expectedStatus === "drawn")
              setTimeout(() => {
                current = { ...pending, status: "drawn" }
              }, 150)
            return () => undefined
          }),
        })

        // When the agent asks for its picture and the draw wait finishes
        const request = cellImage(1, "c", d)
        await vi.runAllTimersAsync()
        const result = await request

        // Then the report reflects whether the draw completed
        expect(d.bringIntoView).toHaveBeenCalledWith("c")
        expect(result.body).toMatchObject({
          render_report: { status: expectedStatus },
        })
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it("says why there is no picture", async () => {
    // Given / When
    const html = await cellImage(
      1,
      "c",
      deps({
        reportOf: () => ({
          ...report,
          kind: "visual",
          visualConfig: { type: "stat" },
          visualSource: statSource,
          drawn: { type: "stat", tiles: 1 },
        }),
        cell: stat,
      }),
    )
    const nothing = await cellImage(
      1,
      "c",
      deps({ chartOf: () => null, waitForChart: () => Promise.resolve(null) }),
    )
    const tooLarge = await cellImage(1, "c", deps({ picture: () => null }))

    // Then
    expect(html.body).toMatchObject({
      picture: false,
      reason: expect.stringMatching(
        /stat component is drawn in HTML/,
      ) as string,
      render_report: { kind: "visual" },
    })
    expect(nothing.body.reason).toMatch(/draws no chart right now/)
    expect(tooLarge.body.reason).toMatch(/too large/)
    expect([html, nothing, tooLarge].every((r) => r.picture === null)).toBe(
      true,
    )
  })

  it("refuses cells it cannot picture, naming the way forward", async () => {
    // Given / When / Then
    await expect(cellImage(1, "x", deps())).rejects.toMatchObject({
      code: "unknown_cell",
    })
    await expect(
      cellImage(
        1,
        "c",
        deps({
          cell: drawCell({ mode: undefined }),
        }),
      ),
    ).rejects.toThrow(/set_cell_mode/)
    await expect(
      cellImage(1, "c", deps({ liveView: () => null })),
    ).rejects.toThrow(/activate_notebook/)
    await expect(
      cellImage(
        1,
        "c",
        deps({ liveView: () => ({ cells: [], maximizedCellId: "other" }) }),
      ),
    ).rejects.toThrow(/other is maximized.*set_cell_maximized/)
  })

  it.each([...HTML_VISUAL_TYPES])(
    "accepts a %s report only for the execution that produced it",
    async (type) => {
      // Given an HTML visual and its report from a previous execution
      const visual = { type: type as VisualType }
      const row = {
        type: "dql" as const,
        query: "SELECT 1",
        columns: [],
        dataset: [[1]],
        count: 1,
        fetchedAt: 12,
      }
      const cell = drawCell({
        result: { results: [row], activeResultIndex: 0, timestamp: 1 },
        chartConfig: { xColumn: null, queries: [], visual },
      })
      const cached: RenderReport = {
        ...report,
        kind: "visual",
        drawn: { type },
        visualConfig: visual,
        visualSource: visualReportSource(
          [cell.value],
          cell,
          undefined,
          () => undefined,
        ),
      }
      const offscreen = deps({
        cell,
        reportOf: () => cached,
        liveView: () => null,
      })

      // When a released frame still has the matching saved run token
      const released = {
        ...cell,
        result: undefined,
      }
      const inspect = async (
        current: NotebookCell,
        savedFrameVersion?: ReportFrameVersion,
      ) => {
        const response = await cellImage(1, "c", {
          ...offscreen,
          readView: () => Promise.resolve({ cells: [current] }),
          savedFrameVersion: () => Promise.resolve(savedFrameVersion),
        })
        return response.body.render_report
      }
      expect(
        await inspect(released, reportFrameVersion(1, [row])),
      ).toMatchObject({ drawn: { type } })

      // Then a later run or slot refresh cannot reuse the report.
      expect(
        await inspect(released, reportFrameVersion(2, [row])),
      ).toBeUndefined()
      expect(
        await inspect(
          released,
          reportFrameVersion(1, [{ ...row, fetchedAt: 13 }]),
        ),
      ).toBeUndefined()
      // A live frame has its own identity even if its timestamp was reused.
      expect(
        await inspect({ ...cell, result: { ...cell.result!, results: [row] } }),
      ).toBeUndefined()
      expect(await inspect({ ...cell, result: undefined })).toBeUndefined()
    },
  )

  it("puts the scroll back when the wait is cancelled", async () => {
    // Given a cancelled wait for a cell brought into view
    const restore = vi.fn()
    const d = deps({
      chartOf: () => null,
      bringIntoView: () => restore,
      waitForChart: () => Promise.reject(new Error("aborted")),
    })

    // When / Then
    await expect(cellImage(1, "c", d)).rejects.toThrow("aborted")
    expect(restore).toHaveBeenCalledOnce()
  })
})
