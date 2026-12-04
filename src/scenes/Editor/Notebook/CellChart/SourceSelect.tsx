import React from "react"
import { queryLabel, queryPreview } from "../queryPreview"
import { Field, FieldLabel, SettingsSelect } from "./chartSettingsStyles"

/** Sources are SQL positions, including statements with an empty or failed result. */
export const SourceSelect = ({
  label,
  queries,
  value,
  onChange,
  combined,
  includes = () => true,
}: {
  label: string
  queries: string[]
  value: number
  onChange: (index: number) => void
  combined?: { selected: boolean; select: () => void }
  includes?: (index: number) => boolean
}) => {
  if (queries.length < 2 && value === 0) return null
  const options = queries.flatMap((sql, index) => {
    if (!includes(index)) return []
    const preview = queryPreview(sql)
    const label = queryLabel(index)
    return [
      {
        value: String(index),
        label: preview ? `${label} (${preview})` : label,
      },
    ]
  })
  if (value >= queries.length)
    options.push({
      value: String(value),
      label: `${queryLabel(value)} (missing query)`,
    })
  if (combined) options.unshift({ value: "all", label: "Combine queries" })
  return (
    <Field as="div">
      <FieldLabel>{label}</FieldLabel>
      <SettingsSelect
        name={label}
        ariaLabel={label}
        value={combined?.selected ? "all" : String(value)}
        options={options}
        onValueChange={(v) =>
          v === "all" ? combined?.select() : onChange(Number(v))
        }
      />
    </Field>
  )
}
