import React from "react"
import styled from "styled-components"
import { CheckIcon, WarningIcon } from "@phosphor-icons/react"

const Status = styled.div<{ $warning: boolean }>`
  display: flex;
  align-items: baseline;
  gap: 0.6rem;
  color: ${({ theme, $warning }) =>
    $warning ? theme.color.statusWarning : theme.color.statusSuccess};
  font-size: ${({ theme }) => theme.fontSize.xs};
  font-weight: 500;
  line-height: 1.5;
  overflow-wrap: anywhere;
  > svg {
    flex: none;
    align-self: flex-start;
    margin-top: 0.2rem;
  }
`

export function CountryMatchStatus({
  warning,
  message,
}: {
  warning: boolean
  message: string
}) {
  const Icon = warning ? WarningIcon : CheckIcon
  return (
    <Status role="status" $warning={warning}>
      <Icon size={14} weight="bold" aria-hidden="true" />
      <span>{message}</span>
    </Status>
  )
}
