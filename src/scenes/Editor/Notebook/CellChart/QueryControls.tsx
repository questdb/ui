import React from "react"
import styled from "styled-components"
import {
  Button,
  Checkbox,
  CopyButton,
  SearchableSelect,
  SelectMenuControl,
  Text,
} from "../../../../components"
import { HighlightedSql } from "../../../../components/HighlightedSql"
import type { ChartType, QueryChart, SeriesAxis } from "./chartTypes"
import type { ChartSettingsTelemetry } from "./chartSettingsTelemetry"
import {
  availableChartTypes,
  classifyColumn,
  findOhlc,
  groupColumns,
} from "./inferChartConfig"
import type { QueryTab } from "../DrawCanvas/drawCanvasUtils"
import {
  CheckboxRow,
  Field,
  FieldGroup,
  FieldLabel,
  IncompatibleIcon,
} from "./chartSettingsStyles"

const TYPE_LABELS: Record<ChartType, string> = {
  line: "Line",
  area: "Area",
  stepLine: "Step line",
  stepArea: "Step area",
  bar: "Bar",
  stackedBar: "Stacked bar",
  scatter: "Scatter",
  pie: "Pie",
  candlestick: "Candlestick",
}

const PARTITION_TYPES: ChartType[] = [
  "line",
  "area",
  "stepLine",
  "stepArea",
  "bar",
  "stackedBar",
  "scatter",
]

const QueryCard = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1rem;
`

const QueryLabelRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.8rem;
`

const SqlPre = styled(HighlightedSql)`
  margin: 0;
  padding: 0.7rem;
  max-height: 9rem;
  overflow: auto;
  background: ${({ theme }) => theme.color.surfaceInset};
  border: 1px solid ${({ theme }) => theme.color.interactionNeutral};
  border-radius: 0.4rem;
  color: ${({ theme }) => theme.color.contentPrimary};
  font-family: ${({ theme }) => theme.fontMonospace};
  font-size: 1.1rem;
`

const OhlcGrid = styled.div`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.8rem;
`

const MiniField = styled.label`
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  min-width: 0;
`

