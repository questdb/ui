import React from "react"
import styled from "styled-components"
import { CopyButton } from "../../../components"
import {
  CommandText,
  commandScrollStyles,
  singleLineCommandOf,
} from "../../../components/CommandText"

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 0.8rem;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  margin-top: 0.6rem;
`

const Command = styled.code`
  ${commandScrollStyles}
  font-family: ${({ theme }) => theme.fontMonospace};
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentPrimary};
  background: ${({ theme }) => theme.color.surfaceInset};
  border: 1px solid ${({ theme }) => theme.color.interactionNeutral};
  border-radius: 0.4rem;
  padding: 0.6rem 0.8rem;
  line-height: 1.5;
`

const CopyAction = styled(CopyButton)`
  flex-shrink: 0;
`

export const CopyableCommand = ({
  command,
  onCopy,
}: {
  command: string
  onCopy?: () => void
}) => {
  const singleLine = singleLineCommandOf(command)
  return (
    <Row>
      <Command>
        <CommandText command={singleLine} />
      </Command>
      <CopyAction text={singleLine} iconOnly size="sm" onCopy={onCopy} />
    </Row>
  )
}
