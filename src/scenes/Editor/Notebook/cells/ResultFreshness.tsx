import React, { useState } from "react"
import { createPortal } from "react-dom"
import { ClockIcon } from "@phosphor-icons/react"
import styled from "styled-components"
import { IconButton } from "../../../../components/IconButton"
import { Tooltip } from "../../../../components/Tooltip"
import { formatResultFreshnessTimestamp } from "../../../../utils/format"

const ClockButton = styled(IconButton)`
  width: 2.4rem;
  min-width: 2.4rem;
  height: 2.4rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const lastRefreshLabel = (date: Date) =>
  `Last refresh: ${formatResultFreshnessTimestamp(date)}`

const FreshnessClock = ({ date }: { date: Date }) => {
  const [open, setOpen] = useState(false)
  return (
    <time dateTime={date.toISOString()}>
      <Tooltip
        content={lastRefreshLabel(date)}
        open={open}
        onOpenChange={setOpen}
      >
        <ClockButton
          size="sm"
          label="Last refresh"
          data-hook="preview-result-freshness-clock"
          onFocus={() => setOpen(true)}
          onClick={(event) => {
            event.preventDefault()
            setOpen(true)
          }}
        >
          <ClockIcon aria-hidden="true" size={14} />
        </ClockButton>
      </Tooltip>
    </time>
  )
}

export const ResultFreshness = ({
  fetchedAt,
  target,
  display = "clock",
}: {
  fetchedAt: number
  target: HTMLElement
  display?: "clock" | "text"
}) => {
  const date = new Date(fetchedAt)
  if (!Number.isFinite(date.getTime())) return null
  return createPortal(
    display === "clock" ? (
      <FreshnessClock date={date} />
    ) : (
      <time dateTime={date.toISOString()}>{lastRefreshLabel(date)}</time>
    ),
    target,
  )
}
