import React, { useEffect, useId, useRef, useState } from "react"
import styled from "styled-components"
import { Checkbox, Text, TextArea } from "../../../../components"
import type { HighlightHue } from "../../../../components/ResultGrid/highlight/types"
import { ButtonBase } from "../../../../components/Button"
import { categoryLabel } from "./categoryColors"
import {
  CheckboxRow,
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
  gap: 0.8rem;
  min-width: 0;
`

const Name = styled(Text)`
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const AddButton = styled(ButtonBase)`
  width: fit-content;
  padding: 0.5rem 0.8rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.4rem;
  background: ${({ theme }) => theme.color.controlSurface};
`

const NewColor = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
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
  const [sqlNull, setSqlNull] = useState(false)
  const [chosenMetric, setMetric] = useState<string>()
  const add = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const fields = useId()
  const metric =
    chosenMetric !== undefined && metrics?.includes(chosenMetric)
      ? chosenMetric
      : metrics?.[0]
  const target = sqlNull ? null : text
  const current = entries.find(
    (entry) => entry.value === target && entry.metric === metric,
  )
  useEffect(() => {
    if (adding) input.current?.focus()
  }, [adding])
  const close = () => {
    setAdding(false)
    setText("")
    setSqlNull(false)
    setMetric(undefined)
    add.current?.focus()
  }
  return (
    <SettingsSection>
      <SectionTitle>Category colors</SectionTitle>
      {entries.map(({ value, metric, color }) => {
        const name = [categoryLabel(value, separateNull), metric]
          .filter(Boolean)
          .join(" · ")
        return (
          <Row key={JSON.stringify([value, metric])}>
            <SeriesColorSwatch
              label={`Color for ${name}`}
              defaultColor={defaultColor(value, metric)}
              value={color}
              onChange={(hue) => {
                if (hue === undefined) add.current?.focus()
                onChange(value, metric, hue)
              }}
            />
            <Name title={name} size="sm">
              {name}
            </Name>
            <Text color="contentSecondary" size="xs">
              {color[0].toUpperCase() + color.slice(1)}
            </Text>
          </Row>
        )
      })}
      <AddButton
        ref={add}
        type="button"
        aria-expanded={adding}
        aria-controls={adding ? fields : undefined}
        onClick={() => (adding ? close() : setAdding(true))}
      >
        Add color
      </AddButton>
      {adding && (
        <NewColor id={fields}>
          <Field>
            <FieldLabel>Category value</FieldLabel>
            <TextArea
              ref={input}
              rows={1}
              value={text}
              disabled={sqlNull}
              placeholder={
                separateNull
                  ? "Leave empty for empty text"
                  : "Leave empty for NULL or empty text"
              }
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          {separateNull && (
            <CheckboxRow>
              <Checkbox
                checked={sqlNull}
                onChange={(event) => setSqlNull(event.target.checked)}
              />
              SQL NULL
            </CheckboxRow>
          )}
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
            <SeriesColorSwatch
              label="New category color"
              defaultColor={defaultColor(target, metric)}
              value={current?.color}
              onChange={(hue) => {
                if (hue !== undefined || current) onChange(target, metric, hue)
                close()
              }}
            />
            <FieldLabel>Color</FieldLabel>
          </Row>
        </NewColor>
      )}
    </SettingsSection>
  )
}
