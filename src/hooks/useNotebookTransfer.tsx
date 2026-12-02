import { useEffect, useReducer } from "react"
import { toast } from "../components"
import { MAX_TABS, useEditor } from "../providers/EditorProvider"
import { bufferStore, MAX_BUFFER_NAME_LENGTH } from "../store/buffers"
import { runAllTabLimitMessage } from "../utils/buffers/tabLimit"
import { buildPersistPayload } from "../scenes/Editor/Notebook/notebookUtils"
import { persistCellSnapshot } from "../scenes/Editor/Notebook/persistCellSnapshot"
import {
  createTransferCells,
  createTransferView,
  type NotebookBatch,
  type NotebookTransferSource,
  type TransferQuery,
} from "../utils/notebooks/notebookTransfer"
import {
  markTransferSnapshotWritten,
  requestTransferMonitor,
  reserveTransferSnapshotWrite,
  stageTransferSnapshot,
} from "../utils/notebooks/notebookTransferState"
import { trackEvent } from "../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../modules/ConsoleEventTracker/events"
import { authSessionState } from "../modules/OAuth2/authSessionState"
import { SessionEndedError } from "../modules/OAuth2/session"
import { NotebookToolError } from "../utils/notebooks/notebookToolError"
import { notebookFailureReason } from "../utils/notebooks/notebookFailureReason"
import {
  movedToAnotherTab,
  type ReadyInBackgroundCause,
} from "../utils/notebooks/readyInBackground"
import { useEditorBusy } from "./useEditorBusy"
import { useReadyInBackgroundToast } from "./useReadyInBackgroundToast"

// Transfers create a new notebook next to the source tab. A Run all reuses the
// notebook an earlier Run all of the same script from the same tab created
// (runAllScript).
export type NotebookTransferRequest = {
  queries: TransferQuery[]
  source: NotebookTransferSource
  // The tab the transferred work came from: names the notebook and places it
  // next to that tab.
  sourceBufferId?: number
  label?: string
  monitor?: boolean
  compare?: boolean
  // An extra condition for bringing the notebook to the front, checked with
  // the transfer's own: the tab active when the transfer started is still
  // active, and no editor work would be aborted.
  canActivate?: () => boolean
  runBatch?: Omit<NotebookBatch, "cells">
  // The exact text of the script a Run all runs, with sourceBufferId and
  // runBatch. The new notebook keeps both; while the notebook an earlier Run
  // all of this text from that tab created is open and unchanged, the batch
  // runs there instead, and its own cells run.
  runAllScript?: string
}

// One transfer at a time, shared by every instance: "Convert to notebook"
// lives in a menu that unmounts when the item is selected, and the item shown
// when the menu reopens must still see the transfer in progress.
let transferBusy = false
const transferListeners = new Set<() => void>()
const setTransferBusy = (busy: boolean) => {
  transferBusy = busy
  transferListeners.forEach((listener) => listener())
}

