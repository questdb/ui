import type { HighlightHue } from "../../../../components/ResultGrid/highlight/types"
import { queryLabel } from "../queryPreview"
import React, { useCallback, useEffect, useState } from "react"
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
import {
  groupColumns,
  isBooleanColumn,
  isResultXAxisColumn,
  MAX_DEFAULT_SERIES,
} from "./inferChartConfig"
import { chartOptionsOffered, withoutUnofferedOptions } from "./chartOptions"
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
import { SettingsDrawerShell } from "../settingsDrawer/SettingsDrawerShell"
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
  notebook,
}: {
  side: SeriesAxis
  title: string
  axis?: ValueAxisConfig
  onChange: (next: ValueAxisConfig) => void
  notebook?: boolean
}) => (
  <SettingsSection>
    <SectionTitle>{title}</SectionTitle>
    <Field>
      <FieldLabel>Name</FieldLabel>
      <Input
        name={`${side}-axis-name`}
        aria-label={notebook ? `${title} name` : undefined}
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
              aria-label={
                notebook ? `${title} ${label.toLowerCase()}` : undefined
              }
              aria-invalid={
                notebook && axisBoundsProblem(axis) ? true : undefined
              }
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
  notebook?: boolean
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
  notebook,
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
  const anchorGroups = anchorTab
    ? groupColumns(anchorTab.columns)
    : { temporal: [], numeric: [], categorical: [], other: [] }
  const xCandidates = [
    ...anchorGroups.temporal,
    ...anchorGroups.categorical,
    ...anchorGroups.numeric,
    ...(notebook ? [] : anchorGroups.other.filter(isResultXAxisColumn)),
  ]

  const activeTab = tabs.find((t) => t.index === activeIndex) ?? tabs[0]
  const isAnchorTab = activeTab != null && activeTab.index === anchorTab?.index
  const query: QueryChart | undefined =
    activeTab != null
      ? (draft.queries[activeTab.index] ?? undefined)
      : undefined

  const xLabel =
    notebook && query?.type === "pie"
      ? "Category"
      : timeline
        ? "Lane"
        : "X-axis"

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
    const defaultSeries =
      !notebook && draft.xColumn === null && xColumn !== null
        ? anchorGroups.categorical
            .filter((c) => c.name !== xColumn && isBooleanColumn(c))
            .slice(0, MAX_DEFAULT_SERIES)
            .map((c) => c.name)
        : []
    const chart = { ...draft, xColumn }
    const anchorQuery = anchorTab && draft.queries[anchorTab.index]
    if (anchorTab && anchorQuery) {
      const setSeries =
        anchorQuery.type === "bar" &&
        anchorQuery.yColumns.length === 0 &&
        defaultSeries.length > 0
      const dropPartition = anchorQuery.partitionByColumn === xColumn
      if (setSeries || dropPartition) {
        updateQuery(
          anchorTab.index,
          {
            ...(setSeries && { yColumns: defaultSeries }),
            ...(dropPartition && { partitionByColumn: undefined }),
          },
          chart,
        )
        return
      }
    }
    updateDraft(chart)
  }

  const offered = chartOptionsOffered(draft, tabs)
  const horizontal = offered.lieDown && draft.horizontal === true
  const valueAxis =
    notebook &&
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
      {notebook ? "Reset query settings" : "Reset all settings"}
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
          value={draft.xColumn ?? ""}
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
        anchorGroups.numeric.some(({ name }) => name === draft.xColumn) && (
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
          notebook={notebook}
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
          rangeKind={notebook ? (timeline ? "temporal" : "numeric") : undefined}
          typeMode={
            notebook
              ? tabs.length > 1 && !isAnchorTab
                ? "overlay"
                : "hidden"
              : undefined
          }
          activeTab={activeTab}
          query={query}
          xColumn={isAnchorTab ? draft.xColumn : activeTab.xColumn}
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
      {notebook && resetQuery}
      {!notebook &&
        activeTab &&
        activeTab.index === offered.rightAxisQueryIndex && (
          <AxisSettings
            side="right"
            title="Right axis"
            axis={draft.rightAxis}
            onChange={(rightAxis) => updateDraft({ ...draft, rightAxis })}
          />
        )}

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
            Horizontal bars ({draft.xColumn ?? "x"} down the side)
          </CheckboxRow>
        </SettingsSection>
      )}
      {notebook &&
        editableAxes.map((side) => {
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
              notebook
              side={side}
              title={title}
              axis={draft[key]}
              onChange={(axis) => updateDraft({ ...draft, [key]: axis })}
            />
          )
        })}
      {!notebook && resetQuery}
    </>
  )
}

type PanelProps = {
  tabs: QueryTab[]
  config: ChartConfig
  onSave: (next: ChartConfig) => void
  telemetry?: ChartSettingsTelemetry
}

/** The preset chart's settings beside a result chart (the Result view). */
export const ChartSettingsPanel: React.FC<PanelProps> = ({
  tabs,
  config,
  onSave,
  telemetry,
}) => {
  const [draft, setDraft] = useState<ChartConfig>(config)
  const [pendingPieIndex, setPendingPieIndex] = useState<number>()
  const [activeIndex, setActiveIndex] = useState<number>(tabs[0]?.index ?? 0)
  const [saveAttempted, setSaveAttempted] = useState(false)

  const resetDraft = useCallback(() => {
    setDraft(config)
    setPendingPieIndex(undefined)
    setActiveIndex(tabs[0]?.index ?? 0)
    setSaveAttempted(false)
  }, [config, tabs])

  useEffect(() => {
    setDraft(config)
    setPendingPieIndex(undefined)
    setActiveIndex((current) =>
      tabs.some((tab) => tab.index === current)
        ? current
        : (tabs[0]?.index ?? 0),
    )
    setSaveAttempted(false)
  }, [config, tabs])

  const commit = () => {
    const problem = chartSaveProblem(draft, pendingPieIndex)
    if (problem) {
      telemetry?.onSaveBlocked?.(problem.reason)
      setSaveAttempted(true)
      setActiveIndex(problem.index)
      return
    }
    telemetry?.onSave?.(savePayloadOf(draft, tabs))
    onSave(withoutUnofferedOptions(draft, tabs))
  }

  return (
    <SettingsDrawerShell
      presentation="panel"
      onReset={resetDraft}
      open
      title="Chart settings"
      dataHookBase="chart-settings"
      onDismiss={(method) => telemetry?.onCancel?.(method)}
      onCommit={commit}
    >
      <PresetChartFields
        tabs={tabs}
        draft={draft}
        pendingPieIndex={pendingPieIndex}
        onChange={(chart, waiting) => {
          setDraft(chart)
          setPendingPieIndex(waiting)
        }}
        activeIndex={activeIndex}
        onActiveIndexChange={setActiveIndex}
        saveAttempted={saveAttempted}
        telemetry={telemetry}
      />
    </SettingsDrawerShell>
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
