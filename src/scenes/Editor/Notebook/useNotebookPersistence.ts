import { useCallback, useEffect, useRef } from "react"
import type { useEditor } from "../../../providers/EditorProvider"
import type {
  NotebookCell,
  NotebookSettings,
  NotebookViewState,
} from "../../../store/notebook"
import { enqueueBufferTask } from "../../../utils/notebooks/notebookBufferQueue"
import {
  commitView,
  partsOf,
  readNotebookBufferMeta,
  type ViewParts,
} from "../../../utils/notebooks/notebookDexieView"
import { getMountEpoch } from "../../../utils/notebooks/notebookController"
import { buildPersistPayload as buildPersistPayloadPure } from "./notebookUtils"

const PERSIST_DEBOUNCE_MS = 300

// Variables and the time range have one writer, whose change can still wait
// for list values while this snapshot does: take them as they are at the write.
const withLiveVariables = (
  state: NotebookViewState,
  { variables, timeRange }: NotebookSettings,
): NotebookViewState => {
  const { variables: _, timeRange: __, ...settings } = state.settings ?? {}
  return {
    ...state,
    settings: {
      ...settings,
      ...(variables && { variables }),
      ...(timeRange && { timeRange }),
    },
  }
}

type UpdateBuffer = ReturnType<typeof useEditor>["updateBuffer"]

type Options = {
  bufferId: number
  updateBuffer: UpdateBuffer
  // Reads the latest document state besides the cells; must be ref-stable.
  readDocument: () => Omit<ViewParts, "cells">
  preview: boolean
  flushRefreshSnapshots: () => void
}

// On unmount, flushes any pending debounced write via refs so a tab
// switch can't drop the last edit.
export const useNotebookPersistence = ({
  bufferId,
  updateBuffer,
  readDocument,
  preview,
  flushRefreshSnapshots,
}: Options) => {
  const persistTimeoutRef = useRef<number | null>(null)
  const pendingCellsRef = useRef<NotebookCell[] | null>(null)
  const disposedRef = useRef(false)

  const buildPayload = useCallback(
    (cells: NotebookCell[]) =>
      buildPersistPayloadPure({ ...readDocument(), cells }),
    [readDocument],
  )

  // Every write is a queued buffer task: zero contention while mounted (agent
  // ops route to the live controller), but the boundary writes — the unmount
  // flush above all — stay strictly ordered against later agent ops.
  const scheduleFlush = useCallback(() => {
    if (preview || disposedRef.current) return
    if (persistTimeoutRef.current) {
      window.clearTimeout(persistTimeoutRef.current)
    }
    persistTimeoutRef.current = window.setTimeout(() => {
      const cells = pendingCellsRef.current
      pendingCellsRef.current = null
      persistTimeoutRef.current = null
      if (cells === null) return
      void enqueueBufferTask(bufferId, () =>
        updateBuffer(bufferId, {
          notebookViewState: buildPayload(cells),
        }),
      )
    }, PERSIST_DEBOUNCE_MS)
  }, [bufferId, updateBuffer, buildPayload, preview])

  const persistCells = useCallback(
    (newCells: NotebookCell[]) => {
      pendingCellsRef.current = newCells
      scheduleFlush()
    },
    [scheduleFlush],
  )

  const persistDebounced = useCallback(
    (cells: NotebookCell[]) => {
      pendingCellsRef.current = pendingCellsRef.current ?? cells
      scheduleFlush()
    },
    [scheduleFlush],
  )

  // Settles once the document write lands, so a caller can order durable
  // follow-ups (snapshot cleanup, an agent's success) behind it.
  const persistImmediately = useCallback(
    (cells: NotebookCell[], exact = false): Promise<void> => {
      if (preview || disposedRef.current) return Promise.resolve()
      const effective = exact ? cells : (pendingCellsRef.current ?? cells)
      if (persistTimeoutRef.current) {
        window.clearTimeout(persistTimeoutRef.current)
        persistTimeoutRef.current = null
      }
      pendingCellsRef.current = null
      // Do not let a later mode change replace this exact transition before
      // its write runs, e.g. when entering Edit adopts an example notebook.
      const snapshot = exact ? buildPayload(effective) : undefined
      return enqueueBufferTask(bufferId, () =>
        updateBuffer(bufferId, {
          notebookViewState: snapshot
            ? withLiveVariables(snapshot, readDocument().settings)
            : buildPayload(effective),
        }),
      ).then(() => undefined)
    },
    [bufferId, updateBuffer, buildPayload, readDocument, preview],
  )

  // Refs so the unmount-flush effect keeps stable deps and doesn't
  // re-fire on every parent render.
  const updateBufferRef = useRef(updateBuffer)
  updateBufferRef.current = updateBuffer
  const bufferIdRef = useRef(bufferId)
  bufferIdRef.current = bufferId

  const flushRefreshSnapshotsRef = useRef(flushRefreshSnapshots)
  flushRefreshSnapshotsRef.current = flushRefreshSnapshots

  const flushPending = useCallback(() => {
    if (preview) return
    // The refresh engine throttles its result-snapshot writes; a reload
    // inside that window must not swallow the last frame. IndexedDB puts
    // started during pagehide generally complete.
    flushRefreshSnapshotsRef.current()
    if (persistTimeoutRef.current === null) return
    window.clearTimeout(persistTimeoutRef.current)
    persistTimeoutRef.current = null
    const cells = pendingCellsRef.current
    pendingCellsRef.current = null
    if (cells === null) return
    const bufferId = bufferIdRef.current
    void enqueueBufferTask(bufferId, () =>
      updateBufferRef.current(bufferId, {
        notebookViewState: buildPayload(cells),
      }),
    )
  }, [buildPayload, preview])

  const persistInterruptedRun = useCallback(
    (cellId: string, sql: string, error: string, mountEpoch: number) => {
      if (getMountEpoch(bufferId) !== mountEpoch) return Promise.resolve()
      // The auth teardown can unmount the provider before the request
      // settles. Queue the patch after the running cell's write and before
      // any subsequent mount reads the notebook.
      flushPending()
      return enqueueBufferTask(bufferId, async () => {
        const meta = await readNotebookBufferMeta(bufferId)
        if (meta.kind !== "ok") return
        const cell = meta.view.cells.find(({ id }) => id === cellId)
        if (
          !cell ||
          cell.value !== sql ||
          cell.lastRunStatus !== "cancelled" ||
          cell.lastRunError !== undefined
        ) {
          return
        }
        const parts = partsOf(meta.view)
        await commitView(bufferId, {
          ...parts,
          cells: parts.cells.map((item) =>
            item === cell ? { ...item, lastRunError: error } : item,
          ),
        })
      })
    },
    [bufferId, flushPending],
  )

  useEffect(() => {
    return () => {
      flushPending()
      disposedRef.current = true
    }
  }, [flushPending])

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushPending()
    }
    window.addEventListener("pagehide", flushPending)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      window.removeEventListener("pagehide", flushPending)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [flushPending])

  return {
    persistCells,
    persistImmediately,
    persistDebounced,
    persistInterruptedRun,
  }
}
