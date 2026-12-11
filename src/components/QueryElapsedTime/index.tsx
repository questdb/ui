import React, { useEffect, useState } from "react"
import styled from "styled-components"
import { formatCompactElapsedDuration } from "../../utils/format"
import { formatQueryTimeout } from "../../utils/queryTimeout"

const TICK_MS = 1_000

const ElapsedText = styled.span`
  color: ${({ theme }) => theme.color.contentSecondary};
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`

type Props = {
  startedAt: number
  timeoutMs?: number
}

export const formatQueryElapsedTime = (
  elapsedMs: number,
  timeoutMs: number | undefined,
): string => {
  const elapsed = formatCompactElapsedDuration(elapsedMs)
  return timeoutMs === undefined
    ? `Elapsed: ${elapsed}`
    : `Elapsed: ${elapsed}/${formatQueryTimeout(timeoutMs)}`
}

export const QueryElapsedTime = ({ startedAt, timeoutMs }: Props) => {
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <ElapsedText data-hook="query-elapsed-time">
      {formatQueryElapsedTime(now - startedAt, timeoutMs)}
    </ElapsedText>
  )
}
