import { describe, expect, it } from "vitest"
import type { NotebookCell } from "../../../store/notebook"
import { applyCellSettings, changedSettings } from "./cellSettings"

const cell: NotebookCell = {
  id: "a",
  position: 0,
  value: "SELECT 1",
  formats: { x: { decimals: 1 } },
  interactions: { click: { variable: "old" } },
}

describe("cell settings", () => {
  it("writes only the fields a save changed", () => {
    // Given / When / Then
    const formats = cell.formats
    expect(
      changedSettings(
        { formats, interactions: cell.interactions },
        { formats, interactions: undefined },
      ),
    ).toEqual({ interactions: undefined })
    expect(
      Object.keys(
        changedSettings(
          { formats, interactions: cell.interactions },
          { formats, interactions: cell.interactions },
        ),
      ),
    ).toEqual([])
  })

  it("keeps the cell when a patch changes nothing", () => {
    // Given / When / Then
    expect(applyCellSettings(cell, {})).toBe(cell)
    expect(
      applyCellSettings(cell, {
        formats: cell.formats,
        interactions: cell.interactions,
      }),
    ).toBe(cell)
    const next = applyCellSettings(cell, {
      interactions: { click: { variable: "v" } },
    })
    expect(next).toEqual({
      id: "a",
      position: 0,
      value: "SELECT 1",
      formats: { x: { decimals: 1 } },
      interactions: { click: { variable: "v" } },
    })
  })
})
