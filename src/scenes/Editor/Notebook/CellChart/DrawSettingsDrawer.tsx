import { queryLabel } from "../queryPreview"
import React, {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import styled, { useTheme } from "styled-components"
import { ValidationSummary } from "../settingsDrawer/validationStyles"
import { Spinner, Text } from "../../../../components"
import {
  CHART_TYPES,
  chartTypeLabel,
  VISUAL_TYPES,
  hasVisualBaseColor,
  type ChartConfig,
  type ChartType,
  type QueryChart,
  type VisualType,
} from "./chartTypes"
import type { ChartSettingsTelemetry } from "./chartSettingsTelemetry"
import {
  clickSourcesOf,
  placeQuery,
  resolveDraw,
  successResults,
  xRoleOf,
  type QueryTab,
} from "../DrawCanvas/drawCanvasUtils"
import type { StatementRows } from "../visuals/statementRows"
import {
  SettingsDrawerShell,
  type SettingsDismissMethod,
} from "../settingsDrawer/SettingsDrawerShell"
import {
  PresetChartFields,
  chartSaveProblem,
  savePayloadOf,
} from "./ChartSettingsDrawer"
import { chartTypePatch, nameAfterEdit } from "./QueryControls"
import {
  VISUAL_CATALOG,
  isHierarchyVisual,
  visualColumnsOf,
} from "../visuals/visualCatalog"
import { SourceSelect } from "./SourceSelect"
import { Field, FieldLabel, SettingsSelect } from "./chartSettingsStyles"
import {
  drawsAlone,
  pieColorPreviews,
  seriesColorPreviews,
} from "./buildEchartsOption"
import type { QueryExecResult } from "../../../../hooks/useQueryExecution"
import { isNodeVisual } from "./categoryColors"
import { ComponentSettings } from "./ComponentSettings"
import { ChartCodeBoundary } from "./lazyCharts"
import { SettingsTabs } from "../settingsDrawer/SettingsTabs"
import { useDraftSession } from "../settingsDrawer/useDraftSession"
import { ColumnFormatsEditor } from "../CellFormats/ColumnFormatsEditor"
import { columnsAndSamplesOf } from "../CellFormats/formatSummary"
import { formatTargetOf } from "../../../../utils/formats/columnFormat"
import {
  InteractionsEditor,
  interactionErrors,
  newVariablesInUse,
  serverInteractionErrors,
  type VariableSlot,
} from "../interactions/InteractionsEditor"
import { QuestContext } from "../../../../providers/QuestProvider"
import { useDeclaredVariables } from "../variables/useDeclaredVariables"
import { useNotebookSettings } from "../NotebookProvider"
import { classifyColumn, guessRoleColumns } from "./inferChartConfig"
import type { DeclareEntry } from "../../../../store/notebook"
import {
  draftOf,
  editPreset,
  guideOnlyMask,
  queriesForControls,
  sameDrawSettings,
  settingsOf,
  supportsInteractions,
  type DrawDraft,
  type DrawSettings,
  type PresetQueryEdit,
} from "./drawSettings"

// The custom option editor checks options with the chart code, which loads
// with the first chart; the drawer opens without it.
const CustomOptionSettings = lazy(() =>
  import("./CustomOptionSettings").then((m) => ({
    default: m.CustomOptionSettings,
  })),
)

const GuideSettings = lazy(() =>
  import("./GuideSettings").then((m) => ({ default: m.GuideSettings })),
)

const visualizationOptions = [
  ...CHART_TYPES.filter((type) => type !== "events").map((type) => ({
    value: type,
    label: chartTypeLabel(type),
  })),
  { value: "gantt", label: chartTypeLabel("rangeBar", true) },
  ...VISUAL_CATALOG.map(({ type, label }) => ({ value: type, label })),
  {
    value: "custom",
    label: "Custom chart (ECharts JSON)",
    dividerBefore: true,
  },
]

const LoadingStage = styled.div`
  flex: 1;
  display: grid;
  place-items: center;
`

const loadingSettings = (
  <LoadingStage role="status" aria-label="Loading chart settings">
    <Spinner size={18} />
  </LoadingStage>
)

type Section = "chart" | "guides" | "formats" | "interactions"

const SECTIONS: { id: Section; label: string }[] = [
  { id: "chart", label: "Chart" },
  { id: "formats", label: "Formats" },
  { id: "guides", label: "Guides" },
  { id: "interactions", label: "Interactions" },
]

type Props = {
  open: boolean
  onClose: () => void
  // A draft carried across a cell remount, and where edits go.
  initialDraft: DrawDraft | null
  onDraftChange: (draft: DrawDraft) => void
  appearInPlace: boolean
  queries?: string[]
  tabs: QueryTab[]
  // What the cell saved, and the preset chart it resolves to.
  saved: DrawSettings
  effective: ChartConfig
  statements: (StatementRows | null)[]
  onSave: (next: DrawSettings, newVariables: DeclareEntry[]) => void
  // The values the cell's statements are sent now, to check a new variable.
  getDeclareEntries?: () => DeclareEntry[]
  telemetry?: ChartSettingsTelemetry
}

const NO_ENTRIES = (): DeclareEntry[] => []

/** A draw cell's settings: a preset chart, a component or a custom option. */
export const DrawSettingsDrawer: React.FC<Props> = ({
  open,
  onClose,
  initialDraft,
  onDraftChange,
  appearInPlace,
  tabs,
  queries: sql,
  saved,
  effective,
  statements,
  onSave,
  getDeclareEntries = NO_ENTRIES,
  telemetry,
}) => {
  const { color } = useTheme()
  const [draft, setDraft] = useState<DrawDraft>(
    () => initialDraft ?? draftOf(saved, effective, statements[0]?.columns),
  )
  const [activeIndex, setActiveIndex] = useState<number>(tabs[0]?.index ?? 0)
  const [saveAttempted, setSaveAttempted] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [section, setSection] = useState<Section>("chart")
  const [focusedFormat, setFocusedFormat] = useState<string>()
  // After a save attempt, interaction problems show as the user fixes them.
  const [interactionsChecked, setInteractionsChecked] = useState(false)
  const [serverProblems, setServerProblems] = useState<Partial<
    Record<VariableSlot, string>
  > | null>(null)
  const { quest } = useContext(QuestContext)
  const variables = useDeclaredVariables()
  const settings = useNotebookSettings()
  const visual = draft.kind === "component" ? draft.visual : null
  const visualSource = visual?.source ?? 0
  const visualColumns = statements[visualSource]?.columns ?? []
  const colourRole =
    visual && isHierarchyVisual(visual.type)
      ? "change"
      : visual && (visual.type === "stat" || hasVisualBaseColor(visual.type))
        ? "value"
        : undefined
  const colourMapping =
    visual && colourRole
      ? visualColumnsOf(visual, visualColumns)[colourRole]
      : undefined
  const colourColumn = visualColumns.find(
    ({ name, type }) =>
      name === colourMapping && formatTargetOf(type) === "number",
  )?.name
  useEffect(() => {
    if (focusedFormat !== undefined && focusedFormat !== colourColumn)
      setFocusedFormat(undefined)
  }, [focusedFormat, colourColumn])
  const { columns, samples } = useMemo(
    () =>
      columnsAndSamplesOf(
        statements,
        section === "formats" && colourColumn !== undefined
          ? { source: visualSource, column: colourColumn }
          : undefined,
      ),
    [statements, section, visualSource, colourColumn],
  )
  // Mounting already open means a remount mid-session: keep the draft.
  const wasOpenRef = useRef(open)

  const updateDraft = useCallback(
    (next: DrawDraft) => {
      setDraft(next)
      setSaveError(null)
      onDraftChange(next)
    },
    [onDraftChange],
  )

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!justOpened) return
    updateDraft(draftOf(saved, effective, statements[0]?.columns))
    setActiveIndex(tabs[0]?.index ?? 0)
    setSaveAttempted(false)
    setSection("chart")
    setFocusedFormat(undefined)
    setInteractionsChecked(false)
    setServerProblems(null)
  }, [open, saved, effective, statements, tabs, updateDraft])

  const dismiss = useCallback(
    (method: SettingsDismissMethod) => {
      telemetry?.onCancel?.(method)
      onClose()
    },
    [telemetry, onClose],
  )

  const queryCount = Math.max(
    draft.chart.queries.length,
    statements.length,
    (tabs.at(-1)?.index ?? -1) + 1,
  )
  const queries = useMemo(
    () =>
      sql ??
      Array.from(
        { length: queryCount },
        (_, i) => tabs.find((t) => t.index === i)?.query ?? "",
      ),
    [sql, queryCount, tabs],
  )
  const standalone = draft.chart.singleQuery
  const guideOnly = guideOnlyMask(draft, queries.length)
  const seriesTabs = tabs.filter(
    (t) =>
      draft.chart.queries[t.index]?.type !== "events" &&
      guideOnly[t.index] !== "1",
  )
  const anchorTab =
    standalone === undefined
      ? seriesTabs[0]
      : tabs.find((t) => t.index === standalone)
  const anchorIndex = standalone ?? anchorTab?.index ?? 0
  const { overlayTabs, projectedQueries, controlQueries } = useMemo(() => {
    const anchorX = draft.chart.xColumn ?? anchorTab?.inferredX ?? null
    const anchorKind = xRoleOf(anchorTab?.columns ?? [], anchorX)
    const projectedQueries = [...draft.chart.queries]
    const overlayTabs = tabs.map((tab) => {
      if (draft.chart.queries[tab.index]?.type === "events")
        return { ...tab, compatible: anchorKind === "temporal" }
      const placement = placeQuery(anchorTab, draft.chart.xColumn, tab, {
        chart: draft.authoredQueries[tab.index] ?? tab.inferredChart,
        rows: statements[tab.index]?.rows ?? [],
      })
      if (!draft.authoredQueries[tab.index] && projectedQueries[tab.index])
        projectedQueries[tab.index] = placement.inferredChart
      return { ...tab, ...placement }
    })
    return {
      overlayTabs,
      projectedQueries,
      controlQueries: queriesForControls(projectedQueries, guideOnly),
    }
  }, [
    anchorTab,
    draft.chart.queries,
    draft.chart.xColumn,
    draft.authoredQueries,
    guideOnly,
    tabs,
    statements,
  ])
  const chartControls = useMemo(
    () => ({ ...draft.chart, queries: controlQueries }),
    [draft.chart, controlQueries],
  )
  const mainQuery = projectedQueries[anchorIndex]
  const anchorColumns =
    statements[anchorIndex]?.columns ?? anchorTab?.columns ?? []
  const ownType =
    mainQuery?.type === "rangeBar" && draft.rangeKind !== undefined
      ? draft.rangeKind === "temporal"
      : Boolean(
          mainQuery &&
            drawsAlone({
              type: mainQuery.type,
              columns: anchorColumns,
              roles: mainQuery.range,
            }),
        )
  const timelineSelected = mainQuery?.type === "rangeBar" && ownType
  const single = standalone ?? (ownType ? anchorIndex : undefined)
  const tabAt = (index: number) => overlayTabs.find((t) => t.index === index)
  const fieldTabs =
    single !== undefined
      ? overlayTabs
          .filter((t) => t.index === single)
          .map((t) => ({ ...t, compatible: true }))
      : overlayTabs.filter((t) => t.compatible)
  const excluded =
    single === undefined ? overlayTabs.filter((t) => !t.compatible) : []
  const fieldIndex =
    single ??
    fieldTabs.find((t) => t.index === activeIndex)?.index ??
    fieldTabs[0]?.index ??
    0
  const statementResults = useMemo(
    () =>
      statements.flatMap((statement, index) =>
        statement
          ? [
              {
                type: "dql" as const,
                query: queries[index] ?? "",
                statementIndex: index,
                columns: statement.columns,
                dataset: statement.rows as QueryExecResult["dataset"],
                count: statement.rows.length + (statement.partial ? 1 : 0),
              },
            ]
          : [],
      ),
    [statements, queries],
  )
  const previews = useMemo(() => {
    if (!open || section !== "chart" || draft.kind !== "chart") return
    const results = successResults(statementResults)
    const { chart, renderQueries } = resolveDraw(
      queries,
      results,
      single === chartControls.singleQuery
        ? chartControls
        : { ...chartControls, singleQuery: single },
    )
    const pie = renderQueries.find(({ type }) => type === "pie")
    return {
      pie: pie && pieColorPreviews(pie, color),
      series: seriesColorPreviews(chart, renderQueries, color),
    }
  }, [
    open,
    section,
    draft.kind,
    chartControls,
    queries,
    statementResults,
    single,
    color,
  ])
  const builtInType =
    draft.visual?.type ??
    (timelineSelected ? "gantt" : (mainQuery?.type ?? "line"))
  const selectedType = draft.kind === "custom" ? "custom" : builtInType
  const supportsGuides =
    draft.kind === "chart"
      ? selectedType !== "pie"
      : draft.kind === "component" &&
        [
          "stateTimeline",
          "footprint",
          "volumeProfile",
          "liquidityHeatmap",
        ].includes(selectedType)
  const selectedLabel = visualizationOptions.find(
    (option) => option.value === selectedType,
  )?.label
  const slotColors = (index: number) => {
    const query = draft.chart.queries[index]
    return {
      colorScale: query?.colorScale,
      seriesColors: query?.seriesColors,
      categoryColors: query?.categoryColors,
      roleColors: query?.roleColors,
    }
  }
  const inferredWithColors = (index: number): QueryChart | null => {
    const inferred = tabAt(index)?.inferredChart
    const saved = draft.chart.queries[index]
    const colors = slotColors(index)
    // Restore inferred mappings and keep inactive choices in their original slot.
    if (!Object.values(colors).some(Boolean)) return inferred ?? null
    return inferred ? { ...inferred, ...colors } : (saved ?? null)
  }
  const choosePreset = (
    type: ChartType,
    index: number,
    timeline = false,
    forceSingle = false,
  ) => {
    const tab = tabAt(index)
    const columns = tab?.columns ?? statements[index]?.columns ?? []
    const prev = (forceSingle ? mainQuery : undefined) ??
      projectedQueries[index] ??
      tab?.inferredChart ?? { type: "line" as const, yColumns: [] }
    const laneColumns = columns.filter(
      (column) => classifyColumn(column) === "categorical",
    )
    const xColumn = forceSingle
      ? draft.chart.xColumn
      : timeline
        ? (laneColumns.find((column) => column.name === draft.chart.xColumn)
            ?.name ?? (laneColumns.length === 1 ? laneColumns[0].name : null))
        : index === anchorIndex
          ? draft.chart.xColumn
          : (tab?.xColumn ?? null)
    const patch = chartTypePatch(
      type,
      prev,
      columns,
      xColumn ?? tab?.inferredX ?? null,
    )
    const changes: Partial<QueryChart> = { ...patch, enabled: undefined }

    if (!forceSingle && type === "rangeBar") {
      const group = columns.filter(
        (column) =>
          classifyColumn(column) === (timeline ? "temporal" : "numeric"),
      )
      if (
        timeline ||
        !group.some(
          (column) => column.name === (changes.range ?? prev.range)?.start,
        )
      ) {
        changes.range = guessRoleColumns(
          "rangeBar",
          group,
          null,
        ) as QueryChart["range"]
      }
    }
    changes.name = nameAfterEdit(projectedQueries[index], {
      ...prev,
      ...changes,
    })
    const alone =
      forceSingle || timeline || ["pie", "heatmap", "boxplot"].includes(type)
    const chart = { ...draft.chart, queries: [...draft.chart.queries], xColumn }
    if (alone) chart.singleQuery = index
    else delete chart.singleQuery
    const next = { ...prev, ...changes }
    delete next.enabled
    const movesSource = forceSingle && index !== standalone
    if (movesSource) Object.assign(next, slotColors(index))
    const edits: PresetQueryEdit[] = [
      movesSource ? { index } : { index, patch: changes },
    ]
    chart.queries[index] = next
    if (
      alone &&
      index !== standalone &&
      standalone !== undefined &&
      standalone < queries.length
    ) {
      chart.queries[standalone] = inferredWithColors(standalone)
      edits.push({ index: standalone })
    }
    if (!alone && index !== anchorIndex && mainQuery && ownType) {
      chart.queries[anchorIndex] = inferredWithColors(anchorIndex)
      edits.push({ index: anchorIndex })
    }
    telemetry?.onTypeChange?.(prev.type, type)
    setActiveIndex(index)
    updateDraft({
      ...editPreset(draft, chart, edits),
      kind: "chart",
      visual: null,
      rangeKind:
        type === "rangeBar" ? (timeline ? "temporal" : "numeric") : undefined,
      pendingPieIndex: !patch && type === "pie" ? index : undefined,
    })
  }
  const switchPresetSource = (index: number | undefined) => {
    if (index === standalone) return
    const chart = { ...draft.chart }
    const selected = index === undefined ? seriesTabs[0] : tabAt(index)
    if (
      selected &&
      chart.xColumn !== null &&
      !selected.columns.some(({ name }) => name === chart.xColumn)
    )
      chart.xColumn = selected.xColumn
    if (index === undefined) {
      delete chart.singleQuery
    } else {
      chart.singleQuery = index
      if (!selected) chart.xColumn = null
    }
    setActiveIndex(index ?? selected?.index ?? 0)
    updateDraft({
      ...draft,
      chart,
      chartEdited: true,
      presetFieldsEdited: true,
      rangeKind: undefined,
    })
  }
  const chooseVisualization = (value: string) => {
    if (value === selectedType) return
    if (value === "custom") {
      updateDraft({ ...draft, kind: "custom" })
      return
    }
    if (draft.kind === "custom" && value === builtInType) {
      updateDraft({ ...draft, kind: draft.visual ? "component" : "chart" })
      return
    }
    const index = draft.visual ? (draft.visual.source ?? 0) : fieldIndex
    if ((VISUAL_TYPES as readonly string[]).includes(value)) {
      const type = value as VisualType
      if (
        draft.visual &&
        ((isHierarchyVisual(draft.visual.type) && isHierarchyVisual(type)) ||
          (isNodeVisual(draft.visual.type) && isNodeVisual(type)))
      ) {
        updateDraft({
          ...draft,
          kind: "component",
          visual: { ...draft.visual, type },
        })
        return
      }
      const columns = statements[index]?.columns ?? tabAt(index)?.columns ?? []
      const visual =
        type === "stat"
          ? { type, statSeries: { calculation: "latest" as const } }
          : type === "map"
            ? { type, mapMode: "countries" as const }
            : type === "footprint"
              ? { type, footprintTrades: {} }
              : { type }
      const mapped = visualColumnsOf(visual, columns)
      updateDraft({
        ...draft,
        kind: "component",
        visual: {
          ...visual,
          source: index,
          ...(Object.keys(mapped).length ? { columns: mapped } : {}),
          ...(type === "orderBook"
            ? {
                book: {
                  ...(columns.some((c) => c.name === "side")
                    ? { side: "side" }
                    : {}),
                },
              }
            : {}),
        },
      })
    } else {
      const alone = ["pie", "heatmap", "boxplot", "gantt"].includes(value)
      const keepSource =
        !alone && !ownType && standalone !== undefined && draft.kind === "chart"
      choosePreset(
        value === "gantt" ? "rangeBar" : (value as ChartType),
        alone || keepSource ? index : (seriesTabs[0]?.index ?? 0),
        value === "gantt",
        keepSource,
      )
    }
  }
  const interactionProblems = interactionsChecked
    ? (interactionErrors(draft, variables, saved.interactions, settings) ??
      serverProblems)
    : null

  const pieSource =
    draft.kind === "chart" && mainQuery?.type === "pie"
      ? anchorIndex
      : undefined
  const clickSource = visual
    ? visualSource
    : draft.kind === "chart"
      ? single
      : undefined
  const click = draft.interactions?.click
  // A combined chart's click reads the statements it draws marks from.
  const combinedClick =
    draft.kind === "chart" &&
    clickSource === undefined &&
    (click !== undefined || section === "interactions")
  const clickSources = useMemo(
    () =>
      combinedClick
        ? clickSourcesOf(queries, statementResults, chartControls)
        : undefined,
    [combinedClick, queries, statementResults, chartControls],
  )
  const clickColumns =
    clickSource !== undefined
      ? (statements[clickSource]?.columns ?? tabAt(clickSource)?.columns ?? [])
      : clickSources
        ? columnsAndSamplesOf(
            statements.map((statement, index) =>
              clickSources.includes(index) ? statement : null,
            ),
          ).columns
        : columns
  const clickSourceKnown =
    clickSource === undefined
      ? statements.length > 0 &&
        queries.every((_, index) => statements[index] != null)
      : statements[clickSource] != null || tabAt(clickSource) !== undefined
  const clickColumnWarning =
    (pieSource !== undefined || clickSourceKnown) &&
    click?.column &&
    !clickColumns.some(({ name }) => name === click.column)
      ? `Column "${click.column}" is unavailable in ${pieSource === undefined ? "the chart results" : "the Pie source"}.`
      : undefined
  const savedClick = saved.interactions?.click
  const clickEdited =
    click?.column !== savedClick?.column ||
    click?.variable !== savedClick?.variable ||
    draft.created.click !== undefined
  // A saved binding can predate explicit column selection.
  const clickColumnRequired =
    click !== undefined && !click.column && clickEdited
  const clickColumnInvalid =
    clickColumnRequired || (clickColumnWarning !== undefined && clickEdited)
  const clickColumnProblem =
    clickColumnWarning ??
    (clickColumnRequired && interactionsChecked && !interactionProblems
      ? clickColumns.length > 0
        ? "Choose a column."
        : "Run the query to choose a column."
      : undefined)
  const interactionProps: React.ComponentProps<typeof InteractionsEditor> = {
    draft,
    onChange: ({ interactions, created }) => {
      setServerProblems(null)
      updateDraft({ ...draft, interactions, created })
    },
    variables,
    columns: clickColumns,
    clickColumnProblem: clickColumnProblem
      ? {
          message: clickColumnProblem,
          invalid: interactionsChecked && clickColumnInvalid,
        }
      : undefined,
    clickTarget: "item",
    errors: interactionProblems,
  }

  // A save that waits on the database check belongs to this session, and
  // to the draft and variables it checked.
  const variablesKey = useMemo(() => JSON.stringify(variables), [variables])
  const session = useDraftSession({
    open,
    config: saved,
    sameConfig: sameDrawSettings,
    inputs: [draft, variablesKey, settings.timeRange, clickColumnInvalid],
    live: {
      draft,
      variables,
      settings,
      saved,
      overlayTabs,
      telemetry,
      onSave,
      onClose,
      clickColumnInvalid,
      chartControls,
      fieldTabs,
      supportsGuides,
    },
  })

  const commit = async (): Promise<void> => {
    const ticket = session.begin()
    const {
      draft: original,
      variables,
      settings,
      saved: { interactions: savedInteractions },
      clickColumnInvalid,
      chartControls,
      fieldTabs,
      supportsGuides,
    } = session.read()
    const draft = supportsInteractions(original)
      ? original
      : { ...original, interactions: undefined }
    if (draft.kind === "chart") {
      const problem = chartSaveProblem(
        chartControls,
        draft.pendingPieIndex,
        fieldTabs,
      )
      if (problem) {
        telemetry?.onSaveBlocked?.(problem.reason)
        setSaveAttempted(true)
        setActiveIndex(problem.index)
        setSection("chart")
        return
      }
    }
    setInteractionsChecked(true)
    if (
      clickColumnInvalid ||
      interactionErrors(draft, variables, savedInteractions, settings)
    ) {
      setSection("interactions")
      return
    }
    // New variables join every query of the notebook: the server checks them.
    if (newVariablesInUse(draft).length > 0) {
      const server = await session.wait(
        ticket,
        serverInteractionErrors(draft, getDeclareEntries(), (q) =>
          quest.validateQuery(q),
        ),
      )
      if (!session.isLive(ticket)) return
      // Edited, or the variables changed, while the database checked: check
      // again.
      if (!session.isCurrent(ticket)) return commit()
      setServerProblems(server)
      if (server) {
        setSection("interactions")
        return
      }
    }
    // Only what the user changed is saved; the rest stays as saved.
    const {
      saved,
      overlayTabs,
      telemetry: track,
      onSave,
      onClose,
    } = session.read()
    const result = settingsOf(original, saved, overlayTabs)
    if (!result.ok) {
      setSaveError(result.error)
      setSection(
        result.error.startsWith("Guide ") && supportsGuides
          ? "guides"
          : "chart",
      )
      return
    }
    track?.onSave?.({
      ...savePayloadOf(draft.chart, overlayTabs),
      kind: draft.kind,
    })
    onSave(result.settings, newVariablesInUse(draft))
    onClose()
  }

  return (
    <SettingsDrawerShell
      open={open}
      appearInPlace={appearInPlace}
      title="Chart settings"
      dataHookBase="chart-settings"
      drawerWidth="44rem"
      onDismiss={dismiss}
      onCommit={() => {
        if (!session.isBusy()) void commit()
      }}
      committing={session.busy}
      footerNote={
        saveError ? (
          <ValidationSummary role="alert">{saveError}</ValidationSummary>
        ) : saved.chartConfig.custom && draft.kind !== "custom" ? (
          <div role="status">
            <Text color="contentSecondary" size="xs">
              Saving {selectedLabel} will replace your custom configuration.
            </Text>
          </div>
        ) : undefined
      }
    >
      <SettingsTabs
        tabs={
          supportsGuides ? SECTIONS : SECTIONS.filter((s) => s.id !== "guides")
        }
        active={section}
        onChange={(next) => {
          if (next !== "formats") setFocusedFormat(undefined)
          setSection(next)
        }}
        ariaLabel="Chart settings sections"
      />

      {section === "interactions" && !supportsInteractions(draft) && (
        <Text color="contentSecondary" size="sm">
          Click interactions are unavailable for this chart.
        </Text>
      )}

      {section === "interactions" && supportsInteractions(draft) && (
        <InteractionsEditor {...interactionProps} />
      )}

      {section === "guides" && supportsGuides && (
        <ChartCodeBoundary reloadNote="Reload to reopen chart settings.">
          <Suspense fallback={loadingSettings}>
            <GuideSettings
              draft={{ ...draft, chart: chartControls }}
              queries={queries}
              statements={statements}
              onChange={(references) => {
                updateDraft({
                  ...draft,
                  guidesEdited: true,
                  chart: { ...draft.chart, references },
                })
              }}
            />
          </Suspense>
        </ChartCodeBoundary>
      )}
      {section === "formats" && draft.kind === "custom" && (
        <Text color="contentSecondary" size="sm">
          Custom charts use the tooltip and axis formats in their chart option.
          Column formats are kept for grid results, presets, and components.
        </Text>
      )}

      {section === "formats" && draft.kind !== "custom" && (
        <ColumnFormatsEditor
          formats={draft.formats}
          onChange={(formats) => updateDraft({ ...draft, formats })}
          columns={columns}
          samples={samples}
          cellVisuals={false}
          colourColumn={colourColumn}
          previewColumn={
            focusedFormat === colourColumn ? focusedFormat : undefined
          }
        />
      )}

      {section === "chart" && (
        <>
          <Field as="div">
            <FieldLabel>Chart type</FieldLabel>
            <SettingsSelect
              name="visualization"
              ariaLabel="Chart type"
              value={selectedType}
              onValueChange={chooseVisualization}
              options={visualizationOptions}
            />
          </Field>
          {draft.kind === "chart" &&
            (single !== undefined || queries.length > 1) && (
              <SourceSelect
                label="Source"
                queries={queries}
                value={single ?? anchorIndex}
                includes={(index) =>
                  draft.chart.queries[index]?.type !== "events"
                }
                combined={
                  ownType
                    ? undefined
                    : {
                        selected: single === undefined,
                        select: () => switchPresetSource(undefined),
                      }
                }
                onChange={(index) =>
                  ownType && mainQuery
                    ? choosePreset(
                        mainQuery.type,
                        index,
                        !!timelineSelected,
                        true,
                      )
                    : switchPresetSource(index)
                }
              />
            )}
          {draft.kind === "chart" && excluded.length > 0 && (
            <Text color="contentSecondary" size="xs">
              {excluded.map((t) => queryLabel(t.index)).join(", ")} cannot share
              this X-axis.
            </Text>
          )}
          {draft.kind === "chart" && single !== undefined && !tabAt(single) && (
            <Text color="statusWarning" size="xs">
              {queryLabel(single)} has no result rows.
            </Text>
          )}
          {draft.kind === "chart" && (
            <PresetChartFields
              initialChart={draft.initialChart}
              seriesColorPreviews={previews?.series}
              pieCategoryPreviews={previews?.pie}
              timeline={timelineSelected}
              tabs={fieldTabs}
              draft={chartControls}
              pendingPieIndex={draft.pendingPieIndex}
              onChange={(chart, pendingPieIndex, queryEdit) => {
                if (chart === chartControls) {
                  updateDraft({ ...draft, pendingPieIndex })
                  return
                }
                // Keep the temporary checkbox state out of the series override.
                const queries = chart.queries.map((q, i) => {
                  if (q === chartControls.queries[i])
                    return draft.chart.queries[i]
                  if (
                    q?.enabled === false &&
                    chartControls.queries[i] !== projectedQueries[i]
                  ) {
                    const { enabled: _guideOnly, ...edited } = q
                    return edited
                  }
                  return q
                })
                updateDraft({
                  ...editPreset(
                    draft,
                    { ...chart, queries },
                    queryEdit ? [queryEdit] : [],
                  ),
                  presetFieldsEdited: true,
                  pendingPieIndex,
                })
              }}
              activeIndex={fieldIndex}
              onActiveIndexChange={setActiveIndex}
              saveAttempted={saveAttempted}
              telemetry={telemetry}
              onScatterColorScalesChange={(scales) => {
                const chart = { ...draft.chart }
                if (scales) chart.scatterColorScales = scales
                else delete chart.scatterColorScales
                updateDraft({ ...draft, chart })
              }}
            />
          )}

          {draft.kind === "component" && draft.visual && (
            <ComponentSettings
              queries={queries}
              visual={draft.visual}
              statements={statements}
              onChange={(visual) => updateDraft({ ...draft, visual })}
              colorRulesColumn={colourColumn}
              onEditColorRules={(column) => {
                setFocusedFormat(column)
                setSection("formats")
              }}
            />
          )}

          {draft.kind === "custom" && (
            <ChartCodeBoundary reloadNote="Reloading drops the changes not saved in this drawer.">
              <Suspense fallback={loadingSettings}>
                <CustomOptionSettings
                  json={draft.customJson}
                  statements={statements}
                  statementCount={queries.length}
                  onChange={(customJson) =>
                    updateDraft({ ...draft, customJson })
                  }
                />
              </Suspense>
            </ChartCodeBoundary>
          )}
        </>
      )}
    </SettingsDrawerShell>
  )
}
