import type { NotebookCell, SingleQueryResult } from "../../store/notebook"
import {
  getQueriesFromText,
  normalizeQueryText,
} from "../../scenes/Editor/Monaco/utils"
import { supportsVisualClick } from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import {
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
  if (config?.visual || config?.custom || !shown.length)
    return next.interactions

  const statements = getQueriesFromText(next.value)
  const currentResults = shown.flatMap((result, statementIndex) =>
    result.type === "dql" &&
    statements[statementIndex] !== undefined &&
    normalizeQueryText(result.query) ===
      normalizeQueryText(statements[statementIndex])
      ? [{ ...toExecResult(result), statementIndex }]
      : [],
  )
  const { effectiveConfig, tabs } = resolveDraw(
    statements,
    currentResults,
    config,
  )
  const source =
    config?.singleQuery ??
    tabs.find(
      ({ index }) =>
        effectiveConfig.queries[index]?.type !== "events" &&
        !isGuideOnly(config, index, statements.length),
    )?.index ??
    0
  const columns = tabs.find(({ index }) => index === source)?.columns
  if (
    effectiveConfig.queries[source]?.type === "pie" &&
    columns &&
    !columns.some(({ name }) => name === click.column)
  )
    invalid(`Column "${click.column}" is unavailable in the Pie source.`)
  return next.interactions
}
