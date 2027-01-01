import { createValidateWithGlobals } from "../../scenes/Editor/Notebook/declareUtils"
import {
  withCellTime,
  type NotebookDeclarations,
} from "../../scenes/Editor/Notebook/variables/cellTime"
import {
  findVariableReferences,
  referencedDeclareEntries,
} from "../../scenes/Editor/Notebook/variables/references"
import type { Client } from "../questdb/client"
import {
  IMPORT_CHECK_TIMEOUT_MS,
  type ImportValidateFor,
} from "./importRunPlan"
import {
  readStoredGlobals,
  resolveHeadlessDeclareEntries,
  type StoredGlobals,
} from "./notebookVariableOptions"

type SharedResolution = {
  promise: Promise<NotebookDeclarations>
  controller: AbortController
  waiters: number
  settled: boolean
}

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("Aborted", "AbortError")

const raceSignal = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      reject(abortReason(signal))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

const waitForResolution = (
  entry: SharedResolution,
  signal: AbortSignal,
  onEvict: () => void,
): Promise<NotebookDeclarations> => {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  if (entry.settled) return entry.promise
  entry.waiters++
  return new Promise<NotebookDeclarations>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      entry.waiters--
      onEvict()
      if (entry.waiters === 0 && !entry.settled) {
        entry.controller.abort(abortReason(signal))
      }
      reject(abortReason(signal))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    entry.promise.then(
      (value) => {
        if (settled) return
        settled = true
        entry.waiters--
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        entry.waiters--
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

// Share preparation only between statements that read the same inputs. An
// unrelated list must not consume a statement's validation deadline.
//
// Unlike a run, a check carries only the variables its statement names. It asks
// whether the statement writes, which the value of a view's parameter does not
// change. A broken variable that the statement does not need would turn the
// answer into an error, and an error does not hold a cell back.
export const createImportValidateFor =
  (quest: Client): ImportValidateFor =>
  ({ bufferId, view }) => {
    const settings = view.settings ?? {}
    let readingGlobals: Promise<StoredGlobals> | undefined
    const byInputs = new Map<string, SharedResolution>()
    const loadGlobals = (): Promise<StoredGlobals> => {
      if (!readingGlobals) {
        const pending = readStoredGlobals()
        readingGlobals = pending
        void pending.catch(() => {
          if (readingGlobals === pending) readingGlobals = undefined
        })
      }
      return readingGlobals
    }
    const resolve = async (
      sql: string,
      inputs: ReadonlySet<string>,
      signal?: AbortSignal,
    ): Promise<NotebookDeclarations> => {
      if (signal?.aborted) throw abortReason(signal)
      const fallback = signal ? undefined : new AbortController()
      const timer = fallback
        ? setTimeout(
            () =>
              fallback.abort(
                new Error(
                  `The server did not answer within ${IMPORT_CHECK_TIMEOUT_MS / 1000} s`,
                ),
              ),
            IMPORT_CHECK_TIMEOUT_MS,
          )
        : undefined
      const callerSignal = signal ?? fallback!.signal
      try {
        const globals = await raceSignal(loadGlobals(), callerSignal)
        if (callerSignal.aborted) throw abortReason(callerSignal)
        const key = JSON.stringify([...inputs].sort())
        let entry = byInputs.get(key)
        if (!entry) {
          const controller = new AbortController()
          const promise = resolveHeadlessDeclareEntries({
            bufferId,
            quest,
            settings,
            globals,
            sql,
            signal: controller.signal,
          })
          const created: SharedResolution = {
            promise,
            controller,
            waiters: 0,
            settled: false,
          }
          void promise.then(
            () => {
              created.settled = true
              const current = byInputs.get(key)
              if (!current || !current.settled) byInputs.set(key, created)
            },
            () => {
              created.settled = true
              if (byInputs.get(key) === created) byInputs.delete(key)
            },
          )
          byInputs.set(key, created)
          entry = created
        }
        const target = entry
        return await waitForResolution(target, callerSignal, () => {
          if (byInputs.get(key) === target) byInputs.delete(key)
        })
      } finally {
        clearTimeout(timer)
      }
    }
    return (cell) => async (sql, signal) => {
      if (signal?.aborted) throw abortReason(signal)
      const inputs = findVariableReferences(sql)
      const declarations = inputs.size
        ? await resolve(sql, inputs, signal)
        : undefined
      const entries = declarations
        ? referencedDeclareEntries(sql, withCellTime(declarations, cell))
        : []
      const definedVariables = declarations
        ? [...declarations.globals, ...declarations.variables]
        : undefined
      if (signal?.aborted) throw abortReason(signal)
      return createValidateWithGlobals(
        quest,
        () => entries,
        definedVariables ? () => definedVariables : undefined,
      )(sql, signal)
    }
  }
