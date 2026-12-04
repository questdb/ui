import React, { useEffect, useId, useRef, useState } from "react"
import styled from "styled-components"
import { TrashIcon } from "@phosphor-icons/react"
import { Button, Input, Text } from "../../../../components"
import { ButtonBase } from "../../../../components/Button"
import type { HighlightHue } from "../../../../components/ResultGrid/highlight/types"
import { categoryLabel } from "./categoryColors"
import {
  Field,
  FieldLabel,
  SectionTitle,
  SettingsSection,
  SettingsSelect,
} from "./chartSettingsStyles"
import { SeriesColorSwatch } from "./SeriesColorSwatch"

type Entry = { value: string | null; metric?: string; color: HighlightHue }

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 0.9rem;
  min-width: 0;
`

const Name = styled(Text)`
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const CategoryList = styled.div`
  display: grid;
  gap: 0.4rem;
`

const AddButton = styled(ButtonBase)`
  min-height: 2.8rem;
  padding: 0 0.8rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.4rem;
  background: ${({ theme }) => theme.color.controlSurface};
  color: ${({ theme }) => theme.color.contentPrimary};
  font-size: ${({ theme }) => theme.fontSize.sm};

  &:hover {
    background: ${({ theme }) => theme.color.interactionHover};
  }
`

const DeleteButton = styled(Button)`
  color: ${({ theme }) => theme.color.contentSecondary};
`

const NewColor = styled.div`
  display: grid;
  gap: 1rem;
`

const CategoryField = styled(Field)`
  flex: 1;
  min-width: 0;
`

const ColorField = styled(Field)`
  align-self: end;
  padding-bottom: 0.5rem;
`

export function CategoryColorSettings({
  entries,
  metrics,
  separateNull = false,
  defaultColor,
  onChange,
}: {
  entries: readonly Entry[]
  metrics?: readonly string[]
  separateNull?: boolean
  defaultColor: (value: string | null, metric?: string) => string
  onChange: (
    value: string | null,
    metric: string | undefined,
    color: HighlightHue | undefined,
  ) => void
}) {
  const [adding, setAdding] = useState(false)
  const [text, setText] = useState("")
  const [chosenMetric, setMetric] = useState<string>()
  const add = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const fields = useId()
  const metric =
    chosenMetric !== undefined && metrics?.includes(chosenMetric)
      ? chosenMetric
      : metrics?.[0]
  const target = text
  const current = entries.find(
    (entry) => entry.value === target && entry.metric === metric,
  )
  useEffect(() => {
    if (adding) input.current?.focus({ preventScroll: true })
  }, [adding])
  const close = () => {
    setAdding(false)
    setText("")
    setMetric(undefined)
    add.current?.focus()
  }
  return (
    <SettingsSection>
      <SectionTitle>Category colors</SectionTitle>
      {entries.length > 0 && (
        <CategoryList>
          {entries.map(({ value, metric, color }) => {
            const name = [categoryLabel(value, separateNull), metric]
              .filter(Boolean)
              .join(" · ")
            const remove = () => {
              add.current?.focus()
              onChange(value, metric, undefined)
            }
            return (
              <Row key={JSON.stringify([value, metric])}>
                <Name title={name} size="sm" color="contentPrimary">
                  {name}
                </Name>
                <SeriesColorSwatch
                  label={`Color for ${name}`}
                  defaultColor={defaultColor(value, metric)}
                  value={color}
                  onChange={(hue) =>
                    hue ? onChange(value, metric, hue) : remove()
                  }
                />
                <DeleteButton
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove color for ${name}`}
                  onClick={remove}
                >
                  <TrashIcon size={14} aria-hidden />
                </DeleteButton>
              </Row>
            )
          })}
        </CategoryList>
      )}
      <div>
        <AddButton
          ref={add}
          type="button"
          aria-expanded={adding}
          aria-controls={adding ? fields : undefined}
          onClick={() => (adding ? close() : setAdding(true))}
        >
          Add color
        </AddButton>
      </div>
      {adding && (
        <NewColor id={fields}>
          {metrics && metrics.length > 1 && (
            <Field as="div">
              <FieldLabel>Metric</FieldLabel>
              <SettingsSelect
                ariaLabel="Metric"
                name="category-color-metric"
                value={metric ?? ""}
                onValueChange={setMetric}
                options={metrics.map((value) => ({ label: value, value }))}
              />
            </Field>
          )}
          <Row>
            <CategoryField>
              <FieldLabel>Category value</FieldLabel>
              <Input
                ref={input}
                value={text}
                placeholder="Leave empty for blank values"
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault()
                }}
              />
            </CategoryField>
            <ColorField as="div">
              <FieldLabel as="span">Color</FieldLabel>
              <SeriesColorSwatch
                label="New category color"
                defaultColor={defaultColor(target, metric)}
                value={current?.color}
                onChange={(hue) => {
                  if (hue !== undefined || current)
                    onChange(target, metric, hue)
                  close()
                }}
              />
            </ColorField>
          </Row>
        </NewColor>
      )}
    </SettingsSection>
  )
}
