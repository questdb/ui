import React, { useState } from "react"
import styled from "styled-components"
import { Input } from "../../../../../components"
import type { TextVariable } from "../../../../../store/notebook"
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

type Props = {
  variable: TextVariable
  error?: string
  // Resolves with whether the value was applied.
  onChange: (value: string) => Promise<boolean>
}

export const TextPicker = ({ variable, error, onChange }: Props) => {
  const [draft, setDraft] = useState({
    base: variable.value,
    text: variable.value,
  })
  const [refused, setRefused] = useState<{
    text: string
    problem: string
  } | null>(null)
  const inputId = `variable-text-${variable.name}`
  const problemId = `${inputId}-problem`
  const text = draft.base === variable.value ? draft.text : variable.value
  const refusal = text === refused?.text ? refused.problem : undefined
  const problem = text === variable.value ? error : refusal

  const edit = (next: string) => setDraft({ base: variable.value, text: next })

  const commit = async () => {
    if (text === variable.value) return
    if (isInvalid(variable.name, text)) {
      setRefused({ text, problem: PROBLEM_MESSAGES.invalidShape })
      return
    }
    setRefused(null)
    if (!(await onChange(text))) setRefused({ text, problem: NOT_APPLIED })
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
        aria-describedby={problem ? problemId : undefined}
        onChange={(e) => edit(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            void commit()
          }
        }}
        data-hook={inputId}
      />
      {problem && (
        <Problem id={problemId} role="alert" data-hook={problemId}>
          {problem}
        </Problem>
      )}
    </>
  )
}
