import React, { useCallback, useEffect, useState, useRef, useMemo } from "react"
import styled from "styled-components"
import {
  Text,
  Link,
  Box,
  Button,
  ForwardRef,
  IconWithTooltip,
  SelectMenu,
  Tooltip,
} from "../../../components"
import type { Buffer } from "../../../store/buffers"
import { useEditor } from "../../../providers"
import {
  RefreshRate,
  refreshRatesInSeconds,
  MetricViewMode,
  getAutoRefreshRate,
} from "./utils"
import type { MetricsRefreshPayload } from "./types"
import { ArrowClockwiseIcon } from "@phosphor-icons/react"
import { AddMetricDialog } from "./add-metric-dialog"
import type { Metric } from "../../../store/buffers"
import { Metric as MetricComponent } from "./metric"
import { useSelector } from "react-redux"
import { selectors } from "../../../store"
import { ExternalLink } from "../../../components/icons"
import { AddChart } from "../../../components/icons"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { formatISO } from "date-fns"
import { DateTimePicker } from "./date-time-picker"
import useElementVisibility from "../../../hooks/useElementVisibility"
import { widgets } from "./widgets"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { PaneContent } from "../../../components"
import {
  EditorRefreshButton,
  EditorRefreshControlGroup,
  EditorRefreshIntervalTrigger,
} from "../ToolbarRefreshControls"
import { editorStageSurfaceStyles } from "../sharedStyles"
import { NotebookLayoutToggle } from "../Notebook/NotebookViewToggle"
import { useTriggerTooltip } from "../Notebook/cells/useTriggerTooltip"
import { toMetricColorToken } from "./metricColors"

const Root = styled(PaneContent)`
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  ${editorStageSurfaceStyles}
`

const Toolbar = styled(Box).attrs({
  align: "center",
  justifyContent: "space-between",
})`
  width: 100%;
  min-height: 6.4rem;
  padding: 1rem 2rem;
  background: ${({ theme }) => theme.color.surfaceBase};
  border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
  box-shadow: 0 12px 24px ${({ theme }) => theme.color.shadowSoft};
  white-space: nowrap;
  flex-shrink: 0;
  position: relative;
  z-index: 1;
`

const Header = styled(Text)`
  font-size: 1.8rem;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
  margin-bottom: 1rem;
`

const Charts = styled.div<{ $hasMetrics: boolean; $viewMode: MetricViewMode }>`
  padding: 3rem;
  overflow-y: auto;
  height: 100%;
  width: 100%;
  gap: 2.4rem;

  display: grid;
  grid-template-columns: ${({ $viewMode, $hasMetrics }) =>
    $viewMode === MetricViewMode.GRID && $hasMetrics
      ? "repeat(2, 1fr)"
      : "1fr"};
  grid-auto-rows: ${({ $hasMetrics }) =>
    $hasMetrics ? "min-content" : "unset"};
`

const GlobalInfo = styled(Box).attrs({
  align: "center",
  justifyContent: "center",
})`
  margin: auto;

  code {
    background: ${({ theme }) => theme.color.interactionNeutralHover};
    color: ${({ theme }) => theme.color.contentPrimary};
  }
`

const MetricsUnavailable = ({
  disabledCompletely,
}: {
  disabledCompletely: boolean
}) => {
  const configKey = disabledCompletely
    ? "telemetry.disable.completely=false"
    : "telemetry.enabled=true"
  const envVar = disabledCompletely
    ? "QDB_TELEMETRY_DISABLE_COMPLETELY=false"
    : "QDB_TELEMETRY_ENABLED=true"

  return (
    <GlobalInfo>
      <Box gap="1.5rem" flexDirection="column">
        <Header>Metrics unavailable</Header>
        <Text color="contentPrimary">
          Enable Telemetry to access WAL table metrics.
        </Text>
        <Text color="contentPrimary">
          Set <code>{configKey}</code> in your server.conf file and restart the
          server.
        </Text>
        <Text color="contentPrimary">
          Alternatively, set <code>{envVar}</code> ENV var for the same effect.
        </Text>
        <Link
          color="statusInfo"
          hoverColor="contentAccent"
          href="https://questdb.io/docs/configuration/#telemetry"
          rel="noreferrer"
          target="_blank"
        >
          <Box align="center" gap="0.25rem">
            <ExternalLink size="16px" />
            Documentation
          </Box>
        </Link>
      </Box>
    </GlobalInfo>
  )
}

