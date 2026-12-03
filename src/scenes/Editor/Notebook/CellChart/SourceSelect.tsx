import React from "react"
import { queryLabel, queryPreview } from "../queryPreview"
import { Field, FieldLabel, SettingsSelect } from "./chartSettingsStyles"

/** Sources are SQL positions, including statements with an empty or failed result. */
export const SourceSelect = ({
  label,
  queries,
  value,
  onChange,
}: {
  label: string
  queries: string[]
  value: number
  onChange: (index: number) => void
}) => {
  if (queries.length < 2 && value === 0) return null
  const options = queries.map((sql, index) => {
    const preview = queryPreview(sql)
    const label = queryLabel(index)
    return {
      value: String(index),
      label: preview ? `${label} (${preview})` : label,
    }
  })
  if (value >= queries.length)
    options.push({
      value: String(value),
      label: `${queryLabel(value)} (missing query)`,
    })
  return (
    <Field as="div">
      <FieldLabel>{label}</FieldLabel>
      <SettingsSelect
        name={label}
        ariaLabel={label}
        value={String(value)}
        options={options}
        onValueChange={(v) => onChange(Number(v))}
      />
    </Field>
  )
}
