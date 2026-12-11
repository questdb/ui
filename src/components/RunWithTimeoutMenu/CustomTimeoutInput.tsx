import React, { useState } from "react"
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
  padding: 0 0.4rem 0.4rem;
`

const Row = styled.div`
  display: flex;
  gap: 0.6rem;
  align-items: center;
`

const TimeoutInput = styled(Input)`
  ${menuInputStyles}
  width: 14rem;
`

const Hint = styled.span`
  font-size: 1.1rem;
  color: ${({ theme }) => theme.color.statusDangerStrong};
`

type Props = {
  onRun: (timeoutMs: number) => void
}

export const CustomTimeoutInput = ({ onRun }: Props) => {
  const [text, setText] = useState("")
  const [invalid, setInvalid] = useState(false)

  const run = () => {
    const timeoutMs = parseQueryTimeoutMs(text)
    if (timeoutMs === undefined) {
      setInvalid(true)
      return
    }
    onRun(timeoutMs)
  }

  // The menu reads keys for typeahead and arrow navigation; the input keeps
  // them, and Escape still closes the menu.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") return
    event.stopPropagation()
    if (event.key === "Enter") {
      event.preventDefault()
      run()
    }
  }

  return (
    <Root>
      <Row>
        <TimeoutInput
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setInvalid(false)
          }}
          onKeyDown={handleKeyDown}
          placeholder="Custom (ms)"
          aria-label="Custom timeout in milliseconds"
          aria-invalid={invalid}
          variant={invalid ? "error" : undefined}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          data-hook="run-with-timeout-custom-input"
        />
        <Button
          variant="secondary"
          onClick={run}
          dataHook="run-with-timeout-custom-run"
        >
          Run
        </Button>
      </Row>
      {invalid && (
        <Hint role="alert">
          {`Enter whole milliseconds from ${MIN_QUERY_TIMEOUT_MS} to ${MAX_QUERY_TIMEOUT_MS}`}
        </Hint>
      )}
    </Root>
  )
}
