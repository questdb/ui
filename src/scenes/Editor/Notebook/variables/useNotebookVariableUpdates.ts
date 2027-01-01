import {
  useCallback,
  useLayoutEffect,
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
  TimeRange,
} from "../../../../store/notebook"
import {
  refusalMessage,
  refuse,
  refuseIfStopped,
  storeChange,
  type StoreOutcome,
} from "../../../../store/storeChange"
import type { Client } from "../../../../utils/questdb/client"
import { enqueueBufferTask } from "../../../../utils/notebooks/notebookBufferQueue"
import type { ViewParts } from "../../../../utils/notebooks/notebookDexieView"
import {
  preparedForSettings,
  prepareNotebookVariables,
  readStoredGlobals,
  type PreparedNotebookVariables,
  type StoredGlobals,
} from "../../../../utils/notebooks/notebookVariableOptions"
import {
  noteLocalGlobalRevision,
  replaceNotebookGlobals,
  requireGlobalsRevision,
} from "../../../../store/notebookGlobals"
import { GLOBAL_OPTIONS_OWNER } from "../../../../store/notebookOptions"
import {
  getBufferActionSeq,
  signalUserEdit,
} from "../../../../utils/notebooks/notebookAIBridge"
import { trackEvent } from "../../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../../modules/ConsoleEventTracker/events"
import {
  NotebookStateChangedError,
  signalUserGlobalVariablesEdit,
} from "../../../../utils/notebooks/notebookFreshness"
import { refusalError } from "../../../../utils/notebooks/refusalError"
import type {
  NotebookTransitionResult,
  VariableSettingsDiff,
} from "../../../../utils/notebooks/notebookController/notebookTransitions"
import type { NotebookMutateOptions } from "../../../../utils/notebooks/notebookController/notebookController"
import { keepFreshListValues, keepListValues } from "./keepListValues"
import type { LiveState, LiveVariables } from "./liveVariables"
import type {
  PreparedVariables,
  VariableErrors,
  VariableStep,
} from "./prepareVariables"
import { variablePrecheck } from "./queryChecks"
import {
  resolveBindings,
  variableReferences,
  type RequiredVariables,
} from "./references"
import {
  isTimeVariableName,
  sameTimeRange,
  TIME_VARIABLE_NAMES,
} from "./timeRange"
import { buildPersistPayload } from "../notebookUtils"
import { undoesCellEdit } from "../cellContent"
import type { useNotebookPersistence } from "../useNotebookPersistence"
import {
  changedVariableNames,
  variablesEqual,
  variablesMovedBy,
} from "./variableChanges"
import { withVariableSettings, type VariableSettings } from "./storedVariables"
import type { GlobalVariablesActions } from "./globals/GlobalVariablesProvider"
import {
  tellUser,
  type VariableApply,
  type useVariableOptions,
} from "./useVariableOptions"
import { affectedVariables, findVariable, usesVariables } from "../declareUtils"
import { listOptionsFor } from "./declareEntries"
import { applyGlobalDemotions } from "./globals/copyGlobalsToLocals"
import type { GlobalNameConflict } from "./globals/globalNameConflict"
import type { GlobalReference } from "./globals/globalReferences"
import { removeLocalVariables } from "./globals/removeLocalVariables"
import { PROBLEM_MESSAGES } from "./variableDrafts"
import { withClickedValue, withCreatedVariables } from "./variableSelection"

type Args = {
  bufferId: number
  // Of a closed notebook, which is never saved.
  preview: boolean
  quest: Client
  globals: GlobalVariablesActions
  settingsRef: MutableRefObject<NotebookSettings>
  cellsRef: MutableRefObject<NotebookCell[]>
  live: LiveVariables
  readDocument: () => Omit<ViewParts, "cells">
  persistence: Pick<
    ReturnType<typeof useNotebookPersistence>,
    "storeDocument" | "setVariableSettingsReader"
  >
  setSettingsState: Dispatch<SetStateAction<NotebookSettings>>
  applyVariableChanges: ReturnType<typeof useVariableOptions>["apply"]
  // As refreshStale of the refresh engine.
  refreshStaleCells: (match: (sql: string) => boolean) => void
  // Puts a transition on screen. The caller stores it.
  publishTransition: (out: NotebookTransitionResult<unknown>) => void
  // Drops what the stored transition no longer references.
  dropSnapshotsOf: (out: NotebookTransitionResult<unknown>) => void
}

