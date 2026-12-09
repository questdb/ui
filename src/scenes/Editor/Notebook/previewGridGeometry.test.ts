import { describe, expect, it } from "vitest"
import { calcGridItemPosition } from "react-grid-layout/core"
import {
  NOTEBOOK_GRID_COLS,
  NOTEBOOK_GRID_MARGIN_Y,
  NOTEBOOK_GRID_ROW_HEIGHT,
  NOTEBOOK_PREVIEW_GRID_GAP,
  NOTEBOOK_PREVIEW_GRID_ROW_HEIGHT,
} from "./cellSizing"

type Item = { x: number; y: number; w: number; h: number }

// The pixel box react-grid-layout gives a cell with the notebook's grid.
const boxOf = (
  { x, y, w, h }: Item,
  rowHeight: number,
  margin: [number, number],
) => {
  const { top, height } = calcGridItemPosition(
    {
      margin,
      containerPadding: [0, 0],
      containerWidth: 1200,
      cols: NOTEBOOK_GRID_COLS,
      rowHeight,
      maxRows: Infinity,
    },
    x,
    y,
    w,
    h,
  )
  return { top, bottom: top + height, height }
}
const editBox = (item: Item) =>
  boxOf(item, NOTEBOOK_GRID_ROW_HEIGHT, [20, NOTEBOOK_GRID_MARGIN_Y])
const previewBox = (item: Item) =>
  boxOf(item, NOTEBOOK_PREVIEW_GRID_ROW_HEIGHT, [
    NOTEBOOK_PREVIEW_GRID_GAP,
    NOTEBOOK_PREVIEW_GRID_GAP,
  ])

// A tall cell beside two cells stacked to the same height.
const tall: Item = { x: 0, y: 0, w: 6, h: 20 }
const upper: Item = { x: 6, y: 0, w: 6, h: 10 }
const lower: Item = { x: 6, y: 10, w: 6, h: 10 }

describe("Preview grid geometry", () => {
  it("keeps every cell's top edge where it is in Edit", () => {
    for (const item of [tall, upper, lower])
      expect(previewBox(item).top).toBe(editBox(item).top)
  })

  it("gives each cell the part of the gap Preview takes away", () => {
    for (const item of [tall, upper, lower])
      expect(previewBox(item).height).toBe(
        editBox(item).height +
          NOTEBOOK_GRID_MARGIN_Y -
          NOTEBOOK_PREVIEW_GRID_GAP,
      )
  })

  it("keeps stacked cells aligned with a tall neighbour", () => {
    expect(previewBox(upper).top).toBe(previewBox(tall).top)
    expect(previewBox(lower).bottom).toBe(previewBox(tall).bottom)
    expect(previewBox(lower).top - previewBox(upper).bottom).toBe(
      NOTEBOOK_PREVIEW_GRID_GAP,
    )
  })
})
