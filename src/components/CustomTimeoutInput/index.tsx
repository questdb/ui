import React, { useId, useState } from "react"
import * as RadixDropdownMenu from "@radix-ui/react-dropdown-menu"
import styled from "styled-components"
import { Input } from "../Input"
import { Button } from "../Button"
import { menuInputStyles } from "../menuStyles"
import {
  MAX_QUERY_TIMEOUT_MS,
  MIN_QUERY_TIMEOUT_MS,
  parseQueryTimeoutMs,
} from "../../utils/queryTimeout"

const Root = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0 0.4rem;
  width: 15rem;
`

const Row = styled.div`
  display: flex;
  gap: 0.6rem;
  align-items: stretch;
`

const TimeoutInput = styled(Input)`
  ${menuInputStyles}
  flex: 1;
  padding-inline: 0.8rem;
`

const ActionButton = styled(Button)`
  height: auto;
`

const Hint = styled.span`
  font-size: 1.1rem;
  color: ${({ theme }) => theme.color.statusDangerStrong};
`

type Props = {
  action: "Run" | "Set"
  onApply: (timeoutMs: number) => void
}

export const CustomTimeoutInput = ({ action, onApply }: Props) => {
  const errorId = useId()
  const [text, setText] = useState("")
  const [invalid, setInvalid] = useState(false)

  const apply = () => {
    const timeoutMs = parseQueryTimeoutMs(text)
    if (timeoutMs === undefined) {
      setInvalid(true)
      return
    }
    onApply(timeoutMs)
  }

  // Keep typing and cursor keys in the input. Up returns to the presets.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" || event.key === "ArrowUp") return
    event.stopPropagation()
    if (event.key === "Enter") {
      event.preventDefault()
      apply()
    }
  }

  return (
    <Root>
      <Row>
        {/* Join the menu's arrow navigation without selecting on input clicks. */}
        <RadixDropdownMenu.Item
          asChild
          textValue="Custom timeout"
          onSelect={(event) => event.preventDefault()}
          onPointerMove={(event) => event.preventDefault()}
          onPointerLeave={(event) => event.preventDefault()}
        >
          <TimeoutInput
            role="textbox"
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setInvalid(false)
            }}
            onKeyDown={handleKeyDown}
            placeholder="Custom (ms)"
            aria-label="Custom timeout in milliseconds"
            aria-invalid={invalid}
            aria-describedby={invalid ? errorId : undefined}
            variant={invalid ? "error" : undefined}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            data-hook={
              action === "Run"
                ? "run-with-timeout-custom-input"
                : "editor-settings-default-query-timeout-custom-input"
            }
          />
        </RadixDropdownMenu.Item>
        <ActionButton
          variant="secondary"
          size="sm"
          onClick={apply}
          dataHook={
            action === "Run" ? "run-with-timeout-custom-run" : undefined
          }
        >
          {action}
        </ActionButton>
      </Row>
      {invalid && (
        <Hint id={errorId} role="alert">
          {`Enter whole milliseconds from ${MIN_QUERY_TIMEOUT_MS} to ${MAX_QUERY_TIMEOUT_MS}`}
        </Hint>
      )}
    </Root>
  )
}
