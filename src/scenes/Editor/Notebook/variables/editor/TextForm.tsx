import React from "react"
import type { TextVariable } from "../../../../../store/notebook"
import { Field, MonoInput } from "./Field"

type Props = {
  variable: TextVariable
  invalid: boolean
  onChange: (variable: TextVariable) => void
}

export const TextForm = ({ variable, invalid, onChange }: Props) => (
  <Field
    label="Default value"
    hint="Inserted into the query as written. Put text in quotes."
  >
    <MonoInput
      aria-label="Default value"
      value={variable.value}
      placeholder="'text'"
      variant={invalid ? "error" : undefined}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) =>
        onChange({ ...variable, value: e.target.value, valueAuthored: true })
      }
      data-hook="variable-text-value"
    />
  </Field>
)
