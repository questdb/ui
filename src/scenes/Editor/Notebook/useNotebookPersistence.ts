import { useCallback, useEffect, useRef, type MutableRefObject } from "react"
import { toast } from "../../../components/Toast"
import { bufferStore } from "../../../store/buffers"
import { db } from "../../../store/db"
import type { useEditor } from "../../../providers/EditorProvider"
import type { NotebookCell, NotebookViewState } from "../../../store/notebook"
import { enqueueBufferTask } from "../../../utils/notebooks/notebookBufferQueue"
import {
  commitView,
  migratePersistedNotebookView,
  partsOf,
  readNotebookBufferMeta,
  type ViewParts,
} from "../../../utils/notebooks/notebookDexieView"
import { getMountEpoch } from "../../../utils/notebooks/notebookController"
import { NotebookStateChangedError } from "../../../utils/notebooks/notebookFreshness"
import { buildPersistPayload as buildPersistPayloadPure } from "./notebookUtils"
import { notebookDocumentToStore } from "./storedNotebook"
import {
  storedVariableSettings,
  variableSettingsOf,
  variableSettingsToStore,
  withVariableSettings,
  VariableEditConflict,
  type VariableSettings,
} from "./variables/storedVariables"

const PERSIST_DEBOUNCE_MS = 300

type UpdateBuffer = ReturnType<typeof useEditor>["updateBuffer"]

type Options = {
  bufferId: number
  initialState: NotebookViewState
  updateBuffer: UpdateBuffer
  // Reads the latest document state besides the cells; must be ref-stable.
  readDocument: () => Omit<ViewParts, "cells">
  // The variables and time range this tab last read or saved.
  savedVariablesRef: MutableRefObject<VariableSettings>
  preview: boolean
  flushRefreshSnapshots: () => void
}

// On unmount, flushes any pending debounced write via refs so a tab
// switch can't drop the last edit.
export const useNotebookPersistence = ({
  bufferId,
  initialState,
  updateBuffer,
  readDocument,
  savedVariablesRef,
  preview,
  flushRefreshSnapshots,
}: Options) => {
  const persistTimeoutRef = useRef<number | null>(null)
  const pendingCellsRef = useRef<NotebookCell[] | null>(null)
  const disposedRef = useRef(false)
  const savedDocumentRef = useRef(initialState)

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

  // The direct agent commit and its queued save use the same baseline.
  const documentToStore = useCallback(
    (
      stored: NotebookViewState | undefined,
      state: NotebookViewState,
      variables: VariableSettings,
    ): NotebookViewState => {
      const document = stored
        ? notebookDocumentToStore(
            buildPersistPayloadPure(
              partsOf(migratePersistedNotebookView(stored)),
            ),
            buildPersistPayloadPure(partsOf(savedDocumentRef.current)),
            state,
          )
        : state
      return {
        ...document,
        settings: withVariableSettings(document.settings ?? {}, variables),
      }
    },
    [],
  )

  // Variables and the time range have one writer in this tab, whose change can
  // still wait for list values while this write does: take them as they are
  // now. Another tab can have stored others, which this save must not undo.
  const writeDocument = useCallback(
    (build: () => NotebookViewState) => {
      const bufferId = bufferIdRef.current
      return enqueueBufferTask(bufferId, async () => {
        const saved = await db
          .transaction("rw", db.buffers, async () => {
            const view = (await bufferStore.getById(bufferId))
              ?.notebookViewState
            const state = build()
            const current = variableSettingsOf(readDocument().settings)
            let variables = current
            let baseline = current
            if (view) {
              const stored = storedVariableSettings(view)
              try {
                variables = variableSettingsToStore(
                  stored,
                  savedVariablesRef.current,
                  current,
                )
              } catch (error) {
                // A pick retained after storage filled can still conflict. Keep
                // it unsaved, but do not lose a disjoint cell edit with it.
                if (!(error instanceof VariableEditConflict)) throw error
                toast.error(error.message)
                variables = stored
                baseline = savedVariablesRef.current
              }
            }
            await updateBufferRef.current(bufferId, {
              notebookViewState: documentToStore(view, state, variables),
            })
            return { state, baseline }
          })
          .catch((error: unknown) => {
            if (error instanceof NotebookStateChangedError)
              toast.error(error.message)
            throw error
          })
        savedDocumentRef.current = saved.state
        savedVariablesRef.current = saved.baseline
      })
    },
    [documentToStore, readDocument, savedVariablesRef],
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
      return writeDocument(() => snapshot ?? buildPayload(effective))
    },
    [writeDocument, buildPayload, preview],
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
    documentToStore,
    persistCells,
    persistImmediately,
    persistDebounced,
    persistInterruptedRun,
  }
}
