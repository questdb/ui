import React from "react"
import { SafeMarkdown } from "../../../../components"
import type { NotebookCell } from "../../../../store/notebook"
import { CellWrapper } from "./CellWrapper"
import { MarkdownBody, RenderedMarkdown } from "./MarkdownCell"

type Props = {
  cell: NotebookCell
  layoutMode: "list" | "grid"
}

const PreviewMarkdownCellInner = ({ cell, layoutMode }: Props) => (
  <CellWrapper
    data-cell-id={cell.id}
    data-hook="notebook-preview-cell"
    $focused={false}
    $maximized={false}
    $gridMode={layoutMode === "grid"}
  >
    <MarkdownBody
      style={
        layoutMode === "list" && cell.topResized
          ? { height: cell.topHeight }
          : undefined
      }
    >
      {cell.value.trim() !== "" && (
        <RenderedMarkdown>
          <SafeMarkdown>{cell.value}</SafeMarkdown>
        </RenderedMarkdown>
      )}
    </MarkdownBody>
  </CellWrapper>
)

export const PreviewMarkdownCell = React.memo(PreviewMarkdownCellInner)