/** What replacing globals changes in the notebooks that use their names. */
export type OtherNotebooksChange = {
  // Whether they get a copy of the globals that are removed.
  copiesRemoved: boolean
  overridden: GlobalNameConflict[]
  demoted: GlobalReference[]
  expectedGlobalsRevision?: number
}

class StaleGlobalsError extends Error {
  constructor() {
    super("globals_changed")
    this.name = "StaleGlobalsError"
  }
}

// What a dialog Apply writes besides the notebook's own variables.
type DialogApply = OtherNotebooksChange & {
  // Left out if the user did not edit them.
  globalVariables?: NotebookVariable[]
}

// A change that is prepared together with the shared variables it reads.
type SharedApply = Pick<
  VariableApply,
  "propose" | "signal" | "onStep" | "usesUnsaved"
> & {
  validateAll: boolean
  writesLocal: boolean
  dialog?: DialogApply
  // Values that were read before, used while they are for the same settings.
  prepared?: PreparedNotebookVariables
  // As in VariableApply, with the check of the shared variables to run first.
  store: (
    prepared: PreparedVariables,
    signal: AbortSignal,
    first: () => Promise<void>,
  ) => Promise<StoreOutcome>
  onCommit?: (prepared: PreparedNotebookVariables) => void
  validateVariables?: (prepared: PreparedNotebookVariables) => void
}

export type RejectedVariables = {
  global: VariableErrors
  notebook: VariableErrors
}

/** The server or a check refused variables the user applied. */
export class VariablesRejectedError extends Error {
  constructor(readonly rejected: RejectedVariables) {
    const [[name, error]] = Object.entries({
      ...rejected.notebook,
      ...rejected.global,
    })
    super(`@${name}: ${error}`)
    this.name = "VariablesRejectedError"
  }
}

const withoutMeta = (variable: NotebookVariable): NotebookVariable => ({
  ...variable,
  label: "",
  description: "",
})

const previousPlace = (
  variable: NotebookVariable,
  before: NotebookVariable[],
  below: NotebookVariable[],
): number => {
  const isCopy = (other: NotebookVariable) =>
    variablesEqual([other], [variable])
  return findVariable(below, variable.name)
    ? before.findIndex(isCopy)
    : before.findLastIndex(isCopy)
}

const scopedBindings = (variables: NotebookVariable[], sharedCount: number) =>
  variables.map((variable, index) => ({
    name: variable.name,
    variable,
    isLocal: index >= sharedCount,
  }))

const inputsChangedFor = (
  variable: NotebookVariable,
  beforeAbove: NotebookVariable[],
  afterAbove: NotebookVariable[],
  beforeSharedCount: number,
  afterSharedCount: number,
): boolean => {
  const names = variableReferences(variable)
  const previous = resolveBindings(
    names,
    scopedBindings(beforeAbove, beforeSharedCount),
    (item) => variableReferences(item.variable),
  ).entries
  const current = resolveBindings(
    names,
    scopedBindings(afterAbove, afterSharedCount),
    (item) => variableReferences(item.variable),
  ).entries
  if (previous.length !== current.length) return true
  return previous.some(
    (prev, index) =>
      prev.isLocal !== current[index].isLocal ||
      !variablesEqual(
        [withoutMeta(prev.variable)],
        [withoutMeta(current[index].variable)],
      ),
  )
}

type ScopeTransition = {
  prepared: PreparedVariables
  previousState: LiveState
  scopeBefore: NotebookVariable[]
  scopeAfter: NotebookVariable[]
  before: NotebookVariable[]
  aboveAfter: NotebookVariable[]
  belowAfter: NotebookVariable[]
  beforeSharedCount: number
  afterSharedCount: number
}

