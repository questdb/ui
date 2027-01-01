import { FieldError } from "../settingsDrawer/validationStyles"
import React from "react"
import styled from "styled-components"
import { Checkbox, Input, Text } from "../../../../components"
import {
  DEFAULT_CANDLESTICK_SERIES_NAME,
  chartTypeLabel,
  PIE_SHAPES,
  ROLE_COLUMNS,
  ROLE_FIELD,
  isRoleChartType,
  type ChartType,
  type PieShape,
  type QueryChart,
  type RoleChartType,
  type SeriesAxis,
  type SeriesColorRole,
} from "./chartTypes"
import type { ChartSettingsTelemetry } from "./chartSettingsTelemetry"
import {
  availableChartTypes,
  classifyColumn,
  findOhlc,
  groupColumns,
  guessRoleColumns,
  eventColumnsOf,
  isBooleanColumn,
} from "./inferChartConfig"
import { xRoleOf, type QueryTab } from "../DrawCanvas/drawCanvasUtils"
import { volumeAxisProblem } from "./volumePane"
import {
  CheckboxRow,
  Field,
  FieldGroup,
  FieldLabel,
  IncompatibleIcon,
  SectionTitle,
  SettingsSection,
  SettingsFields,
  SettingsSelect,
  SettingsSearchableSelect,
} from "./chartSettingsStyles"
import { summarizePicked, togglePicked } from "./multiPick"
import { SeriesColorSwatch } from "./SeriesColorSwatch"
import { CategoryColorSettings } from "./CategoryColorSettings"
import { PARTITION_TYPES } from "./categoryColors"
import { notebookSeriesId } from "./seriesColors"
import { ColorScaleSelect } from "./ColorScaleSelect"
import type { HighlightHue } from "../../../../components/ResultGrid/highlight/types"

export { TYPE_LABELS } from "./chartTypes"

const seriesNameField = (query: QueryChart, temporalRange: boolean) => {
  const legendHint = "Shown in the legend and tooltip"
  switch (query.type) {
    case "candlestick":
      return {
        label: "Series name",
        placeholder: DEFAULT_CANDLESTICK_SERIES_NAME,
      }
    case "band":
      return { label: "Band name", placeholder: legendHint }
    case "rangeBar":
      return temporalRange
        ? {
            label: "Timeline series name",
            placeholder: legendHint,
          }
        : { label: "Range name", placeholder: legendHint }
    case "boxplot":
      return {
        label: "Box plot series name",
        placeholder: legendHint,
      }
  }
}

const colorRoleOf = (type: ChartType): SeriesColorRole | undefined => {
  switch (type) {
    case "band":
      return "band"
    case "rangeBar":
      return "range"
    case "boxplot":
      return "box"
  }
}

const SeriesRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.7rem;
  min-width: 0;
`

const SeriesColors = styled(FieldGroup)`
  gap: 0.8rem;
  margin-top: 0.8rem;
`

const SeriesColorList = styled.div`
  display: grid;
  gap: 0.6rem;
`

const SeriesColorRow = styled(SeriesRow)`
  min-height: 2.8rem;
  gap: 1rem;
`

const StackOptions = styled(FieldGroup)`
  gap: 0.8rem;
  margin-top: 0.8rem;
  padding-top: 1.4rem;
`

const StackToggle = styled(CheckboxRow)`
  gap: 0.8rem;
  font-size: ${({ theme }) => theme.fontSize.sm};
`

const StackHelp = styled(Text)`
  padding-left: 2.6rem;
`

const SeriesName = styled.span`
  flex: 1;
  color: ${({ theme }) => theme.color.contentPrimary};
  font-size: ${({ theme }) => theme.fontSize.sm};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const NameInput = styled(Input)`
  min-width: 0;
  flex: 1;
`

const MAPPING_TITLES: Partial<Record<ChartType, string>> = {
  pie: "Slices",
  candlestick: "Prices",
  heatmap: "Heatmap cells",
  band: "Band and lines",
  rangeBar: "Interval",
  boxplot: "Five-number summary",
  events: "Event markers",
}

