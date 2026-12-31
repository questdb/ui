import { Dexie } from "dexie"
import { useCallback, useEffect, useRef } from "react"
import {
  refusalMessage,
  refuse,
  storeChange,
  type StoreOutcome,
} from "../../../store/storeChange"
import type { useEditor } from "../../../providers/EditorProvider"
import type { NotebookCell, NotebookViewState } from "../../../store/notebook"
import { enqueueBufferTask } from "../../../utils/notebooks/notebookBufferQueue"
import {
  commitView,
  partsOf,
  readNotebookBufferMeta,
  requireCommitted,
  updateNotebookView,
  type ViewParts,
} from "../../../utils/notebooks/notebookDexieView"
import { getMountEpoch } from "../../../utils/notebooks/notebookController"
import { buildPersistPayload as buildPersistPayloadPure } from "./notebookUtils"
import {
  withVariableSettings,
  type VariableSettings,
} from "./variables/storedVariables"

const PERSIST_DEBOUNCE_MS = 300

type UpdateBuffer = ReturnType<typeof useEditor>["updateBuffer"]

type Options = {
  bufferId: number
  updateBuffer: UpdateBuffer
  // Reads the latest document state besides the cells; must be ref-stable.
  readDocument: () => Omit<ViewParts, "cells">
  preview: boolean
  flushRefreshSnapshots: () => void
}

export type StoreDocumentOptions = {
  // An agent asks before it changes a notebook that was just closed, while the
  // user's own edits go into it. Its change also puts cells on screen.
  byAgent?: boolean
  // Runs first, in the same transaction, and can refuse the change.
  first?: () => Promise<unknown>
  // Runs once only full storage can still stop the change.
  onAccepted?: () => void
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
  // The writes of the whole document are numbered as they are asked for. One up
  // to `coveredRef` was asked for before `storeDocument` read the screen. All it
  // has is stored by then, and its older cells would undo the change.
  const askedRef = useRef(0)
  const coveredRef = useRef(0)
  const variableSettingsReaderRef = useRef<(() => VariableSettings) | null>(
    null,
  )
  const setVariableSettingsReader = useCallback(
    (reader: (() => VariableSettings) | null) => {
      variableSettingsReaderRef.current = reader
    },
    [],
  )

  const buildPayload = useCallback(
    (cells: NotebookCell[]) =>
      buildPersistPayloadPure({ ...readDocument(), cells }),
    [readDocument],
  )

  // Refs so the unmount-flush effect keeps stable deps and doesn't
  // re-fire on every parent render.
  const updateBufferRef = useRef(updateBuffer)
  updateBufferRef.current = updateBuffer
  const bufferIdRef = useRef(bufferId)
  bufferIdRef.current = bufferId

  // For a write that has the cells of the debounced one.
  const dropPending = useCallback(() => {
    if (persistTimeoutRef.current) {
      window.clearTimeout(persistTimeoutRef.current)
      persistTimeoutRef.current = null
    }
    pendingCellsRef.current = null
  }, [])

  // Stores one change with the rest of the document on screen: an agent's, or
  // one of the variables or the time range. `build` runs in the transaction, so
  // it has the edits made until then. Call it in the notebook's queue.
  const storeDocument = useCallback(
    async (
      build: () => NotebookViewState,
      { byAgent = false, first, onAccepted }: StoreDocumentOptions = {},
    ): Promise<StoreOutcome> => {
      let covered = 0
      let accepted = false
      const outcome = await storeChange(async () => {
        await first?.()
        const committed = await updateNotebookView(
          bufferIdRef.current,
          () => {
            const document = build()
            // The user left the notebook: the change is made where it is now.
            if (byAgent && disposedRef.current) refuse({ kind: "stopped" })
            covered = askedRef.current
            // The debounced write has the cells from before the agent's change.
            if (byAgent) dropPending()
            // What it puts on screen reads other tables than this transaction.
            Dexie.ignoreTransaction(() => {
              if (!onAccepted) return
              onAccepted()
              accepted = true
            })
            return document
          },
          // The preview of a closed notebook is never saved.
          !byAgent && !preview,
        )
        requireCommitted(committed)
      })
      if (outcome.kind === "stored") coveredRef.current = covered
      if (outcome.kind === "full" || outcome.kind === "storage_error")
        return { ...outcome, accepted }
      return outcome
    },
    [dropPending, preview],
  )

  // Stores the whole document of this tab, over what another tab stored: the
  // last save wins. Variables and the time range can still wait for list values
  // while this write does: take them as they are now.
  const writeDocument = useCallback(
    (build: () => NotebookViewState): Promise<void> => {
      const bufferId = bufferIdRef.current
      const asked = ++askedRef.current
      return enqueueBufferTask(bufferId, async () => {
        if (asked <= coveredRef.current) return
        const outcome = await storeChange(() => {
          const state = build()
          return updateBufferRef.current(bufferId, {
            notebookViewState: {
              ...state,
              settings: withVariableSettings(
                state.settings ?? {},
                variableSettingsReaderRef.current
                  ? variableSettingsReaderRef.current()
                  : readDocument().settings,
              ),
            },
          })
        })
        if (outcome.kind !== "stored") throw new Error(refusalMessage(outcome))
      })
    },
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
      void writeDocument(() => buildPayload(cells)).catch(console.warn)
    }, PERSIST_DEBOUNCE_MS)
  }, [writeDocument, buildPayload, preview])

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
  // follow-ups (snapshot cleanup) behind it.
  const persistImmediately = useCallback(
    (cells: NotebookCell[], exact = false): Promise<void> => {
      if (preview || disposedRef.current) return Promise.resolve()
      const effective = exact ? cells : (pendingCellsRef.current ?? cells)
      dropPending()
      // Do not let a later mode change replace this exact transition before
      // its write runs, e.g. when entering Edit adopts an example notebook.
      const snapshot = exact ? buildPayload(effective) : undefined
      return writeDocument(() => snapshot ?? buildPayload(effective))
    },
    [writeDocument, buildPayload, dropPending, preview],
  )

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
    void writeDocument(() => buildPayload(cells)).catch(console.warn)
  }, [writeDocument, buildPayload, preview])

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
    storeDocument,
    setVariableSettingsReader,
    persistCells,
    persistImmediately,
    persistDebounced,
    persistInterruptedRun,
  }
}
