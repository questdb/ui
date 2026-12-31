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
  clearLocalGlobalRevision,
  getNotebookGlobals,
  isLocalGlobalRevision,
  registerGlobalsReader,
  replaceNotebookGlobals,
} from "../../../../../store/notebookGlobals"
import { signalUserGlobalVariablesEdit } from "../../../../../utils/notebooks/notebookFreshness"
import {
  readStoredGlobals,
  type StoredGlobals,
} from "../../../../../utils/notebooks/notebookVariableOptions"
import { GLOBAL_OPTIONS_OWNER } from "../../../../../store/notebookOptions"
import { refuse, storeChange } from "../../../../../store/storeChange"
import { listOptionsFor } from "../declareEntries"
import {
  EMPTY_LIVE_STATE,
  type FrozenVariables,
  type LiveState,
  type LiveVariables,
} from "../liveVariables"
import { normalizeVariables } from "../normalizeVariables"
import type { PreparedVariables, VariableErrors } from "../prepareVariables"
import { nothingAbove, type VariablesAbove } from "../resolveVariables"
import { withPickedValue } from "../storedVariables"
import { isTimeVariableName } from "../timeRange"
import { findVariable } from "../../declareUtils"
import {
  tellUser,
  useVariableOptions,
  type VariableOptionsByName,
} from "../useVariableOptions"
import { changedVariableNames, variablesEqual } from "../variableChanges"

export type NotebookHandle = {
  getTimeRange: () => TimeRange | undefined
  // What the shared variables are worth can have changed. As in LiveVariables.
  onSharedChanged: () => void
}

export type GlobalVariablesState = {
  variables: NotebookVariable[]
  listOptions: VariableOptionsByName
  errors: VariableErrors
  // The names in `errors` that only wait. That is no fault of a shared variable:
  // most notebooks do not use it, and a cell that does fails and names it.
  waiting: string[]
}

export type GlobalVariablesActions = {
  getVariables: () => NotebookVariable[]
  getStored: () => StoredGlobals
  getDeclareEntries: () => DeclareEntry[]
  // As in LiveVariables.
  getState: () => LiveState
  getListOptions: (variable: NotebookVariable) => VariableOption[]
  // What the variables of a notebook find above them. Null until the stored
  // definitions are read.
  getAbove: () => VariablesAbove | null
  // As in LiveVariables, for the time range of the notebook that a run is in.
  freeze: (
    applying: readonly ReadonlySet<string>[],
  ) => (timeRange: TimeRange | undefined) => FrozenVariables | null
  // Call it at once for what is stored, before the values of its lists are kept
  // and it is adopted.
  noteStored: (stored: StoredGlobals) => void
  abortObsoleteFetches: (prepared: PreparedVariables) => void
  adoptVariables: (
    stored: StoredGlobals,
    prepared: PreparedVariables,
    adoptedBy: number,
  ) => void
  // As in LiveVariables.
  adoptLists: (prepared: PreparedVariables) => void
  retryLists: (names: ReadonlySet<string>) => void
  recheck: LiveVariables["recheck"]
  // An update that returns the same variable stores nothing. Resolves with
  // whether the change stands.
  updateVariable: (
    name: string,
    update: (variable: NotebookVariable) => NotebookVariable,
  ) => Promise<boolean>
  refreshOptions: (name: string) => void
  attachNotebook: (bufferId: number, handle: NotebookHandle) => () => void
}

const EMPTY_STORED: StoredGlobals = { variables: [], revision: 0 }

const EMPTY_STATE: GlobalVariablesState = {
  variables: [],
  listOptions: {},
  errors: {},
  waiting: [],
}

const NOOP_ACTIONS: GlobalVariablesActions = {
  getVariables: () => [],
  getStored: () => EMPTY_STORED,
  getDeclareEntries: () => [],
  getState: () => EMPTY_LIVE_STATE,
  getListOptions: () => [],
  getAbove: () => nothingAbove({}),
  freeze: () => () => ({ variables: [], below: nothingAbove({}), asked: [] }),
  noteStored: () => undefined,
  abortObsoleteFetches: () => undefined,
  adoptVariables: () => undefined,
  adoptLists: () => undefined,
  retryLists: () => undefined,
  recheck: () => undefined,
  updateVariable: () => Promise.resolve(false),
  refreshOptions: () => undefined,
  attachNotebook: () => () => undefined,
}

