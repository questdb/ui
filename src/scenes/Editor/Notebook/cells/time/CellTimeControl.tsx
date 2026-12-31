import React from "react"
import styled from "styled-components"
import { ClockIcon } from "@phosphor-icons/react"
import { ButtonBase, Tooltip } from "../../../../../components"
import type { NotebookCell } from "../../../../../store/notebook"
import { describeCellTime } from "../../variables/cellTime"
import { TIME_PRESETS } from "../../../TimeRangePicker/presets"

// Shares the header's left side with the cell name. The name gives way to a
// short summary; a long one is cut off, and leaves the name some room.
const LinkButton = styled(ButtonBase)`
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  max-width: 75%;
  margin-inline-start: auto;
  gap: 0.4rem;
  padding: 0 0.2rem;
  border: none;
  background: none;
  color: ${({ theme }) => theme.color.statusInfo};
  font-size: ${({ theme }) => theme.fontSize.md};
  font-weight: 600;
  white-space: nowrap;

  svg {
    flex-shrink: 0;
  }

  &:hover,
  &:focus-visible {
    text-decoration: underline;
  }
`

const IconControl = styled(ButtonBase)`
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  margin-inline-start: auto;
  width: 2.6rem;
  height: 2.6rem;
  padding: 0;
  border: none;
  border-radius: 0.4rem;
  background: transparent;
  color: ${({ theme }) => theme.color.statusInfo};

  &:hover:not(:disabled) {
    background: ${({ theme }) => theme.color.interactionHover};
  }
`

const ReadOnlyIcon = styled.span`
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const Summary = styled.span`
  overflow: hidden;
  font-weight: 400;
  text-overflow: ellipsis;
`

// Shrinks together with the cell name, but keeps the room of a short shift.
const ReadOnlySummary = styled(Summary)`
  min-width: 2.4rem;
  white-space: nowrap;
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: ${({ theme }) => theme.fontSize.md};
`

type Props = {
  cell: NotebookCell
  onClick?: () => void
  iconOnly: boolean
}

export const CellTimeControl = ({ cell, onClick, iconOnly }: Props) => {
  const summary = describeCellTime(cell, TIME_PRESETS)
  if (!summary) return null
  const label = `Cell time range: ${summary}`
  const showsText = !iconOnly
  if (!onClick)
    return showsText ? (
      <ReadOnlySummary title={label}>{summary}</ReadOnlySummary>
    ) : (
      <ReadOnlyIcon role="img" aria-label={label} title={label}>
        <ClockIcon size={14} />
      </ReadOnlyIcon>
    )
  const open = (e: React.MouseEvent) => {
    e.stopPropagation()
    onClick()
  }
  return (
    <Tooltip content={label}>
      {showsText ? (
        <LinkButton
          aria-label={label}
          onClick={open}
          data-hook="cell-time-control"
        >
          <ClockIcon size={18} />
          <Summary>{summary}</Summary>
        </LinkButton>
      ) : (
        <IconControl
          aria-label={label}
          onClick={open}
          data-hook="cell-time-control"
        >
          <ClockIcon size={18} />
        </IconControl>
      )}
    </Tooltip>
  )
}
