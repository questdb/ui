import React, {
  useEffect,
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
import type { VisualReportSource } from "../renderReports"
import { DrawOutcomePane } from "../DrawOutcomePane"
import { datasetPick } from "./buildCustomOption"
import { ensureMaps, isMapLoaded, mapsUsedBy } from "./maps"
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
  // The option drawn, for the click: a dataset-bound series' marks are rows
  // of a statement, drawn from the column its encoding names.
  const drawnRef = useRef<{
    option: Record<string, unknown>
    statements: (StatementRows | null)[]
  } | null>(null)
  const chartEvents = useMemo(
    () => ({
      ...events,
      ...(events?.click
        ? {
            click: (payload: unknown, instance: EChartsType) => {
              const drawn = drawnRef.current
              const { seriesIndex, value } = payload as {
                seriesIndex?: unknown
                value?: unknown
              }
              const pick =
                drawn && typeof seriesIndex === "number"
                  ? datasetPick(
                      drawn.option,
                      drawn.statements,
                      seriesIndex,
                      value,
                    )
                  : undefined
              events.click?.(
                pick ? { ...(payload as object), pick } : payload,
                instance,
              )
            },
          }
        : {}),
    }),
    [events],
  )
  const clickable = interactions?.click !== undefined
  const prepared = useMemo(
    () =>
      prepareCustomOption(rawOption, {
        colors: theme.color,
        statements,
        live,
        pickable: clickable,
      }),
    [rawOption, theme.color, statements, live, clickable],
  )
  const { built } = prepared
  useEffect(() => {
    drawnRef.current = { option: built.option, statements }
  }, [built, statements])
  const option = built.option as EChartsOption
  // Keyed by the map names, so a data refresh does not reload (or retry a
  // failed load of) the same maps.
  const neededMapsKey = useMemo(
    () => mapsUsedBy(built.option).join("\n"),
    [built],
  )
  const neededMaps = useMemo(
    () => (neededMapsKey === "" ? [] : neededMapsKey.split("\n")),
    [neededMapsKey],
  )
  const [mapStatus, setMapStatus] = useState<"loading" | "error" | "ready">(
    () => (neededMaps.every(isMapLoaded) ? "ready" : "loading"),
  )
  useEffect(() => {
    if (neededMaps.every(isMapLoaded)) {
      setMapStatus("ready")
      return
    }
    setMapStatus("loading")
    let cancelled = false
    void ensureMaps(neededMaps).then(
      () => !cancelled && setMapStatus("ready"),
      () => !cancelled && setMapStatus("error"),
    )
    return () => {
      cancelled = true
    }
  }, [neededMaps])

  // The renderer applied this option: what the pane needs to choose between
  // the chart and its empty state. The report says only that it was applied.
  const [observed, setObserved] = useState<{
    option: EChartsOption
    data: CustomRenderData
  }>()
  const lastObserved = useRef<EChartsOption | undefined>(undefined)
  const onOptionApplied = useCallback(
    (instance: EChartsType) => {
      if (lastObserved.current === option) return
      const data = customRenderData(instance, built.plots ?? [])
      lastObserved.current = option
      setObserved({ option, data })
    },
    [built.plots, option],
  )
  const { outcome, partial, bindingProblems, graphicGaps, render } = useMemo(
    () =>
      customDraw({
        prepared,
        statements,
        statementErrors,
        mapStatus,
        materialized: observed?.option === option ? observed.data : undefined,
      }),
    [prepared, statements, statementErrors, mapStatus, observed, option],
  )
  useReportOutcome(bufferId, cellId, "custom", outcome, undefined, reportSource)

  if (!render) return <DrawOutcomePane outcome={outcome} />
  const notices = [...bindingProblems, ...graphicGaps, ...partial]
  return (
    <>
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
