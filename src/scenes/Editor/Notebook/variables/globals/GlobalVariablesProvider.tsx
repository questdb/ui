import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { QuestContext } from "../../../../../providers/QuestProvider"
import type {
  DeclareEntry,
  NotebookVariable,
  TimeRange,
  VariableOption,
} from "../../../../../store/notebook"
import {
  GlobalsChangedError,
  getNotebookGlobals,
  registerGlobalsReader,
  replaceNotebookGlobals,
} from "../../../../../store/notebookGlobals"
import {
  readStoredGlobals,
  type StoredGlobals,
} from "../../../../../utils/notebooks/notebookVariableOptions"
import { GLOBAL_OPTIONS_OWNER } from "../../../../../store/notebookOptions"
import { buildDeclareEntries, listOptionsFor } from "../declareEntries"
import { normalizeVariables } from "../normalizeVariables"
import type {
  PreparedVariables,
  VariableErrors,
  VariableFailures,
} from "../prepareVariables"
import { sameTimeRange } from "../timeRange"
import { sameVariableName } from "../../variableName"
import {
  useVariableOptions,
  showVariableUpdateError,
  type VariableOptionsByName,
} from "../useVariableOptions"
import {
  changedVariableNames,
  redefinedVariableNames,
} from "../variableChanges"

export type NotebookHandle = {
  getTimeRange: () => TimeRange | undefined
  onGlobalsChanged: (names: string[], selection: boolean) => void
  // Another tab, or an agent, stored new definitions.
  onGlobalsReplaced: (names: string[]) => void
}

export type GlobalVariablesState = {
  variables: NotebookVariable[]
  listOptions: VariableOptionsByName
  errors: VariableErrors
  revision: number
}

export type GlobalVariablesActions = {
  getVariables: () => NotebookVariable[]
  getDeclareEntries: () => DeclareEntry[]
  getErrors: () => VariableFailures
  // Of the variables without a value to declare.
  getBlockingErrors: () => VariableErrors
  getListOptions: (variable: NotebookVariable) => VariableOption[]
  settle: () => Promise<unknown>
  // The stored definitions, without the values of their lists.
  whenDefined: () => Promise<void>
  isDefined: () => boolean
  // The running changes that can move any of the names (lower case).
  pendingFor: (names: ReadonlySet<string>) => Promise<unknown>[]
  adoptVariables: (
    stored: StoredGlobals,
    prepared: PreparedVariables,
    adoptedBy: number,
  ) => void
  // An update that returns the same variable stores nothing. Resolves with
  // whether it changed.
  updateVariable: (
    name: string,
    update: (variable: NotebookVariable) => NotebookVariable,
  ) => Promise<boolean>
  refreshOptions: (name: string) => Promise<void>
  attachNotebook: (bufferId: number, handle: NotebookHandle) => () => void
}

const NO_PREFIX_ENTRIES = (): DeclareEntry[] => []

const EMPTY_STATE: GlobalVariablesState = {
  variables: [],
  listOptions: {},
  errors: {},
  revision: 0,
}

const NOOP_ACTIONS: GlobalVariablesActions = {
  getVariables: () => [],
  getDeclareEntries: () => [],
  getErrors: () => ({ errors: {}, stale: [] }),
  getBlockingErrors: () => ({}),
  getListOptions: () => [],
  settle: () => Promise.resolve(),
  whenDefined: () => Promise.resolve(),
  isDefined: () => true,
  pendingFor: () => [],
  adoptVariables: () => undefined,
  updateVariable: () => Promise.resolve(false),
  refreshOptions: () => Promise.resolve(),
  attachNotebook: () => () => undefined,
}

