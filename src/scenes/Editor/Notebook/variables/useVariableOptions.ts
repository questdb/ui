import { useCallback, useEffect, useRef, useState } from "react"
import { unstable_batchedUpdates } from "react-dom"
import { Dexie } from "dexie"
import { toast } from "../../../../components/Toast"
import type { DeclareEntry, NotebookSettings } from "../../../../store/notebook"
import { loadStoredOptions } from "../../../../store/notebookOptions"
import { enqueueBufferTask } from "../../../../utils/notebooks/notebookBufferQueue"
import { NotebookToolError } from "../../../../utils/notebooks/notebookToolError"
import type { Client } from "../../../../utils/questdb/client"
import type { ListOptionsState } from "./declareEntries"
import {
  isQueryList,
  fetchedValuesEntry,
  type VariableValuesEntry,
} from "./options/fetchVariableOptions"
import { listsAffectedByTimeRange } from "./options/affectedLists"
import { fetchedFromStored } from "./options/storedOptions"
import { changedVariableNames, redefinedVariableNames } from "./variableChanges"
import { TIME_VARIABLE_NAMES, sameTimeRange } from "./timeRange"
import { commitVariables } from "./commitVariables"
import {
  blockingErrors,
  prepareVariables,
  requireNotAborted,
  type PreparedVariables,
  type VariableErrors,
  type VariableFailures,
  type VariableStep,
} from "./prepareVariables"

export const showVariableUpdateError = (error: unknown): void => {
  if (error instanceof Error && error.name === "AbortError") return
  toast.error(
    error instanceof Error ? error.message : "Could not update variables",
  )
}

export type VariableOptionsStatus = "loading" | "ready" | "error"
export type VariableOptionsState = ListOptionsState & {
  status: VariableOptionsStatus
  context?: string
  columns: string[]
  fetchedAt?: number
  truncated: boolean
  warnings: string[]
  error?: string
}
export type VariableOptionsByName = Record<string, VariableOptionsState>
export type VariableUpdate = {
  signal?: AbortSignal
  prepare?: (
    settings: NotebookSettings,
    signal: AbortSignal,
  ) => Promise<PreparedVariables>
  onStep?: (step: VariableStep) => void
  changed?: string[]
  refresh?: string[]
  // The variables whose value the change can move, besides those that read
  // them. Only what uses them waits for it. Left out: any of them, unless
  // `changed` or `refresh` says which.
  touches?: string[]
  loadStored?: boolean
  validateEntries?: boolean
  // The user picked a value: the cells that use it re-read at once.
  selection?: boolean
  // With browser storage full, the change still applies until a reload. So do
  // fetched values, without this.
  keepUnsaved?: boolean
  saveSettings?: (prepared: PreparedVariables) => Promise<void>
  onCommit?: (prepared: PreparedVariables, saved: boolean) => void
}

const STORAGE_FULL = "Your browser storage may be full."

// Dexie reports a transaction the browser aborted, as it does with full
// storage, by the name of a cancelled operation.
const isStorageFailure = (error: unknown): boolean =>
  error instanceof Dexie.DexieError

type Args = {
  quest: Client
  owner: string
  getSettings: () => NotebookSettings
  getPrefixEntries: () => DeclareEntry[]
  getPrefixErrors?: () => VariableErrors
  waitForPrefix?: () => Promise<unknown>
  // Runs once a change is stored and its values are in use.
  onAdopted?: (names: string[], selection: boolean) => void
}

const listStates = (prepared: PreparedVariables): VariableOptionsByName =>
  Object.fromEntries(
    (prepared.settings.variables ?? []).filter(isQueryList).map(({ name }) => [
      name,
      {
        ...(prepared.options[name] ?? {
          options: [],
          columns: [],
          truncated: false,
          warnings: [],
        }),
        status: prepared.errors[name] ? "error" : "ready",
        error: prepared.errors[name],
      },
    ]),
  )

