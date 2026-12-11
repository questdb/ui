import React from "react"
import styled from "styled-components"
import { TimerIcon } from "@phosphor-icons/react"
import { TextButton } from "../../../components/TextButton"
import { floatingSurfaceStyles } from "../../../components/overlayStyles"
import { TOOLBAR_CONTROL_HEIGHT } from "../../../components/Button/tokens"
import {
  formatQueryTimeout,
  setDefaultQueryTimeoutMs,
  useDefaultQueryTimeoutMs,
} from "../../../utils/queryTimeout"

const Indicator = styled.div`
  ${floatingSurfaceStyles}
  display: flex;
  align-items: center;
  gap: 0.6rem;
  height: ${TOOLBAR_CONTROL_HEIGHT};
  padding-inline: 0.8rem 0.2rem;
  box-shadow: none;
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: 1.3rem;
  white-space: nowrap;
`

const Value = styled.span`
  color: ${({ theme }) => theme.color.contentPrimary};
  font-variant-numeric: tabular-nums;
`

export const DefaultQueryTimeoutIndicator = () => {
  const timeoutMs = useDefaultQueryTimeoutMs()
  if (timeoutMs === undefined) return null
  return (
    <Indicator
      data-hook="default-query-timeout"
      title="Default timeout for queries you run in the editor"
    >
      <TimerIcon size={16} aria-hidden="true" />
      <span>
        Timeout: <Value>{formatQueryTimeout(timeoutMs)}</Value>
      </span>
      <TextButton
        onClick={() => setDefaultQueryTimeoutMs(undefined)}
        dataHook="default-query-timeout-reset"
      >
        Reset
      </TextButton>
    </Indicator>
  )
}
