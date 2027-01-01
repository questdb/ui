import React from "react"
import { SelectMenuControl } from "../../../../../components"
import type { AllMode, ListVariable } from "../../../../../store/notebook"
import { CheckboxField, Field, FieldRow, Fields, MonoInput } from "./Field"

const ALL_MODE_OPTIONS = [
  {
    value: "list",
    label: "Option list",
    description:
      'Selecting "all" option inserts every value in the list: from a query up to 10,000, without NULL.',
  },
  {
    value: "custom",
    label: "Custom value",
    description: 'Selecting "all" option inserts one value of your choice.',
  },
]

type Props = {
  variable: ListVariable
  invalidAllValue: boolean
  onChange: (variable: ListVariable) => void
}

export const SelectionOptions = ({
  variable,
  invalidAllValue,
  onChange,
}: Props) => {
  const setAllMode = (mode: AllMode["mode"]) =>
    onChange({
      ...variable,
      all: { value: "", ...variable.all, mode },
    })

  return (
    <Fields>
      <CheckboxField
        label="Allow multiple selections"
        checked={variable.multi}
        onChange={(multi) => onChange({ ...variable, multi })}
        dataHook="variable-multi"
      />
      <CheckboxField
        label="Include All option"
        checked={variable.includeAll}
        onChange={(includeAll) => onChange({ ...variable, includeAll })}
        dataHook="variable-include-all"
      />
      {variable.includeAll && (
        <FieldRow>
          <Field label="All value">
            <SelectMenuControl
              labelFontSize="1.4rem"
              name="all-mode"
              dataHook="variable-all-mode"
              value={variable.all.mode}
              options={ALL_MODE_OPTIONS.map((option) => ({
                ...option,
                dataHook: `variable-all-mode-${option.value}`,
              }))}
              onValueChange={(mode) => setAllMode(mode as AllMode["mode"])}
            />
          </Field>
          {variable.all.mode === "custom" && (
            <Field label="Custom value">
              <MonoInput
                aria-label="Custom value"
                value={variable.all.value}
                data-hook="variable-all-value"
                placeholder="'.*'"
                variant={invalidAllValue ? "error" : undefined}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) =>
                  onChange({
                    ...variable,
                    all: { mode: "custom", value: e.target.value },
                  })
                }
              />
            </Field>
          )}
        </FieldRow>
      )}
    </Fields>
  )
}
