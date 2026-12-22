import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"
import type {
  DeclareEntry,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
  TimeRange,
} from "../../../../store/notebook"
import type { Client } from "../../../../utils/questdb/client"
import {
  commitView,
  type ViewParts,
} from "../../../../utils/notebooks/notebookDexieView"
import {
  preparedForSettings,
  prepareNotebookVariables,
  readStoredGlobals,
  type StoredGlobals,
} from "../../../../utils/notebooks/notebookVariableOptions"
import {
  assertNotebookGlobalsRevision,
  replaceNotebookGlobals,
  retryOnGlobalsChange,
} from "../../../../store/notebookGlobals"
import { GLOBAL_OPTIONS_OWNER } from "../../../../store/notebookOptions"
import {
  getBufferActionSeq,
  signalUserEdit,
} from "../../../../utils/notebooks/notebookAIBridge"
import { trackEvent } from "../../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import { NotebookStateChangedError } from "../../../../utils/notebooks/notebookFreshness"
import type {
  NotebookTransitionResult,
  VariableSettingsDiff,
} from "../../../../utils/notebooks/notebookController/notebookTransitions"
import { commitVariables as commitPreparedVariables } from "./commitVariables"
import type {
  PreparedVariables,
  VariableErrors,
  VariableStep,
} from "./prepareVariables"
import {
  isTimeVariableName,
  sameTimeRange,
  TIME_VARIABLE_NAMES,
} from "./timeRange"
import { sameVariableName } from "../variableName"
import { changedVariableNames } from "./variableChanges"
import {
  assertNotebookVariablesUnchanged,
  type VariableApplyBaseline,
} from "./variableApplyConflict"
import type { GlobalVariablesActions } from "./globals/GlobalVariablesProvider"
import {
  showVariableUpdateError,
  type VariableOptionsByName,
  type useVariableOptions,
} from "./useVariableOptions"
import { affectedVariables, findVariable, usesVariables } from "../declareUtils"
import { listOptionsFor } from "./declareEntries"
import { copyGlobalsToLocals } from "./globals/copyGlobalsToLocals"
import { removeLocalVariables } from "./globals/removeLocalVariables"
import { withClickedValue, withCreatedVariables } from "./variableSelection"

type Args = {
  bufferId: number
  quest: Client
  globals: GlobalVariablesActions
  settingsRef: MutableRefObject<NotebookSettings>
  cellsRef: MutableRefObject<NotebookCell[]>
  listOptionsRef: MutableRefObject<VariableOptionsByName>
  readDocument: () => Omit<ViewParts, "cells">
  setSettingsState: Dispatch<SetStateAction<NotebookSettings>>
  getVariableErrors: () => VariableErrors
  applyVariableChanges: ReturnType<typeof useVariableOptions>["apply"]
  refreshStaleCells: (match: (sql: string) => boolean) => void
  // Settles once the document is durable; rejects with a typed persist failure.
  applyTransition: <T>(
    transition: (parts: ViewParts) => NotebookTransitionResult<T>,
  ) => Promise<T>
}

// What a dialog Apply writes besides the notebook's own variables.
type DialogApply = {
  globalVariables: NotebookVariable[]
  baseline: VariableApplyBaseline
  otherNotebooks: OtherNotebooksChange
}

type ApplySettingsOptions = {
  signal: AbortSignal
  onStep?: (step: VariableStep) => void
  validateAll: boolean
  dialog?: DialogApply
  selection: boolean
}

/** What replacing globals changes in the notebooks that use their names. */
export type OtherNotebooksChange = {
  copied: NotebookVariable[]
  overridden: string[]
}

export type RejectedVariables = {
  global: VariableErrors
  notebook: VariableErrors
}

/** The server or a check refused variables the user applied. */
export class VariablesRejectedError extends Error {
  constructor(readonly rejected: RejectedVariables) {
    super("Some variables cannot be applied")
    this.name = "VariablesRejectedError"
  }
}

// The errors of an Apply that should keep the dialog open. A variable that
// only waits for a value or a time range is applied, and so is one that
// failed before and was not touched.
const rejectedBy = (
  { errors, waiting }: PreparedVariables,
  previousErrors: VariableErrors,
  changed: string[],
): VariableErrors =>
  Object.fromEntries(
    Object.entries(errors).filter(
      ([name]) =>
        !waiting.includes(name) &&
        (changed.includes(name) || !Object.keys(previousErrors).includes(name)),
    ),
  )

const changesVariables = (diff: VariableSettingsDiff): boolean =>
  diff.changed.length > 0 || diff.redefined.length > 0 || diff.timeRangeChanged