const IncompatibleNote = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 0.5rem;
`

export type QueryControlsProps = {
  activeTab: QueryTab
  query: QueryChart
  xColumn: string | null
  anchorLabel: string
  isAnchorTab: boolean
  ohlcError: boolean
  // Pie was picked but no selected series can be its Value. The choice is
  // not in the draft until a Value is picked, so the settings own it.
  choosingPieValue: boolean
  onChoosingPieValueChange: (choosing: boolean) => void
  pieValueError: boolean
  onUpdateQuery: (patch: Partial<QueryChart>) => void
  onSetQuery: (next: QueryChart) => void
  telemetry?: ChartSettingsTelemetry
}

type ColumnOption = { label: string; value: string }

const summarizeSeries = (value: string[], options: ColumnOption[]): string => {
  if (value.length === 0) return "None selected"
  // Selected-only fallback columns are also visible and checked.
  const count = new Set([...value, ...options.map((option) => option.value)])
    .size
  if (value.length === count) return `All (${count})`
  if (value.length <= 2) return value.join(", ")
  return `${value.length} of ${count}`
}

const toggleSeries = (
  value: string[],
  name: string,
  columns: QueryTab["columns"],
): string[] => {
  if (value.includes(name)) return value.filter((v) => v !== name)
  // Keep present fallback series too, but preserve the existing behavior of
  // dropping missing names on addition, except the one the user adds: the
  // picker keeps a deselected missing name listed while open, so it can be
  // selected again. Removal preserves survivor order.
  const next = new Set([...value, name])
  const present = columns.flatMap((column) =>
    next.delete(column.name) ? [column.name] : [],
  )
  return next.has(name) ? [...present, name] : present
}

export const QueryControls: React.FC<QueryControlsProps> = ({
  activeTab,
  query,
  xColumn,
  anchorLabel,
  isAnchorTab,
  ohlcError,
  choosingPieValue,
  onChoosingPieValueChange,
  pieValueError,
  onUpdateQuery,
  onSetQuery,
  telemetry,
}) => {
  const groups = groupColumns(activeTab.columns)
  const hasOhlc = !!findOhlc(groups.numeric)
  const baseTypes = availableChartTypes(groups, hasOhlc)
  const types = baseTypes.includes(query.type)
    ? baseTypes
    : [query.type, ...baseTypes]
  const numericOptions = groups.numeric.map((c) => ({
    label: c.name,
    value: c.name,
  }))
  const seriesOptions = activeTab.columns
    .filter(
      (c) =>
        classifyColumn(c) === "numeric" ||
        (c.type?.toUpperCase() === "BOOLEAN" &&
          activeTab.inferredChart.yColumns.includes(c.name)),
    )
    .map((c) => ({ label: c.name, value: c.name }))
  const selectedSeries = [...new Set(query.yColumns)]
  const partitionCandidates = groups.categorical.filter(
    (c) => c.name !== xColumn,
  )
  const idx = activeTab.index

  const changeType = (type: ChartType) => {
    onChoosingPieValueChange(false)
    const patch: Partial<QueryChart> = { type }
    if (type === "pie" && query.type !== "pie") {
      const value = query.yColumns.find((name) =>
        numericOptions.some((option) => option.value === name),
      )
      if (value === undefined) {
        onChoosingPieValueChange(true)
        return
      }
      if (value !== query.yColumns[0]) {
        patch.yColumns = [
          value,
          ...query.yColumns.filter((name) => name !== value),
        ]
      }
    }
    if (type === "candlestick" && !query.ohlc) {
      const oh = findOhlc(groups.numeric)
      if (oh) patch.ohlc = oh
    }
    telemetry?.onTypeChange?.(query.type, type)
    onUpdateQuery(patch)
  }

  return (
    <QueryCard>
      <FieldGroup>
        <QueryLabelRow>
          <FieldLabel>Query</FieldLabel>
          <CopyButton type="button" text={activeTab.query} size="sm" iconOnly />
        </QueryLabelRow>
        <SqlPre code={activeTab.query} />
      </FieldGroup>

      {!activeTab.compatible && (
        <IncompatibleNote>
          <IncompatibleIcon size={14} weight="fill" />
          <Text color="statusWarning" size="xs" lineHeight="1.2">
            {`This query has a different x-axis kind from ${anchorLabel}. It cannot combine and is hidden from the chart.`}
          </Text>
        </IncompatibleNote>
      )}

      {!isAnchorTab && (
        <CheckboxRow>
          <Checkbox
            checked={query.enabled !== false}
            onChange={(e) =>
              onUpdateQuery({
                enabled: e.target.checked ? undefined : false,
              })
            }
          />
          Include in chart
        </CheckboxRow>
      )}

      <Field>
        <FieldLabel>Type</FieldLabel>
        <SelectMenuControl
          name={`type-${idx}`}
          ariaLabel="Chart type"
          value={query.type}
          onValueChange={(value) => changeType(value as ChartType)}
          options={types.map((t) => ({ label: TYPE_LABELS[t], value: t }))}
        />
      </Field>

      {query.type === "candlestick" && (
        <FieldGroup>
          <OhlcGrid>
            {(
              [
                ["open", "Open"],
                ["high", "High"],
                ["low", "Low"],
                ["close", "Close"],
              ] as const
            ).map(([k, label]) => (
              <MiniField key={k}>
                <Text color="contentSecondary" size="xs">
                  {label}
                </Text>
                <SelectMenuControl
                  name={`ohlc-${k}-${idx}`}
                  ariaLabel={`${label} column`}
                  value={query.ohlc?.[k] ?? ""}
                  onValueChange={(value) =>
                    onUpdateQuery({
                      ohlc: {
                        open: "",
                        high: "",
                        low: "",
                        close: "",
                        ...query.ohlc,
                        [k]: value,
                      },
                    })
                  }
                  options={[
                    { label: "Select column", value: "" },
                    ...numericOptions,
                  ]}
                />
              </MiniField>
            ))}
          </OhlcGrid>
          {ohlcError && (
            <IncompatibleNote>
              <IncompatibleIcon size={14} weight="fill" />
              <Text color="statusWarning" size="xs" lineHeight="1.2">
                Map all four OHLC fields to distinct numeric columns
              </Text>
            </IncompatibleNote>
          )}
        </FieldGroup>
      )}

      {(query.type === "pie" || choosingPieValue) && (
        <FieldGroup>
          <Field>
            <FieldLabel>
              {choosingPieValue ? "Value for Pie" : "Value"}
            </FieldLabel>
            <SelectMenuControl
              name={`value-${idx}`}
              ariaLabel="Value column"
              value={choosingPieValue ? "" : (query.yColumns[0] ?? "")}
              onValueChange={(value) => {
                if (choosingPieValue) {
                  if (!value) return
                  telemetry?.onTypeChange?.(query.type, "pie")
                  onChoosingPieValueChange(false)
                  onUpdateQuery({ type: "pie", yColumns: [value] })
                } else {
                  onUpdateQuery({ yColumns: value ? [value] : [] })
                }
              }}
              options={[
                { label: "Select column", value: "" },
                ...numericOptions,
              ]}
            />
          </Field>
          {choosingPieValue && pieValueError && (
            <IncompatibleNote>
              <IncompatibleIcon size={14} weight="fill" />
              <Text color="statusWarning" size="xs" lineHeight="1.2">
                Pick a Value to switch to Pie, or choose another type
              </Text>
            </IncompatibleNote>
          )}
        </FieldGroup>
      )}

      {(query.type === "line" ||
        query.type === "area" ||
        query.type === "stepLine" ||
        query.type === "stepArea" ||
        query.type === "bar" ||
        query.type === "stackedBar" ||
        query.type === "scatter") && (
        <Field>
          <FieldLabel>Series</FieldLabel>
          <SearchableSelect
            ariaLabel="Series"
            options={seriesOptions}
            value={summarizeSeries(selectedSeries, seriesOptions)}
            selectedValues={selectedSeries}
            allowCreate={false}
            onSelect={(name) =>
              onUpdateQuery({
                yColumns: toggleSeries(query.yColumns, name, activeTab.columns),
              })
            }
            onReset={() => onUpdateQuery({ yColumns: [] })}
            placeholder="None selected"
            searchPlaceholder="Column name"
            emptyLabel="No numeric columns"
            noMatchLabel="No columns matched"
            dataHookBase="chart-series"
          />
        </Field>
      )}

      {PARTITION_TYPES.includes(query.type) &&
        partitionCandidates.length > 0 && (
          <Field>
            <FieldLabel>Partition by</FieldLabel>
            <SelectMenuControl
              name={`partition-${idx}`}
              ariaLabel="Partition by"
              value={query.partitionByColumn ?? ""}
              onValueChange={(value) =>
                onUpdateQuery({
                  partitionByColumn: value || undefined,
                })
              }
              options={[
                { label: "None", value: "" },
                ...partitionCandidates.map((c) => ({
                  label: c.name,
                  value: c.name,
                })),
              ]}
            />
          </Field>
        )}

      {!isAnchorTab && (
        <Field>
          <FieldLabel>Y-axis</FieldLabel>
          <SelectMenuControl
            name={`axis-${idx}`}
            ariaLabel="Y-axis"
            value={query.axis ?? "left"}
            onValueChange={(value) =>
              onUpdateQuery({ axis: value as SeriesAxis })
            }
            options={[
              { label: "Left", value: "left" },
              { label: "Right", value: "right" },
            ]}
          />
        </Field>
      )}

      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          telemetry?.onResetAuto?.(query.type)
          // The inferred query can be the one already in the draft.
          onChoosingPieValueChange(false)
          onSetQuery(activeTab.inferredChart)
        }}
      >
        Reset to auto
      </Button>
    </QueryCard>
  )
}
