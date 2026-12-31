import React, { useEffect, useRef, useState } from "react"
import styled from "styled-components"
import { Input } from "../../../../../components"
import type { TextVariable } from "../../../../../store/notebook"
import {
  claimEscape,
  isEscape,
  isEscapeClaimed,
} from "../../../../../utils/escapeKey"
import { validateVariableShape } from "../../declareUtils"
import { PROBLEM_MESSAGES } from "../variableDrafts"
import { PickerLabel } from "./PickerLabel"

const PickerInput = styled(Input)`
  width: 16rem;
  font-family: ${({ theme }) => theme.fontMonospace};
`

const Problem = styled.span`
  max-width: 36rem;
  font-size: ${({ theme }) => theme.fontSize.xs};
  color: ${({ theme }) => theme.color.statusDanger};
`

const NOT_APPLIED = "This value was not applied."

const isInvalid = (name: string, text: string): boolean =>
  text.trim() !== "" && validateVariableShape({ name, value: text }) !== null

type TextDraft = { text: string; problem?: string }

type Props = {
  variable: TextVariable
  error?: string
  // Resolves with whether the value was applied.
  onChange: (value: string) => Promise<boolean>
}

export const TextPicker = ({ variable, error, onChange }: Props) => {
  const [draft, setDraft] = useState<TextDraft | null>(null)
  const pending = useRef<TextDraft | null>(null)
  const hook = `variable-text-${variable.name}`
  const inputId = React.useId()
  const messageId = `${inputId}-message`
  const text = draft?.text ?? variable.value
  const problem = text === variable.value ? error : draft?.problem

  // A refused value can still be applied elsewhere, e.g. in the dialog.
  useEffect(() => {
    setDraft((current) =>
      current?.problem && current.text === variable.value ? null : current,
    )
  }, [variable.value])

  const commit = async () => {
    if (!draft || draft === pending.current) return
    if (!pending.current && text === variable.value) {
      setDraft(null)
      if (error) await onChange(text)
      return
    }
    if (isInvalid(variable.name, text)) {
      setDraft({ text, problem: PROBLEM_MESSAGES.invalidShape })
      return
    }
    // Only this edit is being submitted. New typing owns a different draft,
    // even if the user ends up entering the same text again.
    const submitted = { text }
    pending.current = submitted
    setDraft(submitted)
    const applied = await onChange(text)
    if (pending.current === submitted) pending.current = null
    const result = applied ? null : { text, problem: NOT_APPLIED }
    setDraft((current) => (current === submitted ? result : current))
  }

  return (
    <>
      <PickerLabel variable={variable} htmlFor={inputId} />
      <PickerInput
        id={inputId}
        value={text}
        placeholder="'text'"
        autoComplete="off"
        spellCheck={false}
        variant={problem ? "error" : undefined}
        aria-invalid={problem !== undefined}
        aria-describedby={problem ? messageId : undefined}
        onChange={(e) => setDraft({ text: e.target.value })}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            // On a value that failed, it asks the server again.
            if (!draft && error) void onChange(text)
            else void commit()
          } else if (draft && isEscape(e) && !isEscapeClaimed(e)) {
            claimEscape(e)
            // To the value in use, or to the edit that is being applied.
            setDraft(pending.current)
          }
        }}
        data-hook={hook}
      />
      {problem && (
        <Problem id={messageId} role="alert" data-hook={`${hook}-problem`}>
          {problem}
        </Problem>
      )}
    </>
  )
}
