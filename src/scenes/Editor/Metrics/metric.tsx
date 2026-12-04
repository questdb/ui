import React, {
  useContext,
  useEffect,
  useState,
  useMemo,
  useCallback,
} from "react"
import { Metric as MetricItem } from "../../../store/buffers"
import {
  compactSQL,
  durationTokenToDate,
  formatToISOIfNeeded,
  getSamplingRateForPeriod,
  hasData,
  MetricType,
} from "./utils"
import type {
  DateRange,
  LastNotNull,
  MetricsRefreshPayload,
  ResultType,
} from "./types"
import { widgets } from "./widgets"
import { QuestContext } from "../../../providers"
import * as QuestDB from "../../../utils/questdb"
import { getTableKind } from "../../../utils/questdb/types"
import { Graph } from "./graph"
import uPlot from "uplot"
import styled, { useTheme } from "styled-components"
import { Error, Palette, Trash } from "../../../components/icons"
import { useSelector } from "react-redux"
import { selectors } from "../../../store"
import { TableIcon } from "../../Schema/table-icon"
import {
  Box,
  ForwardRef,
  IconButton,
  IconWithTooltip,
  Popover,
  TableSelector,
  type TableOption,
} from "../../../components"

import { paletteHueForToken, paletteLabel } from "../../../theme/chartPalette"
import { ColorPalette } from "../../../components/ColorPalette"
import { metricColorTokens, toMetricColorToken } from "./metricColors"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"

const MetricInfoRoot = styled(Box).attrs({
  align: "center",
  justifyContent: "center",
})`
  background-color: ${({ theme }) => theme.color.surfaceRaised};
`

const StyledTableSelector = styled(TableSelector)`
  width: 100%;
  min-width: 0;

  input {
    width: 100%;
  }
`

