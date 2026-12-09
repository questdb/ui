import React, { useLayoutEffect, useRef } from "react"
import styled, { css } from "styled-components"
import { SafeMarkdown } from "../../../../components"
import type { NotebookCell } from "../../../../store/notebook"
import { CellWrapper } from "./CellWrapper"
import { MarkdownBody, RenderedMarkdown } from "./MarkdownCell"
import { useCellWrapperInteractions } from "./useCellWrapperInteractions"

const Body = styled(MarkdownBody)<{ $scrollable: boolean }>`
  overflow: ${({ $scrollable }) => ($scrollable ? "auto" : "hidden")};
`

const Wrapper = styled(CellWrapper)<{ $fitContent: boolean }>`
  ${({ $fitContent }) =>
    $fitContent &&
    css`
      height: auto;
      flex: 0 1 auto;
    `}
`

type Props = {
  cell: NotebookCell
  layoutMode: "list" | "grid"
  isFocused: boolean
  fillGridSlot?: boolean
  onContentHeight?: (cellId: string, height: number) => void
}

const PreviewMarkdownCellInner = ({
  cell,
  layoutMode,
  isFocused,
  fillGridSlot,
  onContentHeight,
}: Props) => {
  const contentRef = useRef<HTMLDivElement>(null)
  const fitContent = layoutMode === "grid" && !cell.topResized
  const hasContent = cell.value.trim() !== ""
  const cellId = cell.id
  const { wrapperRef, wrapperHandlers } = useCellWrapperInteractions({
    cellId,
    layoutMode,
    isMaximized: false,
    isFocused,
    readOnly: true,
  })

  useLayoutEffect(() => {
    if (!fitContent || !onContentHeight) return
    const content = contentRef.current
    if (!content) {
      onContentHeight(cellId, 0)
      return
    }
    const measure = () =>
      onContentHeight(cellId, content.getBoundingClientRect().height)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(content)
    return () => observer.disconnect()
  }, [cellId, fitContent, hasContent, onContentHeight])

  return (
    <Wrapper
      ref={wrapperRef}
      data-cell-id={cellId}
      data-hook="notebook-preview-cell"
      $focused={isFocused}
      $maximized={false}
      $gridMode={layoutMode === "grid"}
      $fitContent={fitContent && !fillGridSlot}
      {...wrapperHandlers}
    >
      <Body
        $scrollable={isFocused}
        style={
          layoutMode === "list" && cell.topResized
            ? { height: cell.topHeight }
            : undefined
        }
      >
        {hasContent && (
          <RenderedMarkdown ref={contentRef}>
            <SafeMarkdown>{cell.value}</SafeMarkdown>
          </RenderedMarkdown>
        )}
      </Body>
    </Wrapper>
  )
}

export const PreviewMarkdownCell = React.memo(PreviewMarkdownCellInner)
