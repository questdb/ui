import type { HighlightHue } from "../../../../components/ResultGrid/highlight/types"
import { queryLabel } from "../queryPreview"
import React from "react"
import styled from "styled-components"
import { LiteEditor } from "../../../../components/LiteEditor"
import { Button, Checkbox, Input } from "../../../../components"
import {
  axisBoundsProblem,
  candlestickMissingOhlc,
  type ChartConfig,
  type QueryChart,
  type ValueAxisConfig,
  type SeriesAxis,
} from "./chartTypes"
import { drawsAlone } from "./buildEchartsOption"
import type { ChartSettingsTelemetry } from "./chartSettingsTelemetry"
import type { PresetQueryEdit } from "./drawSettings"
import { groupColumns } from "./inferChartConfig"
import { chartOptionsOffered } from "./chartOptions"
import type { QueryTab } from "../DrawCanvas/drawCanvasUtils"
import {
  CheckboxRow,
  Field,
  FieldLabel,
  IncompatibleIcon,
  SettingsSelect,
  SettingsSection,
  SectionTitle,
} from "./chartSettingsStyles"
import { QueryControls } from "./QueryControls"
import { SettingsTab, SettingsTabStrip } from "../settingsDrawer/SettingsTabs"

const Row = styled.div`
  display: flex;
  gap: 0.8rem;
  & > * {
    flex: 1 1 0;
    min-width: 0;
  }
`

const parseBound = (v: string): number | undefined => {
  const n = Number(v)
  return v === "" || !Number.isFinite(n) ? undefined : n
}

const AxisSettings = ({
  side,
  title,
  axis,
  onChange,
}: {
  side: SeriesAxis
  title: string
  axis?: ValueAxisConfig
  onChange: (next: ValueAxisConfig) => void
}) => (
  <SettingsSection>
    <SectionTitle>{title}</SectionTitle>
    <Field>
      <FieldLabel>Name</FieldLabel>
      <Input
        name={`${side}-axis-name`}
        aria-label={`${title} name`}
        placeholder="Automatic"
        value={axis?.name ?? ""}
        onChange={(e) => onChange({ ...axis, name: e.target.value })}
      />
    </Field>
    <Row>
      {(["min", "max"] as const).map((bound) => {
        const label = bound === "min" ? "Minimum" : "Maximum"
        return (
          <Field key={bound}>
            <FieldLabel>{label}</FieldLabel>
            <Input
              name={`${side}-axis-${bound}`}
              aria-label={`${title} ${label.toLowerCase()}`}
              aria-invalid={axisBoundsProblem(axis) ? true : undefined}
              type="number"
              step="any"
              placeholder="Automatic"
              value={axis?.[bound] ?? ""}
              onChange={(e) =>
                onChange({ ...axis, [bound]: parseBound(e.target.value) })
              }
            />
          </Field>
        )
      })}
    </Row>
  </SettingsSection>
)

export const chartSaveProblem = (
  draft: ChartConfig,
  pendingPieIndex?: number,
  visibleTabs?: QueryTab[],
) => {
  const index = draft.queries.findIndex(
    (q, i) =>
      (draft.singleQuery === undefined || i === draft.singleQuery) &&
      (!visibleTabs || visibleTabs.some((tab) => tab.index === i)) &&
      candlestickMissingOhlc(q),
  )
  if (index >= 0) return { index, reason: "ohlc_incomplete" } as const
  if (pendingPieIndex != null)
    return { index: pendingPieIndex, reason: "pie_value_missing" } as const
}

type PresetFieldsProps = {
  tabs: QueryTab[]
  draft: ChartConfig
  initialChart?: ChartConfig
  onChange: (
    next: ChartConfig,
    pendingPieIndex?: number,
    queryEdit?: PresetQueryEdit,
  ) => void
  pendingPieIndex?: number
  activeIndex: number
  onActiveIndexChange: (index: number) => void
  saveAttempted: boolean
  telemetry?: ChartSettingsTelemetry
  timeline?: boolean
  seriesColorPreviews?: Map<string, HighlightHue>
  pieCategoryPreviews?: Map<string, HighlightHue>
  onScatterColorScalesChange?: (
    scales: ChartConfig["scatterColorScales"],
  ) => void
}

