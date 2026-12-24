import type { EChartsType } from "echarts"
import { bindMapHover } from "./mapHover"
import { CountryMatchStatus } from "./CountryMatchStatus"
import type { ChartReference } from "../CellChart/chartTypes"
import React, { useCallback, useEffect, useMemo } from "react"
import styled, { useTheme } from "styled-components"
import type { VisualConfig } from "../CellChart/chartTypes"
import type { CellInteractions } from "../../../../store/notebook"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import {
  ChartRenderer,
  type ChartEventHandler,
} from "../CellChart/ChartRenderer"
import { useReportOutcome } from "../drawOutcome"
import { DrawOutcomePane, GuideWarnings } from "../DrawOutcomePane"
import type { SetVariables } from "../interactions/chartInteractions"
import { pickLiteral, type Pick } from "../interactions/selection"
import type { StatementRows } from "./statementRows"
import { visualDraw } from "./visualOutcome"
import { OrderBook } from "./OrderBook"
import { fitGauge } from "./fitGauge"
import { StatTiles } from "./StatTiles"
import { Bullets } from "./Bullets"
import { PlanTree } from "./PlanTree"
import { UptimeBars } from "./UptimeBars"
import { MAP_NAMES } from "../customChart/maps"
import { useMapStatus } from "../customChart/useMapStatus"
import type { VisualReportSource } from "../renderReports"

const Fill = styled.div`
  height: 100%;
  min-height: 0;
`

const ChartWithNotice = styled.div`
  display: flex;
  flex-direction: column;
  > ${Fill} {
    flex: 1;
  }
  height: 100%;
  > [role="status"] {
    padding: 0.4rem 0.8rem;
  }
`

const WORLD = [MAP_NAMES[0]]
const NO_MAPS: string[] = []

type Props = {
  bufferId: number
  cellId: string
  references?: ChartReference[]
  visual: VisualConfig
  freshness?: React.ReactNode
  reportSource?: VisualReportSource
  statements: (StatementRows | null)[]
  statementErrors?: (string | null)[]
  formats: ColumnFormats
  interactions: CellInteractions | undefined
  clickVariableValues?: readonly string[]
  queriesKey?: string
  setVariables: SetVariables
  live: boolean
  isFocused: boolean
  events?: Record<string, ChartEventHandler>
  onInstance?: React.ComponentProps<typeof ChartRenderer>["onInstance"]
}

/** Draws a cell's visual (stat tiles, order book, gauge, …) from its statements. */
export const VisualCanvas = ({
  bufferId,
  cellId,
  visual,
  freshness,
  reportSource,
  references,
  statements,
  statementErrors,
  formats,
  interactions,
  clickVariableValues,
  queriesKey,
  setVariables,
  live,
  isFocused,
  events,
  onInstance,
}: Props) => {
  const [chartInstance, setChartInstance] = React.useState<EChartsType | null>(
    null,
  )
  const handleInstance = useCallback(
    (chart: EChartsType | null) => {
      setChartInstance(chart)
      onInstance?.(chart)
    },
    [onInstance],
  )
  useEffect(() => {
    if (visual.type === "map" && chartInstance && !chartInstance.isDisposed())
      return bindMapHover(chartInstance)
  }, [visual.type, chartInstance])
  const theme = useTheme()
  const zoomScope = useMemo(() => ({ bufferId, cellId }), [bufferId, cellId])
  const mapStatus = useMapStatus(visual.type === "map" ? WORLD : NO_MAPS)
  const click = interactions?.click
  const clickColumn = click?.column
  // What the visual shows, decided once: the pane draws it and the agent's
  // report carries it.
  const { outcome, read } = useMemo(
    () =>
      visualDraw({
        visual,
        references,
        statements,
        statementErrors,
        mapStatus,
        colors: theme.color,
        formats,
        clickColumn,
      }),
    [
      visual,
      references,
      statements,
      statementErrors,
      mapStatus,
      theme.color,
      formats,
      clickColumn,
    ],
  )
  useReportOutcome(bufferId, cellId, "visual", outcome, visual, reportSource)
  // What a click on an item of an HTML visual writes, and the click.
  const literalOf = useCallback(
    (pick: Pick) => pickLiteral(pick, clickColumn, statements),
    [clickColumn, statements],
  )
  const select = click
    ? (pick: Pick) => {
        const literal = literalOf(pick)
        if (literal !== undefined) setVariables({ [click.variable]: literal })
      }
    : undefined
  const pickable = click ? literalOf : undefined

  if (outcome.status !== "drawn" || !read)
    return <DrawOutcomePane outcome={outcome} />
  const shown = () => {
    switch (read.kind) {
      case "stat":
        return (
          <StatTiles
            read={read.read}
            visual={visual}
            formats={formats}
            queriesKey={queriesKey}
            selectedValues={click ? clickVariableValues : undefined}
            pickLiteral={pickable}
            onSelect={select}
          />
        )
      case "orderBook":
        return (
          <OrderBook
            read={read.read}
            formats={formats}
            animateDigits={visual.animateDigits}
            queriesKey={queriesKey}
            pickLiteral={pickable}
            onSelect={select}
          />
        )
      case "bullet":
        return <Bullets read={read.read} visual={visual} formats={formats} />
      case "planTree":
        return (
          <PlanTree tree={read.tree} scope={zoomScope} isFocused={isFocused} />
        )
      case "uptime":
        return (
          <UptimeBars
            read={read.read}
            visual={visual}
            pickLiteral={pickable}
            onSelect={select}
          />
        )
      case "echarts": {
        const chart = (
          <Fill>
            <ChartRenderer
              option={read.option}
              isFocused={isFocused}
              animate={!live}
              zoomScope={zoomScope}
              zoomable={false}
              fit={visual.type === "gauge" ? fitGauge : true}
              events={events}
              onInstance={handleInstance}
            />
          </Fill>
        )
        const warning =
          visual.type === "map" &&
          outcome.problems.find((p) => p.severity === "warning")
        return visual.type === "map" || read.guideWarnings.length > 0 ? (
          <ChartWithNotice>
            <GuideWarnings messages={read.guideWarnings} />
            {warning && (
              <CountryMatchStatus warning message={warning.message} />
            )}
            {chart}
          </ChartWithNotice>
        ) : (
          chart
        )
      }
    }
  }
  return (
    <>
      {(read.kind !== "echarts" || chartInstance) && freshness}
      {shown()}
    </>
  )
}
