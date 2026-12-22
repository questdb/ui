import "../../../src/test/stubBrowserGlobals"
import { expect, it, vi } from "vitest"
import { db } from "../../../src/store/db"
import type { NotebookCell } from "../../../src/store/notebook"
import {
  sanitizeBuffer,
  validateBufferItem,
} from "../../../src/scenes/Editor/Monaco/importTabs"

// Imports a tab into a console without globals.
const importBuffer = (item: Record<string, unknown>) =>
  sanitizeBuffer(item, []).buffer

vi.mock("../../../src/scenes/Editor/Monaco", () => ({
  LINE_NUMBER_HARD_LIMIT: 99999,
}))

it("round-trips a Gauge and Bullet through the notebook export and import format", async () => {
  // Given persisted components with a fallback hue and a separate value rule
  const cells: NotebookCell[] = [
    {
      id: "gauge",
      position: 0,
      mode: "draw",
      value: "SELECT 81 AS reading",
      chartConfig: {
        xColumn: null,
        queries: [null],
        visual: {
          type: "gauge",
          baseColor: "blue",
          columns: { value: "reading" },
        },
      },
      formats: { reading: { thresholds: [{ value: 80, tone: "warning" }] } },
    },
    {
      id: "bullet",
      position: 1,
      mode: "draw",
      value: "SELECT 50 AS reading, 100 AS cap",
      chartConfig: {
        xColumn: null,
        queries: [null],
        visual: {
          type: "bullet",
          baseColor: "orange",
          columns: { value: "reading", target: "cap" },
        },
      },
    },
  ]
  const id = await db.buffers.add({
    label: "Readings",
    position: 0,
    value: "",
    notebookViewState: { cells },
  })

  // When the user exports and the import reader opens the downloaded buffer
  const downloaded = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue("blob:readings")
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  vi.stubGlobal("self", globalThis)
  vi.stubGlobal(
    "FileReader",
    class {
      onload?: (event: { target: { result: ArrayBuffer } }) => void
      onerror?: (event: { target: { error: unknown } }) => void
      readAsArrayBuffer(blob: Blob) {
        void blob.arrayBuffer().then(
          (result) => this.onload?.({ target: { result } }),
          (error: unknown) => this.onerror?.({ target: { error } }),
        )
      }
    },
  )
  vi.stubGlobal("document", {
    createElement: () => ({ click: () => undefined }),
  })
  try {
    const { exportBuffers } = await import(
      "../../../src/scenes/Editor/Monaco/exportTabs"
    )
    await exportBuffers({ bufferId: id })
    const blob = downloaded.mock.calls[0][0]
    if (!(blob instanceof Blob))
      throw new Error("The export did not produce a Blob")
    const exported = JSON.parse(await blob.text()) as {
      data: { data: { rows: Record<string, unknown>[] }[] }
    }
    const [buffer] = exported.data.data[0].rows
    expect(validateBufferItem(buffer)).toBe(true)
    const imported = importBuffer(buffer)

    // Then both base hues and the original formats survive as separate fields
    expect(
      imported.notebookViewState?.cells.map(({ chartConfig, formats }) => ({
        visual: chartConfig?.visual,
        formats,
      })),
    ).toEqual(
      cells.map(({ chartConfig, formats }) => ({
        visual: chartConfig?.visual,
        formats,
      })),
    )
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await db.buffers.delete(id)
  }
})
