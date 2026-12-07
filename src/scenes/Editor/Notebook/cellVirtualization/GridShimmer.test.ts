import "../../../../test/stubBrowserGlobals"
import { queryKeyFor } from "../queryKey"
import { describe, expect, it } from "vitest"
import type { DqlQueryResult } from "../../../../store/notebook"
import { columnId } from "../../../../components/ResultGrid/inlineGridUtils"
import { saveNotebookColumnLayout } from "../notebookColumnLayoutStore"
import { displayColumnsFor } from "./GridShimmer"

const BUFFER_ID = 7
const MAX_COLUMN_WIDTH = 100

const dql = (): DqlQueryResult => ({
  type: "dql",
  query: "select * from trades",
  columns: [
    { name: "ts", type: "TIMESTAMP" },
    { name: "price", type: "DOUBLE" },
    { name: "symbol", type: "VARCHAR" },
  ],
  dataset: [["2026-01-01T00:00:00.000000Z", 1.5, "BTC-USD"]],
  count: 1,
})

const saveLayout = (
  cellId: string,
  active: DqlQueryResult,
  layout: Parameters<typeof saveNotebookColumnLayout>[3],
) =>
  saveNotebookColumnLayout(BUFFER_ID, cellId, queryKeyFor(active.query), layout)

describe("displayColumnsFor", () => {
  it("keeps natural order, alignment, and sampled widths without a layout", () => {
    // Given a result with no persisted layout
    const active = dql()

    // When display columns are computed
    const cols = displayColumnsFor(active, BUFFER_ID, "cell-natural", "auto")

    // Then columns keep their natural order with content-sampled widths
    expect(cols.map((c) => c.name)).toEqual(["ts", "price", "symbol"])
    expect(cols.map((c) => c.align)).toEqual(["right", "right", "left"])
    for (const col of cols) expect(col.width).toBeGreaterThan(0)
  })

  it("orders frozen columns by the pin list, not columnOrder", () => {
    // Given a layout whose pin list was reordered independently of
    // columnOrder — ResultGrid's moveColumnToFront reorders only the pin list
    const active = dql()
    saveLayout("cell-pinned", active, {
      columnOrder: [columnId(0), columnId(1), columnId(2)],
      pinnedColumns: [columnId(1), columnId(0)],
    })

    // When display columns are computed
    const cols = displayColumnsFor(active, BUFFER_ID, "cell-pinned", "auto")

    // Then the frozen band follows the pin list, the rest follow columnOrder
    expect(cols.map((c) => c.name)).toEqual(["price", "ts", "symbol"])
  })

  it("prefers persisted column widths over sampling", () => {
    // Given a layout with a persisted width for one column
    const active = dql()
    saveLayout("cell-sized", active, {
      columnSizing: { [columnId(1)]: 321 },
    })

    // When display columns are computed
    const cols = displayColumnsFor(active, BUFFER_ID, "cell-sized", "auto")

    // Then the persisted width wins and the rest fall back to sampling
    expect(cols[1].width).toBe(321)
    expect(cols[0].width).toBeGreaterThan(0)
  })

  it("caps sampled widths at the configured maximum, as the live grid does", () => {
    // Given a result whose timestamp column samples wider than the cap
    const active = dql()
    const uncapped = displayColumnsFor(active, BUFFER_ID, "cell-capped", "auto")
    expect(uncapped[0].width).toBeGreaterThan(MAX_COLUMN_WIDTH)

    // When display columns are computed with that cap
    const cols = displayColumnsFor(
      active,
      BUFFER_ID,
      "cell-capped",
      MAX_COLUMN_WIDTH,
    )

    // Then the over-wide column lands on the cap, so the swap shifts nothing
    expect(cols[0].width).toBe(MAX_COLUMN_WIDTH)
  })

  it("leaves persisted widths above the cap alone", () => {
    // Given a layout whose persisted width exceeds the cap
    const active = dql()
    saveLayout("cell-capped-sized", active, {
      columnSizing: { [columnId(1)]: 321 },
    })

    // When display columns are computed with that cap
    const cols = displayColumnsFor(
      active,
      BUFFER_ID,
      "cell-capped-sized",
      MAX_COLUMN_WIDTH,
    )

    // Then the width the user dragged survives — the cap only bounds sampling
    expect(cols[1].width).toBe(321)
  })

  it("sizes a formatted column by its formatted text, as the live grid does", () => {
    // Given a result already sampled raw, and a format wider than the raw value
    const active = dql()
    const raw = displayColumnsFor(active, BUFFER_ID, "cell-formatted", "auto")
    const formats = {
      price: { decimals: 2, prefix: "USD ", suffix: " per unit" },
    }
    // "USD 1.50 per unit": 17 chars at the 9.6px fallback advance + 12px
    // padding + 1px border + 4px safety
    const formattedWidth = Math.ceil(17 * 9.6) + 12 + 1 + 4
    expect(raw[1].width).toBeLessThan(formattedWidth)

    // When the same result is laid out with the format and price pinned first
    saveLayout("cell-formatted", active, { pinnedColumns: [columnId(1)] })
    const formatted = displayColumnsFor(
      active,
      BUFFER_ID,
      "cell-formatted",
      "auto",
      formats,
    )

    // Then the pinned price column takes the formatted width, the rest keep theirs
    expect(formatted.map((c) => [c.name, c.width])).toEqual([
      ["price", formattedWidth],
      ["ts", raw[0].width],
      ["symbol", raw[2].width],
    ])

    // And clearing the format brings back the raw width
    expect(
      displayColumnsFor(active, BUFFER_ID, "cell-formatted", "auto", {})[0]
        .width,
    ).toBe(raw[1].width)
  })

  it("drops layout ids that no longer exist in the result", () => {
    // Given a stale layout pointing at a column the result no longer has
    const active = dql()
    saveLayout("cell-stale", active, {
      columnOrder: [columnId(9), columnId(2)],
      pinnedColumns: [columnId(9)],
    })

    // When display columns are computed
    const cols = displayColumnsFor(active, BUFFER_ID, "cell-stale", "auto")

    // Then the unknown id is gone and every real column is present
    expect(cols.map((c) => c.name)).toEqual(["symbol", "ts", "price"])
  })

  it("returns no columns when the result is not in memory", () => {
    // Given a cell whose result has not hydrated yet
    // When display columns are computed without a result
    const cols = displayColumnsFor(undefined, BUFFER_ID, "cell-lazy", "auto")

    // Then the shimmer falls back to its generic silhouette
    expect(cols).toEqual([])
  })
})