const scopeRejections = ({
  prepared: { errors, waiting },
  previousState: { errors: previousErrors, waiting: previousWaiting },
  scopeBefore,
  scopeAfter,
  before,
  aboveAfter,
  belowAfter,
  beforeSharedCount,
  afterSharedCount,
}: ScopeTransition): VariableErrors => {
  const rejected: VariableErrors = {}
  const previousErrorNames = new Set(Object.keys(previousErrors))
  for (const [index, variable] of scopeAfter.entries()) {
    const { name } = variable
    const place = previousPlace(variable, before, belowAfter)
    const beforeAbove = before.slice(0, Math.max(place, 0))
    const afterAbove = [...aboveAfter, ...scopeAfter.slice(0, index)]

    const lost = [...variableReferences(variable)].filter(
      (ref) => findVariable(beforeAbove, ref) && !findVariable(afterAbove, ref),
    )
    const lostProblem = variablePrecheck(
      variable,
      { declaredAbove: [], hasTimeRange: true },
      new Set(lost),
    )
    if (lostProblem) {
      rejected[name] = lostProblem.message
      continue
    }

    if (!Object.prototype.hasOwnProperty.call(errors, name)) continue
    if (waiting.includes(name)) continue
    const isEdited = !scopeBefore.some((other) =>
      variablesEqual([other], [variable]),
    )
    const isNew =
      !previousErrorNames.has(name) || previousWaiting.includes(name)
    if (
      isEdited ||
      (isNew &&
        (place < 0 ||
          inputsChangedFor(
            variable,
            beforeAbove,
            afterAbove,
            beforeSharedCount,
            afterSharedCount,
          )))
    ) {
      rejected[name] = errors[name]
    }
  }
  return rejected
}

const overriddenOnBuffer = (
  overridden: GlobalNameConflict[],
  bufferId: number,
): Set<string> =>
  new Set(
    overridden.flatMap(({ name, targets }) =>
      targets.some((target) => target.bufferId === bufferId)
        ? [name.toLowerCase()]
        : [],
    ),
  )

const sharedCollisions = (
  ownBefore: NotebookVariable[],
  sharedBefore: NotebookVariable[],
  shared: NotebookVariable[],
  own: NotebookVariable[],
  overriddenHere: ReadonlySet<string>,
): RejectedVariables => ({
  global: Object.fromEntries(
    shared.flatMap(({ name }) =>
      !findVariable(sharedBefore, name) &&
      findVariable(ownBefore, name) &&
      findVariable(own, name) &&
      !overriddenHere.has(name.toLowerCase())
        ? [[name, PROBLEM_MESSAGES.duplicateName] as const]
        : [],
    ),
  ),
  notebook: Object.fromEntries(
    own.flatMap(({ name }) =>
      !findVariable(ownBefore, name) && findVariable(shared, name)
        ? [[name, PROBLEM_MESSAGES.duplicateName] as const]
        : [],
    ),
  ),
})

const changesVariables = (diff: VariableSettingsDiff | undefined): boolean =>
  diff !== undefined &&
  (diff.changed.length > 0 ||
    diff.redefined.length > 0 ||
    diff.timeRangeChanged)

