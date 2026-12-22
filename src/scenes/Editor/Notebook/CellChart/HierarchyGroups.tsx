import React, { useEffect, useRef, useState } from "react"
import styled from "styled-components"
import { TrashIcon } from "@phosphor-icons/react"
import { Button, IconButton } from "../../../../components"
import { Field, FieldLabel, SettingsSelect } from "./chartSettingsStyles"

const LevelRow = styled.div<{ $subgroup: boolean }>`
  display: flex;
  align-items: flex-end;
  gap: 0.8rem;
  margin-inline-start: ${({ $subgroup }) => ($subgroup ? "1.2rem" : 0)};

  > div:first-child {
    min-width: 0;
    flex: 1;
  }
`

export function HierarchyGroups({
  levels,
  options,
  onChange,
}: {
  levels: string[]
  options: { label: string; value: string }[]
  onChange: (path: string[]) => void
}) {
  const [adding, setAdding] = useState(false)
  const emptyRow = useRef<HTMLDivElement>(null)
  const addAction = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (adding) emptyRow.current?.querySelector("button")?.focus()
  }, [adding])

  const rows = levels.length === 0 || adding ? [...levels, ""] : levels
  const canAdd =
    levels.length > 0 &&
    !adding &&
    options.some((option) => !levels.includes(option.value))
  return (
    <>
      {rows.map((name, index) => {
        const subgroup = index > 0
        const label = subgroup ? "Subgroup" : "Group"
        const choices = options.filter(
          (option) => option.value === name || !levels.includes(option.value),
        )
        if (name && !choices.some((option) => option.value === name))
          choices.push({ value: name, label: `${name} (missing)` })
        return (
          <LevelRow
            // eslint-disable-next-line react/no-array-index-key -- each control edits a hierarchy depth and keeps focus when its column changes
            key={index}
            $subgroup={subgroup}
            ref={adding && !name ? emptyRow : undefined}
          >
            <Field as="div">
              <FieldLabel>{label}</FieldLabel>
              <SettingsSelect
                name={`hierarchy-level-${index}`}
                ariaLabel={label}
                placeholder="Choose column"
                value={name}
                options={choices}
                onValueChange={(column) => {
                  const path = [...levels]
                  path[index] = column
                  onChange(path)
                  if (!name) setAdding(false)
                }}
              />
            </Field>
            {(name || subgroup) && (
              <IconButton
                type="button"
                label={subgroup ? `Remove subgroup ${index}` : "Remove group"}
                tooltip={subgroup ? "Remove subgroup" : "Remove group"}
                onClick={() => {
                  if (name) onChange(levels.filter((_, i) => i !== index))
                  if (!name || levels.length === 1) setAdding(false)
                  requestAnimationFrame(() =>
                    addAction.current?.querySelector("button")?.focus(),
                  )
                }}
              >
                <TrashIcon size={16} />
              </IconButton>
            )}
          </LevelRow>
        )
      })}
      <div ref={addAction}>
        <Button
          type="button"
          variant="secondary"
          disabled={!canAdd}
          onClick={() => setAdding(true)}
        >
          + Add subgroup
        </Button>
      </div>
    </>
  )
}
