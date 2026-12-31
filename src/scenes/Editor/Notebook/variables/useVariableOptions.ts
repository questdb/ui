import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { unstable_batchedUpdates } from "react-dom"
import { toast } from "../../../../components/Toast"
import type { NotebookSettings } from "../../../../store/notebook"
import { untilGlobalsHold } from "../../../../store/notebookGlobals"
import {
  bufferIdFromOptionsOwner,
  enqueueGlobalOptionsTask,
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  saveStoredOptionsIfOwnerExists,
} from "../../../../store/notebookOptions"
import {
  refusalMessage,
  type StoreOutcome,
} from "../../../../store/storeChange"
import { enqueueBufferTask } from "../../../../utils/notebooks/notebookBufferQueue"
import type { Client } from "../../../../utils/questdb/client"
import { fetchedFromStored } from "./options/storedOptions"
import { keepFreshListValues, keepListValues } from "./keepListValues"
import {
  EMPTY_LIVE_STATE,
  LiveVariables,
  type LiveScope,
  type LiveState,
} from "./liveVariables"
import {
  requireNotAborted,
  type PreparedVariables,
  type VariableStep,
} from "./prepareVariables"

export type {
  VariableOptionsByName,
  VariableOptionsState,
} from "./liveVariables"

/**
 * Tells the user what came of a change, unless it is stored or they stopped
 * it. Returns whether the change is in use.
 */
export const tellUser = (
  outcome: StoreOutcome,
  { usesUnsaved = false }: Pick<VariableApply, "usesUnsaved"> = {},
): boolean => {
  if (outcome.kind === "stored") return true
  if (outcome.kind === "stopped") return false
  const inUse = outcome.kind === "full" && usesUnsaved
  toast.error(
    inUse
      ? "The new value is in use but could not be saved. Your browser storage may be full."
      : refusalMessage(outcome),
  )
  return inUse
}

/**
 * What the time range, the Variables dialog or an agent applies: as a whole and
 * once its values are read, or not at all.
 */
export type VariableApply = {
  // The settings to prepare, read when the Apply before it has ended.
  propose: () => NotebookSettings
  // The variables it can change, in lower case. Statements that name one wait.
  names: ReadonlySet<string>
  prepare: (
    settings: NotebookSettings,
    signal: AbortSignal,
  ) => Promise<PreparedVariables>
  // Stores the change once its values are read. It can still refuse the change
  // when `signal` stops it.
  store: (
    prepared: PreparedVariables,
    signal: AbortSignal,
  ) => Promise<StoreOutcome>
  // With browser storage full, the change still applies until a reload.
  usesUnsaved?: boolean
  // Whether this Apply replaces the owner's variable definitions (default true).
  replacesScope?: boolean
  // Runs when the change goes into use.
  onCommit: (prepared: PreparedVariables) => void
  signal?: AbortSignal
  onStep?: (step: VariableStep) => void
}

type Args = {
  quest: Client
  owner: string
  // Both are called when needed, so they can be new ones on each render.
  getScope: () => LiveScope | null
  onChange: (state: LiveState) => void
}

export const useVariableOptions = ({
  quest,
  owner,
  getScope,
  onChange,
}: Args) => {
  const [state, setState] = useState<LiveState>(EMPTY_LIVE_STATE)
  const callbacksRef = useRef({ getScope, onChange })
  callbacksRef.current = { getScope, onChange }

  // The notebook's saves and reads wait in its queue, so only storage tasks
  // enter it: a slow list query would hold them back, and a reload then loses
  // the user's edits.
  const inBufferQueue = useCallback(
    <T>(task: () => Promise<T>): Promise<T> => {
      const bufferId = bufferIdFromOptionsOwner(owner)
      return bufferId !== null ? enqueueBufferTask(bufferId, task) : task()
    },
    [owner],
  )

  const live = useMemo(
    () =>
      new LiveVariables({
        quest,
        getScope: () => callbacksRef.current.getScope(),
        loadStored: () =>
          (owner === GLOBAL_OPTIONS_OWNER
            ? enqueueGlobalOptionsTask(() => loadStoredOptions(owner))
            : inBufferQueue(() => loadStoredOptions(owner))
          ).then(fetchedFromStored),
        // Values that storage has no room for are read again the next time.
        store: (name, fetched) =>
          void inBufferQueue(() =>
            saveStoredOptionsIfOwnerExists({ ...fetched, owner, name }),
          ).catch(() => undefined),
        onChange: (next) =>
          unstable_batchedUpdates(() => {
            setState(next)
            callbacksRef.current.onChange(next)
          }),
      }),
    [inBufferQueue, owner, quest],
  )
  useEffect(() => {
    live.start()
    return () => live.stop()
  }, [live])

  const disposedRef = useRef(false)
  const controllersRef = useRef(new Set<AbortController>())
  useEffect(() => {
    disposedRef.current = false
    const controllers = controllersRef.current
    return () => {
      disposedRef.current = true
      for (const controller of controllers) controller.abort()
    }
  }, [])

  // One Apply after the other: each starts from what the one before it left.
  const tailRef = useRef<Promise<unknown>>(Promise.resolve())
  const [applying, setApplying] = useState(0)
  const apply = useCallback(
    async (change: VariableApply): Promise<StoreOutcome> => {
      if (disposedRef.current || change.signal?.aborted)
        return { kind: "stopped" }
      const controller = new AbortController()
      const { signal } = controller
      const abort = () => controller.abort()
      change.signal?.addEventListener("abort", abort, { once: true })
      if (change.signal?.aborted) abort()
      controllersRef.current.add(controller)
      setApplying((count) => count + 1)
      const endApply = live.beginApply(change.names)
      let isInUse = false
      const attempt = async (): Promise<StoreOutcome> => {
        if (disposedRef.current) controller.abort()
        requireNotAborted(signal)
        const prepared = await change.prepare(change.propose(), signal)
        if (disposedRef.current) controller.abort()
        requireNotAborted(signal)
        change.onStep?.({ kind: "committing", name: "" })
        return inBufferQueue(async () => {
          if (disposedRef.current) controller.abort()
          requireNotAborted(signal)
          live.abortObsoleteFetches(prepared)
          const outcome = await change.store(prepared, signal)
          if (outcome.kind === "stored") {
            live.abortObsoleteFetches(prepared)
            await (change.replacesScope === false
              ? keepFreshListValues(owner, prepared)
              : keepListValues(owner, prepared))
          } else if (
            !(
              change.usesUnsaved &&
              !disposedRef.current &&
              (outcome.kind === "full"
                ? outcome.accepted !== false
                : outcome.kind === "storage_error" && outcome.accepted === true)
            )
          )
            return outcome
          isInUse = true
          unstable_batchedUpdates(() => {
            change.onCommit(prepared)
            endApply()
            live.adopt(prepared)
          })
          return outcome
        })
      }
      const work = tailRef.current
        .catch(() => undefined)
        .then(() => untilGlobalsHold(attempt))
      tailRef.current = work
      try {
        return await work
      } catch (error) {
        if (signal.aborted) return { kind: "stopped" }
        throw error
      } finally {
        if (!disposedRef.current) setApplying((count) => count - 1)
        controllersRef.current.delete(controller)
        change.signal?.removeEventListener("abort", abort)
        if (!isInUse) {
          // Nothing changed for the statements that waited.
          endApply()
          if (!disposedRef.current) live.update()
        }
      }
    },
    [inBufferQueue, live, owner],
  )

  return { ...state, isLoading: state.isLoading || applying > 0, live, apply }
}