export const Metrics = () => {
  const { activeBuffer, updateBuffer, buffers, isNavigatingFromSearchRef } =
    useEditor()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [addedMetricPosition, setAddedMetricPosition] = useState<number | null>(
    null,
  )
  const telemetryConfig = useSelector(selectors.telemetry.getConfig)
  const telemetryDisableReason = useSelector(
    selectors.telemetry.getDisableReason,
  )
  const telemetryEnabled = telemetryConfig && telemetryConfig.enabled
  const metricsFilteredRef = useRef<boolean>(false)
  const intervalRef = useRef<ReturnType<typeof setInterval>>(undefined)
  const refreshTooltip = useTriggerTooltip()

  const defaultDateFromRef = useRef(
    formatISO(new Date(Date.now() - 15 * 60 * 1000)),
  )
  const defaultDateToRef = useRef(formatISO(new Date()))

  const buffer = useMemo(
    () => buffers.find((b: Buffer) => b.id === activeBuffer?.id),
    [buffers, activeBuffer?.id],
  )
  const {
    dateFrom = defaultDateFromRef.current,
    dateTo = defaultDateToRef.current,
    refreshRate,
    viewMode: metricViewMode = MetricViewMode.GRID,
  } = buffer?.metricsViewState ?? {}
  const metrics = buffer?.metricsViewState?.metrics ?? []
  const selectedRefreshRate = refreshRate ?? RefreshRate.OFF

  const dateFromRef = useRef(dateFrom)
  const dateToRef = useRef(dateTo)

  const refreshRateInSec = refreshRate
    ? refreshRate === RefreshRate.AUTO
      ? refreshRatesInSeconds[getAutoRefreshRate(dateFrom, dateTo)]
      : refreshRatesInSeconds[refreshRate]
    : 0

  const updateMetrics = useCallback(
    (metrics: Metric[]) => {
      if (buffer?.id) {
        void updateBuffer(buffer?.id, {
          metricsViewState: {
            ...buffer?.metricsViewState,
            metrics,
          },
        })
      }
    },
    [buffer?.id, buffer?.metricsViewState, updateBuffer],
  )

  useEffect(() => {
    const normalized = metrics.map((metric) => ({
      ...metric,
      color: toMetricColorToken(metric.color),
    }))
    if (
      normalized.some((metric, index) => metric.color !== metrics[index].color)
    ) {
      updateMetrics(normalized)
    }
  }, [metrics, updateMetrics])

  const refreshMetricsData = useCallback(() => {
    eventBus.publish<MetricsRefreshPayload>(EventType.METRICS_REFRESH_DATA, {
      dateFrom: dateFromRef.current,
      dateTo: dateToRef.current,
    })
  }, [])

  const handleRemoveMetric = useCallback(
    (metric: Metric) => {
      if (buffer?.id && buffer?.metricsViewState?.metrics) {
        setAddedMetricPosition(null)
        updateMetrics(
          buffer?.metricsViewState?.metrics
            .filter((m: Metric) => m.position !== metric.position)
            .map((m: Metric, index: number) => ({ ...m, position: index })),
        )
      }
    },
    [buffer?.id, buffer?.metricsViewState?.metrics, updateMetrics],
  )

  const handleTableChange = useCallback(
    (metric: Metric, tableId: number) => {
      if (buffer?.id && buffer?.metricsViewState?.metrics) {
        void updateMetrics(
          buffer?.metricsViewState?.metrics.map((m: Metric) =>
            m.position === metric.position ? { ...m, tableId } : m,
          ),
        )
      }
    },
    [buffer?.id, buffer?.metricsViewState?.metrics, updateMetrics],
  )

  const handleColorChange = useCallback(
    (metric: Metric, color: string) => {
      if (buffer?.id && buffer?.metricsViewState?.metrics) {
        updateMetrics(
          buffer?.metricsViewState?.metrics.map((m: Metric) =>
            m.position === metric.position ? { ...m, color } : m,
          ),
        )
        refreshMetricsData()
      }
    },
    [
      buffer?.id,
      buffer?.metricsViewState?.metrics,
      updateMetrics,
      refreshMetricsData,
    ],
  )

  const handleDateFromToChange = useCallback(
    async (dateFrom: string, dateTo: string) => {
      dateFromRef.current = dateFrom
      dateToRef.current = dateTo
      if (buffer?.id) {
        await updateBuffer(buffer.id, {
          metricsViewState: {
            ...buffer?.metricsViewState,
            dateFrom,
            dateTo,
          },
        })
        refreshMetricsData()
      }
    },
    [buffer?.id, buffer?.metricsViewState, updateBuffer, refreshMetricsData],
  )

  const handleRefreshRateChange = useCallback(
    (nextRefreshRate: RefreshRate) => {
      if (!buffer?.id) return

      void trackEvent(ConsoleEvent.METRIC_REFRESH_RATE_CHANGE, {
        refreshRate: nextRefreshRate,
      })
      void updateBuffer(buffer.id, {
        metricsViewState: {
          ...buffer.metricsViewState,
          refreshRate: nextRefreshRate,
        },
      })
    },
    [buffer?.id, buffer?.metricsViewState, updateBuffer],
  )

  const handleViewModeChange = useCallback(
    (mode: "list" | "grid") => {
      if (!buffer?.id) return

      void updateBuffer(buffer.id, {
        metricsViewState: {
          ...buffer.metricsViewState,
          viewMode: mode === "grid" ? MetricViewMode.GRID : MetricViewMode.LIST,
        },
      })
    },
    [buffer?.id, buffer?.metricsViewState, updateBuffer],
  )

  const [elementRef, isVisible] = useElementVisibility(1000)
  const isVisibleRef = useRef(isVisible)

  useEffect(() => {
    isVisibleRef.current = isVisible
  }, [isVisible])

  useEffect(() => {
    dateFromRef.current = dateFrom
    dateToRef.current = dateTo
  }, [dateFrom, dateTo])

  const setupListeners = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current)
      intervalRef.current = undefined
    }
    if (
      refreshRate &&
      refreshRate !== RefreshRate.OFF &&
      refreshRateInSec > 0
    ) {
      intervalRef.current = setInterval(() => {
        if (isVisibleRef.current && telemetryEnabled) {
          refreshMetricsData()
        }
      }, refreshRateInSec * 1000)
    } else {
      clearInterval(intervalRef.current)
    }
  }, [refreshRate, refreshRateInSec, refreshMetricsData])

  useEffect(() => {
    if (buffer?.id && metricsFilteredRef.current === false) {
      // remove all unknown (or obsolete) metrics on startup
      // and also make sure entries without "removed" attribute
      // receive default value
      if (buffer?.metricsViewState?.metrics) {
        const metrics = [...buffer.metricsViewState.metrics]
          .filter((metric: Metric) => widgets[metric.metricType])
          .map((metric: Metric) => ({ ...metric, removed: false }))

        void updateBuffer(buffer.id, {
          metricsViewState: {
            ...buffer?.metricsViewState,
            metrics,
          },
        })
      }
      metricsFilteredRef.current = true
    }
  }, [buffer, updateBuffer])

  useEffect(() => {
    if (buffer?.id) {
      refreshMetricsData()
    }
  }, [buffer?.id, refreshMetricsData])

  useEffect(() => {
    setupListeners()
  }, [refreshRate])

  useEffect(() => {
    isNavigatingFromSearchRef.current = false

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
      }
    }
  }, [])

  return (
    <Root
      data-hook="metrics-root"
      {...(telemetryEnabled ? { ref: elementRef } : {})}
      className="metrics-root"
    >
      {!telemetryEnabled ? (
        <MetricsUnavailable
          disabledCompletely={telemetryDisableReason === "disabledCompletely"}
        />
      ) : (
        <>
          <Toolbar>
            <AddMetricDialog
              open={dialogOpen}
              onOpenChange={setDialogOpen}
              onMetricAdded={setAddedMetricPosition}
            />
            <Box align="center" gap="0.8rem">
              <EditorRefreshControlGroup>
                <Tooltip content="Refresh all widgets">
                  <EditorRefreshButton
                    variant="secondary"
                    type="button"
                    onClick={refreshMetricsData}
                    aria-label="Refresh all widgets"
                  >
                    <ArrowClockwiseIcon />
                  </EditorRefreshButton>
                </Tooltip>
                <SelectMenu.Root onOpenChange={refreshTooltip.onMenuOpenChange}>
                  <Tooltip
                    content="Widget refresh rate"
                    {...refreshTooltip.tooltipProps}
                  >
                    <EditorRefreshIntervalTrigger
                      label={`Refresh: ${selectedRefreshRate}`}
                      type="button"
                      aria-label="Widget refresh rate"
                    />
                  </Tooltip>
                  <SelectMenu.Portal>
                    <SelectMenu.Content align="end" sideOffset={4}>
                      <SelectMenu.RadioGroup
                        value={selectedRefreshRate}
                        onValueChange={(value) =>
                          handleRefreshRateChange(value as RefreshRate)
                        }
                      >
                        {Object.values(RefreshRate).map((rate) => (
                          <SelectMenu.Item key={rate} value={rate}>
                            {rate}
                          </SelectMenu.Item>
                        ))}
                      </SelectMenu.RadioGroup>
                    </SelectMenu.Content>
                  </SelectMenu.Portal>
                </SelectMenu.Root>
              </EditorRefreshControlGroup>
              <IconWithTooltip
                icon={
                  <ForwardRef>
                    <DateTimePicker
                      dateFrom={dateFrom}
                      dateTo={dateTo}
                      onDateFromToChange={handleDateFromToChange}
                    />
                  </ForwardRef>
                }
                tooltip="Time duration"
                placement="top"
              />
              <NotebookLayoutToggle
                mode={metricViewMode === MetricViewMode.GRID ? "grid" : "list"}
                onChange={handleViewModeChange}
                ariaLabel="Metrics layout"
              />
            </Box>
          </Toolbar>
          <Charts $hasMetrics={metrics.length > 0} $viewMode={metricViewMode}>
            {metrics.length === 0 && (
              <GlobalInfo>
                <Box gap="1.5rem" flexDirection="column">
                  <Header>Add your first widget to see metrics</Header>
                  <Button
                    variant="secondary"
                    onClick={() => setDialogOpen(true)}
                    prefixIcon={<AddChart size="18px" />}
                  >
                    Add widget
                  </Button>
                </Box>
              </GlobalInfo>
            )}
            {metrics &&
              [...metrics]
                .sort((a: Metric, b: Metric) => a.position - b.position)
                .filter(
                  (metric: Metric) =>
                    widgets[metric.metricType] && !metric.removed,
                )
                .map((metric: Metric) => {
                  return (
                    <MetricComponent
                      dateFrom={dateFrom}
                      dateTo={dateTo}
                      key={`${metric.position}-${metric.metricType}`}
                      metric={metric}
                      isNewlyAdded={metric.position === addedMetricPosition}
                      onRemove={handleRemoveMetric}
                      onTableChange={handleTableChange}
                      onColorChange={handleColorChange}
                    />
                  )
                })}
          </Charts>
        </>
      )}
    </Root>
  )
}
