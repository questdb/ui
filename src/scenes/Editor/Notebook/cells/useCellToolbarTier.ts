import { useState, type RefObject } from "react"
import { useWidthObserver } from "../../../../components/ResultGrid/useContainerWidth"
import {
  cellToolbarTier,
  isPreviewCellTimeCompact,
  type CellToolbarTier,
} from "../notebookUtils"

// Resolves the cell header's width to its toolbar tier, re-rendering only when
// the tier changes — not on every pixel of an intra-tier resize. A maximized
// cell is always expanded, regardless of width.
export const useCellToolbarTier = (
  ref: RefObject<HTMLElement | null>,
  isMaximized: boolean,
): CellToolbarTier => {
  const [widthTier, setWidthTier] = useState<CellToolbarTier>("expanded")
  useWidthObserver(ref, (width) =>
    setWidthTier((prev) => {
      const next = cellToolbarTier(width, false)
      return prev === next ? prev : next
    }),
  )
  return isMaximized ? "expanded" : widthTier
}

type PreviewHeaderLayout = {
  toolbarTier: CellToolbarTier
  compactTime: boolean
}

export const usePreviewCellHeaderLayout = (
  ref: RefObject<HTMLElement | null>,
  isMaximized: boolean,
): PreviewHeaderLayout => {
  const [layout, setLayout] = useState<PreviewHeaderLayout>({
    toolbarTier: "expanded",
    compactTime: false,
  })
  useWidthObserver(ref, (width) => {
    const toolbarTier = cellToolbarTier(width, false)
    const compactTime = isPreviewCellTimeCompact(width, false)
    setLayout((prev) =>
      prev.toolbarTier === toolbarTier && prev.compactTime === compactTime
        ? prev
        : { toolbarTier, compactTime },
    )
  })
  return isMaximized ? { toolbarTier: "expanded", compactTime: false } : layout
}