const PIE_SHAPE_LABELS: Record<PieShape, string> = {
  pie: "Pie",
  donut: "Donut",
  halfDonut: "Half donut",
}

// What each role type draws, under its pickers.
const ROLE_HINTS: Record<RoleChartType, string> = {
  heatmap:
    "Cell colour comes from the last result row for each X and Y pair. Shows as a chart of its own.",
  band: "A shaded area between the two columns; the series below draw as lines inside it.",
  rangeBar:
    "A bar from start to end per x. With times for start and end, one lane per x along a time axis (a Gantt), as a chart of its own.",
  boxplot:
    "The query computes the five numbers per x, e.g. with approx_percentile. Shows as a chart of its own.",
}

const withoutColumns = (columns: string[], drop: string[]) =>
  columns.filter((c) => !drop.includes(c))

const roleCandidates = (
  type: RoleChartType,
  role: string,
  groups: ReturnType<typeof groupColumns>,
) => {
  if (type === "heatmap" && role === "y")
    return [...groups.categorical, ...groups.temporal, ...groups.numeric]
  if (type === "rangeBar") return [...groups.temporal, ...groups.numeric]
  return groups.numeric
}

const OhlcGrid = styled.div`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.8rem;
`

const MiniField = styled(Field)`
  min-width: 0;
`

const VolumeField = styled(MiniField)`
  grid-column: 1 / -1;
`

