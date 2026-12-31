import { CircleDashedIcon } from "@phosphor-icons/react"
import React from "react"
import styled from "styled-components"
import { color } from "../../../utils"

// Drawn like a quiet step header (same geometry as WorkingIndicator and
// AssistantModesCompact).
const Root = styled.div`
  display: flex;
  align-self: flex-start;
  align-items: center;
  gap: 0.8rem;
  padding: 0.4rem;
`

const Icon = styled.span`
  width: 1.4rem;
  height: 1.4rem;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: ${color("contentMuted")};
`

const Label = styled.span`
  font-size: 1.4rem;
  font-weight: 500;
  color: ${color("contentSecondary")};
`

// Says that a reply was cut off. Its steps only say how each of them ended.
export const InterruptedRow = () => (
  <Root role="status" data-hook="assistant-interrupted">
    <Icon data-state="open" aria-hidden="true">
      <CircleDashedIcon size={16} />
    </Icon>
    <Label>Interrupted</Label>
  </Root>
)
