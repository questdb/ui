import { queryLabel } from "../queryPreview"
import React, { useMemo, useRef, useState } from "react"
import styled, { useTheme } from "styled-components"
import { TrashIcon } from "@phosphor-icons/react"
import { Button, IconButton, Input, Text } from "../../../../components"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import {
  ExpandableSettingsList,
  ExpandableSettingsItem,
} from "../settingsDrawer/ExpandableSettingsItem"
import { SeriesColorSwatch } from "./SeriesColorSwatch"
import { formatPaletteHue } from "../../../../utils/formats/columnFormat"
import { resolveDraw, isGuideOnly } from "../DrawCanvas/drawCanvasUtils"
import type { StatementRows } from "../visuals/statementRows"
import {
  stateTimelineOption,
  liquidityHeatmapOption,
  footprintOption,
  volumeProfileOption,
} from "../visuals/visualOptions"
import { SourceSelect } from "./SourceSelect"
import {
  Field,
  FieldLabel,
  SettingsFields,
  SettingsSelect,
} from "./chartSettingsStyles"
import {
  guideAxes,
  guideCategoryChoices,
  guideCategoryLabel,
  resolveGuide,
  savedGuideCategoryChoice,
  type GuideAxis,
} from "./chartGuides"
import { buildEchartsOption, rotatedGuideAxes } from "./buildEchartsOption"
import { classifyColumn } from "./inferChartConfig"
import type { ChartReference } from "./chartTypes"
import type { DrawDraft } from "./drawSettings"
import { guideTime } from "./chartReferences"

const visualBuilders = {
  stateTimeline: stateTimelineOption,
  liquidityHeatmap: liquidityHeatmapOption,
  footprint: footprintOption,
  volumeProfile: volumeProfileOption,
}

const FieldPair = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
  align-items: start;
  gap: 1rem;

  > * {
    min-width: 0;
  }
`

const AppearanceFields = styled(FieldPair)`
  border-top: 1px solid ${({ theme }) => theme.color.borderDefault};
  padding-top: 1.2rem;
