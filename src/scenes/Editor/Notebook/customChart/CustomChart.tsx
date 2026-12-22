import React, {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { EChartsOption, EChartsType } from "echarts"
import styled, { useTheme } from "styled-components"
import type { CellInteractions } from "../../../../store/notebook"
import {
  ChartRenderer,
  type ChartEventHandler,
} from "../CellChart/ChartRenderer"
import type { StatementRows } from "../visuals/statementRows"
import { useReportOutcome } from "../drawOutcome"
import type { RenderProblem, VisualReportSource } from "../renderReports"
import { DrawOutcomePane } from "../DrawOutcomePane"
import { datasetClick, type BuiltCustomOption } from "./buildCustomOption"
import { mapsUsedBy } from "./maps"
import { useMapStatus } from "./useMapStatus"
import { prepareCustomOption } from "./prepareCustomOption"
import { customDraw } from "./customOutcome"
import { customRenderData, type CustomRenderData } from "./customRenderData"
import { resetChartZoom } from "../cellVirtualization/chartZoomStore"

const PartialNotice = styled.div`
  height: 2.8rem;
  padding: 0.5rem 1rem;
  overflow: auto;
  color: ${({ theme }) => theme.color.contentPrimary};
`

type Props = {
  bufferId: number
  cellId: string
  rawOption: Record<string, unknown>
  freshness?: (indexes: number[]) => React.ReactNode
  reportSource?: VisualReportSource
  statements: (StatementRows | null)[]
  // Each statement's error, null for one that succeeded.
  statementErrors?: (string | null)[]
  live: boolean
  isFocused: boolean
  interactions?: CellInteractions
  events?: Record<string, ChartEventHandler>
  onInstance?: React.ComponentProps<typeof ChartRenderer>["onInstance"]
}

/** Draws an agent-written ECharts option over the cell's statements. */
export const CustomChart = ({
  bufferId,
  cellId,
  rawOption,
  freshness,
  reportSource,
  statements,
  statementErrors,
  live,
  isFocused,
  interactions,
  events,
  onInstance,
}: Props) => {
  const theme = useTheme()
  const zoomScope = useMemo(() => ({ bufferId, cellId }), [bufferId, cellId])
  // The option's content, so a save that leaves it unchanged (a new object
  // with the same JSON) keeps the chart's zoom.
  const optionKey = useMemo(() => JSON.stringify(rawOption), [rawOption])
  // An edited option opens on its own zoom windows, as a new chart would.
  const drawnKey = useRef(optionKey)
  useLayoutEffect(() => {
    if (drawnKey.current === optionKey) return
    drawnKey.current = optionKey
    resetChartZoom(zoomScope, { localOnly: true })
  }, [optionKey, zoomScope])
  // Resolve a click against the option and statement rows applied together.
  const drawnRef = useRef<{
    frame: symbol
    built: BuiltCustomOption
    statements: (StatementRows | null)[]
  } | null>(null)
  const [clickProblem, setClickProblem] = useState<{
    frame: symbol
    problem: RenderProblem
  }>()
  const chartEvents = useMemo(
    () => ({
      ...events,
      ...(events?.click
        ? {
            click: (payload: unknown, instance: EChartsType) => {
              const drawn = drawnRef.current
              const { seriesIndex, value, componentType } = payload as {
                seriesIndex?: unknown
                value?: unknown
                componentType?: unknown
              }
              const click =
                drawn && typeof seriesIndex === "number"
                  ? datasetClick(
                      drawn.built.option,
                      drawn.statements,
                      seriesIndex,
                      value,
                      componentType === "series"
                        ? drawn.built.tupleSources
                        : undefined,
                    )
                  : undefined
              if (drawn && click && "blocked" in click) {
                setClickProblem(
                  click.ambiguous
                    ? {
                        frame: drawn.frame,
                        problem: {
                          path: `series[${seriesIndex}].dataset`,
                          message:
                            "The clicked mark matches more than one SQL row. Include columns that uniquely identify each row in the dataset source.",
                          severity: "warning",
                        },
                      }
                    : undefined,
                )
                return
              }
              setClickProblem(undefined)
              events.click?.(
                click && "pick" in click
                  ? { ...(payload as object), pick: click.pick }
                  : payload,
                instance,
              )
            },
          }
        : {}),
    }),
    [events],
  )
  const clickable = interactions?.click !== undefined
  const { prepared, frame } = useMemo(
    () => ({
      prepared: prepareCustomOption(rawOption, {
        colors: theme.color,
        statements,
        live,
        pickable: clickable,
      }),
      frame: Symbol(),
    }),
    [rawOption, theme.color, statements, live, clickable],
  )
  const { built } = prepared
  const option = built.option as EChartsOption
  const neededMaps = useMemo(() => mapsUsedBy(built.option), [built])
  const mapStatus = useMapStatus(neededMaps)

  // The renderer applied this option: what the pane needs to choose between
  // the chart and its empty state. The report says only that it was applied.
  const [observed, setObserved] = useState<{
    option: EChartsOption
    data: CustomRenderData
  }>()
  const lastObserved = useRef<EChartsOption | undefined>(undefined)
  const onOptionApplied = useCallback(
    (instance: EChartsType) => {
      drawnRef.current = { frame, built, statements }
      if (lastObserved.current === option) return
      const data = customRenderData(instance, built.plots ?? [])
      lastObserved.current = option
      setObserved({ option, data })
    },
    [built, option, statements, frame],
  )
  const { outcome, partial, bindingProblems, graphicGaps, render } = useMemo(
    () =>
      customDraw({
        prepared,
        statements,
        statementErrors,
        mapStatus,
        materialized: observed?.option === option ? observed.data : undefined,
        clickProblem:
          clickProblem?.frame === frame ? clickProblem.problem : undefined,
      }),
    [
      prepared,
      statements,
      statementErrors,
      mapStatus,
      observed,
      option,
      clickProblem,
      frame,
    ],
  )
  useReportOutcome(bufferId, cellId, "custom", outcome, undefined, reportSource)

  if (!render) return <DrawOutcomePane outcome={outcome} />
  // Use only unambiguous, successful SQL bindings. The clock does not
  // estimate which rows arbitrary ECharts transforms or graphics drew.
  const plots = built.plots ?? []
  const bound =
    plots.length > 0 &&
    plots.every(
      (plot) =>
        !plot.inline &&
        !plot.missing &&
        plot.statements.length > 0 &&
        plot.statements.every((i) => statements[i]?.rows.length),
    )
  const sources = new Set(plots.flatMap((plot) => plot.statements))
  const timestamp =
    outcome.status === "drawn" &&
    observed?.option === option &&
    bound &&
    sources.size === 1 &&
    !built.graphicBindings?.length
      ? freshness?.([...sources])
      : null
  const notices = [...bindingProblems, ...graphicGaps, ...partial]
  return (
    <>
      {timestamp}
      {notices.length > 0 && (
        <PartialNotice role="status">
          {notices.map(({ message }) => message).join(" ")}
        </PartialNotice>
      )}
      <ChartRenderer
        option={option}
        height={notices.length > 0 ? "calc(100% - 2.8rem)" : undefined}
        isFocused={isFocused}
        animate={!live}
        zoomScope={zoomScope}
        zoomable={false}
        fit
        events={chartEvents}
        onInstance={onInstance}
        onOptionApplied={onOptionApplied}
      />
    </>
  )
}
