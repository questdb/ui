import { Button } from "../Button"
import styled, { css, keyframes, type DefaultTheme } from "styled-components"
import { color } from "../../utils"
import type { CellHighlight, HighlightColorToken } from "./highlight/types"
import { CopyButton } from "../CopyButton"
import {
  CELL_BORDER_PX,
  CELL_FONT_SIZE_PX,
  CELL_PADDING_PX,
  DIRECTION_GLYPH_SIZE,
  DIRECTION_GLYPH_WIDTH,
  HEADER_BORDER_PX,
  HEADER_GAP_PX,
  HEADER_HEIGHT,
  HEADER_NAME_FONT_SIZE_PX,
  HEADER_NAME_FONT_WEIGHT,
  HEADER_PADDING_PX,
  HEADER_TYPE_FONT_SIZE_PX,
  ROW_HEIGHT,
} from "./dimensions"

type HighlightBlend = NonNullable<CellHighlight["blend"]>

export { HEADER_HEIGHT, ROW_HEIGHT }

export const GridContainer = styled.div`
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  outline: none;
  font-size: ${({ theme }) => theme.fontSize.xs};
  position: relative;
  isolation: isolate;
  background: ${color("surfaceInset")};
`

export const ScrollContainer = styled.div<{ $scrollable: boolean }>`
  flex: 1;
  overflow: ${({ $scrollable }) => ($scrollable ? "auto" : "hidden")};
  background: ${color("surfaceInset")};
`

export const HeaderRow = styled.div<{ $shadowBottom: boolean }>`
  display: flex;
  background: var(--result-grid-header-background, ${color("gridHeader")});
  border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
  flex-shrink: 0;
  height: ${HEADER_HEIGHT}px;
  box-shadow: ${({ $shadowBottom, theme }) =>
    $shadowBottom ? `0 2px 4px ${theme.color.shadowMedium}` : "none"};
  transition: box-shadow 0.15s;
`

export const HeaderCell = styled.div<{ $align: string; $frozen?: boolean }>`
  position: relative;
  flex-shrink: 0;
  padding: 0.5rem ${HEADER_PADDING_PX / 2}px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  user-select: none;
  text-align: ${({ $align }) => $align};
  border-right: ${HEADER_BORDER_PX}px solid
    ${({ theme }) => theme.color.borderSubtle};
  /* Sticky-left: opaque background so scrolled-under headers don't show through. */
  ${({ $frozen }) =>
    $frozen &&
    css`
      background: var(--result-grid-header-background, ${color("gridHeader")});
      justify-content: flex-start;
    `}

  &:hover .header-copy-btn,
  &:focus-within .header-copy-btn,
  &:hover .header-format-btn,
  &:focus-within .header-format-btn {
    visibility: visible;
  }
`

// Over the type line, at the side away from the text, so it takes no width.
// Inset past the 10px a column resizer reaches into each neighbouring header,
// so no part of the button sits under a resize handle.
export const HeaderFormatButton = styled(Button)<{
  $align: string
  $formatted: boolean
}>`
  && {
    position: absolute;
    bottom: 0.2rem;
    ${({ $align }) => ($align === "right" ? "left" : "right")}: 1.1rem;
    visibility: ${({ $formatted }) => ($formatted ? "visible" : "hidden")};
    height: 1.8rem;
    width: 1.8rem;
    min-width: 0;
    padding: 0;
    color: ${({ theme, $formatted }) =>
      $formatted ? theme.color.contentAccent : theme.color.contentSecondary};
    background: ${({ theme }) => theme.color.gridHeader};
  }
`

export const HeaderNameRow = styled.div<{ $align: string }>`
  display: flex;
  align-items: center;
  flex-direction: ${({ $align }) =>
    $align === "right" ? "row-reverse" : "row"};
  justify-content: flex-start;
  gap: ${HEADER_GAP_PX}px;
`

export const HeaderName = styled.span`
  color: ${color("contentPrimary")};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  font-size: ${HEADER_NAME_FONT_SIZE_PX}px;
  font-weight: ${HEADER_NAME_FONT_WEIGHT};
`

export const HeaderType = styled.span`
  color: ${color("contentSecondary")};
  font-size: ${HEADER_TYPE_FONT_SIZE_PX}px;
  white-space: nowrap;
  text-transform: lowercase;
`

export const StyledCopyButton = styled(CopyButton)`
  visibility: hidden;
  flex-shrink: 0;
  height: 2rem;
  padding: 0;

  &:hover {
    background: transparent !important;
  }

  &&[data-copied],
  &&[data-copied]:hover,
  &&[data-copied]:focus-visible {
    color: ${({ theme }) => theme.color.statusSuccess};
  }
`

