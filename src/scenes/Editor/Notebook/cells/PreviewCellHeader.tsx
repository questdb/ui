import React, {
  type Ref,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react"
import styled from "styled-components"
import {
  ArrowClockwiseIcon,
  CheckIcon,
  CopyIcon,
  CornersInIcon,
  CornersOutIcon,
} from "@phosphor-icons/react"
import { Spinner } from "../../../../components"
import { Reset } from "../../../../components/icons"
import { useHeldFlag } from "../../../../hooks"
import type { AutoRefresh, NotebookCell } from "../../../../store/notebook"
import { editorCardHeaderStyles } from "../../sharedStyles"
import { notebookRenameFieldStyles } from "../NotebookRenameInput"
import { useNotebookActions, useNotebookBufferId } from "../NotebookProvider"
import {
  selectFetching,
  selectWriteBlocked,
  useCellFetchSelector,
} from "../cellRefresh/CellRefreshContext"
import { autoRefreshLabel, resolveCellView } from "../notebookUtils"
import { useNotebookTelemetry } from "../useNotebookTelemetry"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import { signalUserEdit } from "../../../../utils/notebooks/notebookAIBridge"
import { copyToClipboard } from "../../../../utils/copyToClipboard"
import { CellIconButton } from "./CellToolbar"
import { REFRESH_BUSY_MIN_MS } from "./CellRefreshButton"
import { CellTimeControl } from "./time/CellTimeControl"
import { useChartZoomed } from "./useChartZoomed"
import { resetChartZoom } from "../cellVirtualization/chartZoomStore"

const Header = styled.div`
  ${editorCardHeaderStyles}
  height: 3.2rem;
  gap: 0.8rem;
`

// No field padding or border: the name starts where the first result column
// does.
const Name = styled.span`
  ${notebookRenameFieldStyles}
  line-height: 1.4;
  border: none;
  padding: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const RefreshStatusLabel = styled.span`
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 0.4rem;
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: ${({ theme }) => theme.fontSize.xs};
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`

const RefreshSpinner = styled(Spinner)`
  color: inherit;
`

const FreshnessSlot = styled.span`
  display: flex;
  align-items: center;
  flex-shrink: 0;

  &:empty {
    display: none;
  }
`

// The CellWrapper shows `.cell-toolbar` on hover and on focus within the cell.
const HoverActions = styled.div.attrs({ className: "cell-toolbar" })`
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 0.4rem;
  opacity: 0;
  margin-inline-start: auto;
  transition: opacity 0.1s;
`

const COPIED_FEEDBACK_MS = 2000

type RefreshStatusProps = {
  cell: NotebookCell
  autoRefresh: AutoRefresh
  isRunning: boolean
}

const RefreshStatus = ({
  cell,
  autoRefresh,
  isRunning,
}: RefreshStatusProps) => {
  const fetching = useCellFetchSelector(cell.id, selectFetching)
  const writeBlocked =
    useCellFetchSelector(cell.id, selectWriteBlocked) && cell.mode !== "draw"
  const busy = useHeldFlag(fetching || isRunning, REFRESH_BUSY_MIN_MS)
  const interval =
    autoRefresh === false || writeBlocked ? null : autoRefreshLabel(autoRefresh)
  if (!busy && interval === null) return null
  const label = interval ? `Auto-refresh interval: ${interval}` : "Refreshing"

  return (
    <RefreshStatusLabel
      role="status"
      aria-label={label}
      title={label}
      data-hook="notebook-preview-cell-refresh"
    >
      {busy ? (
        <RefreshSpinner size={14} />
      ) : (
        <ArrowClockwiseIcon size={14} aria-hidden="true" />
      )}
      {interval}
    </RefreshStatusLabel>
  )
}

const ResetZoomButton = ({ cellId }: { cellId: string }) => {
  const bufferId = useNotebookBufferId()
  const zoomed = useChartZoomed(bufferId, cellId)
  if (!zoomed) return null
  return (
    <CellIconButton
      label="Reset zoom"
      tooltip="Reset zoom"
      variant="ghost"
      size="sm"
      dataHook="notebook-preview-reset-zoom"
      onClick={() => resetChartZoom({ bufferId, cellId })}
    >
      <Reset size={16} />
    </CellIconButton>
  )
}

const CopySqlButton = ({ sql }: { sql: string }) => {
  const [copied, setCopied] = useState(false)
  const resetTimerRef = useRef<number | undefined>(undefined)

  const copy = () => {
    void copyToClipboard(sql)
    setCopied(true)
    window.clearTimeout(resetTimerRef.current)
    resetTimerRef.current = window.setTimeout(
      () => setCopied(false),
      COPIED_FEEDBACK_MS,
    )
  }

  useEffect(() => () => window.clearTimeout(resetTimerRef.current), [])

  return (
    <CellIconButton
      label="Copy SQL"
      tooltip={copied ? "Copied" : "Copy SQL"}
      variant="ghost"
      size="sm"
      dataHook="notebook-preview-copy-sql"
      onClick={copy}
    >
      {copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
    </CellIconButton>
  )
}

const MaximizeToggle = ({
  cell,
  isMaximized,
}: {
  cell: NotebookCell
  isMaximized: boolean
}) => {
  const { setMaximizedCellId } = useNotebookActions()
  const bufferId = useNotebookBufferId()
  const trackEvent = useNotebookTelemetry(cell.id)
  const label = isMaximized ? "Restore" : "Maximize"

  const toggle = () => {
    void trackEvent(ConsoleEvent.NOTEBOOK_CELL_MAXIMIZE, {
      action: isMaximized ? "restore" : "maximize",
      cellType: cell.type ?? "sql",
    })
    signalUserEdit(bufferId)
    setMaximizedCellId(isMaximized ? null : cell.id)
  }

  return (
    <CellIconButton
      label={label}
      tooltip={label}
      variant="ghost"
      size="sm"
      onClick={toggle}
    >
      {isMaximized ? <CornersInIcon size={16} /> : <CornersOutIcon size={16} />}
    </CellIconButton>
  )
}

type Props = {
  cell: NotebookCell
  autoRefresh: AutoRefresh
  showsSql: boolean
  isMaximized: boolean
  isRunning: boolean
  iconOnly: boolean
  headerRef: RefObject<HTMLDivElement | null>
  freshnessRef: Ref<HTMLSpanElement>
}

export const PreviewCellHeader = ({
  cell,
  autoRefresh,
  showsSql,
  isMaximized,
  isRunning,
  iconOnly,
  headerRef,
  freshnessRef,
}: Props) => (
  <Header ref={headerRef} data-hook="notebook-preview-cell-header">
    {cell.name && <Name title={cell.name}>{cell.name}</Name>}
    <CellTimeControl cell={cell} iconOnly={iconOnly} />
    {resolveCellView(cell) !== "none" && (
      <RefreshStatus
        cell={cell}
        autoRefresh={autoRefresh}
        isRunning={isRunning}
      />
    )}
    <HoverActions>
      <FreshnessSlot ref={freshnessRef} />
      {cell.mode === "draw" && <ResetZoomButton cellId={cell.id} />}
      {showsSql && <CopySqlButton sql={cell.value} />}
      <MaximizeToggle cell={cell} isMaximized={isMaximized} />
    </HoverActions>
  </Header>
)
