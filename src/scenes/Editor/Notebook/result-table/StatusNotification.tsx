import React, { useEffect, useState } from "react"
import { Stop } from "../../../../components/icons"
import { Queue } from "@phosphor-icons/react"
import { Box, Text } from "../../../../components"
import { useDelayedFlag, useHeldFlag } from "../../../../hooks"
import Notification from "../../../Notifications/Notification"
import { NotificationType } from "../../../../store/Query/types"
import type { SingleQueryResult } from "../../../../store/notebook"
import QueryResult from "../../QueryResult"
import { QueryElapsedTime } from "../../../../components/QueryElapsedTime"
import { QueryInNotification } from "../../Monaco/query-in-notification"
import {
  showsRefreshProgress,
  type StatementSlotView,
} from "./statementSlotView"
import { CancelButton, LiveRegion, NotificationContainer } from "./styles"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"

// A fast refresh still shows "Refreshing..." long enough to read.
const REFRESHING_MIN_VISIBLE_MS = 250
// A background poll keeps a settled status line steady; Stop joins it only
// once the round outlasts this delay, so fast polls never flash a button.
export const BACKGROUND_STOP_DELAY_MS = 1000
export const BACKGROUND_STOP_MIN_VISIBLE_MS = 500

// Announcements ride on TEXT CHANGES: a steady-state poll that reverifies the
// same rows keeps the message identical, so the screen reader stays quiet.
// Failures, recoveries and row-count changes alter the text and are read out.
const liveRegionMessage = (
  slot: StatementSlotView,
  retainedResultStatus?: string,
): string => {
  if (showsRefreshProgress(slot) && slot.result === null)
    return "Refreshing query"
  if (slot.result?.type === "running") return "Query running"
  if (slot.refreshError !== undefined) {
    return `Refresh failed: ${slot.refreshError}`
  }
  if (retainedResultStatus !== undefined) return retainedResultStatus
  if (slot.result === null) return "Query not run"
  const { result } = slot
  switch (result.type) {
    case "running":
      return "Query running"
    case "queued":
      return "Query queued"
    case "cancelled":
      return result.reason === "priorFailure"
        ? "Query skipped: a previous query failed"
        : "Query cancelled by user"
    case "error":
      return `Query failed: ${result.error}`
    case "dql":
      return result.notice !== undefined
        ? `Query succeeded: ${result.dataset.length} rows. ${result.notice}`
        : `Query succeeded: ${result.dataset.length} rows`
    default:
      return "Query succeeded"
  }
}

type HeldRefreshTiming = {
  startedAt: number
  timeoutMs: number
}

type Props = {
  // Labels this cell's telemetry.
  cellId?: string
  retainedResultStatus?: string
  slot: StatementSlotView
  onCancelQuery?: (statementKey: string) => void
}