const IncompatibleNote = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  padding: 0.5rem;
`

const RoleControls: React.FC<{
  type: RoleChartType
  rangeKind: "temporal" | "numeric"
  query: QueryChart
  groups: ReturnType<typeof groupColumns>
  idx: number
  onUpdateQuery: (patch: Partial<QueryChart>) => void
}> = ({ type, query, groups, idx, onUpdateQuery, rangeKind }) => {
  const field = ROLE_FIELD[type]
  const current = (query[field] ?? {}) as Record<string, string>
  return (
    <FieldGroup>
      <OhlcGrid>
        {ROLE_COLUMNS[type].map(([role, label]) => (
          <MiniField key={role}>
            <FieldLabel>{label}</FieldLabel>
            <SettingsSelect
              name={`${type}-${role}-${idx}`}
              ariaLabel={`${label} column`}
              value={current[role] ?? ""}
              onValueChange={(value) => {
                if (!value) return
                const roles = { ...current, [role]: value }
                onUpdateQuery({
                  [field]: roles,
                  ...(type === "band"
                    ? {
                        yColumns: withoutColumns(
                          query.yColumns,
                          Object.values(roles),
                        ),
                      }
                    : {}),
                })
              }}
              options={[
                // Only while nothing is picked: no column cannot be saved.
                ...(current[role]
                  ? []
                  : [{ label: "Select column", value: "" }]),
                ...(type === "rangeBar"
                  ? groups[rangeKind]
                  : roleCandidates(type, role, groups)
                ).map((c) => ({
                  label: c.name,
                  value: c.name,
                })),
              ]}
            />
          </MiniField>
        ))}
      </OhlcGrid>
      {type === "heatmap" &&
        groups.numeric.some(
          (column) => column.name === query.heatmap?.value,
        ) && (
          <ColorScaleSelect
            kind="heatmap"
            value={query.colorScale}
            onChange={(colorScale) => onUpdateQuery({ colorScale })}
          />
        )}
      <Text color="contentSecondary" size="xs" lineHeight="1.3">
        {ROLE_HINTS[type]}
      </Text>
    </FieldGroup>
  )
}

export const chartTypePatch = (
  type: ChartType,
  query: QueryChart,
  columns: QueryTab["columns"],
  xColumn: string | null,
): Partial<QueryChart> | undefined => {
  const groups = groupColumns(columns)
  const patch: Partial<QueryChart> = { type }
  if (type === "pie" && query.type !== "pie") {
    const value = query.yColumns.find((name) =>
      groups.numeric.some((c) => c.name === name),
    )
    if (value === undefined) {
      return
    }
    // The visible first value may differ from the saved first series.
    patch.yColumns = [value, ...query.yColumns.filter((name) => name !== value)]
  }
  if (type === "events" && !query.events) patch.events = eventColumnsOf(columns)
  if (type === "candlestick" && !query.ohlc) {
    const oh = findOhlc(groups.numeric)
    if (oh) patch.ohlc = oh
  }
  if (isRoleChartType(type)) {
    const roles =
      (query[ROLE_FIELD[type]] as Record<string, string> | undefined) ??
      guessRoleColumns(type, columns, xColumn)
    if (roles) Object.assign(patch, { [ROLE_FIELD[type]]: roles })
    // These read their own columns; a partition would split them.
    patch.partitionByColumn = undefined
    // The band's edges are not also lines inside it.
    if (type === "band" && roles)
      patch.yColumns = withoutColumns(query.yColumns, Object.values(roles))
  }
  return patch
}

// The columns that a name labels.
const namedColumns = (query: QueryChart): Record<string, string | undefined> =>
  (query.type === "candlestick"
    ? query.ohlc
    : isRoleChartType(query.type) && query[ROLE_FIELD[query.type]]) || {}

// A name belongs to the type and the columns it was given for, and goes when an
// edit changes one of them. Columns picked for the first time are no change.
export const nameAfterEdit = (
  before: QueryChart | null | undefined,
  after: QueryChart,
): string | undefined => {
  const columns = namedColumns(after)
  return before?.type === after.type &&
    Object.entries(namedColumns(before)).every(
      ([role, column]) => !column || column === columns[role],
    )
    ? before.name
    : undefined
}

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
  onRequestPieValue: () => void
  pieValueError: boolean
  onUpdateQuery: (patch: Partial<QueryChart>) => void
  telemetry?: ChartSettingsTelemetry
  rangeKind: "temporal" | "numeric"
  typeMode: "hidden" | "overlay"
  valueAxis?: { horizontal: boolean }
  seriesColorPreviews?: Map<string, HighlightHue>
  pieCategoryPreviews?: Map<string, HighlightHue>
  scatterColorScale?: HighlightHue
  onScatterColorScaleChange?: (
    column: string,
    value: HighlightHue | undefined,
  ) => void
}

export const QueryControls: React.FC<QueryControlsProps> = ({
  activeTab,
  query,
  xColumn,
  anchorLabel,
  isAnchorTab,
  ohlcError,
  choosingPieValue,
  onRequestPieValue,
  pieValueError,
  onUpdateQuery: updateQuery,
  telemetry,
  typeMode,
  rangeKind,
  valueAxis,
  seriesColorPreviews,
  pieCategoryPreviews,
  scatterColorScale,
  onScatterColorScaleChange,
}) => {
  const onUpdateQuery = (patch: Partial<QueryChart>) =>
    updateQuery({
      name: nameAfterEdit(query, { ...query, ...patch }),
      ...patch,
    })
  const percentDescription = React.useId()
  const groups = groupColumns(activeTab.columns)
  const volumeHintId = React.useId()
  const volumeProblem = volumeAxisProblem(xRoleOf(activeTab.columns, xColumn))
  const nameField = seriesNameField(query, rangeKind === "temporal")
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
        (isBooleanColumn(c) &&
          activeTab.inferredChart.yColumns.includes(c.name)),
    )
    .map((c) => ({ label: c.name, value: c.name }))
  const selectedSeries = [...new Set(query.yColumns)]
  const partitionCandidates = groups.categorical.filter(
    (c) => c.name !== xColumn,
  )
  const canStackToPercent = ["area", "stepArea", "stackedBar"].includes(
    query.type,
  )
  const idx = activeTab.index
  const pointColorColumn = query.scatter?.color
  const colorRole = colorRoleOf(query.type)
  const rolePreview =
    colorRole &&
    seriesColorPreviews?.get(notebookSeriesId(idx, { role: colorRole }))
  const showMetricColors =
    !choosingPieValue &&
    !(
      query.type === "scatter" &&
      activeTab.columns.some(({ name }) => name === pointColorColumn)
    )
  const metricSwatch = (column: string) => {
    const defaultColor = seriesColorPreviews?.get(
      notebookSeriesId(idx, { column }),
    )
    if (!defaultColor) return null
    return (
      <SeriesColorRow key={column}>
        <SeriesColorSwatch
          label={`Color for ${column}`}
          defaultColor={defaultColor}
          value={
            query.seriesColors?.find((entry) => entry.column === column)?.color
          }
          onChange={(color) => {
            const next = (query.seriesColors ?? []).filter(
              (entry) => entry.column !== column,
            )
            next.push({ column, color })
            onUpdateQuery({ seriesColors: next.length ? next : undefined })
          }}
        />
        <SeriesName title={column}>{column}</SeriesName>
      </SeriesColorRow>
    )
  }

  const partitioned = PARTITION_TYPES.includes(query.type)
  const categoryColumn =
    query.type === "pie"
      ? xColumn
      : partitioned
        ? query.partitionByColumn
        : undefined
  const hasColumn = (name: string | null | undefined) =>
    activeTab.columns.some((column) => column.name === name)
  const drawnMetrics = selectedSeries.filter(hasColumn)
  const showCategoryColors =
    showMetricColors &&
    activeTab.compatible &&
    (isAnchorTab || query.enabled !== false) &&
    hasColumn(xColumn) &&
    hasColumn(categoryColumn) &&
    drawnMetrics.length > 0
  const categoryPins =
    query.categoryColors?.filter(
      ({ column, metric }) =>
        column === categoryColumn &&
        (partitioned
          ? metric !== undefined && drawnMetrics.includes(metric)
          : metric === undefined),
    ) ?? []

  const metricSwatches = showMetricColors
    ? selectedSeries.map(metricSwatch).filter((swatch) => swatch !== null)
    : []

  const changeType = (type: ChartType) => {
    const patch = chartTypePatch(type, query, activeTab.columns, xColumn)
    if (!patch) {
      onRequestPieValue()
      return
    }
    if (
      type === "rangeBar" &&
      rangeKind === "numeric" &&
      !groups.numeric.some((c) => c.name === patch.range?.start)
    )
      patch.range = {
        start: groups.numeric[0]?.name ?? "",
        end: groups.numeric[1]?.name ?? "",
      }
    telemetry?.onTypeChange?.(query.type, type)
    onUpdateQuery(patch)
  }

  return (
    <SettingsFields>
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

      {typeMode === "overlay" && (
        <Field>
          <FieldLabel>Overlay type</FieldLabel>
          <SettingsSelect
            name={`type-${idx}`}
            ariaLabel="Overlay type"
            value={query.type}
            onValueChange={(value) => changeType(value as ChartType)}
            options={types
              .filter(
                (t) =>
                  !["pie", "heatmap", "boxplot"].includes(t) &&
                  (t !== "rangeBar" || groups.numeric.length >= 2),
              )
              .map((t) => ({ label: chartTypeLabel(t), value: t }))}
          />
        </Field>
      )}

      <SettingsSection>
        <SectionTitle>
          {MAPPING_TITLES[query.type] ?? "Series settings"}
        </SectionTitle>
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
                  <FieldLabel>{label}</FieldLabel>
                  <SettingsSelect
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
              <VolumeField>
                <FieldLabel>Volume</FieldLabel>
                <SettingsSelect
                  name={`volume-${idx}`}
                  ariaLabel="Volume column"
                  disabled={!!volumeProblem}
                  ariaDescribedBy={volumeProblem ? volumeHintId : undefined}
                  value={query.volume ?? ""}
                  onValueChange={(value) =>
                    onUpdateQuery({ volume: value || undefined })
                  }
                  options={[{ label: "None", value: "" }, ...numericOptions]}
                />
                {volumeProblem && (
                  <Text color="statusWarning" size="xs">
                    <span id={volumeHintId}>{volumeProblem}</span>
                  </Text>
                )}
              </VolumeField>
            </OhlcGrid>
            {ohlcError && (
              <FieldError role="alert">
                Map all four OHLC fields to distinct numeric columns
              </FieldError>
            )}
          </FieldGroup>
        )}

        {isRoleChartType(query.type) && (
          <RoleControls
            type={query.type}
            rangeKind={rangeKind}
            query={query}
            groups={groups}
            idx={idx}
            onUpdateQuery={onUpdateQuery}
          />
        )}

        {(query.type === "pie" || choosingPieValue) && (
          <FieldGroup>
            <Field>
              <FieldLabel>
                {choosingPieValue ? "Value for Pie" : "Value"}
              </FieldLabel>
              <SettingsSelect
                name={`value-${idx}`}
                ariaLabel="Value column"
                value={choosingPieValue ? "" : (query.yColumns[0] ?? "")}
                onValueChange={(value) => {
                  if (choosingPieValue) {
                    if (!value) return
                    telemetry?.onTypeChange?.(query.type, "pie")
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
              <FieldError role="alert">
                Pick a Value to switch to Pie, or choose another type
              </FieldError>
            )}
          </FieldGroup>
        )}

        {PARTITION_TYPES.includes(query.type) &&
          partitionCandidates.length > 0 && (
            <Field>
              <FieldLabel>Partition by</FieldLabel>
              <SettingsSelect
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

        {(query.type === "line" ||
          query.type === "area" ||
          query.type === "stepLine" ||
          query.type === "stepArea" ||
          query.type === "bar" ||
          query.type === "stackedBar" ||
          query.type === "scatter" ||
          query.type === "band") && (
          <Field as="div">
            <FieldLabel>
              {query.type === "band" ? "Lines inside the band" : "Series"}
            </FieldLabel>
            <SettingsSearchableSelect
              ariaLabel="Series"
              options={seriesOptions}
              value={
                summarizePicked(selectedSeries, seriesOptions) ||
                "None selected"
              }
              selectedValues={selectedSeries}
              allowCreate={false}
              onSelect={(name) =>
                onUpdateQuery({
                  yColumns: togglePicked(
                    query.yColumns,
                    name,
                    activeTab.columns,
                  ),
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
        {metricSwatches.length > 0 && (
          <SeriesColors role="group" aria-label="Colors">
            <FieldLabel>Colors</FieldLabel>
            <SeriesColorList>{metricSwatches}</SeriesColorList>
          </SeriesColors>
        )}

        {valueAxis && (
          <Field>
            <FieldLabel>
              {valueAxis?.horizontal ? "Value axis" : "Y-axis"}
            </FieldLabel>
            <SettingsSelect
              name={`axis-${idx}`}
              ariaLabel={valueAxis?.horizontal ? "Value axis" : "Y-axis"}
              value={query.axis ?? "left"}
              onValueChange={(value) =>
                onUpdateQuery({ axis: value as SeriesAxis })
              }
              options={[
                {
                  label: valueAxis?.horizontal ? "Bottom" : "Left",
                  value: "left",
                },
                {
                  label: valueAxis?.horizontal ? "Top" : "Right",
                  value: "right",
                },
              ]}
            />
          </Field>
        )}
        {query.type === "pie" && (
          <Field>
            <FieldLabel>Shape</FieldLabel>
            <SettingsSelect
              name={`pie-shape-${idx}`}
              ariaLabel="Pie shape"
              value={query.pieShape ?? "donut"}
              onValueChange={(value) =>
                onUpdateQuery({ pieShape: value as PieShape })
              }
              options={PIE_SHAPES.map((shape) => ({
                label: PIE_SHAPE_LABELS[shape],
                value: shape,
              }))}
            />
          </Field>
        )}

        {canStackToPercent && (
          <StackOptions>
            <StackToggle>
              <Checkbox
                aria-describedby={
                  query.percentStack ? percentDescription : undefined
                }
                checked={query.percentStack === true}
                onChange={(e) =>
                  onUpdateQuery({ percentStack: e.target.checked || undefined })
                }
              />
              Stack to 100% at each point
            </StackToggle>
            {query.percentStack && (
              <StackHelp color="contentSecondary" size="xs" lineHeight="1.45">
                <span id={percentDescription}>
                  Shares use absolute values. Tooltips keep the sign.
                </span>
              </StackHelp>
            )}
          </StackOptions>
        )}

        {nameField && (
          <Field as="div">
            <FieldLabel as="label" htmlFor={`series-name-${idx}`}>
              {nameField.label}
            </FieldLabel>
            <SeriesRow>
              <NameInput
                id={`series-name-${idx}`}
                name={`series-name-${idx}`}
                placeholder={nameField.placeholder}
                value={query.name ?? ""}
                onChange={(e) =>
                  onUpdateQuery({ name: e.target.value || undefined })
                }
              />
              {colorRole && rolePreview && (
                <SeriesColorSwatch
                  label={`Color for ${query.name || nameField.label.replace(/ name$/, "")}`}
                  defaultColor={rolePreview}
                  value={query.roleColors?.[colorRole]}
                  onChange={(color) => {
                    const next = { ...query.roleColors }
                    next[colorRole] = color
                    onUpdateQuery({
                      roleColors: Object.keys(next).length ? next : undefined,
                    })
                  }}
                />
              )}
            </SeriesRow>
          </Field>
        )}
      </SettingsSection>
      {showCategoryColors && categoryColumn != null && (
        <CategoryColorSettings
          key={JSON.stringify([idx, categoryColumn, partitioned])}
          entries={categoryPins}
          metrics={partitioned ? drawnMetrics : undefined}
          defaultColor={(value, metric) =>
            metric === undefined
              ? pieCategoryPreviews?.get(value ?? "")
              : seriesColorPreviews?.get(
                  notebookSeriesId(idx, {
                    column: metric,
                    partition: categoryColumn,
                    group: value ?? "",
                  }),
                )
          }
          onChange={(value, metric, color) => {
            if (value === null) return
            const next = (query.categoryColors ?? []).filter(
              (entry) =>
                entry.column !== categoryColumn ||
                entry.metric !== metric ||
                entry.value !== value,
            )
            if (color)
              next.push({ column: categoryColumn, metric, value, color })
            onUpdateQuery({ categoryColors: next.length ? next : undefined })
          }}
        />
      )}
      {query.type === "scatter" && (
        <SettingsSection>
          <SectionTitle>Point appearance</SectionTitle>
          <FieldGroup>
            <OhlcGrid>
              {(
                [
                  ["size", "Point size"],
                  ["color", "Point colour"],
                ] as const
              ).map(([role, label]) => (
                <MiniField key={role}>
                  <FieldLabel>{label}</FieldLabel>
                  <SettingsSelect
                    name={`scatter-${role}-${idx}`}
                    ariaLabel={`${label} column`}
                    value={query.scatter?.[role] ?? ""}
                    onValueChange={(value) => {
                      const scatter = {
                        ...query.scatter,
                        [role]: value || undefined,
                      }
                      onUpdateQuery({
                        scatter:
                          scatter.size || scatter.color ? scatter : undefined,
                      })
                    }}
                    options={[{ label: "None", value: "" }, ...numericOptions]}
                  />
                </MiniField>
              ))}
            </OhlcGrid>
            {onScatterColorScaleChange &&
              pointColorColumn &&
              groups.numeric.some(
                (column) => column.name === pointColorColumn,
              ) && (
                <ColorScaleSelect
                  kind="scatter"
                  value={scatterColorScale}
                  onChange={(value) =>
                    onScatterColorScaleChange(pointColorColumn, value)
                  }
                />
              )}
            <Text color="contentSecondary" size="xs" lineHeight="1.3">
              Bigger points for bigger values; colour runs light to strong.
            </Text>
          </FieldGroup>
        </SettingsSection>
      )}
    </SettingsFields>
  )
}
