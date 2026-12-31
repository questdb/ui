import React, { useId, useState } from "react"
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
  inputRef: React.RefObject<HTMLInputElement | null>
  actionButtonRef: React.RefObject<HTMLButtonElement | null>
  onApply: (timeoutMs: number) => void
  onArrowUp: () => void
  onHome: () => void
}

export const CustomTimeoutInput = ({
  action,
  inputRef,
  actionButtonRef,
  onApply,
  onArrowUp,
  onHome,
}: Props) => {
  const errorId = useId()
  const [text, setText] = useState("")
  const [invalid, setInvalid] = useState(false)

  const apply = () => {
    const timeoutMs = parseQueryTimeoutMs(text)
    if (timeoutMs === undefined) {
      setInvalid(true)
      inputRef.current?.focus()
      return
    }
    onApply(timeoutMs)
  }

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") return
    event.stopPropagation()
    if (event.key === "ArrowUp") {
      event.preventDefault()
      onArrowUp()
      return
    }
    if (event.key === "Tab") {
      event.preventDefault()
      if (event.shiftKey) {
        onArrowUp()
      } else {
        actionButtonRef.current?.focus()
      }
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      apply()
    }
  }

  const handleButtonKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
  ) => {
    if (event.key === "Escape") return
    event.stopPropagation()
    if (event.key === "ArrowUp") {
      event.preventDefault()
      onArrowUp()
      return
    }
    if (event.key === "Home" || event.key === "PageUp") {
      event.preventDefault()
      onHome()
      return
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault()
      inputRef.current?.focus()
      return
    }
    if (event.key === "Tab") {
      event.preventDefault()
      if (event.shiftKey) {
        inputRef.current?.focus()
      } else {
        onHome()
      }
    }
  }

  return (
    <Root>
      <Row>
        <TimeoutInput
          ref={inputRef}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setInvalid(false)
          }}
          onKeyDown={handleInputKeyDown}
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
        <ActionButton
          ref={actionButtonRef}
          variant="secondary"
          size="sm"
          onClick={apply}
          onKeyDown={handleButtonKeyDown}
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
