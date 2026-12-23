import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"
import type {
  DeclareEntry,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
  NotebookViewState,
  TimeRange,
} from "../../../../store/notebook"
import type { Client } from "../../../../utils/questdb/client"
import { enqueueBufferTask } from "../../../../utils/notebooks/notebookBufferQueue"
import {
  readNotebookView,
  updateNotebookView,
  type ViewParts,
} from "../../../../utils/notebooks/notebookDexieView"
import {
  preparedForSettings,
  prepareNotebookVariables,
  readStoredGlobals,
  type PreparedNotebookVariables,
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
  VariableFailures,
  VariableStep,
} from "./prepareVariables"
import {
  isTimeVariableName,
  sameTimeRange,
  TIME_VARIABLE_NAMES,
} from "./timeRange"
import { buildPersistPayload } from "../notebookUtils"
import type { useNotebookPersistence } from "../useNotebookPersistence"
import { sameVariableName } from "../variableName"
import { changedVariableNames, variablesEqual } from "./variableChanges"
import {
  variableSettingsOf,
  storedVariableSettings,
  variableSettingsToStore,
  type VariableSettings,
} from "./storedVariables"
import {
  assertNotebookVariablesUnchanged,
  VariablesUpdatedError,
  type VariableApplyBaseline,
} from "./variableApplyConflict"
import type { GlobalVariablesActions } from "./globals/GlobalVariablesProvider"
import {
  showVariableUpdateError,
  type VariableOptionsByName,
  type VariableUpdate,
  type useVariableOptions,
} from "./useVariableOptions"
import { affectedVariables, findVariable, usesVariables } from "../declareUtils"
import { listOptionsFor, listOptionsState } from "./declareEntries"
import { isQueryList } from "./options/fetchVariableOptions"
import { copyGlobalsToLocals } from "./globals/copyGlobalsToLocals"
import type { GlobalNameConflict } from "./globals/globalNameConflict"
import { removeLocalVariables } from "./globals/removeLocalVariables"
import { withClickedValue, withCreatedVariables } from "./variableSelection"

type Args = {
  bufferId: number
  quest: Client
  globals: GlobalVariablesActions
  settingsRef: MutableRefObject<NotebookSettings>
  // The variables and time range this tab last read or saved.
  savedVariablesRef: MutableRefObject<VariableSettings>
  cellsRef: MutableRefObject<NotebookCell[]>
  listOptionsRef: MutableRefObject<VariableOptionsByName>
  readDocument: () => Omit<ViewParts, "cells">
  documentToStore: ReturnType<typeof useNotebookPersistence>["documentToStore"]
  setSettingsState: Dispatch<SetStateAction<NotebookSettings>>
  getVariableErrors: () => VariableFailures
  applyVariableChanges: ReturnType<typeof useVariableOptions>["apply"]
  refetchWithDependents: ReturnType<
    typeof useVariableOptions
  >["refetchWithDependents"]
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
  // As in VariableUpdate.
  touches?: string[]
}