export const ColResizer = styled.div`
  position: absolute;
  right: -10px;
  top: 0;
  bottom: 0;
  width: 20px;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  pointer-events: auto;
  z-index: 2;

  &::after {
    content: "";
    position: absolute;
    left: 50%;
    top: 25%;
    transform: translateX(-50%);
    width: 5px;
    height: 50%;
    border-radius: 2px;
    background: transparent;
    transition: background 0.1s;
  }

  &:hover::after {
    background: ${color("borderStrong")};
  }
`

export const ResizerOverlay = styled.div`
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: ${HEADER_HEIGHT}px;
  pointer-events: none;
  z-index: 6;
`

export const ResizeGhost = styled.div`
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: ${color("borderStrong")};
  pointer-events: none;
  /* Above the resizer overlay (z-index 6) so the drag line isn't clipped. */
  z-index: 7;
`

const tint = (value: string) => `linear-gradient(${value}, ${value})`

// The row's selection or hover tint, read by the row itself and by its pinned
// cells, which paint their own opaque copy of the row.
export const Row = styled.div<{ $active: boolean }>`
  --grid-row-overlay: ${({ $active, theme }) =>
    $active ? theme.color.interactionSelected : theme.color.transparent};
  display: flex;
  height: ${ROW_HEIGHT}px;
  background: ${({ theme }) =>
    `${tint("var(--grid-row-overlay)")}, ${theme.color.gridRow}`};

  ${({ $active, theme }) =>
    !$active &&
    css`
      &:hover {
        --grid-row-overlay: ${theme.color.interactionHover};
      }
    `}
`

const pulseAnim = (ring: string, transparent: string) => keyframes`
  0% { box-shadow: ${ring} 0 0 0 1px; }
  75% { box-shadow: ${transparent} 0 0 0 16px; }
`

const HIGHLIGHT_STATIC_OPACITY = 30
const HIGHLIGHT_FLASH_OPACITY = 55
export const DEFAULT_FLASH_DURATION_MS = 1000

// The flash animates the registered --grid-flash color, which the cell paints
// as its top background layer; a background-color would sit under a pinned
// cell's opaque base. Two equivalent keyframes so a consecutive flash
// restarts: the browser only restarts an animation when its name changes, and
// styled-components names keyframes by content, so the bodies must differ.
const flashAnim = [
  keyframes`
    from { --grid-flash: var(--grid-highlight-flash); }
    to { --grid-flash: transparent; }
  `,
  keyframes`
    from { --grid-flash: var(--grid-highlight-flash); }
    99% { --grid-flash: transparent; }
    to { --grid-flash: transparent; }
  `,
]

const highlightHue = (
  theme: DefaultTheme,
  token: HighlightColorToken,
  blend: HighlightBlend | undefined,
) =>
  blend
    ? `color-mix(in oklch, ${theme.color[token]} ${Math.round((1 - blend.ratio) * 100)}%, ${theme.color[blend.color]})`
    : theme.color[token]

const highlightColor = (
  theme: DefaultTheme,
  token: HighlightColorToken,
  opacity: number,
  blend?: HighlightBlend,
) =>
  `color-mix(in srgb, ${highlightHue(theme, token, blend)} ${opacity}%, transparent)`

type CellProps = {
  $isNull: boolean
  $isTimestamp: boolean
  $isActive: boolean
  $rowSelected: boolean
  $isPulsing: boolean
  $frozen?: boolean
  $highlightColor: HighlightColorToken | undefined
  $highlightBlend: HighlightBlend | undefined
  $highlightUnderlay?: CellHighlight["underlay"]
  $highlightMode: "temporary" | "always" | undefined
  $flashParity: 0 | 1
}

// The flash and rule tint paint over the selected-row tint. Pinned cells
// also paint an opaque copy of the row to cover scrolled-under columns.
const cellBackground = ({
  $frozen,
  $rowSelected,
  $highlightColor,
  $highlightBlend,
  $highlightUnderlay,
  $highlightMode,
  theme,
}: CellProps & { theme: DefaultTheme }) => {
  const layers: string[] = []
  if ($highlightMode === "temporary") layers.push(tint("var(--grid-flash)"))
  const permanent =
    $highlightMode === "always" && $highlightColor !== undefined
      ? { color: $highlightColor, blend: $highlightBlend }
      : $highlightUnderlay
  if (permanent) {
    layers.push(
      tint(
        highlightColor(
          theme,
          permanent.color,
          HIGHLIGHT_STATIC_OPACITY,
          permanent.blend,
        ),
      ),
    )
  }
  if ($rowSelected)
    layers.push(
      tint(highlightColor(theme, "dataSeries9", HIGHLIGHT_STATIC_OPACITY)),
    )
  if ($frozen) layers.push(tint("var(--grid-row-overlay)"), theme.color.gridRow)
  else layers.push(theme.color.transparent)
  return layers.join(", ")
}

