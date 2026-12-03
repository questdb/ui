import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import type { Table } from "@tanstack/react-table"
import type { ResultGridRow } from "./types"

const KEYBOARD_RESIZE_COMMIT_DEBOUNCE_MS = 200

export const useColumnSizing = (
  table: Table<ResultGridRow>,
  onColumnSizingCommit?: (sizing: Record<string, number>) => void,
  registerColumnSizingFlush?: (flush: () => void) => () => void,
) => {
  const columnSizing = table.getState().columnSizing
  const isResizingColumn = !!table.getState().columnSizingInfo.isResizingColumn
  const pendingRef = useRef<{
    timer: ReturnType<typeof setTimeout>
    commit: () => void
    widthChanged: boolean
  } | null>(null)

  const cancelPendingSizing = useCallback(() => {
    const pending = pendingRef.current
    if (pending) {
      clearTimeout(pending.timer)
      pendingRef.current = null
    }
  }, [])

  const flushPendingSizing = useCallback(() => {
    const pending = pendingRef.current
    cancelPendingSizing()
    if (pending?.widthChanged) pending.commit()
  }, [cancelPendingSizing])

  const wasResizingRef = useRef(isResizingColumn)
  useEffect(() => {
    if (wasResizingRef.current && !isResizingColumn) {
      cancelPendingSizing()
      onColumnSizingCommit?.(columnSizing)
    }
    wasResizingRef.current = isResizingColumn
  }, [
    isResizingColumn,
    columnSizing,
    onColumnSizingCommit,
    cancelPendingSizing,
  ])

  const commitSizingDebounced = useCallback(
    (sizing: Record<string, number>, widthChanged: boolean) => {
      const changed = widthChanged || pendingRef.current?.widthChanged === true
      cancelPendingSizing()
      const commit = () => onColumnSizingCommit?.(sizing)
      pendingRef.current = {
        timer: setTimeout(() => {
          pendingRef.current = null
          commit()
        }, KEYBOARD_RESIZE_COMMIT_DEBOUNCE_MS),
        commit,
        widthChanged: changed,
      }
    },
    [cancelPendingSizing, onColumnSizingCommit],
  )

  useLayoutEffect(() => {
    const unregister = registerColumnSizingFlush?.(flushPendingSizing)
    return () => {
      // Notebook grids must enqueue the save as they leave the screen, before
      // a subsequent Close can classify the dashboard as untouched.
      if (unregister) {
        flushPendingSizing()
        unregister()
      } else {
        cancelPendingSizing()
      }
    }
  }, [cancelPendingSizing, flushPendingSizing, registerColumnSizingFlush])

  return { columnSizing, commitSizingDebounced, cancelPendingSizing }
}