`

type Choice = { value: string; label: string }
const choices = (...names: string[]): Choice[] =>
  names.map((label) => ({ label, value: label }))
function SelectField({
  name,
  value,
  options,
  placeholder = "Choose…",
  onChange,
}: {
  name: string
  value: string
  options: Choice[]
  placeholder?: string
  onChange: (value: string) => void
}) {
  return (
    <Field as="div">
      <FieldLabel>{name}</FieldLabel>
      <SettingsSelect
        name={name}
        ariaLabel={name}
        value={value}
        options={options}
        placeholder={placeholder}
        onValueChange={onChange}
      />
    </Field>
  )
}

function GuideValue({
  field,
  guide,
  axis,
  columnChoices,
  update,
}: {
  field: "value" | "from" | "to"
  guide: ChartReference
  axis?: GuideAxis
  columnChoices: (current: unknown) => Choice[]
  update: (patch: Partial<ChartReference>) => void
}) {
  const kind = guide.kind ?? "number"
  const query = guide.source !== undefined
  const title = { value: "Value", from: "From", to: "To" }[field]
  const val = guide[field]
  const timestamp = kind === "time" && !query ? guideTime(val) : undefined
  const edge =
    field !== "value" && (val === null || (!guide.kind && val === undefined))
  const categories =
    kind === "category" && !query ? guideCategoryChoices(axis) : []
  const selected =
    kind === "category" && !query && val != null
      ? savedGuideCategoryChoice(axis, String(val))
      : undefined
  if (
    selected !== undefined &&
    !categories.some(({ value }) => value === selected)
  )
    categories.push({ value: selected, label: guideCategoryLabel(selected) })
  return (
    <>
      {field !== "value" && (
        <SelectField
          name={title + " bound"}
          value={edge ? "Axis edge" : "Value"}
          options={choices("Value", "Axis edge")}
          onChange={(v) =>
            update({
              kind,
              [field]: v === "Axis edge" ? null : undefined,
            })
          }
        />
      )}
      {!edge &&
        (query ? (
          <SelectField
            name={title}
            placeholder="Choose a column"
            value={String(val ?? "")}
            options={columnChoices(val)}
            onChange={(v) => update({ [field]: v })}
          />
        ) : kind === "category" ? (
          <SelectField
            name={title}
            value={selected === undefined ? "" : "c" + selected}
            options={categories.map(({ value, label }) => ({
              value: "c" + value,
              label,
            }))}
            onChange={(v) => update({ [field]: v.slice(1) })}
          />
        ) : (
          <Field>
            <FieldLabel>
              {title}
              {kind === "time" ? " (UTC)" : ""}
            </FieldLabel>
            <Input
              type={kind === "number" ? "number" : "datetime-local"}
              step="any"
              value={
                kind === "time"
                  ? timestamp === undefined
                    ? ""
                    : new Date(timestamp).toISOString().slice(0, -1)
                  : (val ?? "")
              }
              onChange={(e) =>
                update({
                  [field]:
                    kind === "number"
                      ? Number.isFinite(e.currentTarget.valueAsNumber)
                        ? e.currentTarget.valueAsNumber
                        : undefined
                      : e.currentTarget.value
                        ? e.currentTarget.value + "Z"
                        : undefined,
                })
              }
            />
          </Field>
        ))}
    </>
  )
}

export function GuideSettings({
  draft,
  queries,
  statements,
  onChange,
}: {
  draft: DrawDraft
  queries: string[]
  statements: (StatementRows | null)[]
  onChange: (refs: ChartReference[]) => void
}) {
  const theme = useTheme()
  const {
    queries: series,
    xColumn,
    singleQuery,
    horizontal,
    leftAxis,
    rightAxis,
  } = draft.chart
  // Changes to a guide label or bound do not affect the underlying chart.
  const seriesMask = queries
    .map((_, i) => (isGuideOnly(draft.chart, i, queries.length) ? "0" : "1"))
    .join("")
  const axes = useMemo(() => {
    if (draft.visual && draft.kind === "component") {
      const builder =
        visualBuilders[draft.visual.type as keyof typeof visualBuilders]
      const option = builder?.({
        visual: draft.visual,
        statements,
        colors: theme.color,
        formats: draft.formats ?? {},
      }).option
      return option
        ? guideAxes(option).map((axis) =>
            draft.visual?.type === "footprint"
              ? { ...axis, minimum: undefined, maximum: undefined }
              : axis,
          )
        : []
    }
    const results = statements.flatMap((s, i) =>
      s && s.rows.length && seriesMask[i] === "1"
        ? [
            {
              type: "dql" as const,
              query: queries[i],
              statementIndex: i,
              columns: s.columns,
              dataset: s.rows as QueryExecResult["dataset"],
              count: s.rows.length,
            },
          ]
        : [],
    )
    const { chart, renderQueries } = resolveDraw(queries, results, {
      queries: series,
      xColumn,
      singleQuery,
      horizontal,
      leftAxis,
      rightAxis,
    })
    const option = buildEchartsOption(
      { ...chart, references: undefined, events: undefined },
      renderQueries,
      { notebook: true },
    )
    return guideAxes(option, rotatedGuideAxes(chart, option))
  }, [
    series,
    xColumn,
    singleQuery,
    horizontal,
    leftAxis,
    rightAxis,
    seriesMask,
    draft.kind,
    draft.visual,
    draft.formats,
    statements,
    queries,
    theme.color,
  ])
  const horizontalAxes = axes.some(
    ({ id, dim }) => id !== "x" && dim === "xAxis",
  )
  const refs = draft.chart.references ?? []
  const [expanded, setExpanded] = useState<number | null>(
    refs.length === 1 ? 0 : null,
  )
  const identities = useRef(new WeakMap<ChartReference, number>())
  const nextId = useRef(0)
  const addButton = useRef<HTMLDivElement>(null)
  const add = () => {
    const axis = axes[0]
    if (!axis) return
    const ref: ChartReference = { axis: axis.id, kind: axis.kind, type: "line" }
    const key = nextId.current++
    identities.current.set(ref, key)
    setExpanded(key)
    onChange([...refs, ref])
  }
  return (
    <SettingsFields>
      {!axes.length && (
        <Text color="contentSecondary" size="sm">
          Run the chart query to see its axes.
        </Text>
      )}
      {refs.length > 0 && (
        <ExpandableSettingsList aria-label="Chart guides">
          {refs.map((ref, i) => {
            const key = identities.current.get(ref) ?? nextId.current++
            identities.current.set(ref, key)
            const update = (patch: Partial<ChartReference>) => {
              const next = { ...ref, ...patch }
              identities.current.set(next, key)
              onChange(refs.map((r, index) => (index === i ? next : r)))
            }
            const axisId = ref.axis ?? "left",
              kind = ref.kind ?? "number"
            const axis = axes.find((a) => a.id === axisId)
            const query = ref.source !== undefined
            const cols = query ? (statements[ref.source!]?.columns ?? []) : []
            const columnChoices = (current: unknown, labels = false) => {
              const names = cols
                .filter(
                  (c) =>
                    labels ||
                    kind === "category" ||
                    classifyColumn(c) ===
                      (kind === "number" ? "numeric" : "temporal"),
                )
                .map((c) => c.name)
              if (
                typeof current === "string" &&
                current &&
                !names.includes(current)
              )
                names.push(current)
              return choices(...names)
            }
            const labelMode =
              ref.labelColumn !== undefined
                ? "From column"
                : ref.label !== undefined
                  ? "Fixed text"
                  : "None"
            const { message } = resolveGuide(ref, axis, statements)
            const displayValue = (value: string | number) =>
              kind === "category" && !query && typeof value === "string"
                ? guideCategoryLabel(value)
                : value
            const boundDescription = (value: ChartReference["from"]) =>
              value === null || (!ref.kind && value === undefined)
                ? "Axis edge"
                : value === undefined
                  ? "…"
                  : displayValue(value)
            const bounds =
              ref.type === "line"
                ? (["value"] as const)
                : (["from", "to"] as const)
            const axisOptions = axes.map((a) => ({
              value: a.id + "-" + a.kind,
              label:
                a.name +
                " (" +
                (a.kind === "time" ? "time, UTC" : a.kind) +
                ")",
            }))
            const axisKey = axisId + "-" + kind
            if (!axisOptions.some((a) => a.value === axisKey))
              axisOptions.push({
                value: axisKey,
                label:
                  (axis?.name ??
                    (horizontalAxes
                      ? axisId === "right"
                        ? "Top"
                        : axisId === "left"
                          ? "Bottom"
                          : "Y"
                      : axisId === "right"
                        ? "Right Y"
                        : axisId === "x"
                          ? "X"
                          : "Y")) +
                  " (" +
                  kind +
                  ", paused)",
              })
            const description =
              ref.type === "line"
                ? "Line" +
                  (ref.value != null ? " at " + displayValue(ref.value) : "")
                : "Band · " +
                  boundDescription(ref.from) +
                  " to " +
                  boundDescription(ref.to)
            return (
              <ExpandableSettingsItem
                key={key}
                title={ref.label || description}
                details={[
                  axis?.name,
                  query ? queryLabel(ref.source!) : undefined,
                  message,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                expanded={expanded === key}
                onToggle={() => setExpanded(expanded === key ? null : key)}
                actions={
                  <IconButton
                    size="sm"
                    label={"Remove guide " + (i + 1)}
                    onClick={() => {
                      addButton.current?.querySelector("button")?.focus()
                      onChange(refs.filter((_, j) => j !== i))
                    }}
                  >
                    <TrashIcon size={14} />
                  </IconButton>
                }
              >
                <SettingsFields>
                  <FieldPair>
                    <SelectField
                      name="Axis"
                      value={axisKey}
                      options={axisOptions}
                      onChange={(v) => {
                        const a = axes.find((a) => a.id + "-" + a.kind === v)
                        if (a)
                          update({
                            axis: a.id,
                            kind: a.kind,
                            ...(a.kind !== kind
                              ? {
                                  value: undefined,
                                  from: undefined,
                                  to: undefined,
                                }
                              : {}),
                          })
                      }}
                    />
                    <SelectField
                      name="Shape"
                      value={ref.type === "line" ? "Line" : "Band"}
                      options={choices("Line", "Band")}
                      onChange={(v) =>
                        update({
                          type: v === "Line" ? "line" : "band",
                          kind,
                          value: undefined,
                          from: undefined,
                          to: undefined,
                        })
                      }
                    />
                  </FieldPair>
                  <FieldPair>
                    <SelectField
                      name="Source"
                      value={query ? "Query result" : "Manual entry"}
                      options={choices("Manual entry", "Query result")}
                      onChange={(v) =>
                        update({
                          source: v === "Query result" ? 0 : undefined,
                          labelColumn: undefined,
                          kind,
                          value: undefined,
                          from: undefined,
                          to: undefined,
                        })
                      }
                    />
                    {query && (
                      <SourceSelect
                        label="Query"
                        queries={queries}
                        value={ref.source!}
                        onChange={(source) =>
                          update({
                            source,
                            value: undefined,
                            from: undefined,
                            to: undefined,
                            labelColumn: undefined,
                          })
                        }
                      />
                    )}
                  </FieldPair>
                  <FieldPair>
                    {bounds.map((field) => (
                      <SettingsFields key={field}>
                        <GuideValue
                          field={field}
                          guide={ref}
                          axis={axis}
                          columnChoices={columnChoices}
                          update={update}
                        />
                      </SettingsFields>
                    ))}
                  </FieldPair>
                  <AppearanceFields>
                    <SettingsFields>
                      {query && (
                        <SelectField
                          name="Label"
                          value={labelMode}
                          options={choices("None", "Fixed text", "From column")}
                          onChange={(v) =>
                            update({
                              label: v === "Fixed text" ? "" : undefined,
                              labelColumn: v === "From column" ? "" : undefined,
                            })
                          }
                        />
                      )}
                      {query && labelMode === "From column" ? (
                        <SelectField
                          name="Label column"
                          value={ref.labelColumn ?? ""}
                          options={columnChoices(ref.labelColumn, true)}
                          onChange={(labelColumn) => update({ labelColumn })}
                        />
                      ) : (
                        (!query || labelMode === "Fixed text") && (
                          <Field>
                            <FieldLabel>
                              {query ? "Label text" : "Label"}
                            </FieldLabel>
                            <Input
                              placeholder="Optional"
                              value={ref.label ?? ""}
                              onChange={(e) =>
                                update({ label: e.target.value })
                              }
                            />
                          </Field>
                        )
                      )}
                    </SettingsFields>
                    <Field as="div">
                      <FieldLabel>Colour</FieldLabel>
                      <SeriesColorSwatch
                        label="Guide colour"
                        defaultColor="blue"
                        value={formatPaletteHue(ref.color)}
                        onChange={(color) => update({ color })}
                      />
                    </Field>
                  </AppearanceFields>
                </SettingsFields>
              </ExpandableSettingsItem>
            )
          })}
        </ExpandableSettingsList>
      )}
      <div ref={addButton}>
        <Button
          type="button"
          variant="secondary"
          disabled={!axes.length}
          onClick={add}
        >
          Add guide
        </Button>
      </div>
    </SettingsFields>
  )
}
