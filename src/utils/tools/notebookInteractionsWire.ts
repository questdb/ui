import type { NotebookCell, SingleQueryResult } from "../../store/notebook"
import {
  getQueriesFromText,
  normalizeQueryText,
} from "../../scenes/Editor/Monaco/utils"
import { supportsVisualClick } from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import {
  clickSourcesOf,
  isGuideOnly,
  resolveDraw,
  toExecResult,
} from "../../scenes/Editor/Notebook/DrawCanvas/drawCanvasUtils"
import { NotebookToolError } from "../notebooks/notebookToolError"

type CellClickSettings = Pick<
  NotebookCell,
  "mode" | "chartConfig" | "interactions" | "value"
>

export const chartClickSettingsFor = (
  next: CellClickSettings,
  saved: NotebookCell | undefined,
  shown: SingleQueryResult[],
) => {
  const click = next.interactions?.click
  if (!click || next.mode !== "draw") return next.interactions

  const visualType = next.chartConfig?.visual?.type
  const savedClick = saved?.interactions?.click
  if (
    saved?.mode === "draw" &&
    click.variable === savedClick?.variable &&
    click.column === savedClick.column
  ) {
    // Unrelated edits can carry forward legacy click bindings. Switching to a
    // visualization without click support clears the old chart binding.
    return supportsVisualClick(visualType) ||
      visualType === saved.chartConfig?.visual?.type
      ? next.interactions
      : undefined
  }

  const invalid = (message: string): never => {
    throw new NotebookToolError("validation", message)
  }
  if (!supportsVisualClick(visualType))
    invalid("This chart type does not support click bindings.")
  if (!click.column?.trim())
    invalid("Choose a result column for the chart click binding.")
  const config = next.chartConfig
  if (!shown.length) return next.interactions

  const statements = getQueriesFromText(next.value)
  const currentResults = shown.flatMap((result, statementIndex) =>
    result.type === "dql" &&
    statements[statementIndex] !== undefined &&
    normalizeQueryText(result.query) ===
      normalizeQueryText(statements[statementIndex])
      ? [{ ...toExecResult(result), statementIndex }]
      : [],
  )
  let singleSource = config?.visual ? (config.visual.source ?? 0) : undefined
  // A combined preset chart: only the statements it draws marks from.
  let drawnSources: number[] | undefined
  let pie = false
  if (!config?.visual && !config?.custom) {
    const { effectiveConfig, tabs } = resolveDraw(
      statements,
      currentResults,
      config,
    )
    const anchor =
      config?.singleQuery ??
      tabs.find(
        ({ index }) =>
          effectiveConfig.queries[index]?.type !== "events" &&
          !isGuideOnly(config, index, statements.length),
      )?.index ??
      0
    pie = effectiveConfig.queries[anchor]?.type === "pie"
    singleSource = pie ? anchor : config?.singleQuery
    if (singleSource === undefined)
      drawnSources = clickSourcesOf(statements, currentResults, config)
  }
  const sources = singleSource === undefined ? drawnSources : [singleSource]
  const sourceResults = sources
    ? currentResults.filter(({ statementIndex }) =>
        sources.includes(statementIndex),
      )
    : currentResults
  const allSourcesKnown =
    singleSource === undefined
      ? currentResults.length > 0 && currentResults.length === statements.length
      : sourceResults.length === 1
  if (
    allSourcesKnown &&
    !sourceResults.some(({ columns }) =>
      columns.some(({ name }) => name === click.column),
    )
  ) {
    const place = pie ? "the Pie source" : "the chart results"
    invalid(`Column "${click.column}" is unavailable in ${place}.`)
  }
  return next.interactions
}