export const Metric = ({
  dateFrom,
  dateTo,
  metric,
  onRemove,
  onTableChange,
  onColorChange,
}: DateRange & {
  metric: MetricItem
  onRemove: (metric: MetricItem) => void
  onTableChange: (metric: MetricItem, tableId: number) => void
  onColorChange: (metric: MetricItem, color: string) => void
}) => {
  const { quest } = useContext(QuestContext)
  const theme = useTheme()
  const [loading, setLoading] = useState(metric.tableId !== undefined)
  const [lastNotNull, setLastNotNull] = useState<number>()
  const [colorPickerOpen, setColorPickerOpen] = useState(false)
  const tableIdRef = React.useRef(metric.tableId)
  const dateFromRef = React.useRef(dateFrom)
  const dateToRef = React.useRef(dateTo)
  const dataRef = React.useRef<uPlot.AlignedData>([[], []])
  const tableNameRef = React.useRef<string | undefined>(undefined)
  const [hasError, setHasError] = useState(false)

  dateFromRef.current = dateFrom
  dateToRef.current = dateTo

  const tables = useSelector(selectors.query.getTables)

  const colorToken = toMetricColorToken(metric.color)

  const selectedTable = tables.find((t): boolean => t.id === metric.tableId)
  const tableName = selectedTable?.table_name
  tableNameRef.current = tableName

  const widgetConfig = widgets[metric.metricType]

  const fetchMetric = useCallback(async () => {
    setLoading(true)
    setHasError(false)
    try {
      const from = durationTokenToDate(dateFromRef.current)
      const to = durationTokenToDate(dateToRef.current)
      const fromIso = formatToISOIfNeeded(from)
      const toIso = formatToISOIfNeeded(to)

      const sampleBySeconds = getSamplingRateForPeriod(from, to)
      const responses = await Promise.all<
        | QuestDB.QueryResult<ResultType[MetricType]>
        | QuestDB.QueryResult<LastNotNull>
      >([
        quest.query<ResultType[MetricType]>(
          compactSQL(
            widgetConfig.getQuery({
              tableId: tableIdRef.current,
              sampleBySeconds,
              from: fromIso,
              to: toIso,
            }),
          ),
          { background: true },
        ),
      ])

      if (responses[0] && responses[0].type === QuestDB.Type.DQL) {
        const data = responses[0].data
        if (data.length > 0 || !from || !to || !sampleBySeconds) {
          // when data exists and chart parameters are known we use the
          // available data, otherwise produce zero line
          dataRef.current = widgetConfig.alignData(data)
        } else {
          // create zero commits/s chart
          const start = Date.parse(from)
          const end = Date.parse(to)
          const buckets = Math.floor((end - start) / 1000 / sampleBySeconds)
          const timestamps = Array.from(
            { length: buckets },
            (_, i) => (start / 1000 + i * sampleBySeconds) * 1000,
          )
          const values = new Array(buckets).fill(0)
          dataRef.current = [timestamps, values]
        }
      }

      if (responses[1] && responses[1].type === QuestDB.Type.DQL) {
        const lastNotNull = responses[1].data[0] as LastNotNull
        setLastNotNull(
          lastNotNull ? new Date(lastNotNull.created).getTime() : undefined,
        )
      }
    } catch (err) {
      console.error(err)
      setHasError(true)
    } finally {
      setLoading(false)
    }
  }, [tableName, widgetConfig, quest])

  const handleZoomToData = () => {
    if (lastNotNull) {
      // zoom to data
    }
  }

  const refreshMetricsData = () => {
    if (tableNameRef.current) {
      void fetchMetric()
    } else {
      dataRef.current = [[], []]
      setLoading(false)
    }
  }

  useEffect(() => {
    if (tableName) {
      tableNameRef.current = tableName
      tableIdRef.current = metric.tableId
      dataRef.current = [[], []]
      void fetchMetric()
    }
  }, [tableName, widgetConfig])

  useEffect(() => {
    eventBus.subscribe<MetricsRefreshPayload>(
      EventType.METRICS_REFRESH_DATA,
      refreshMetricsData,
    )

    return () => {
      eventBus.unsubscribe(EventType.METRICS_REFRESH_DATA, refreshMetricsData)
    }
  }, [tableName, widgetConfig])

  const canZoomToData = false
  const tableOptions: TableOption[] = useMemo(() => {
    return tables
      .filter((t) => getTableKind(t) !== "view")
      .map((t) => ({
        label: t.table_name,
        value: t.id.toString(),
        disabled: !t.walEnabled,
        kind: getTableKind(t),
        walEnabled: t.walEnabled,
        partitionBy: t.partitionBy,
        designatedTimestamp: t.designatedTimestamp,
      }))
  }, [tables])

  if (!dataRef.current && !loading && metric.tableId) {
    metric.tableId = undefined
    return (
      <MetricInfoRoot>
        <Error size="18px" />
        Cannot load metric:{" "}
        {widgetConfig ? widgetConfig.label : metric.metricType}
      </MetricInfoRoot>
    )
  }

  return (
    <Graph
      dateFrom={dateFrom}
      dateTo={dateTo}
      data={
        metric.tableId && hasData(dataRef.current) ? dataRef.current : [[], []]
      }
      canZoomToData={canZoomToData}
      onZoomToData={handleZoomToData}
      colors={[theme.color[colorToken]]}
      loading={loading}
      tableId={metric.tableId}
      tableName={tableName}
      widgetConfig={widgetConfig}
      beforeLabel={
        <StyledTableSelector
          options={tableOptions}
          onSelect={(value) => onTableChange(metric, parseInt(value))}
          value={tableNameRef.current || ""}
          placeholder="Select table"
          prefix={
            selectedTable ? (
              <TableIcon
                kind={getTableKind(selectedTable)}
                walEnabled={selectedTable?.walEnabled}
                partitionBy={selectedTable?.partitionBy}
                designatedTimestamp={selectedTable?.designatedTimestamp}
                size="18px"
              />
            ) : undefined
          }
        />
      }
      actions={
        <Box gap="0.8rem" align="center">
          <IconWithTooltip
            icon={
              <ForwardRef>
                <Popover
                  open={colorPickerOpen}
                  onOpenChange={setColorPickerOpen}
                  trigger={
                    <IconButton label="Choose series color" variant="ghost">
                      <Palette size="18px" />
                    </IconButton>
                  }
                  align="center"
                >
                  <ColorPalette
                    tokens={metricColorTokens}
                    labelFor={(token) =>
                      paletteLabel(paletteHueForToken(token) ?? "red")
                    }
                    onSelect={(color) => {
                      onColorChange(metric, color)
                      setColorPickerOpen(false)
                    }}
                    selectedToken={colorToken}
                  />
                </Popover>
              </ForwardRef>
            }
            tooltip="Choose series color"
            placement="top"
          />
          <IconWithTooltip
            icon={
              <IconButton
                label="Remove metric"
                variant="ghost"
                onClick={() => {
                  void trackEvent(ConsoleEvent.METRIC_REMOVE)
                  onRemove(metric)
                }}
              >
                <Trash size="18px" />
              </IconButton>
            }
            tooltip="Remove metric"
            placement="top"
          />
        </Box>
      }
      hasError={hasError}
    />
  )
}
