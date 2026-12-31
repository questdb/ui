import React, { useState } from "react"
import styled from "styled-components"
import { ArrowClockwiseIcon } from "@phosphor-icons/react"
import { DropdownMenu, SelectMenu, Tooltip } from "../../../components"
import { AutoRefreshOptions } from "./cells/AutoRefreshOptions"
import { useTriggerTooltip } from "./cells/useTriggerTooltip"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookCellsState,
  useNotebookMode,
  useNotebookVariablesState,
} from "./NotebookProvider"
import { useCellRefresh } from "./cellRefresh/CellRefreshContext"
import {
  autoRefreshLabel,
  countActiveAutoRefreshOverrides,
  resolveCellView,
} from "./notebookUtils"
import type { AutoRefresh } from "../../../store/notebook"
import { OverrideDot } from "./refreshSplitButton"
import {
  emitUserAction,
  signalUserEdit,
} from "../../../utils/notebooks/notebookAIBridge"
import { useNotebookTelemetry } from "./useNotebookTelemetry"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import {
  EditorRefreshButton,
  EditorRefreshControlGroup,
  EditorRefreshIntervalTrigger,
} from "../ToolbarRefreshControls"

const ResetItemTitle = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
`

const MenuHint = styled.div`
  max-width: 24rem;
  padding: 0.4rem 1rem 0.6rem;
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: ${({ theme }) => theme.fontSize.sm};
`

export const NotebookRefreshControl: React.FC = () => {
  const { cells } = useNotebookCellsState()
  const { settings } = useNotebookVariablesState()
  const { refreshAllCells, resetAutoRefreshOverrides, updateSettings } =
    useNotebookActions()
  const bufferId = useNotebookBufferId()
  const canResetOverrides = useNotebookMode() === "edit"
  const trackEvent = useNotebookTelemetry()
  const cellRefresh = useCellRefresh()
  const storedDefault = settings.autoRefreshDefault
  const defaultLabel = autoRefreshLabel(storedDefault ?? false)
  const overrideCount = countActiveAutoRefreshOverrides(cells)
  const refreshableCellCount = cells.filter(
    (cell) => resolveCellView(cell) !== "none",
  ).length
  const [writeBlockedCount, setWriteBlockedCount] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const intervalAriaLabel =
    overrideCount > 0
      ? `Notebook auto-refresh: ${defaultLabel}, ${overrideCount} ${
          overrideCount === 1 ? "cell override" : "cell overrides"
        }`
      : `Notebook auto-refresh: ${defaultLabel}`
  const intervalTooltip = useTriggerTooltip()

  const handleRefreshAll = () => {
    if (refreshableCellCount === 0) return
    signalUserEdit(bufferId)
    const counts = refreshAllCells()
    void trackEvent(ConsoleEvent.NOTEBOOK_REFRESH_ALL, {
      phase: "requested",
      trigger: "manual",
      refreshedCount: counts.refreshed,
      skippedWriteCount: counts.skippedWrites,
    })
  }

  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open)
    intervalTooltip.onMenuOpenChange(open)
    if (open) setWriteBlockedCount(cellRefresh?.countWriteBlockedGrids() ?? 0)
  }

  const handleSelectDefault = (value: AutoRefresh | undefined) => {
    if (value === undefined || value === storedDefault) return
    void trackEvent(ConsoleEvent.NOTEBOOK_AUTOREFRESH_DEFAULT_CHANGE, {
      from:
        storedDefault === undefined ? "unset" : autoRefreshLabel(storedDefault),
      to: autoRefreshLabel(value),
    })
    updateSettings({ autoRefreshDefault: value })
    emitUserAction({
      kind: "user_changed_autorefresh_default",
      bufferId,
      value,
    })
  }

  return (
    <EditorRefreshControlGroup>
      <Tooltip
        content={
          refreshableCellCount === 0 ? "No cells to refresh" : "Refresh cells"
        }
      >
        <EditorRefreshButton
          variant="secondary"
          type="button"
          onClick={handleRefreshAll}
          aria-label="Refresh cells"
          aria-disabled={refreshableCellCount === 0 || undefined}
        >
          <ArrowClockwiseIcon />
        </EditorRefreshButton>
      </Tooltip>
      <SelectMenu.Root open={menuOpen} onOpenChange={handleMenuOpenChange}>
        <Tooltip
          content="Notebook auto-refresh"
          {...intervalTooltip.tooltipProps}
        >
          <EditorRefreshIntervalTrigger
            label={defaultLabel}
            leadingIcon={overrideCount > 0 ? <OverrideDot /> : undefined}
            type="button"
            aria-label={intervalAriaLabel}
          />
        </Tooltip>
        <SelectMenu.Portal>
          <SelectMenu.Content align="end" sideOffset={4}>
            <AutoRefreshOptions
              value={storedDefault ?? false}
              onSelect={handleSelectDefault}
              onClose={() => handleMenuOpenChange(false)}
            />
            {canResetOverrides && overrideCount > 0 && (
              <>
                <SelectMenu.Divider />
                <DropdownMenu.Item
                  onSelect={resetAutoRefreshOverrides}
                  subtitle={`${overrideCount} ${
                    overrideCount === 1
                      ? "cell currently overrides"
                      : "cells currently override"
                  } the notebook default`}
                >
                  <ResetItemTitle>
                    <OverrideDot />
                    Reset cell overrides
                  </ResetItemTitle>
                </DropdownMenu.Item>
              </>
            )}
            {writeBlockedCount > 0 && (
              <>
                <SelectMenu.Divider />
                <MenuHint>
                  {writeBlockedCount === 1
                    ? "1 cell contains DDL/DML and is excluded from auto-refresh."
                    : `${writeBlockedCount} cells contain DDL/DML and are excluded from auto-refresh.`}
                </MenuHint>
              </>
            )}
          </SelectMenu.Content>
        </SelectMenu.Portal>
      </SelectMenu.Root>
    </EditorRefreshControlGroup>
  )
}