export const useNotebookVariableUpdates = ({
  bufferId,
  quest,
  globals,
  settingsRef,
  cellsRef,
  listOptionsRef,
  readDocument,
  setSettingsState,
  getVariableErrors,
  applyVariableChanges,
  refreshStaleCells,
  applyTransition,
}: Args) => {
  const saveVariableSettings = useCallback(
    async (prepared: PreparedVariables, baseline?: VariableApplyBaseline) => {
      const outcome = await commitView(
        bufferId,
        {
          ...readDocument(),
          cells: cellsRef.current,
          settings: {
            ...settingsRef.current,
            variables: prepared.settings.variables,
            timeRange: prepared.settings.timeRange,
          },
        },
        baseline
          ? (view) =>
              assertNotebookVariablesUnchanged(view.settings ?? {}, baseline)
          : undefined,
      )
      if (outcome !== "committed")
        throw new Error("Notebook is no longer available.")
    },
    [bufferId, cellsRef, readDocument, settingsRef],
  )

  const publishVariableSettings = useCallback(
    (prepared: PreparedVariables) => {
      settingsRef.current = {
        ...settingsRef.current,
        variables: prepared.settings.variables,
        timeRange: prepared.settings.timeRange,
      }
      setSettingsState(settingsRef.current)
      signalUserEdit(bufferId)
    },
    [bufferId],
  )

  const applyNotebookSettings = useCallback(
    async (
      updateSettings: (current: NotebookSettings) => NotebookSettings,
      { signal, onStep, validateAll, dialog, selection }: ApplySettingsOptions,
    ) => {
      let preparedGlobal: PreparedVariables
      let nextGlobals: NotebookVariable[]
      let globalChanged: string[]
      let revision: number
      const attempt = () =>
        applyVariableChanges(() => updateSettings(settingsRef.current), {
          signal,
          onStep,
          selection,
          prepare: async (settings, signal) => {
            const changed = changedVariableNames(
              settingsRef.current.variables ?? [],
              settings.variables ?? [],
            )
            const stored = await readStoredGlobals()
            revision = dialog?.baseline.globalRevision ?? stored.revision
            nextGlobals = dialog?.globalVariables ?? stored.variables
            globalChanged = changedVariableNames(stored.variables, nextGlobals)
            const rangeChanged = !sameTimeRange(
              settingsRef.current.timeRange,
              settings.timeRange,
            )
            const result = await prepareNotebookVariables(
              {
                quest,
                signal,
                force: new Set(
                  [
                    ...changed,
                    ...globalChanged,
                    ...(rangeChanged ? TIME_VARIABLE_NAMES : []),
                  ].map((name) => name.toLowerCase()),
                ),
                validateAll,
                previousErrors: (owner) =>
                  owner === GLOBAL_OPTIONS_OWNER
                    ? globals.getErrors()
                    : getVariableErrors(),
                onStep,
              },
              bufferId,
              settings,
              nextGlobals,
            )
            if (dialog) {
              const rejected = {
                global: rejectedBy(
                  result.global,
                  globals.getErrors(),
                  globalChanged,
                ),
                notebook: rejectedBy(
                  result.notebook,
                  getVariableErrors(),
                  changed,
                ),
              }
              if (
                Object.keys(rejected.global).length > 0 ||
                Object.keys(rejected.notebook).length > 0
              )
                throw new VariablesRejectedError(rejected)
            }
            preparedGlobal = result.global
            return result.notebook
          },
          saveSettings: async (prepared) => {
            await commitPreparedVariables(
              GLOBAL_OPTIONS_OWNER,
              preparedGlobal,
              async () => {
                if (dialog && globalChanged.length > 0) {
                  // Read before the globals are replaced, which drops their
                  // stored values.
                  const { copied, overridden } = dialog.otherNotebooks
                  await copyGlobalsToLocals(copied, bufferId)
                  await removeLocalVariables(overridden, bufferId)
                  revision = await replaceNotebookGlobals(
                    nextGlobals,
                    revision,
                    signal,
                  )
                } else {
                  await assertNotebookGlobalsRevision(revision, signal)
                }
              },
              signal,
            )
            await saveVariableSettings(prepared, dialog?.baseline)
          },
          onCommit: (prepared) => {
            publishVariableSettings(prepared)
            globals.adoptVariables(
              { variables: nextGlobals, revision },
              preparedGlobal,
              bufferId,
            )
          },
        })
      // The dialog shows the user that the globals changed under it.
      await (dialog ? attempt() : retryOnGlobalsChange(attempt))
    },
    [
      applyVariableChanges,
      bufferId,
      getVariableErrors,
      globals,
      publishVariableSettings,
      quest,
      saveVariableSettings,
      settingsRef,
    ],
  )

  const applyVariableTransition = useCallback(
    async <T>(
      transition: (parts: ViewParts) => NotebookTransitionResult<T>,
      signal?: AbortSignal,
    ): Promise<T> => {
      const readParts = () => ({ ...readDocument(), cells: cellsRef.current })
      const actionSeq = getBufferActionSeq(bufferId)
      const requireUnchanged = () => {
        if (getBufferActionSeq(bufferId) !== actionSeq)
          throw new NotebookStateChangedError()
      }
      // The preview only tells which variables change. The transition runs
      // again right before the commit, so the cells it publishes are current.
      const preview = transition(readParts())
      // Without a variable change there is nothing to wait for: run on the
      // provider's own document, which tells a no-op by identity.
      if (!preview.variables || !changesVariables(preview.variables))
        return applyTransition(transition)
      const diff = preview.variables
      const controller = new AbortController()
      const operationSignal = signal ?? controller.signal
      let preparedGlobal: PreparedVariables
      let stored: StoredGlobals
      let committed = preview
      const attempt = () =>
        applyVariableChanges(preview.parts.settings, {
          signal: operationSignal,
          prepare: async (_settings, signal) => {
            requireUnchanged()
            stored = await readStoredGlobals()
            const result =
              preparedForSettings(
                preview.preparedVariables,
                preview.parts.settings,
                stored.variables,
              ) ??
              (await prepareNotebookVariables(
                {
                  quest,
                  signal,
                  validateAll: true,
                  force: new Set(
                    [
                      ...diff.changed,
                      ...diff.redefined,
                      ...(diff.timeRangeChanged
                        ? ["timeFrom", "timeTo", "timeFilter"]
                        : []),
                    ].map((name) => name.toLowerCase()),
                  ),
                },
                bufferId,
                preview.parts.settings,
                stored.variables,
              ))
            preparedGlobal = result.global
            return result.notebook
          },
          saveSettings: async () => {
            await assertNotebookGlobalsRevision(
              stored.revision,
              operationSignal,
            )
            requireUnchanged()
            committed = transition(readParts())
            // Published in the same tick as the read, so a result landing
            // during the write is not overwritten. The exact save this queues
            // also drops any pending debounced write of older cells; the
            // commit below reports a failed write.
            void applyTransition(() => ({
              ...committed,
              variables: undefined,
            })).catch(() => undefined)
            await commitPreparedVariables(
              GLOBAL_OPTIONS_OWNER,
              preparedGlobal,
              async () => {
                const result = await commitView(bufferId, committed.parts)
                if (result !== "committed")
                  throw new Error("Notebook is no longer available.")
              },
              operationSignal,
            )
          },
          onCommit: () => {
            globals.adoptVariables(stored, preparedGlobal, bufferId)
          },
        })
      await retryOnGlobalsChange(attempt)
      return committed.result
    },
    [
      applyTransition,
      applyVariableChanges,
      bufferId,
      globals,
      quest,
      cellsRef,
      readDocument,
    ],
  )

  const setTimeRange = useCallback(
    async (
      range: TimeRange | null,
      signal: AbortSignal = new AbortController().signal,
      onStep?: (step: VariableStep) => void,
    ) => {
      await applyNotebookSettings(
        (settings) => ({ ...settings, timeRange: range ?? undefined }),
        { signal, onStep, validateAll: false, selection: true },
      )
      void trackEvent(
        range
          ? ConsoleEvent.NOTEBOOK_TIME_RANGE_APPLY
          : ConsoleEvent.NOTEBOOK_TIME_RANGE_CLEAR,
        { notebookId: bufferId },
      )
    },
    [applyNotebookSettings, bufferId],
  )

  const applyVariables = useCallback(
    async (
      variables: NotebookVariable[],
      globalVariables: NotebookVariable[],
      baseline: VariableApplyBaseline,
      signal: AbortSignal,
      onStep: (step: VariableStep) => void,
      otherNotebooks: OtherNotebooksChange = { copied: [], overridden: [] },
    ) => {
      await applyNotebookSettings((settings) => ({ ...settings, variables }), {
        signal,
        onStep,
        validateAll: true,
        dialog: { globalVariables, baseline, otherNotebooks },
        selection: false,
      })
    },
    [applyNotebookSettings],
  )

  const updateVariable = useCallback(
    (
      name: string,
      update: (variable: NotebookVariable) => NotebookVariable,
    ) => {
      void applyVariableChanges(
        () => ({
          ...settingsRef.current,
          variables: (settingsRef.current.variables ?? []).map((variable) =>
            variable.name === name ? update(variable) : variable,
          ),
        }),
        {
          changed: [name],
          selection: true,
          saveSettings: saveVariableSettings,
          onCommit: publishVariableSettings,
        },
      ).catch(showVariableUpdateError)
    },
    [
      applyVariableChanges,
      publishVariableSettings,
      saveVariableSettings,
      settingsRef,
    ],
  )

  // A click on what is already selected saves nothing; it re-reads the cells
  // still showing rows for another value (after Apply in the Variables dialog,
  // or a Stop). A cell already reading keeps its read.
  const refreshCellsUsing = useCallback(
    (names: string[]) => {
      if (names.length === 0) return
      const used = affectedVariables(names, [
        ...globals.getVariables(),
        ...(settingsRef.current.variables ?? []),
      ])
      refreshStaleCells((sql) => usesVariables(sql, used))
    },
    [globals, refreshStaleCells, settingsRef],
  )

  const selectNotebookValues = useCallback(
    (picked: [string, string][]) => {
      // What the click changes is known once its turn in the queue comes.
      let changed: string[] = []
      void applyVariableChanges(
        () => {
          const next = [...(settingsRef.current.variables ?? [])]
          changed = []
          for (const [name, value] of picked) {
            const current = findVariable(next, name)
            if (!current) {
              changed.push(name)
              next.push({ name, kind: "expression", value })
              continue
            }
            const options =
              current.kind === "list"
                ? (listOptionsFor(current, listOptionsRef.current)?.options ??
                  [])
                : []
            const clicked = withClickedValue(current, value, options)
            if (clicked === current) continue
            changed.push(current.name)
            next[next.indexOf(current)] = clicked
          }
          return changed.length > 0
            ? { ...settingsRef.current, variables: next }
            : settingsRef.current
        },
        {
          selection: true,
          // A clicked value is a literal the console wrote.
          validateEntries: false,
          saveSettings: async (prepared) => {
            if (changed.length > 0) await saveVariableSettings(prepared)
          },
          onCommit: (prepared) => {
            if (changed.length > 0) publishVariableSettings(prepared)
          },
        },
      ).then(
        () =>
          refreshCellsUsing(
            picked
              .map(([name]) => name)
              .filter(
                (name) => !changed.some((c) => sameVariableName(c, name)),
              ),
          ),
        showVariableUpdateError,
      )
    },
    [
      applyVariableChanges,
      listOptionsRef,
      publishVariableSettings,
      refreshCellsUsing,
      saveVariableSettings,
      settingsRef,
    ],
  )

  const selectGlobalValue = useCallback(
    (name: string, value: string) => {
      void globals
        .updateVariable(name, (variable) =>
          withClickedValue(variable, value, globals.getListOptions(variable)),
        )
        .then((changed) => {
          if (!changed) refreshCellsUsing([name])
        })
    },
    [globals, refreshCellsUsing],
  )

  const setVariableValues = useCallback(
    (values: Record<string, string>) => {
      const notebookPicks: [string, string][] = []
      for (const [name, value] of Object.entries(values)) {
        // The time range owns these names, unless a variable from before
        // they were reserved has one and there is no range.
        if (
          isTimeVariableName(name) &&
          (settingsRef.current.timeRange ||
            !findVariable(settingsRef.current.variables, name))
        )
          continue
        const isGlobal =
          !findVariable(settingsRef.current.variables, name) &&
          findVariable(globals.getVariables(), name) !== undefined
        if (isGlobal) selectGlobalValue(name, value)
        else notebookPicks.push([name, value])
      }
      if (notebookPicks.length > 0) selectNotebookValues(notebookPicks)
    },
    [globals, selectGlobalValue, selectNotebookValues, settingsRef],
  )

  const declareVariables = useCallback(
    (created: DeclareEntry[]) => {
      void applyVariableChanges(
        () => ({
          ...settingsRef.current,
          variables: withCreatedVariables(
            settingsRef.current.variables ?? [],
            globals.getVariables(),
            created,
          ),
        }),
        {
          saveSettings: saveVariableSettings,
          onCommit: publishVariableSettings,
        },
      ).catch(showVariableUpdateError)
    },
    [
      applyVariableChanges,
      globals,
      publishVariableSettings,
      saveVariableSettings,
      settingsRef,
    ],
  )

  return {
    setTimeRange,
    applyVariables,
    updateVariable,
    setVariableValues,
    declareVariables,
    applyVariableTransition,
  }
}