/** What replacing globals changes in the notebooks that use their names. */
export type OtherNotebooksChange = {
  copied: NotebookVariable[]
  overridden: GlobalNameConflict[]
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
  savedVariablesRef,
  cellsRef,
  listOptionsRef,
  readDocument,
  documentToStore,
  setSettingsState,
  getVariableErrors,
  applyVariableChanges,
  refetchWithDependents,
  refreshStaleCells,
  applyTransition,
}: Args) => {
  // Another tab can have stored other variables meanwhile. They stay, except
  // the ones changed here.
  const variablesToStore = useCallback(
    (settings: VariableSettings, stored: NotebookViewState | undefined) =>
      stored
        ? variableSettingsToStore(
            storedVariableSettings(stored),
            savedVariablesRef.current,
            settings,
          )
        : settings,
    [savedVariablesRef],
  )

  // A picker or dialog never saves the mounted cells. Even pending edits
  // have their own queued write, which checks its own document baseline.
  const saveVariableSettings = useCallback(
    async (
      prepared: Pick<PreparedVariables, "settings">,
      field: keyof VariableSettings = "variables",
      baseline?: VariableApplyBaseline,
    ) => {
      const { settings } = prepared
      const outcome = await updateNotebookView(bufferId, (stored) => {
        if (baseline)
          assertNotebookVariablesUnchanged(
            variablesToStore(settingsRef.current, stored),
            baseline,
          )
        const view =
          stored ??
          buildPersistPayload({ ...readDocument(), cells: cellsRef.current })
        const next = variablesToStore(
          { ...savedVariablesRef.current, [field]: settings[field] },
          stored,
        )
        // Publish the rebased picks too, without adopting unrelated bindings
        // that were not part of this validation.
        if (
          field === "variables" &&
          !baseline &&
          settings.variables &&
          next.variables !== settings.variables
        ) {
          const changed = new Set(
            changedVariableNames(
              savedVariablesRef.current.variables ?? [],
              settings.variables,
            ),
          )
          prepared.settings = {
            ...settings,
            variables: settings.variables.map((variable) =>
              changed.has(variable.name)
                ? (findVariable(next.variables, variable.name) ?? variable)
                : variable,
            ),
          }
        }
        const updated = { ...view.settings, [field]: next[field] }
        if (next[field] === undefined) delete updated[field]
        return { ...view, settings: updated }
      })
      if (outcome !== "committed")
        throw new Error("Notebook is no longer available.")
    },
    [
      bufferId,
      cellsRef,
      readDocument,
      savedVariablesRef,
      settingsRef,
      variablesToStore,
    ],
  )

  // Picks still being checked when the user leaves the notebook. The checks
  // stop with it, so the picks are saved without them, as a cell edit is: the
  // notebook loads its lists again when it opens.
  const pendingPicksRef = useRef(new Set<() => NotebookSettings>())
  const applyPick = useCallback(
    (pick: () => NotebookSettings, update: VariableUpdate) => {
      pendingPicksRef.current.add(pick)
      return applyVariableChanges(pick, update).finally(() =>
        pendingPicksRef.current.delete(pick),
      )
    },
    [applyVariableChanges],
  )
  const savePendingPicks = useCallback(() => {
    const before = settingsRef.current
    // A pick changes the settings the one before it left.
    for (const pick of pendingPicksRef.current) settingsRef.current = pick()
    const settings = settingsRef.current
    settingsRef.current = before
    if (variablesEqual(settings.variables ?? [], before.variables ?? [])) return
    signalUserEdit(bufferId)
    void enqueueBufferTask(bufferId, () =>
      saveVariableSettings({ settings }),
    ).catch(showVariableUpdateError)
  }, [bufferId, settingsRef, saveVariableSettings])
  useEffect(() => {
    window.addEventListener("pagehide", savePendingPicks)
    return () => {
      window.removeEventListener("pagehide", savePendingPicks)
      savePendingPicks()
    }
  }, [savePendingPicks])

  const publishVariableSettings = useCallback(
    (prepared: PreparedVariables, saved: boolean) => {
      if (saved)
        savedVariablesRef.current = variableSettingsOf(prepared.settings)
      settingsRef.current = {
        ...settingsRef.current,
        variables: prepared.settings.variables,
        timeRange: prepared.settings.timeRange,
      }
      setSettingsState(settingsRef.current)
      signalUserEdit(bufferId)
    },
    [bufferId, savedVariablesRef],
  )

  const readStoredSettings = useCallback(
    () =>
      enqueueBufferTask(bufferId, () => readNotebookView(bufferId)).then(
        storedVariableSettings,
        () => undefined,
      ),
    [bufferId],
  )

  // Another tab that replaced globals can have written this notebook's
  // variables: it copies a global into the notebooks that use it, or removes
  // the variable that hid it.
  const adoptStoredVariables = useCallback(
    (globalNames: string[]) => {
      const changed = [...globalNames]
      let stored: VariableSettings | undefined
      return applyVariableChanges(
        async () => {
          stored = await readStoredSettings()
          const current = settingsRef.current
          if (!stored) return current
          const { variables } = variableSettingsToStore(
            stored,
            savedVariablesRef.current,
            current,
          )
          const names = changedVariableNames(
            current.variables ?? [],
            variables ?? [],
          )
          if (names.length === 0) return current
          changed.push(...names)
          return { ...current, variables }
        },
        {
          changed,
          onCommit: (prepared) => {
            if (changed.length === globalNames.length) return
            publishVariableSettings(prepared, false)
            savedVariablesRef.current = {
              ...savedVariablesRef.current,
              variables: stored?.variables,
            }
          },
        },
      )
    },
    [
      applyVariableChanges,
      publishVariableSettings,
      readStoredSettings,
      savedVariablesRef,
      settingsRef,
    ],
  )

  const applyNotebookSettings = useCallback(
    async (
      updateSettings: (
        current: NotebookSettings,
      ) => NotebookSettings | Promise<NotebookSettings>,
      {
        signal,
        onStep,
        validateAll,
        dialog,
        selection,
        touches,
      }: ApplySettingsOptions,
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
          touches,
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
                  globals.getErrors().errors,
                  globalChanged,
                ),
                notebook: rejectedBy(
                  result.notebook,
                  getVariableErrors().errors,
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
                  await removeLocalVariables(
                    nextGlobals.map(({ name }) => name),
                    bufferId,
                    overridden,
                  )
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
            if (dialog)
              await saveVariableSettings(prepared, "variables", dialog.baseline)
            else if (selection)
              await saveVariableSettings(prepared, "timeRange")
          },
          onCommit: (prepared, saved) => {
            if (selection && saved)
              savedVariablesRef.current = {
                ...savedVariablesRef.current,
                timeRange: prepared.settings.timeRange,
              }
            publishVariableSettings(prepared, saved && !selection)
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
      savedVariablesRef,
      saveVariableSettings,
      settingsRef,
    ],
  )

  // An agent's change that leaves the variables as they are can still have
  // loaded lists that failed here. It reports them, so they are used too.
  const adoptLoadedLists = useCallback(
    async (
      prepared: PreparedNotebookVariables | undefined,
      signal: AbortSignal | undefined,
    ) => {
      const loadedOf = (
        { options, errors }: PreparedVariables,
        currentErrors: VariableErrors,
      ) =>
        Object.keys(options).filter(
          (name) => currentErrors[name] !== undefined && !errors[name],
        )
      const loaded = prepared
        ? [
            ...loadedOf(prepared.global, globals.getErrors().errors),
            ...loadedOf(prepared.notebook, getVariableErrors().errors),
          ]
        : []
      if (loaded.length === 0) return
      let stored: StoredGlobals
      let preparedGlobal: PreparedVariables
      const operationSignal = signal ?? new AbortController().signal
      await retryOnGlobalsChange(() =>
        applyVariableChanges(() => settingsRef.current, {
          signal: operationSignal,
          changed: loaded,
          prepare: async (settings, signal) => {
            stored = await readStoredGlobals()
            const values =
              preparedForSettings(prepared, settings, stored.variables) ??
              (await prepareNotebookVariables(
                { quest, signal, validateAll: true, force: new Set() },
                bufferId,
                settings,
                stored.variables,
              ))
            preparedGlobal = values.global
            return values.notebook
          },
          saveSettings: () =>
            commitPreparedVariables(
              GLOBAL_OPTIONS_OWNER,
              preparedGlobal,
              () =>
                assertNotebookGlobalsRevision(stored.revision, operationSignal),
              operationSignal,
            ),
          onCommit: () =>
            globals.adoptVariables(stored, preparedGlobal, bufferId),
        }),
      )
    },
    [
      applyVariableChanges,
      bufferId,
      getVariableErrors,
      globals,
      quest,
      settingsRef,
    ],
  )

  // Loads the lists among the names whose last load failed, before an agent's
  // run that uses them.
  const loadMissingLists = useCallback(
    async (names: ReadonlySet<string>) => {
      const isMissing = (
        variable: NotebookVariable,
        { errors, stale }: VariableFailures,
        options: readonly unknown[],
      ) =>
        isQueryList(variable) &&
        names.has(variable.name.toLowerCase()) &&
        errors[variable.name] !== undefined &&
        (options.length === 0 || stale.includes(variable.name))
      for (const variable of globals.getVariables())
        if (
          isMissing(
            variable,
            globals.getErrors(),
            globals.getListOptions(variable),
          )
        )
          await globals.refreshOptions(variable.name)
      for (const variable of settingsRef.current.variables ?? [])
        if (
          isMissing(
            variable,
            getVariableErrors(),
            listOptionsState(listOptionsRef.current, variable.name)?.options ??
              [],
          )
        )
          await refetchWithDependents(variable.name).catch(() => undefined)
    },
    [
      getVariableErrors,
      globals,
      listOptionsRef,
      refetchWithDependents,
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
      if (!preview.variables || !changesVariables(preview.variables)) {
        const result = await applyTransition(transition)
        await adoptLoadedLists(preview.preparedVariables, signal).catch(
          () => undefined,
        )
        return result
      }
      const diff = preview.variables
      const controller = new AbortController()
      const operationSignal = signal ?? controller.signal
      let preparedGlobal: PreparedVariables
      let stored: StoredGlobals
      let committed = preview
      const attempt = () =>
        applyVariableChanges(preview.parts.settings, {
          signal: operationSignal,
          // As when the user picks a time range.
          selection: diff.timeRangeChanged,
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
            await commitPreparedVariables(
              GLOBAL_OPTIONS_OWNER,
              preparedGlobal,
              async () => {
                const result = await updateNotebookView(bufferId, (view) => {
                  requireUnchanged()
                  committed = transition(readParts())
                  const document = documentToStore(
                    view,
                    buildPersistPayload(committed.parts),
                    variablesToStore(committed.parts.settings, view),
                  )
                  // Publish only after checking the stored row, in the same
                  // tick as the read. The exact save this queues supersedes
                  // any pending debounced write of older cells.
                  void applyTransition(() => ({
                    ...committed,
                    variables: undefined,
                  })).catch(() => undefined)
                  return document
                })
                if (result !== "committed")
                  throw new Error("Notebook is no longer available.")
              },
              operationSignal,
            )
          },
          onCommit: () => {
            savedVariablesRef.current = variableSettingsOf(
              committed.parts.settings,
            )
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
      documentToStore,
      savedVariablesRef,
      variablesToStore,
    ],
  )

  const setTimeRange = useCallback(
    async (
      range: TimeRange | null,
      signal: AbortSignal = new AbortController().signal,
      onStep?: (step: VariableStep) => void,
    ) => {
      if (sameTimeRange(range ?? undefined, settingsRef.current.timeRange))
        return
      await applyNotebookSettings(
        (settings) => ({ ...settings, timeRange: range ?? undefined }),
        {
          signal,
          onStep,
          validateAll: false,
          selection: true,
          touches: [...TIME_VARIABLE_NAMES],
        },
      )
      void trackEvent(
        range
          ? ConsoleEvent.NOTEBOOK_TIME_RANGE_APPLY
          : ConsoleEvent.NOTEBOOK_TIME_RANGE_CLEAR,
        { notebookId: bufferId },
      )
    },
    [applyNotebookSettings, bufferId, settingsRef],
  )

  // Another tab changed this notebook's variables or time range, so an Apply
  // was refused. The next one starts from what is stored.
  const takeOverStoredSettings = useCallback(
    () =>
      applyNotebookSettings(
        async (current) => {
          const stored = await readStoredSettings()
          return stored
            ? {
                ...current,
                ...variableSettingsToStore(
                  stored,
                  savedVariablesRef.current,
                  current,
                ),
              }
            : current
        },
        {
          signal: new AbortController().signal,
          validateAll: false,
          selection: false,
        },
      ),
    [applyNotebookSettings, readStoredSettings, savedVariablesRef],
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
      try {
        await applyNotebookSettings(
          (settings) => ({ ...settings, variables }),
          {
            signal,
            onStep,
            validateAll: true,
            dialog: { globalVariables, baseline, otherNotebooks },
            selection: false,
          },
        )
      } catch (error) {
        if (error instanceof VariablesUpdatedError)
          void takeOverStoredSettings().catch(showVariableUpdateError)
        throw error
      }
    },
    [applyNotebookSettings, takeOverStoredSettings],
  )

  const updateVariable = useCallback(
    (
      name: string,
      update: (variable: NotebookVariable) => NotebookVariable,
    ): Promise<boolean> =>
      applyPick(
        () => ({
          ...settingsRef.current,
          variables: (settingsRef.current.variables ?? []).map((variable) =>
            variable.name === name ? update(variable) : variable,
          ),
        }),
        {
          changed: [name],
          selection: true,
          keepUnsaved: true,
          saveSettings: saveVariableSettings,
          onCommit: publishVariableSettings,
        },
      ).then(
        () => true,
        (error) => {
          showVariableUpdateError(error)
          return false
        },
      ),
    [applyPick, publishVariableSettings, saveVariableSettings, settingsRef],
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
      void applyPick(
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
          touches: picked.map(([name]) => name),
          // A clicked value is a literal the console wrote.
          validateEntries: false,
          keepUnsaved: true,
          saveSettings: async (prepared) => {
            if (changed.length > 0) await saveVariableSettings(prepared)
          },
          onCommit: (prepared, saved) => {
            if (changed.length > 0) publishVariableSettings(prepared, saved)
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
      applyPick,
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
      void applyPick(
        () => ({
          ...settingsRef.current,
          variables: withCreatedVariables(
            settingsRef.current.variables ?? [],
            globals.getVariables(),
            created,
          ),
        }),
        {
          touches: created.map(({ name }) => name),
          keepUnsaved: true,
          saveSettings: saveVariableSettings,
          onCommit: publishVariableSettings,
        },
      ).catch(showVariableUpdateError)
    },
    [
      applyPick,
      globals,
      publishVariableSettings,
      saveVariableSettings,
      settingsRef,
    ],
  )

  return {
    adoptStoredVariables,
    setTimeRange,
    applyVariables,
    updateVariable,
    setVariableValues,
    declareVariables,
    applyVariableTransition,
    loadMissingLists,
  }
}