export const useVariableOptions = ({
  quest,
  owner,
  getSettings,
  getPrefixEntries,
  getPrefixErrors,
  waitForPrefix,
  onAdopted,
}: Args) => {
  const [state, setState] = useState<{
    listOptions: VariableOptionsByName
    errors: VariableErrors
  }>({ listOptions: {}, errors: {} })
  const [pending, setPending] = useState(0)
  const listOptionsRef = useRef<VariableOptionsByName>({})
  const snapshotRef = useRef<PreparedVariables>({
    settings: getSettings(),
    options: {},
    errors: {},
    stale: [],
    waiting: [],
    entries: [],
    report: [],
  })
  // Running changes, with the lower-case names they touch (null: any).
  const operationsRef = useRef(
    new Map<Promise<PreparedVariables>, ReadonlySet<string> | null>(),
  )
  const controllersRef = useRef(new Set<AbortController>())
  const loadingRef = useRef<Promise<PreparedVariables> | null>(null)
  const loadedRef = useRef(false)
  const tailRef = useRef<Promise<unknown>>(Promise.resolve())

  const adopt = useCallback((prepared: PreparedVariables) => {
    snapshotRef.current = prepared
    const listOptions = listStates(prepared)
    listOptionsRef.current = listOptions
    setState({ listOptions, errors: prepared.errors })
  }, [])

  const apply = useCallback(
    (
      proposal:
        | NotebookSettings
        | (() => NotebookSettings | Promise<NotebookSettings>),
      update: VariableUpdate = {},
    ): Promise<PreparedVariables> => {
      const controller = new AbortController()
      const abort = () => controller.abort()
      update.signal?.addEventListener("abort", abort, { once: true })
      if (update.signal?.aborted) abort()
      controllersRef.current.add(controller)
      setPending((count) => count + 1)
      // The notebook's saves and reads wait in its queue, so only storage
      // tasks enter it: a slow list query would hold them back, and a reload
      // then loses the user's edits. Changes keep their order in `tailRef`.
      const inBufferQueue = <T>(task: () => Promise<T>): Promise<T> =>
        owner.startsWith("buffer:")
          ? enqueueBufferTask(Number(owner.slice(7)), task)
          : task()
      const run = async () => {
        requireNotAborted(controller.signal)
        await waitForPrefix?.()
        requireNotAborted(controller.signal)
        const proposed = typeof proposal === "function" ? proposal() : proposal
        const settings = proposed instanceof Promise ? await proposed : proposed
        requireNotAborted(controller.signal)
        const before = snapshotRef.current
        let options = before.options
        if (update.loadStored) {
          const rows = await inBufferQueue(() => loadStoredOptions(owner))
          requireNotAborted(controller.signal)
          options = fetchedFromStored(rows)
          adopt({ ...before, settings, options })
        }
        const variables = settings.variables ?? []
        const rangeChanged = !sameTimeRange(
          before.settings.timeRange,
          settings.timeRange,
        )
        const changed =
          update.changed ??
          changedVariableNames(before.settings.variables ?? [], variables)
        const refresh =
          update.refresh ??
          redefinedVariableNames(before.settings.variables ?? [], variables)
        const prepared = update.prepare
          ? await update.prepare(settings, controller.signal)
          : await prepareVariables({
              quest,
              settings,
              prefixEntries: getPrefixEntries(),
              prefixErrors: getPrefixErrors?.(),
              options,
              errors: before.errors,
              stale: before.stale,
              changed: [
                ...changed,
                ...(rangeChanged ? TIME_VARIABLE_NAMES : []),
              ],
              refresh: [
                ...refresh,
                ...(rangeChanged
                  ? listsAffectedByTimeRange(variables).map((v) => v.name)
                  : []),
              ],
              signal: controller.signal,
              validateEntries: update.validateEntries,
              onStep: update.onStep,
            })
        requireNotAborted(controller.signal)
        update.onStep?.({ kind: "committing", name: "" })
        const saveSettings = update.saveSettings
        let saved = true
        await inBufferQueue(async () => {
          try {
            await commitVariables(
              owner,
              prepared,
              () => (saveSettings ? saveSettings(prepared) : Promise.resolve()),
              controller.signal,
            )
          } catch (error) {
            requireNotAborted(controller.signal)
            if (!isStorageFailure(error)) throw error
            if (saveSettings && !update.keepUnsaved)
              throw new NotebookToolError(
                "persist_failed",
                `The change could not be saved. ${STORAGE_FULL}`,
              )
            saved = false
          }
          unstable_batchedUpdates(() => {
            update.onCommit?.(prepared, saved)
            adopt(prepared)
          })
        })
        if (!saved && saveSettings && changed.length > 0)
          toast.error(
            `The new value is in use but could not be saved. ${STORAGE_FULL}`,
          )
        onAdopted?.(
          [
            ...new Set([
              ...changed,
              ...prepared.report.map((entry) => entry.name),
            ]),
          ],
          update.selection === true,
        )
        return prepared
      }
      const work = tailRef.current.catch(() => undefined).then(run)
      tailRef.current = work
      const { changed, refresh } = update
      const touches =
        update.touches ??
        (changed || refresh ? [...(changed ?? []), ...(refresh ?? [])] : null)
      operationsRef.current.set(
        work,
        touches && new Set(touches.map((name) => name.toLowerCase())),
      )
      void work
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          operationsRef.current.delete(work)
          controllersRef.current.delete(controller)
          update.signal?.removeEventListener("abort", abort)
          setPending((count) => count - 1)
        })
      return work
    },
    [
      adopt,
      getPrefixEntries,
      getPrefixErrors,
      onAdopted,
      owner,
      quest,
      waitForPrefix,
    ],
  )

  // Rows read with other values than the loaded ones are re-read, as after a
  // selection.
  const load = useCallback(() => {
    const work = apply(getSettings, {
      loadStored: true,
      refresh: (getSettings().variables ?? []).map((v) => v.name),
      // The other variables have their value in their definition.
      touches: (getSettings().variables ?? [])
        .filter(isQueryList)
        .map((v) => v.name),
      validateEntries: false,
      onCommit: () => {
        loadedRef.current = true
      },
      selection: true,
    })
    loadingRef.current = work
    void work.catch(() => {
      loadedRef.current = true
    })
    return work
  }, [apply, getSettings])
  const isLoaded = useCallback(() => loadedRef.current, [])

  const refetchChanged = useCallback(
    async (
      changed: string[],
      {
        refresh = [],
        selection,
      }: Pick<VariableUpdate, "refresh" | "selection">,
    ) => (await apply(getSettings, { changed, refresh, selection })).report,
    [apply, getSettings],
  )
  const refetchWithDependents = useCallback(
    async (name: string) =>
      (
        await apply(getSettings, {
          changed: [name],
          refresh: [name],
          selection: true,
        })
      ).report,
    [apply, getSettings],
  )
  const refetchForTimeRange = useCallback(async () => {
    const lists = listsAffectedByTimeRange(getSettings().variables ?? []).map(
      (v) => v.name,
    )
    const { report } = await apply(getSettings, {
      changed: [...TIME_VARIABLE_NAMES],
      refresh: lists,
      touches: lists,
      selection: true,
    })
    return report
  }, [apply, getSettings])
  const settle = useCallback(async (): Promise<VariableValuesEntry[]> => {
    await loadingRef.current?.catch(() => undefined)
    while (operationsRef.current.size > 0)
      await Promise.allSettled([...operationsRef.current.keys()])
    const { options, errors, stale } = snapshotRef.current
    return [
      ...Object.entries(options)
        .filter(([name]) => !stale.includes(name))
        .map(([name, fetched]) => fetchedValuesEntry(name, fetched)),
      ...Object.entries(errors).map(([name, error]) => ({ name, error })),
    ]
  }, [])
  const pendingFor = useCallback(
    (names: ReadonlySet<string>): Promise<unknown>[] =>
      [...operationsRef.current].flatMap(([work, touches]) =>
        touches === null || [...touches].some((name) => names.has(name))
          ? [work]
          : [],
      ),
    [],
  )
  const getErrors = useCallback((): VariableFailures => {
    const { errors, stale } = snapshotRef.current
    return { errors, stale }
  }, [])
  const getBlockingErrors = useCallback(
    () => blockingErrors(snapshotRef.current),
    [],
  )

  useEffect(() => {
    const controllers = controllersRef.current
    return () => {
      for (const controller of controllers) controller.abort()
    }
  }, [])

  return {
    ...state,
    listOptions:
      pending > 0
        ? Object.fromEntries(
            Object.entries(state.listOptions).map(([name, options]) => [
              name,
              { ...options, status: "loading" as const },
            ]),
          )
        : state.listOptions,
    pending: pending > 0,
    listOptionsRef,
    apply,
    adopt,
    getErrors,
    getBlockingErrors,
    isLoaded,
    load,
    refetchChanged,
    refetchWithDependents,
    refetchForTimeRange,
    settle,
    pendingFor,
  }
}