/** The preset chart's settings: x-axis, right axis and each query's series. */
export const PresetChartFields: React.FC<PresetFieldsProps> = ({
  tabs,
  draft,
  initialChart,
  onChange,
  pendingPieIndex,
  activeIndex,
  onActiveIndexChange: setActiveIndex,
  saveAttempted,
  telemetry,
  seriesColorPreviews,
  pieCategoryPreviews,
  timeline,
  onScatterColorScalesChange,
}) => {
  const anchorTab = tabs.find(
    (tab) =>
      draft.queries[tab.index]?.type !== "events" &&
      !(
        draft.queries[tab.index]?.enabled === false &&
        draft.references?.some((r) => r.source === tab.index)
      ),
  )
  const anchorX = draft.xColumn ?? anchorTab?.inferredX ?? null
  const anchorGroups = anchorTab
    ? groupColumns(anchorTab.columns)
    : { temporal: [], numeric: [], categorical: [], other: [] }
  const xCandidates = [
    ...anchorGroups.temporal,
    ...anchorGroups.categorical,
    ...anchorGroups.numeric,
  ]

  const activeTab = tabs.find((t) => t.index === activeIndex) ?? tabs[0]
  const isAnchorTab = activeTab != null && activeTab.index === anchorTab?.index
  const query: QueryChart | undefined =
    activeTab != null
      ? (draft.queries[activeTab.index] ?? undefined)
      : undefined

  const xLabel =
    query?.type === "pie" ? "Category" : timeline ? "Lane" : "X-axis"

  // An edit to the query that was waiting for a Pie value cancels the
  // conversion. Changes to other queries and chart-wide options keep it.
  const updateDraft = (next: ChartConfig, queryEdit?: PresetQueryEdit) =>
    onChange(
      next,
      pendingPieIndex != null &&
        next.queries[pendingPieIndex] === draft.queries[pendingPieIndex]
        ? pendingPieIndex
        : undefined,
      queryEdit,
    )

  const updateQuery = (
    index: number,
    patch: Partial<QueryChart>,
    chart = draft,
  ) =>
    updateDraft(
      {
        ...chart,
        queries: chart.queries.map((q, i) =>
          i === index && q ? { ...q, ...patch } : q,
        ),
      },
      { index, patch },
    )

  const changeXColumn = (xColumn: string | null) => {
    const chart = { ...draft, xColumn }
    const anchorQuery = anchorTab && draft.queries[anchorTab.index]
    if (anchorTab && anchorQuery && anchorQuery.partitionByColumn === xColumn) {
      updateQuery(anchorTab.index, { partitionByColumn: undefined }, chart)
      return
    }
    updateDraft(chart)
  }

  const offered = chartOptionsOffered(draft, tabs)
  const horizontal = offered.lieDown && draft.horizontal === true
  const valueAxis =
    query &&
    activeTab &&
    offered.hasCartesianAxes &&
    query.type !== "events" &&
    !drawsAlone({
      type: query.type,
      roles: query.range,
      columns: activeTab.columns,
    })
      ? { horizontal }
      : undefined

  const setQuery = (index: number, next: QueryChart) =>
    updateDraft(
      {
        ...draft,
        queries: draft.queries.map((q, i) => (i === index ? { ...next } : q)),
      },
      { index },
    )
  const resetQuery = activeTab && query && (
    <Button
      type="button"
      variant="secondary"
      onClick={() => {
        telemetry?.onResetAuto?.(query.type)
        setQuery(activeTab.index, activeTab.inferredChart)
      }}
    >
      Reset query settings
    </Button>
  )
  const editableAxes = (["left", "right"] as const).filter((side) => {
    const key = side === "left" ? "leftAxis" : "rightAxis"
    return (
      offered.valueAxes.includes(side) ||
      Boolean(axisBoundsProblem(draft[key], initialChart?.[key]))
    )
  })

  return (
    <>
      <Field>
        <FieldLabel>{xLabel}</FieldLabel>
        <SettingsSelect
          name="x-axis"
          ariaLabel={xLabel}
          value={anchorX ?? ""}
          placeholder="Select column"
          onValueChange={(value) => changeXColumn(value || null)}
          options={xCandidates.map((c) => ({
            label: c.name,
            value: c.name,
          }))}
        />
      </Field>

      {anchorTab != null &&
        draft.queries[anchorTab.index]?.type === "stepArea" &&
        anchorGroups.numeric.some(({ name }) => name === anchorX) && (
          <CheckboxRow>
            <Checkbox
              checked={draft.fitXAxisToData === true}
              onChange={(e) =>
                updateDraft({
                  ...draft,
                  fitXAxisToData: e.target.checked || undefined,
                })
              }
            />
            Fit X-axis to data
          </CheckboxRow>
        )}

      {tabs.length > 1 && (
        <SettingsSection>
          <SectionTitle>Queries</SectionTitle>
          <SettingsTabStrip role="tablist" aria-label="Chart queries">
            {tabs.map((t) => (
              <SettingsTab
                key={t.index}
                type="button"
                $active={t.index === activeTab?.index}
                aria-selected={t.index === activeTab?.index}
                role="tab"
                onClick={() => setActiveIndex(t.index)}
                title={
                  t.compatible
                    ? t.query
                    : `${t.query}\n\n(x-axis incompatible — excluded)`
                }
              >
                {queryLabel(t.index)}
                {!t.compatible && <IncompatibleIcon size={14} weight="fill" />}
              </SettingsTab>
            ))}
          </SettingsTabStrip>
        </SettingsSection>
      )}

      {activeTab && (
        <LiteEditor
          key={activeTab.index}
          value={activeTab.query}
          maxHeight={120}
        />
      )}

      {activeTab && query && (
        <QueryControls
          valueAxis={valueAxis}
          seriesColorPreviews={seriesColorPreviews}
          pieCategoryPreviews={pieCategoryPreviews}
          scatterColorScale={
            draft.scatterColorScales?.find(
              ({ column }) => column === query.scatter?.color,
            )?.color
          }
          onScatterColorScaleChange={
            onScatterColorScalesChange &&
            ((column, color) => {
              const next = (draft.scatterColorScales ?? []).filter(
                (saved) => saved.column !== column,
              )
              if (color) next.push({ column, color })
              onScatterColorScalesChange(next.length ? next : undefined)
            })
          }
          rangeKind={timeline ? "temporal" : "numeric"}
          typeMode={tabs.length > 1 && !isAnchorTab ? "overlay" : "hidden"}
          activeTab={activeTab}
          query={query}
          xColumn={isAnchorTab ? anchorX : activeTab.xColumn}
          anchorLabel={queryLabel(anchorTab?.index ?? 0)}
          isAnchorTab={isAnchorTab}
          ohlcError={saveAttempted && candlestickMissingOhlc(query)}
          choosingPieValue={pendingPieIndex === activeTab.index}
          onRequestPieValue={() => onChange(draft, activeTab.index)}
          pieValueError={saveAttempted}
          onUpdateQuery={(patch) => updateQuery(activeTab.index, patch)}
          telemetry={telemetry}
        />
      )}
      {resetQuery}

      {offered.lieDown && (
        <SettingsSection>
          <SectionTitle>Display</SectionTitle>

          <CheckboxRow>
            <Checkbox
              checked={draft.horizontal === true}
              onChange={(e) =>
                updateDraft({
                  ...draft,
                  horizontal: e.target.checked || undefined,
                })
              }
            />
            Horizontal bars ({anchorX ?? "x"} down the side)
          </CheckboxRow>
        </SettingsSection>
      )}
      {editableAxes.map((side) => {
        const key = side === "left" ? "leftAxis" : "rightAxis"
        const title = horizontal
          ? side === "left"
            ? "Bottom axis"
            : "Top axis"
          : side === "left"
            ? "Left Y-axis"
            : "Right Y-axis"
        return (
          <AxisSettings
            key={side}
            side={side}
            title={title}
            axis={draft[key]}
            onChange={(axis) => updateDraft({ ...draft, [key]: axis })}
          />
        )
      })}
    </>
  )
}

export const savePayloadOf = (draft: ChartConfig, tabs: QueryTab[]) => {
  const anchorTab = tabs[0]
  const primary = anchorTab != null ? draft.queries[anchorTab.index] : null
  return {
    chartType: primary?.type,
    seriesCount: primary?.yColumns.length ?? 0,
    queryCount: draft.queries.filter((q) => q != null).length,
    hasRightAxis: draft.queries.some((q) => q?.axis === "right"),
    partitioned: draft.queries.some((q) => q?.partitionByColumn != null),
  }
}