export const useNotebookTransfer = () => {
  const { addOrReuseBuffer, buffers, setActiveBuffer, getActiveBufferId } =
    useEditor()
  const isEditorBusy = useEditorBusy()
  const showReadyInBackground = useReadyInBackgroundToast()
  const [, rerender] = useReducer((count: number) => count + 1, 0)
  const busy = transferBusy
  useEffect(() => {
    transferListeners.add(rerender)
    // A transfer may have ended between this render and the subscription.
    if (transferBusy !== busy) rerender()
    return () => {
      transferListeners.delete(rerender)
    }
  }, [])

  const transfer = async (request: NotebookTransferRequest): Promise<void> => {
    if (transferBusy) return
    setTransferBusy(true)
    // The user's tab at the click. The notebook comes to the front only while
    // that tab is still active; after a switch it stays in the background,
    // unless the user switched to the new notebook itself.
    const startedOnBufferId = getActiveBufferId()
    const session = authSessionState.capture()
    const abort = new AbortController()
    const unsubscribe = authSessionState.onEnd(() => abort.abort())
    const requireSession = () => {
      if (!session.isCurrent()) throw new SessionEndedError()
    }
    let notebookId: number | undefined
    let stage = "prepare"
    const trackFailure = (reason: string) => {
      if (!session.isCurrent()) return
      void trackEvent(ConsoleEvent.NOTEBOOK_TRANSFER_FAILED, {
        source: request.source,
        notebookId,
        stage,
        reason,
      })
    }
    try {
      const cells = createTransferCells(request.queries, {
        reserveResultPane: request.runBatch !== undefined,
      })
      const view = createTransferView(cells, request.compare)
      const sourceBuffer = buffers.find(
        (buffer) => buffer.id === request.sourceBufferId,
      )
      const label = (
        request.label ?? `${sourceBuffer?.label ?? "Query"} – notebook`
      ).slice(0, MAX_BUFFER_NAME_LENGTH)
      const runAllSource =
        request.runAllScript !== undefined &&
        request.runBatch !== undefined &&
        request.sourceBufferId !== undefined
          ? { bufferId: request.sourceBufferId, script: request.runAllScript }
          : undefined
      stage = "create"
      const added = await addOrReuseBuffer(
        {
          label,
          notebookViewState: buildPersistPayload(
            view.cells,
            view.focusedCellId ?? null,
            null,
            view.settings,
          ),
          ...(runAllSource ? { runAllSource } : {}),
        },
        {
          activate: false,
          afterBufferId: sourceBuffer?.id,
          signal: abort.signal,
          ...(runAllSource
            ? { tabLimitMessage: runAllTabLimitMessage(MAX_TABS) }
            : {}),
        },
      )
      if (added?.buffer.id === undefined) {
        trackFailure("tab_limit")
        return
      }
      requireSession()
      const bufferId = added.buffer.id
      // An earlier Run all's notebook: its stored cells run, and nothing of
      // the new view is written to it.
      const reused = added.reused
      notebookId = bufferId
      if (!reused)
        void trackEvent(ConsoleEvent.NOTEBOOK_CREATE, {
          source: request.source,
          notebookId: bufferId,
        })
      const savedAt = Date.now()
      const snapshots = (reused ? [] : view.cells).flatMap((cell) =>
        cell.result
          ? [
              {
                bufferId,
                cellId: cell.id,
                results: cell.result.results,
                savedAt,
                activeResultIndex: 0,
              },
            ]
          : [],
      )
      // The tab is already in the tab bar and can be opened while the results
      // are written. Stage every result before the first write, in this same
      // continuation: a notebook that mounts mid-write then finds all of them,
      // and never marks a not-yet-written cell's result as missing.
      const writes = snapshots.map((snapshot) => {
        stageTransferSnapshot(snapshot)
        return {
          snapshot,
          slot: reserveTransferSnapshotWrite(bufferId, snapshot.cellId),
        }
      })
      stage = "persist_results"
      try {
        for (const { snapshot, slot } of writes) {
          if (slot.wasDiscarded()) continue
          const saved = await persistCellSnapshot(snapshot)
          requireSession()
          if (saved) markTransferSnapshotWritten(bufferId, snapshot.cellId)
          else trackFailure("result_not_saved")
        }
      } finally {
        writes.forEach(({ slot }) => slot.release())
      }
      if (request.monitor) requestTransferMonitor(bufferId, cells[0].id)
      stage = "activate"
      const current = await bufferStore.getById(bufferId)
      requireSession()
      if (!current || current.archived)
        throw new NotebookToolError(
          current ? "archived" : "deleted",
          "The destination notebook is no longer open.",
        )
      // A script or query started while the results were saved would be
      // aborted by switching away from the editor, and a user who moved to
      // another tab keeps it. The notebook stays in the tab bar instead. A
      // user who already opened the notebook gets its batch there.
      let tabChanged = false
      const canActivate = () => {
        tabChanged = movedToAnotherTab(
          getActiveBufferId(),
          startedOnBufferId,
          bufferId,
        )
        return (
          session.isCurrent() &&
          !isEditorBusy() &&
          !tabChanged &&
          (request.canActivate?.() ?? true)
        )
      }
      const batchCells = reused
        ? (current.notebookViewState?.cells ?? [])
        : view.cells
      const notebookBatch = request.runBatch
        ? {
            ...request.runBatch,
            cells: batchCells.map(({ id, value }) => ({ id, sql: value })),
          }
        : undefined
      if (
        !canActivate() ||
        !(await setActiveBuffer(current, {
          focus: true,
          canActivate,
          ...(notebookBatch ? { notebookBatch } : {}),
        }))
      ) {
        if (!session.isCurrent()) return
        const cause: ReadyInBackgroundCause = tabChanged
          ? "tab_changed"
          : "editor_running"
        trackFailure(cause)
        if (notebookBatch) {
          toast.info(
            reused
              ? `The queries haven’t run in ${current.label}.`
              : `${current.label} was created. Its queries haven’t run.`,
          )
          return
        }
        showReadyInBackground(bufferId, current.label)
        return
      }
      requireSession()
      void trackEvent(ConsoleEvent.NOTEBOOK_TRANSFER, {
        source: request.source,
        notebookId: bufferId,
        cellCount: cells.length,
        capturedResults: cells.filter((c) => c.result != null).length,
      })
    } catch (error) {
      trackFailure(notebookFailureReason(error))
      if (session.isCurrent())
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not add this work to a notebook.",
        )
    } finally {
      unsubscribe()
      setTransferBusy(false)
    }
  }

  return { transfer, busy }
}
