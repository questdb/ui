import React from "react"
import styled from "styled-components"
import { color } from "../../../../utils"
import { HighlightedSql } from "../../../../components/HighlightedSql"
import { CELL_EDITOR_LINE_HEIGHT, CELL_EDITOR_PADDING } from "../cellSizing"
import { EditorShimmer } from "../cellVirtualization/EditorShimmer"
import type { CellContentMode } from "../cellVirtualization/cellVirtualizationEngine"

// Monaco's per-platform default font, which the cell editors use.
const CELL_EDITOR_FONT_FAMILY =
  'Menlo, Monaco, Consolas, "Droid Sans Mono", "Courier New", monospace'
const GUTTER_WIDTH_PX = 73
const GUTTER_WIDTH_COMPACT_PX = 16
const LINE_NUMBER_GAP_PX = 24

const Box = styled.div<{ $scrollable: boolean }>`
  display: flex;
  align-items: flex-start;
  min-height: 0;
  overflow: ${({ $scrollable }) => ($scrollable ? "auto" : "hidden")};
  background: ${color("editorCanvas")};
  font-family: ${CELL_EDITOR_FONT_FAMILY};
  font-size: 14px;
  line-height: ${CELL_EDITOR_LINE_HEIGHT}px;
`

const Gutter = styled.div<{ $compact: boolean }>`
  position: sticky;
  left: 0;
  flex: 0 0
    ${({ $compact }) =>
      $compact ? GUTTER_WIDTH_COMPACT_PX : GUTTER_WIDTH_PX}px;
  box-sizing: border-box;
  min-height: 100%;
  padding: ${CELL_EDITOR_PADDING.top}px ${LINE_NUMBER_GAP_PX}px
    ${CELL_EDITOR_PADDING.bottom}px 0;
  text-align: right;
  color: ${color("contentDisabled")};
  background: ${color("editorCanvas")};
  user-select: none;
`

const Sql = styled(HighlightedSql)`
  && {
    flex: 1 0 auto;
    margin: 0;
    padding: ${CELL_EDITOR_PADDING.top}px 0 ${CELL_EDITOR_PADDING.bottom}px;
    font: inherit;
    color: ${color("contentPrimary")};
    white-space: pre;
    overflow: visible;
  }
`

type Props = {
  value: string
  contentMode: CellContentMode
  lineNumbers: boolean
  scrollable: boolean
  style: React.CSSProperties
}

const lineNumbersOf = (value: string): number[] =>
  Array.from({ length: value.split("\n").length }, (_, line) => line + 1)

export const ReadOnlyCellSql = ({
  value,
  contentMode,
  lineNumbers,
  scrollable,
  style,
}: Props) => (
  <Box $scrollable={scrollable} style={style} data-hook="notebook-cell-sql">
    {contentMode === "full" ? (
      <>
        <Gutter $compact={!lineNumbers} aria-hidden="true">
          {lineNumbers &&
            lineNumbersOf(value).map((lineNumber) => (
              <div key={lineNumber}>{lineNumber}</div>
            ))}
        </Gutter>
        <Sql code={value} />
      </>
    ) : (
      <EditorShimmer value={value} compact={!lineNumbers} />
    )}
  </Box>
)