const createDeferred = () => {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

const StateContext = createContext<GlobalVariablesState>(EMPTY_STATE)
const ActionsContext = createContext<GlobalVariablesActions>(NOOP_ACTIONS)

export const useGlobalVariablesState = () => useContext(StateContext)
export const useGlobalVariablesActions = () => useContext(ActionsContext)

export const GlobalVariablesProvider: React.FC<React.PropsWithChildren> = ({
  children,
}) => {
  const { quest } = useContext(QuestContext)
  const stored = useLiveQuery(getNotebookGlobals, [])

  const [definitions, setDefinitions] = useState<{
    variables: NotebookVariable[]
    revision: number
  }>({ variables: [], revision: 0 })

  const variablesRef = useRef<NotebookVariable[]>([])
  const revisionRef = useRef(0)
  const previousRef = useRef<NotebookVariable[] | null>(null)
  const notebooksRef = useRef(new Map<number, NotebookHandle>())
  const activeBufferIdRef = useRef<number | null>(null)
  const fetchedRangeRef = useRef<TimeRange | undefined>(undefined)
  const [storedRead] = useState(createDeferred)

  const loaded = stored !== undefined
  const storedVariables = useMemo(
    () => normalizeVariables(stored?.variables),
    [stored],
  )

  const activeTimeRange = useCallback(() => {
    const bufferId = activeBufferIdRef.current
    return bufferId === null
      ? undefined
      : notebooksRef.current.get(bufferId)?.getTimeRange()
  }, [])

  const notify = useCallback(
    (names: string[], selection: boolean, except?: number) => {
      if (names.length === 0) return
      for (const [bufferId, handle] of notebooksRef.current) {
        if (bufferId !== except) handle.onGlobalsChanged(names, selection)
      }
    },
    [],
  )

  const getSettings = useCallback(
    () => ({ variables: variablesRef.current, timeRange: activeTimeRange() }),
    [activeTimeRange],
  )

  const {
    listOptions,
    listOptionsRef,
    errors,
    getErrors,
    getBlockingErrors,
    settle,
    pendingFor,
    apply,
    adopt,
    refetchWithDependents,
    load,
    refetchChanged,
    refetchForTimeRange,
  } = useVariableOptions({
    quest,
    owner: GLOBAL_OPTIONS_OWNER,
    getSettings,
    getPrefixEntries: NO_PREFIX_ENTRIES,
    onAdopted: notify,
  })

  const getDeclareEntries = useCallback(() => {
    const errors = getBlockingErrors()
    return buildDeclareEntries(
      {
        variables: variablesRef.current.filter(({ name }) => !errors[name]),
      },
      listOptionsRef.current,
    )
  }, [listOptionsRef, getBlockingErrors])

  const getListOptions = useCallback(
    (variable: NotebookVariable) =>
      variable.kind === "list"
        ? (listOptionsFor(variable, listOptionsRef.current)?.options ?? [])
        : [],
    [listOptionsRef],
  )

  const syncTimeRange = useCallback(() => {
    const range = activeTimeRange()
    if (sameTimeRange(range, fetchedRangeRef.current)) return
    fetchedRangeRef.current = range
    void refetchForTimeRange().catch(showVariableUpdateError)
  }, [activeTimeRange, refetchForTimeRange])

  const attachNotebook = useCallback(
    (bufferId: number, handle: NotebookHandle) => {
      notebooksRef.current.set(bufferId, handle)
      activeBufferIdRef.current = bufferId
      syncTimeRange()
      return () => {
        notebooksRef.current.delete(bufferId)
        if (activeBufferIdRef.current === bufferId) {
          const remaining = [...notebooksRef.current.keys()]
          activeBufferIdRef.current = remaining[remaining.length - 1] ?? null
        }
      }
    },
    [syncTimeRange],
  )

  const adoptVariables = useCallback(
    (
      { variables: next, revision }: StoredGlobals,
      prepared: PreparedVariables,
      adoptedBy: number,
    ) => {
      const changed = changedVariableNames(variablesRef.current, next)
      previousRef.current = next
      variablesRef.current = next
      revisionRef.current = revision
      setDefinitions({ variables: next, revision })
      adopt(prepared)
      fetchedRangeRef.current = prepared.settings.timeRange
      notify(
        [...changed, ...prepared.report.map((entry) => entry.name)],
        false,
        adoptedBy,
      )
    },
    [adopt, notify],
  )

  const updateVariable = useCallback(
    (
      name: string,
      update: (variable: NotebookVariable) => NotebookVariable,
    ) => {
      let expectedRevision = 0
      let committedRevision = 0
      let changed = false
      return apply(
        () => {
          expectedRevision = revisionRef.current
          return {
            variables: variablesRef.current.map((variable) => {
              if (!sameVariableName(variable.name, name)) return variable
              const next = update(variable)
              changed = next !== variable
              return next
            }),
            timeRange: activeTimeRange(),
          }
        },
        {
          selection: true,
          saveSettings: async (prepared) => {
            if (!changed) return
            committedRevision = await replaceNotebookGlobals(
              prepared.settings.variables ?? [],
              expectedRevision,
            )
          },
          onCommit: (prepared) => {
            if (!changed) return
            const next = prepared.settings.variables ?? []
            previousRef.current = next
            variablesRef.current = next
            revisionRef.current = committedRevision
            setDefinitions({ variables: next, revision: committedRevision })
          },
        },
      ).then(
        () => changed,
        (error) => {
          showVariableUpdateError(
            error instanceof GlobalsChangedError
              ? new Error(
                  "Global variables changed at the same time. Pick the value again.",
                )
              : error,
          )
          return false
        },
      )
    },
    [apply, activeTimeRange],
  )

  // The stored globals are read asynchronously; nothing is settled before that.
  const settleGlobals = useCallback(async () => {
    await storedRead.promise
    return settle()
  }, [settle, storedRead])

  const refreshOptions = useCallback(
    (name: string) =>
      refetchWithDependents(name).then(
        () => undefined,
        showVariableUpdateError,
      ),
    [refetchWithDependents],
  )

  const receiveStored = useCallback(
    ({ variables, revision }: StoredGlobals) => {
      const previous = previousRef.current
      // The live query can still deliver what came before.
      if (previous !== null && revision < revisionRef.current) return
      previousRef.current = variables
      variablesRef.current = variables
      revisionRef.current = revision
      setDefinitions({ variables, revision })
      if (previous === null) {
        fetchedRangeRef.current = activeTimeRange()
        void load().catch(showVariableUpdateError)
        storedRead.resolve()
        return
      }
      const changed = changedVariableNames(previous, variables)
      if (changed.length === 0) return
      void refetchChanged(changed, {
        refresh: redefinedVariableNames(previous, variables),
      }).catch(showVariableUpdateError)
      for (const handle of notebooksRef.current.values())
        handle.onGlobalsReplaced(changed)
    },
    [activeTimeRange, load, refetchChanged, storedRead],
  )

  useEffect(() => {
    if (!loaded) return
    receiveStored({
      variables: storedVariables,
      revision: stored?.revision ?? 0,
    })
  }, [loaded, storedVariables, stored?.revision, receiveStored])

  // For an agent, which can run a cell before the live query answers.
  useEffect(
    () =>
      registerGlobalsReader(async () => {
        const current = await readStoredGlobals().catch(() => null)
        if (current) receiveStored(current)
      }),
    [receiveStored],
  )

  const stateValue = useMemo<GlobalVariablesState>(
    () => ({ ...definitions, listOptions, errors }),
    [definitions, listOptions, errors],
  )

  const actionsValue = useMemo<GlobalVariablesActions>(
    () => ({
      getVariables: () => variablesRef.current,
      getDeclareEntries,
      getErrors,
      getBlockingErrors,
      getListOptions,
      settle: settleGlobals,
      whenDefined: () => storedRead.promise,
      isDefined: () => previousRef.current !== null,
      pendingFor,
      adoptVariables,
      updateVariable,
      refreshOptions,
      attachNotebook,
    }),
    [
      getDeclareEntries,
      getErrors,
      getBlockingErrors,
      getListOptions,
      settleGlobals,
      storedRead,
      pendingFor,
      adoptVariables,
      updateVariable,
      refreshOptions,
      attachNotebook,
    ],
  )

  return (
    <ActionsContext.Provider value={actionsValue}>
      <StateContext.Provider value={stateValue}>
        {children}
      </StateContext.Provider>
    </ActionsContext.Provider>
  )
}
