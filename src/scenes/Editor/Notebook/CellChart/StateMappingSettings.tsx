import React, { useState } from "react"
import styled from "styled-components"
import { TrashIcon } from "@phosphor-icons/react"
import { Button, IconButton, Input } from "../../../../components"
import {
  tokenOfHue,
  hueOfToken,
} from "../../../../components/ResultGrid/highlight/types"
import { ColorSwatch } from "../CellHighlight/ColorSwatch"
import {
  Field,
  FieldLabel,
  SETTINGS_CONTROL_HEIGHT,
  SectionTitle,
  SettingsSection,
  SettingsSelect,
} from "./chartSettingsStyles"
import { isUptimeClass, type StateMapping } from "./chartTypes"

const MappingRow = styled.div`
  display: grid;
  grid-template-columns:
    repeat(2, minmax(0, 11rem)) max-content minmax(9.5rem, 1fr)
    auto;
  gap: 0.8rem;
  align-items: start;
  > button {
    grid-column: -2;
    align-self: end;
  }
  input {
    min-width: 0;
    width: 100%;
  }
`

const SwatchControl = styled.div`
  display: flex;
  align-items: center;
  height: ${SETTINGS_CONTROL_HEIGHT};
`

export function StateMappingSettings({
  uptime,
  mappings,
  onChange,
}: {
  uptime: boolean
  mappings: StateMapping[]
  onChange: (next: StateMapping[]) => void
}) {
  const [keys, setKeys] = useState(() =>
    mappings.map(() => crypto.randomUUID()),
  )
  const update = (index: number, patch: Partial<StateMapping>) =>
    onChange(
      mappings.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    )
  return (
    <SettingsSection>
      <SectionTitle>State mapping</SectionTitle>
      {mappings.map((entry, index) => (
        <MappingRow key={keys[index]}>
          <Field>
            <FieldLabel>Label</FieldLabel>
            <Input
              placeholder={entry.value || "State value"}
              value={entry.label ?? ""}
              onChange={(e) =>
                update(index, { label: e.target.value || undefined })
              }
            />
          </Field>
          <Field>
            <FieldLabel>State value</FieldLabel>
            <Input
              value={entry.value}
              onChange={(e) => update(index, { value: e.target.value })}
            />
          </Field>
          <Field as="div">
            <FieldLabel>Color</FieldLabel>
            <SwatchControl>
              <ColorSwatch
                label="State color"
                value={entry.color && tokenOfHue(entry.color)}
                onChange={(token) =>
                  update(index, { color: hueOfToken(token) })
                }
                onDefault={() => update(index, { color: undefined })}
              />
            </SwatchControl>
          </Field>
          {uptime && (
            <Field as="div">
              <FieldLabel>Counts as</FieldLabel>
              <SettingsSelect
                name={`counts-as-${index}`}
                ariaLabel="Counts as"
                value={entry.countsAs ?? "exclude"}
                options={[
                  { label: "Up", value: "up" },
                  { label: "Down", value: "down" },
                  { label: "Exclude", value: "exclude" },
                ]}
                onValueChange={(value) => {
                  if (isUptimeClass(value)) update(index, { countsAs: value })
                }}
              />
            </Field>
          )}
          <IconButton
            size="sm"
            label={`Remove mapping ${index + 1}`}
            onClick={() => {
              setKeys(keys.filter((_, i) => i !== index))
              onChange(mappings.filter((_, i) => i !== index))
            }}
          >
            <TrashIcon size={14} />
          </IconButton>
        </MappingRow>
      ))}
      <div>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setKeys([...keys, crypto.randomUUID()])
            onChange([...mappings, { value: "" }])
          }}
        >
          + Add mapping
        </Button>
      </div>
    </SettingsSection>
  )
}
