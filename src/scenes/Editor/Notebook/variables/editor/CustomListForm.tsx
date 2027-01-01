import React from "react"
import { SqlInput } from "../../../../../components/SqlInput"
import type { ListVariable } from "../../../../../store/notebook"
import { customListOptions } from "../listOptions"
import type { DraftProblem } from "../variableDrafts"
import { Field, Fields } from "./Field"
import { OptionsPreview } from "./OptionsPreview"
import { SelectionOptions } from "./SelectionOptions"

type Props = {
  variable: ListVariable & { source: { type: "custom" } }
  problem: DraftProblem | null
  onChange: (variable: ListVariable) => void
}

export const CustomListForm = ({ variable, problem, onChange }: Props) => (
  <Fields>
    <Field label="Values" required>
      <SqlInput
        value={variable.source.entries}
        invalid={problem === "emptyValues" || problem === "invalidShape"}
        placeholder="'EURUSD', 'GBPUSD' as Pound, 'USDJPY'"
        minLines={3}
        ariaLabel="Values"
        dataHook="variable-custom-entries"
        onChange={(entries) =>
          onChange({ ...variable, source: { ...variable.source, entries } })
        }
      />
    </Field>
    <SelectionOptions
      variable={variable}
      invalidAllValue={
        problem === "emptyAllValue" || problem === "invalidAllShape"
      }
      onChange={onChange}
    />
    <Fields>
      <OptionsPreview options={customListOptions(variable)} />
    </Fields>
  </Fields>
)