export const StatusNotification: React.FC<Props> = ({
  cellId,
  slot,
  onCancelQuery,
  retainedResultStatus,
}) => {
  const trackEvent = useNotebookTelemetry(cellId)
  const refreshProgress = showsRefreshProgress(slot)
  const refreshingHeld = useHeldFlag(refreshProgress, REFRESHING_MIN_VISIBLE_MS)
  const [heldRefreshTiming, setHeldRefreshTiming] = useState<
    HeldRefreshTiming | undefined
  >(undefined)
  const activeResult: SingleQueryResult = slot.result ?? {
    type: "queued",
    query: slot.sql,
  }
  const { type } = activeResult
  const isForegroundActive =
    type === "running" ||
    (type === "queued" && activeResult.waitingForSlot === true)
  const showsRefreshing =
    refreshProgress || (refreshingHeld && !isForegroundActive)
  const showsBackgroundStop = useDelayedFlag(
    slot.refreshing === "background" && !refreshProgress,
    BACKGROUND_STOP_DELAY_MS,
    BACKGROUND_STOP_MIN_VISIBLE_MS,
  )
  const displayedRefreshTiming = refreshProgress
    ? slot.refreshStartedAt !== undefined && slot.refreshTimeoutMs !== undefined
      ? {
          startedAt: slot.refreshStartedAt,
          timeoutMs: slot.refreshTimeoutMs,
        }
      : undefined
    : showsRefreshing
      ? heldRefreshTiming
      : undefined

  useEffect(() => {
    if (refreshProgress) {
      setHeldRefreshTiming(
        slot.refreshStartedAt !== undefined &&
          slot.refreshTimeoutMs !== undefined
          ? {
              startedAt: slot.refreshStartedAt,
              timeoutMs: slot.refreshTimeoutMs,
            }
          : undefined,
      )
      return
    }
    if (!showsRefreshing) {
      setHeldRefreshTiming(undefined)
    }
  }, [
    refreshProgress,
    showsRefreshing,
    slot.refreshStartedAt,
    slot.refreshTimeoutMs,
  ])
  const displayedStatus =
    retainedResultStatus !== undefined && slot.result?.type === "dql"
      ? `${retainedResultStatus} Showing previous results.`
      : retainedResultStatus
  const isError =
    type === "error" || (slot.refreshError !== undefined && type !== "running")
  const isCancelled = type === "cancelled"
  const notice = activeResult.type === "dql" ? activeResult.notice : undefined

  // A settled slot's time is when its rows were fetched; a queued or running
  // slot has none yet and shows no time.
  const baseProps = {
    query: "@0-0" as const,
    createdAt: new Date(slot.fetchedAt ?? 0),
    hideTimestamp: slot.fetchedAt === undefined,
    compact: true,
    isMinimized: true,
    sideContent: <QueryInNotification query={slot.sql} />,
  }

  const cancelButton = onCancelQuery && (
    <CancelButton
      variant="dangerGhost"
      aria-label="Stop"
      onClick={() => {
        void trackEvent(ConsoleEvent.NOTEBOOK_CELL_RUN_CANCEL)
        onCancelQuery(slot.key)
      }}
    >
      <Stop size="18px" />
    </CancelButton>
  )

  // A settled line under a slow background round keeps its content and
  // gains Stop beside it.
  const steadyContent = (content: React.ReactNode) =>
    showsBackgroundStop && cancelButton ? (
      <Box gap="1rem" align="center">
        {content}
        {cancelButton}
      </Box>
    ) : (
      content
    )

  let body: React.ReactElement
  // A live run wins over refresh state; refresh state wins over the settled
  // result the tab still shows — those rows are the previous round's, and
  // the line must say so.
  if (showsRefreshing) {
    body = (
      <Notification
        {...baseProps}
        content={
          <Box gap="1rem" align="center">
            <Text color="contentPrimary">Refreshing...</Text>
            {cancelButton}
            {displayedRefreshTiming !== undefined && (
              <QueryElapsedTime
                startedAt={displayedRefreshTiming.startedAt}
                timeoutMs={displayedRefreshTiming.timeoutMs}
              />
            )}
          </Box>
        }
        type={NotificationType.LOADING}
      />
    )
  } else if (activeResult.type === "running") {
    body = (
      <Notification
        {...baseProps}
        content={
          <Box gap="1rem" align="center">
            <Text color="contentPrimary">Running...</Text>
            {cancelButton}
            {activeResult.startedAt !== undefined &&
              activeResult.statementTimeoutMs !== undefined && (
                <QueryElapsedTime
                  startedAt={activeResult.startedAt}
                  timeoutMs={activeResult.statementTimeoutMs}
                />
              )}
          </Box>
        }
        type={NotificationType.LOADING}
      />
    )
  } else if (slot.refreshError !== undefined) {
    body = (
      <Notification
        {...baseProps}
        content={steadyContent(
          <span>{`Refresh failed: ${slot.refreshError}`}</span>,
        )}
        type={NotificationType.ERROR}
      />
    )
  } else if (displayedStatus !== undefined) {
    body = (
      <Notification
        {...baseProps}
        content={steadyContent(
          <Text color="contentPrimary">{displayedStatus}</Text>,
        )}
        type={NotificationType.INFO}
      />
    )
  } else if (slot.result === null) {
    body = (
      <Notification
        {...baseProps}
        content={<Text color="contentSecondary">Not run</Text>}
        type={NotificationType.INFO}
      />
    )
  } else if (type === "queued") {
    body = (
      <Notification
        {...baseProps}
        content={
          <Box gap="1rem" align="center">
            <Queue size={16} />
            <Text color="contentPrimary">Queued</Text>
            {activeResult.waitingForSlot && cancelButton}
          </Box>
        }
        type={NotificationType.INFO}
      />
    )
  } else if (activeResult.type === "cancelled") {
    body = (
      <Notification
        {...baseProps}
        content={steadyContent(
          <span>
            {activeResult.reason === "priorFailure"
              ? "Skipped: a previous query failed"
              : "Cancelled by user"}
          </span>,
        )}
        type={NotificationType.ERROR}
      />
    )
  } else if (activeResult.type === "error") {
    body = (
      <Notification
        {...baseProps}
        content={steadyContent(<span>{activeResult.error}</span>)}
        type={NotificationType.ERROR}
      />
    )
  } else if (activeResult.type === "dql" && slot.timings) {
    body = (
      <Notification
        {...baseProps}
        content={steadyContent(
          <QueryResult
            rowCount={activeResult.dataset.length}
            totalRowCount={activeResult.count}
            count={slot.timings.count}
            compiler={slot.timings.compiler}
            authentication={slot.timings.authentication}
            execute={slot.timings.execute}
            fetch={slot.timings.fetch}
          />,
        )}
        type={
          notice !== undefined
            ? NotificationType.NOTICE
            : NotificationType.SUCCESS
        }
      />
    )
  } else {
    body = (
      <Notification
        {...baseProps}
        content={steadyContent(<span>{notice ?? "OK"}</span>)}
        type={
          notice !== undefined
            ? NotificationType.NOTICE
            : NotificationType.SUCCESS
        }
      />
    )
  }

  return (
    <NotificationContainer title={notice}>
      <LiveRegion
        role={isError || isCancelled ? "alert" : "status"}
        aria-live={isError || isCancelled ? "assertive" : "polite"}
        aria-atomic="true"
      >
        {liveRegionMessage(slot, displayedStatus)}
      </LiveRegion>
      {body}
    </NotificationContainer>
  )
}