export const Cell = styled.div<CellProps>`
  flex-shrink: 0;
  height: ${ROW_HEIGHT}px;
  display: flex;
  align-items: center;
  padding: 0 ${CELL_PADDING_PX / 2}px;
  overflow: hidden;
  font-size: ${CELL_FONT_SIZE_PX}px;
  color: ${({ $isNull, $isTimestamp }) =>
    $isNull
      ? color("contentMuted")
      : $isTimestamp
        ? color("statusSuccess")
        : color("contentPrimary")};
  border-right: ${CELL_BORDER_PX}px solid
    ${({ theme }) => theme.color.borderSubtle};
  border-bottom: 1px solid
    ${({ $rowSelected, theme }) =>
      $rowSelected ? theme.color.statusInfo : theme.color.borderSubtle};
  font-family: ${({ theme }) => theme.fontMonospace};
  box-sizing: border-box;
  /* contain: layout, not paint — paint would clip the copy-pulse glow. */
  contain: layout;
  background: ${cellBackground};

  ${({
    $highlightColor,
    $highlightBlend,
    $highlightMode,
    $flashParity,
    theme,
  }) =>
    $highlightColor !== undefined &&
    $highlightMode === "temporary" &&
    css`
      --grid-highlight-flash: ${highlightColor(
        theme,
        $highlightColor,
        HIGHLIGHT_FLASH_OPACITY,
        $highlightBlend,
      )};
      animation: ${flashAnim[$flashParity]} ${DEFAULT_FLASH_DURATION_MS}ms
        ease-out;
    `}

  ${({ $isActive, theme }) =>
    $isActive &&
    css`
      background:
        linear-gradient(
          ${theme.color.statusInfoSurface},
          ${theme.color.statusInfoSurface}
        ),
        linear-gradient(
          ${theme.color.interactionSelected},
          ${theme.color.interactionSelected}
        ),
        ${theme.color.gridRow};
      border-right-color: transparent;
      border-bottom-color: transparent;
      box-shadow: inset 0 0 0 1px ${theme.color.statusInfo};
      border-radius: 0;
    `}

  ${({ $isPulsing, theme }) =>
    $isPulsing &&
    css`
      animation: ${pulseAnim(theme.color.statusInfo, theme.color.transparent)}
        1s ease-out;
    `}
`

export const CellText = styled.div`
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: pre;
`

export const CellDirectionGlyph = styled.span<{
  $direction: "up" | "down" | undefined
}>`
  flex-shrink: 0;
  display: inline-flex;
  justify-content: flex-end;
  align-items: center;
  width: ${DIRECTION_GLYPH_WIDTH}px;
  font-size: ${DIRECTION_GLYPH_SIZE}px;
  line-height: 1;
  color: ${({ $direction }) =>
    $direction === "up" ? color("dataPositive") : color("dataNegative")};
`

export const CellTooltipAnchor = styled.div`
  position: fixed;
  z-index: 3;
  pointer-events: none;
`

export const CellTooltipTextColumn = styled.div`
  display: flex;
  flex-direction: column;
  min-width: 0;
`

export const CellTooltipValue = styled.div`
  max-height: min(40vh, 280px);
  overflow: hidden;
  white-space: pre-wrap;
  word-break: break-all;
`

export const CellTooltipNote = styled.div`
  margin-top: 0.6rem;
  color: ${color("contentMuted")};
  font-size: ${({ theme }) => theme.fontSize.xs};
`

export const CellTooltipCopyButton = styled(CopyButton).attrs({
  iconOnly: true,
  size: "sm",
})`
  margin-left: auto;
  background: transparent;
`

export const FrozenShadow = styled.div`
  position: absolute;
  top: 0;
  bottom: 0;
  width: 16px;
  background: ${({ theme }) =>
    `linear-gradient(to right, ${theme.color.surfaceScrim}, ${theme.color.transparent})`};
  pointer-events: none;
  z-index: 3;
`

// Narrow so the adjacent column's resizer stays reachable.
export const FreezeHandle = styled.div<{
  $dragging?: boolean
  $flush?: boolean
}>`
  position: absolute;
  top: 0;
  bottom: 0;
  width: 8px;
  margin-left: -4px;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  z-index: 5;

  &::after {
    content: "";
    position: absolute;
    left: 50%;
    top: 0;
    bottom: 0;
    width: 2px;
    transform: translateX(-50%);
    background: transparent;
    transition: background 0.1s;
  }

  /* With nothing frozen the handle sits flush against the grid's left edge: no
     centering margin (so it isn't clipped), and the indicator aligns to the
     edge so it matches the drag ghost's 0-frozen position at x=0. */
  ${({ $flush }) =>
    $flush &&
    css`
      margin-left: 0;
      &::after {
        left: 0;
        transform: none;
      }
    `}

  /* While dragging, the ResizeGhost is the only indicator — the handle's own
     hover bar would otherwise show as a redundant second ghost. */
  ${({ $dragging }) =>
    !$dragging &&
    css`
      &:hover::after {
        background: ${color("borderStrong")};
      }
    `}
`