const StateContext = createContext<GlobalVariablesState>(EMPTY_STATE)
const ActionsContext = createContext<GlobalVariablesActions>(NOOP_ACTIONS)

export const useGlobalVariablesState = () => useContext(StateContext)
export const useGlobalVariablesActions = () => useContext(ActionsContext)

// The variables with the picked value of one of them. Null if that one is gone,
// or another tab changed its definition.
const withPick = (
  variables: NotebookVariable[],
  picked: NotebookVariable,
): NotebookVariable[] | null => {
  const latest = findVariable(variables, picked.name)
  const next = latest && withPickedValue(latest, picked)
  return next
    ? variables.map((variable) => (variable === latest ? next : variable))
    : null
}

// The notebook declares the range itself.
const withoutTime = (below: VariablesAbove): VariablesAbove => ({
  ...below,
  entries: below.entries.filter(({ name }) => !isTimeVariableName(name)),
})

export const GlobalVariablesProvider: React.FC<React.PropsWithChildren> = ({
  children,
}) => {
  const { quest } = useContext(QuestContext)
  const stored = useLiveQuery(getNotebookGlobals, [])

  // The variables on screen: the stored ones, as this tab last read or stored
  // them, with the picks that are still on their way to storage.
  const [variables, setVariables] = useState<NotebookVariable[]>([])
  const variablesRef = useRef<NotebookVariable[]>([])
  const storedRef = useRef<StoredGlobals | null>(null)
  const picksRef = useRef<NotebookVariable[]>([])

  const notebooksRef = useRef(new Map<number, NotebookHandle>())
  const activeBufferIdRef = useRef<number | null>(null)
  const adoptedByRef = useRef<number | null>(null)

  const loaded = stored !== undefined
  const storedVariables = useMemo(
    () => normalizeVariables(stored?.variables),
    [stored],
  )

  // Returns the names that have another value or definition now.
  const show = useCallback((): string[] => {
    const before = variablesRef.current
    variablesRef.current = picksRef.current.reduce(
      (shown, pick) => withPick(shown, pick) ?? shown,
      storedRef.current!.variables,
    )
    setVariables(variablesRef.current)
    return changedVariableNames(before, variablesRef.current)
  }, [])

  // The live query delivers what this tab stored too, and that is no news.
  const noteStored = useCallback((next: StoredGlobals) => {
    if (next.revision >= (storedRef.current?.revision ?? 0))
      storedRef.current = next
    clearLocalGlobalRevision(next.revision)
  }, [])

  const { listOptions, errors, waiting, live } = useVariableOptions({
    quest,
    owner: GLOBAL_OPTIONS_OWNER,
    // Without a notebook on screen there is no range. The lists that read it
    // then wait, and have their values again when it is back.
    getScope: () => {
      if (!storedRef.current) return null
      const bufferId = activeBufferIdRef.current
      const notebook =
        bufferId === null ? undefined : notebooksRef.current.get(bufferId)
      const settings = {
        variables: variablesRef.current,
        timeRange: notebook?.getTimeRange(),
      }
      return { settings, above: nothingAbove(settings) }
    },
    onChange: () => {
      for (const [bufferId, handle] of notebooksRef.current)
        if (bufferId !== adoptedByRef.current) handle.onSharedChanged()
    },
  })

  const getAbove = useCallback((): VariablesAbove | null => {
    const below = live.getBelow()
    return below && withoutTime(below)
  }, [live])

  const attachNotebook = useCallback(
    (bufferId: number, handle: NotebookHandle) => {
      notebooksRef.current.set(bufferId, handle)
      activeBufferIdRef.current = bufferId
      live.update()
      return () => {
        notebooksRef.current.delete(bufferId)
        if (activeBufferIdRef.current !== bufferId) return
        const remaining = [...notebooksRef.current.keys()]
        activeBufferIdRef.current = remaining[remaining.length - 1] ?? null
        live.update()
      }
    },
    [live],
  )

  // Puts what an Apply stored into use. A notebook's own Apply takes its
  // values over right after, so that notebook is not told.
  const adoptVariables = useCallback(
    (next: StoredGlobals, prepared: PreparedVariables, adoptedBy?: number) => {
      noteStored(next)
      show()
      adoptedByRef.current = adoptedBy ?? null
      live.adopt(prepared)
      adoptedByRef.current = null
    },
    [live, noteStored, show],
  )

  const updateVariable = useCallback(
    async (
      name: string,
      update: (variable: NotebookVariable) => NotebookVariable,
    ) => {
      const before = findVariable(variablesRef.current, name)
      const picked = before && update(before)
      if (!picked) return false
      if (variablesEqual([picked], [before])) {
        live.recheck()
        return true
      }
      picksRef.current = [...picksRef.current, picked]
      live.changed(show())

      let beforeVariables: NotebookVariable[] = []
      let next: StoredGlobals | undefined
      const outcome = await storeChange(async () => {
        beforeVariables = (await readStoredGlobals()).variables
        const merged = withPick(beforeVariables, picked)
        if (!merged) return refuse({ kind: "globals_changed" })
        next = {
          variables: merged,
          revision: await replaceNotebookGlobals(merged),
        }
      })
      picksRef.current = picksRef.current.filter((other) => other !== picked)
      if (outcome.kind === "stored" && next) {
        noteStored(next)
        if (changedVariableNames(beforeVariables, next.variables).length > 0) {
          signalUserGlobalVariablesEdit()
        }
      }
      // What another tab or an agent stored just before came with it. If it is
      // not stored, the value from before the pick is back.
      const changed = show()
      if (changed.length > 0) live.changed(changed)
      return tellUser(outcome)
    },
    [live, noteStored, show],
  )

  const receiveStored = useCallback(
    (next: StoredGlobals) => {
      const known = storedRef.current
      // The live query can still deliver what came before.
      if (known && next.revision <= known.revision) return
      const isCrossTab =
        known !== null &&
        next.revision > known.revision &&
        !isLocalGlobalRevision(next.revision)
      storedRef.current = next
      const changed = show()
      if (isCrossTab && changed.length > 0) signalUserGlobalVariablesEdit()
      if (!known) live.update()
      else if (changed.length > 0) live.changed(changed)
    },
    [live, show],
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
      registerGlobalsReader(async (prepared, revision) => {
        const current = await readStoredGlobals().catch(() => null)
        if (!current) return
        if (
          prepared &&
          (revision === undefined || current.revision === revision)
        ) {
          adoptVariables(current, prepared)
        } else {
          receiveStored(current)
        }
      }),
    [adoptVariables, receiveStored],
  )

  const stateValue = useMemo<GlobalVariablesState>(
    () => ({ variables, listOptions, errors, waiting }),
    [variables, listOptions, errors, waiting],
  )

  const actionsValue = useMemo<GlobalVariablesActions>(
    () => ({
      getVariables: () => variablesRef.current,
      getStored: () => storedRef.current ?? EMPTY_STORED,
      getDeclareEntries: () => getAbove()?.entries ?? [],
      getState: () => live.state,
      getListOptions: (variable) =>
        variable.kind === "list"
          ? (listOptionsFor(variable, live.state.listOptions)?.options ?? [])
          : [],
      getAbove,
      freeze: (applying) => {
        const read = live.freeze(applying)
        return (timeRange) => {
          const above = nothingAbove({ timeRange })
          const frozen = read(above, timeRange !== undefined)
          return frozen && { ...frozen, below: withoutTime(frozen.below) }
        }
      },
      noteStored,
      abortObsoleteFetches: (prepared) => live.abortObsoleteFetches(prepared),
      adoptVariables,
      adoptLists: (prepared) => live.adoptLists(prepared),
      retryLists: (names) => live.retry(names),
      recheck: (names, options) => live.recheck(names, options),
      updateVariable,
      refreshOptions: (name) => live.refresh(name),
      attachNotebook,
    }),
    [
      adoptVariables,
      attachNotebook,
      getAbove,
      live,
      noteStored,
      updateVariable,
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