export const useNotebookVariableUpdates = ({
  bufferId,
  preview,
  quest,
  globals,
  settingsRef,
  cellsRef,
  live,
  readDocument,
  persistence: { storeDocument, setVariableSettingsReader },
  setSettingsState,
  applyVariableChanges,
  refreshStaleCells,
  publishTransition,
  dropSnapshotsOf,
}: Args) => {
  // For each pick that is not stored yet, the variable that it replaced.
  const replacedRef = useRef(
    new WeakMap<NotebookVariable, NotebookVariable | undefined>(),
  )

  const committedVariables = useCallback((): NotebookVariable[] | undefined => {
    const current = settingsRef.current.variables
    if (!current) return undefined
    const replaced = replacedRef.current
    let hasPending = false
    const committed = current.flatMap((variable) => {
      if (!replaced.has(variable)) return [variable]
      hasPending = true
      let previous: NotebookVariable | undefined = variable
      while (previous && replaced.has(previous))
        previous = replaced.get(previous)
      return previous ? [previous] : []
    })
    return hasPending ? committed : current
  }, [settingsRef])

  const readCommittedVariableSettings = useCallback(
    (): VariableSettings => ({
      ...settingsRef.current,
      variables: committedVariables(),
    }),
    [committedVariables, settingsRef],
  )

  useLayoutEffect(() => {
    setVariableSettingsReader(readCommittedVariableSettings)
  }, [readCommittedVariableSettings, setVariableSettingsReader])

  // Stores the variables or the time range of a change of the user, with what
  // else is on screen by then. `changed` runs in the transaction, after `first`.
  const storeSettings = useCallback(
    (
      changed: () => Partial<VariableSettings>,
      first?: () => Promise<unknown>,
    ): Promise<StoreOutcome> =>
      storeDocument(
        () =>
          buildPersistPayload({
            ...readDocument(),
            settings: {
              ...settingsRef.current,
              ...readCommittedVariableSettings(),
              ...changed(),
            },
            cells: cellsRef.current,
          }),
        { first },
      ),
    [
      cellsRef,
      readCommittedVariableSettings,
      readDocument,
      settingsRef,
      storeDocument,
    ],
  )

  const publishSettings = useCallback(
    (settings: Partial<VariableSettings>) => {
      settingsRef.current = { ...settingsRef.current, ...settings }
      setSettingsState(settingsRef.current)
      signalUserEdit(bufferId)
    },
    [bufferId, setSettingsState, settingsRef],
  )

  // Whether a statement reads one of these, itself or through another variable.
  const readerOf = useCallback(
    (names: readonly string[]) => {
      const used = affectedVariables(names, [
        ...globals.getVariables(),
        ...(settingsRef.current.variables ?? []),
      ])
      return (sql: string) => usesVariables(sql, used)
    },
    [globals, settingsRef],
  )

  // What the user picks, clicks or types is on screen, in use and on its way
  // to storage at once. The checks and lists that it needs follow, and only
  // what reads them waits. Resolves with whether it stands.
  const pick = useCallback(
    async (
      update: (variables: NotebookVariable[]) => NotebookVariable[],
    ): Promise<boolean> => {
      const replaced = replacedRef.current
      const shown = () => settingsRef.current.variables ?? []
      const before = shown()
      const next = update(before)
      const names = changedVariableNames(before, next)
      if (names.length === 0) {
        live.recheck()
        return true
      }
      if (preview) return tellUser({ kind: "archived" })
      const picked = next.filter((variable) => !before.includes(variable))
      // An update changes variables in place, or adds some at the end.
      for (const variable of picked)
        replaced.set(variable, before[next.indexOf(variable)])
      publishSettings({ variables: next })
      live.changed(names)

      // What was there before this pick, and before any that it was made on and
      // that is not stored either.
      const original = (variable: NotebookVariable | undefined) => {
        while (variable && replaced.has(variable))
          variable = replaced.get(variable)
        return variable
      }
      // It can declare a variable whose name an agent, or another tab, has given
      // to a shared one since.
      const requireFreeNames = async () => {
        const { variables: shared } = await readStoredGlobals()
        const declared = shown().filter(
          (variable) => replaced.has(variable) && !original(variable),
        )
        if (declared.some(({ name }) => findVariable(shared, name)))
          refuse({ kind: "globals_changed" })
      }
      const isPickedAgain = () =>
        picked.every(({ name }) => {
          const latest = findVariable(shown(), name)
          return latest && !picked.includes(latest) && replaced.has(latest)
        })
      const outcome = await enqueueBufferTask(bufferId, () =>
        isPickedAgain()
          ? // The later pick stores its own value.
            ({ kind: "stored" } as const)
          : storeSettings(() => ({ variables: shown() }), requireFreeNames),
      )
      if (isPickedAgain()) return true
      if (!tellUser(outcome, { usesUnsaved: true })) {
        publishSettings({
          variables: shown().flatMap((variable) =>
            picked.includes(variable) ? (original(variable) ?? []) : [variable],
          ),
        })
        live.changed(names)
        return false
      }
      for (const variable of picked)
        if (shown().includes(variable)) replaced.delete(variable)
      return true
    },
    [bufferId, live, preview, publishSettings, settingsRef, storeSettings],
  )

  // The names (lower case) whose value a change of the definitions can move.
  const namesMovedBy = useCallback(
    (
      settings: NotebookSettings,
      nextGlobals: NotebookVariable[],
    ): ReadonlySet<string> => {
      const { variables = [], timeRange } = settingsRef.current
      const shared = globals.getVariables()
      const { variables: nextVariables = [] } = settings
      const changed = [
        ...changedVariableNames(shared, nextGlobals),
        ...changedVariableNames(variables, nextVariables),
        ...(sameTimeRange(timeRange, settings.timeRange)
          ? []
          : TIME_VARIABLE_NAMES),
      ]
      return new Set([
        ...variablesMovedBy(changed, [...shared, ...variables]),
        ...variablesMovedBy(changed, [...nextGlobals, ...nextVariables]),
      ])
    },
    [globals, settingsRef],
  )

  // Prepares a change together with the shared variables it reads, and puts
  // both into use. It starts over when those are replaced meanwhile, unless it
  // replaces them itself.
  const applyWithGlobals = useCallback(
    async ({
      dialog,
      validateAll,
      writesLocal,
      prepared: ready,
      ...update
    }: SharedApply): Promise<StoreOutcome> => {
      let shared: StoredGlobals
      let sharedValues: PreparedVariables
      const overriddenHere = overriddenOnBuffer(
        dialog?.overridden ?? [],
        bufferId,
      )
      try {
        return await applyVariableChanges({
          ...update,
          replacesScope: writesLocal,
          names: namesMovedBy(
            update.propose(),
            dialog?.globalVariables ?? globals.getVariables(),
          ),
          prepare: async (settings, signal) => {
            const stored = await readStoredGlobals()
            if (
              dialog?.globalVariables &&
              dialog.expectedGlobalsRevision !== undefined &&
              stored.revision !== dialog.expectedGlobalsRevision
            )
              throw new StaleGlobalsError()
            shared = {
              ...stored,
              variables: dialog?.globalVariables ?? stored.variables,
            }
            const { current } = settingsRef
            const ownBefore = current.variables ?? []
            const own = settings.variables ?? []
            const reused = preparedForSettings(
              ready,
              settings,
              shared.variables,
            )
            const values =
              reused ??
              (await prepareNotebookVariables(
                {
                  quest,
                  signal,
                  force: new Set(
                    [
                      ...changedVariableNames(ownBefore, own),
                      ...changedVariableNames(
                        stored.variables,
                        shared.variables,
                      ),
                      ...(sameTimeRange(current.timeRange, settings.timeRange)
                        ? []
                        : TIME_VARIABLE_NAMES),
                    ].map((name) => name.toLowerCase()),
                  ),
                  validateAll,
                  previousErrors: (owner) =>
                    owner === GLOBAL_OPTIONS_OWNER
                      ? globals.getState()
                      : live.state,
                  onStep: update.onStep,
                },
                bufferId,
                settings,
                shared.variables,
              ))
            if (!reused) update.validateVariables?.(values)
            if (dialog) {
              const before = [...stored.variables, ...ownBefore]
              const collisions = sharedCollisions(
                ownBefore,
                stored.variables,
                shared.variables,
                own,
                overriddenHere,
              )
              const rejected = {
                global: {
                  ...scopeRejections({
                    prepared: values.global,
                    previousState: globals.getState(),
                    scopeBefore: stored.variables,
                    scopeAfter: shared.variables,
                    before,
                    aboveAfter: [],
                    belowAfter: own,
                    beforeSharedCount: stored.variables.length,
                    afterSharedCount: shared.variables.length,
                  }),
                  ...collisions.global,
                },
                notebook: {
                  ...scopeRejections({
                    prepared: values.notebook,
                    previousState: live.state,
                    scopeBefore: ownBefore,
                    scopeAfter: own,
                    before,
                    aboveAfter: shared.variables,
                    belowAfter: [],
                    beforeSharedCount: stored.variables.length,
                    afterSharedCount: shared.variables.length,
                  }),
                  ...collisions.notebook,
                },
              }
              if (
                Object.keys(rejected.global).length > 0 ||
                Object.keys(rejected.notebook).length > 0
              )
                throw new VariablesRejectedError(rejected)
            }
            sharedValues = values.global
            return values.notebook
          },
          store: async (prepared, signal) => {
            let globalsChanged = false
            const first = async () => {
              refuseIfStopped(signal)
              if (!dialog?.globalVariables)
                return requireGlobalsRevision(shared.revision)
              const expectedRevision =
                dialog.expectedGlobalsRevision ?? shared.revision
              await requireGlobalsRevision(expectedRevision)
              const without = (
                variables: NotebookVariable[],
                others: NotebookVariable[],
              ) => variables.filter(({ name }) => !findVariable(others, name))
              const { variables: before } = await readStoredGlobals()
              globalsChanged =
                changedVariableNames(before, shared.variables).length > 0
              await removeLocalVariables(
                without(shared.variables, before).map(({ name }) => name),
                writesLocal && overriddenHere.size === 0 ? bufferId : undefined,
                dialog.overridden,
              )
              await applyGlobalDemotions(
                without(before, shared.variables),
                bufferId,
                dialog.demoted,
                dialog.copiesRemoved,
              )
              shared.revision = await replaceNotebookGlobals(
                shared.variables,
                expectedRevision,
                signal,
              )
            }
            const outcome = await update.store(prepared, signal, first)
            if (outcome.kind === "stored") {
              if (dialog?.globalVariables) {
                noteLocalGlobalRevision(shared.revision)
                if (globalsChanged) signalUserGlobalVariablesEdit()
              }
              globals.noteStored(shared)
              if (
                dialog?.globalVariables ||
                !sameTimeRange(
                  settingsRef.current.timeRange,
                  prepared.settings.timeRange,
                )
              ) {
                globals.abortObsoleteFetches(sharedValues)
              }
              await (dialog?.globalVariables
                ? keepListValues(GLOBAL_OPTIONS_OWNER, sharedValues, false, {
                    expectedGlobalsRevision: shared.revision,
                  })
                : keepFreshListValues(GLOBAL_OPTIONS_OWNER, sharedValues, {
                    expectedGlobalsRevision: shared.revision,
                  }))
            }
            if (outcome.kind === "globals_changed" && dialog?.globalVariables)
              throw new StaleGlobalsError()
            return outcome
          },
          onCommit: (prepared) => {
            update.onCommit?.({ global: sharedValues, notebook: prepared })
            globals.adoptVariables(shared, sharedValues, bufferId)
          },
        })
      } catch (error) {
        if (error instanceof StaleGlobalsError)
          return { kind: "globals_changed" }
        throw error
      }
    },
    [
      applyVariableChanges,
      bufferId,
      globals,
      live,
      namesMovedBy,
      quest,
      settingsRef,
    ],
  )

  // Reads the lists that an agent's run needs and that have no good values. The
  // run waits for them.
  const loadMissingLists = useCallback(
    ({ shared, local }: RequiredVariables) => {
      globals.retryLists(shared)
      live.retry(local)
    },
    [globals, live],
  )

  // The one way for an agent's change into the open notebook. Resolves once it
  // is stored; rejects with the cause if any of it is not.
  const applyAgentTransition = useCallback(
    async <T>(
      transition: (parts: ViewParts) => NotebookTransitionResult<T>,
      {
        signal,
        onMutated,
        onStored,
        validateVariables,
      }: NotebookMutateOptions = {},
    ): Promise<T> => {
      const readParts = () => ({ ...readDocument(), cells: cellsRef.current })
      const actionSeq = getBufferActionSeq(bufferId)
      // The preview only tells which variables change. The transition runs again
      // as it is stored, so that it is made on what is on screen by then.
      const start = readParts()
      const preview = transition(start)
      const setsVariables = changesVariables(preview.variables)
      let out = preview
      let beforeCommit = start
      const store = (
        stop: AbortSignal | undefined,
        first?: () => Promise<void>,
      ): Promise<StoreOutcome> =>
        storeDocument(
          () => {
            const before = readParts()
            beforeCommit = before
            out = transition(before)
            refuseIfStopped(stop)
            // It waited for the server, or for earlier writes. What the user
            // did meanwhile stays, and variables are not set unprepared.
            const isEdited = getBufferActionSeq(bufferId) !== actionSeq
            if (
              setsVariables
                ? isEdited
                : changesVariables(out.variables) ||
                  (isEdited &&
                    undoesCellEdit(start.cells, before.cells, out.parts.cells))
            )
              throw new NotebookStateChangedError()
            return buildPersistPayload(
              setsVariables
                ? out.parts
                : {
                    ...out.parts,
                    settings: withVariableSettings(
                      out.parts.settings,
                      readCommittedVariableSettings(),
                    ),
                  },
            )
          },
          {
            byAgent: true,
            first,
            onAccepted: () => {
              publishTransition(out)
              if (out.parts !== beforeCommit) onMutated?.()
            },
          },
        )

      const { preparedVariables } = preview
      const writesLocal =
        preview.variables !== undefined &&
        (preview.variables.changed.length > 0 ||
          preview.variables.redefined.length > 0)
      const outcome: StoreOutcome = setsVariables
        ? await applyWithGlobals({
            // Another call can have set variables while this one waited its turn.
            propose: () =>
              settingsRef.current === start.settings
                ? preview.parts.settings
                : transition(readParts()).parts.settings,
            signal,
            validateAll: true,
            writesLocal,
            prepared: preparedVariables,
            usesUnsaved: true,
            store: (_prepared, stop, first) => store(stop, first),
            onCommit: onStored,
            validateVariables,
          })
        : preview.parts === start
          ? { kind: "stored" }
          : await enqueueBufferTask(bufferId, () => store(signal))
      // A change that sets no variable can still have read lists again that
      // failed here. It reports them, so they are used, also when storage has no
      // room for the change.
      const isInUse =
        outcome.kind === "stored" ||
        ((outcome.kind === "full" || outcome.kind === "storage_error") &&
          outcome.accepted === true)
      if (!setsVariables && isInUse && preparedVariables) {
        globals.adoptLists(preparedVariables.global)
        live.adoptLists(preparedVariables.notebook)
      }
      if (outcome.kind !== "stored")
        throw refusalError(bufferId, outcome, { isOpen: isInUse })
      if (out.parts !== start) dropSnapshotsOf(out)
      return out.result
    },
    [
      applyWithGlobals,
      bufferId,
      cellsRef,
      dropSnapshotsOf,
      globals,
      live,
      publishTransition,
      readCommittedVariableSettings,
      readDocument,
      settingsRef,
      storeDocument,
    ],
  )

  const setTimeRange = useCallback(
    async (
      range: TimeRange | null,
      signal?: AbortSignal,
      onStep?: (step: VariableStep) => void,
    ) => {
      if (sameTimeRange(range ?? undefined, settingsRef.current.timeRange))
        return
      // Only the range: a pick made meanwhile stays.
      const timeRange = range ?? undefined
      const outcome = await applyWithGlobals({
        propose: () => ({ ...settingsRef.current, timeRange }),
        signal,
        onStep,
        validateAll: false,
        writesLocal: false,
        store: (_prepared, _signal, first) =>
          storeSettings(() => ({ timeRange }), first),
        onCommit: () => publishSettings({ timeRange }),
      })
      if (outcome.kind === "stopped")
        throw new DOMException("Aborted", "AbortError")
      if (outcome.kind !== "stored") throw new Error(refusalMessage(outcome))
      void trackEvent(
        range
          ? ConsoleEvent.NOTEBOOK_TIME_RANGE_APPLY
          : ConsoleEvent.NOTEBOOK_TIME_RANGE_CLEAR,
        { notebookId: bufferId },
      )
    },
    [applyWithGlobals, bufferId, publishSettings, settingsRef, storeSettings],
  )

  // A scope that is as it is now is not written: it keeps what an agent or
  // another tab changes in it before the Apply is stored.
  const applyVariables = useCallback(
    (
      variables: NotebookVariable[],
      globalVariables: NotebookVariable[],
      signal: AbortSignal,
      onStep: (step: VariableStep) => void,
      otherNotebooks: OtherNotebooksChange = {
        copiesRemoved: false,
        overridden: [],
        demoted: [],
      },
    ): Promise<StoreOutcome> => {
      const own = settingsRef.current.variables ?? []
      const writesLocal = !variablesEqual(variables, own)
      const replacesGlobals =
        otherNotebooks.expectedGlobalsRevision !== undefined ||
        !variablesEqual(globalVariables, globals.getVariables()) ||
        otherNotebooks.overridden.length > 0 ||
        otherNotebooks.demoted.length > 0
      if (!writesLocal && !replacesGlobals)
        return Promise.resolve({
          kind: signal.aborted ? "stopped" : "stored",
        })
      const overriddenHere = overriddenOnBuffer(
        otherNotebooks.overridden,
        bufferId,
      )
      const withoutOverridden = (current: NotebookVariable[] = []) =>
        overriddenHere.size === 0
          ? current
          : current.filter(
              ({ name }) => !overriddenHere.has(name.toLowerCase()),
            )
      const edited = writesLocal ? { variables } : {}
      const expectedGlobalsRevision =
        otherNotebooks.expectedGlobalsRevision ?? globals.getStored().revision
      return applyWithGlobals({
        propose: () => ({
          ...settingsRef.current,
          ...(writesLocal
            ? edited
            : overriddenHere.size > 0
              ? { variables: withoutOverridden(settingsRef.current.variables) }
              : {}),
        }),
        signal,
        onStep,
        validateAll: true,
        writesLocal,
        dialog: {
          ...otherNotebooks,
          ...(replacesGlobals && {
            globalVariables,
            expectedGlobalsRevision,
          }),
        },
        store: (_prepared, stop, first) =>
          writesLocal
            ? storeSettings(() => edited, first)
            : storeChange(first, stop),
        ...((writesLocal || overriddenHere.size > 0) && {
          onCommit: () =>
            publishSettings(
              writesLocal
                ? edited
                : {
                    variables: withoutOverridden(settingsRef.current.variables),
                  },
            ),
        }),
      })
    },
    [
      applyWithGlobals,
      bufferId,
      globals,
      publishSettings,
      settingsRef,
      storeSettings,
    ],
  )

  const updateVariable = useCallback(
    (
      name: string,
      update: (variable: NotebookVariable) => NotebookVariable,
    ): Promise<boolean> =>
      pick((variables) =>
        variables.map((variable) =>
          variable.name === name ? update(variable) : variable,
        ),
      ),
    [pick],
  )

  // A click on what is already selected saves nothing; it re-reads the cells
  // still showing rows for another value, after a Stop. A cell already reading
  // keeps its read.
  const refreshCellsUsing = useCallback(
    (names: string[]) => {
      if (names.length > 0) refreshStaleCells(readerOf(names))
    },
    [readerOf, refreshStaleCells],
  )

  const selectNotebookValues = useCallback(
    (clicked: [string, string][]) => {
      const unchanged: string[] = []
      void pick((variables) => {
        const next = [...variables]
        for (const [name, value] of clicked) {
          const current = findVariable(next, name)
          if (!current) {
            next.push({ name, kind: "expression", value })
            continue
          }
          const options =
            current.kind === "list"
              ? (listOptionsFor(current, live.state.listOptions)?.options ?? [])
              : []
          const changed = withClickedValue(current, value, options)
          if (changed === current) unchanged.push(name)
          else next[next.indexOf(current)] = changed
        }
        return next
      })
      refreshCellsUsing(unchanged)
    },
    [live, pick, refreshCellsUsing],
  )

  const selectGlobalValue = useCallback(
    (name: string, value: string) => {
      let isUnchanged = false
      void globals.updateVariable(name, (variable) => {
        const options = globals.getListOptions(variable)
        const changed = withClickedValue(variable, value, options)
        isUnchanged = changed === variable
        return changed
      })
      if (isUnchanged) refreshCellsUsing([name])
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
    (created: DeclareEntry[]) =>
      void pick((variables) =>
        withCreatedVariables(variables, globals.getVariables(), created),
      ),
    [globals, pick],
  )

  return {
    setTimeRange,
    applyVariables,
    updateVariable,
    setVariableValues,
    declareVariables,
    applyAgentTransition,
    loadMissingLists,
  }
}
