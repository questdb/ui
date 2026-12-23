import React from "react"
import styled from "styled-components"
import { CopyableCommand } from "../../Footer/MCPBridgeStatus/CopyableCommand"
import { chatErrorPartsOf } from "./chatErrorParts"

const Body = styled.div`
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
`

// An error in the chat; a console-authored command alongside it is shown like
// every other command, to copy as one line.
export const ChatErrorText = ({
  error,
  command: errorCommand,
}: {
  error: string
  command?: string
}) => {
  const { text, command } = chatErrorPartsOf(error, errorCommand)
  if (!command) return <>{text}</>
  return (
    <Body>
      <span>{text}</span>
      <CopyableCommand command={command} />
    </Body>
  )
}
