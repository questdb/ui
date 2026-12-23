import type { ValidateQueryResult } from "../questdb/types"
import type {
  DeclareEntry,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
} from "../../store/notebook"
import {
  GLOBAL_OPTIONS_OWNER,
  loadStoredOptions,
  notebookOptionsOwner,
} from "../../store/notebookOptions"
import {
  buildDeclareEntries,
  declareEntriesAbove,
} from "../../scenes/Editor/Notebook/variables/declareEntries"
import { withCellTime } from "../../scenes/Editor/Notebook/variables/cellTime"
import {
  changedVariableNames,
  variablesEqual,
} from "../../scenes/Editor/Notebook/variables/variableChanges"
import { requiredVariableNames } from "../../scenes/Editor/Notebook/variables/references"
import { fetchedFromStored } from "../../scenes/Editor/Notebook/variables/options/storedOptions"
import {
  isQueryList,
  variableOptionsContext,
  type VariableValuesEntry,
} from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import {
  listsAffectedByChange,
  listsAffectedByTimeRange,
} from "../../scenes/Editor/Notebook/variables/options/affectedLists"
import {
  blockingErrors,
  prepareVariables,
  type PreparedVariables,
  type VariableErrors,
  type VariableFailures,
  type VariableStep,
} from "../../scenes/Editor/Notebook/variables/prepareVariables"
import { commitVariables } from "../../scenes/Editor/Notebook/variables/commitVariables"
import {
  isTimeVariableName,
  sameTimeRange,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import {
  assertNotebookGlobalsRevision,
  getNotebookGlobals,
  GlobalsChangedError,
} from "../../store/notebookGlobals"
import type { Client } from "../questdb/client"
import { enqueueBufferTask } from "./notebookBufferQueue"
import { readNotebookView } from "./notebookDexieView"
import type { DexieControllerDeps } from "./notebookHeadlessRun"
import type { VariableSettingsDiff } from "./notebookController/notebookTransitions"

export type { VariableValuesEntry }

export type HeadlessDeclareEntries = {
  entries: DeclareEntry[]
  report: VariableValuesEntry[]
}

type Fetcher = {
  quest: Client | undefined
  signal: AbortSignal
  force: Set<string>
  validateAll: boolean
  partial?: boolean
  previousErrors?: (owner: string) => VariableFailures
  validateSql?: (sql: string) => Promise<ValidateQueryResult>
  onStep?: (step: VariableStep) => void
}

const lower = (name: string) => name.toLowerCase()

const prepareScope = async (
  {
    quest,
    signal,
    force,
    validateAll,
    partial,
    previousErrors,
    onStep,
    validateSql,
  }: Fetcher,
  owner: string,
  settings: NotebookSettings,
  prefixEntries: DeclareEntry[],
  prefixErrors: VariableErrors,
  prefixWaiting: string[],
): Promise<PreparedVariables> => {
  const stored = await loadStoredOptions(owner)
  const options = fetchedFromStored(stored)
  const refresh = (settings.variables ?? [])
    .filter(isQueryList)
    .filter((variable) => {
      const entries = declareEntriesAbove(
        settings,
        options,
        prefixEntries,
        variable.name,
      )
      return (
        force.has(lower(variable.name)) ||
        options[variable.name]?.stale === true ||
        options[variable.name]?.context !==
          variableOptionsContext(variable, entries)
      )
    })
    .map((variable) => variable.name)
  const previous = previousErrors?.(owner)
  return prepareVariables({
    quest,
    settings,
    prefixEntries,
    prefixErrors,
    prefixWaiting,
    options,
    errors: previous?.errors ?? {},
    stale: previous?.stale,
    changed: [...force],
    refresh,
    signal,
    onStep,
    validateAll,
    partial,
    validateSql,
  })
}

export type PreparedNotebookVariables = {
  global: PreparedVariables
  notebook: PreparedVariables
}

export const prepareNotebookVariables = async (
  fetcher: Fetcher,
  bufferId: number,
  settings: NotebookSettings,
  globals: NotebookVariable[],
): Promise<PreparedNotebookVariables> => {
  const global = await prepareScope(
    fetcher,
    GLOBAL_OPTIONS_OWNER,
    { variables: globals, timeRange: settings.timeRange },
    [],
    {},
    [],
  )
  const globalErrors = blockingErrors(global)
  const globalEntries = global.entries.filter(
    (entry) => !isTimeVariableName(entry.name),
  )
  const previousGlobals = fetcher.previousErrors?.(GLOBAL_OPTIONS_OWNER)
  const repairedGlobals = Object.keys(
    previousGlobals ? blockingErrors(previousGlobals) : {},
  ).filter((name) => !(name in globalErrors))
  const notebook = await prepareScope(
    {
      ...fetcher,
      force: new Set([...fetcher.force, ...repairedGlobals.map(lower)]),
    },
    notebookOptionsOwner(bufferId),
    settings,
    globalEntries,
    globalErrors,
    // A blank textbox is a valid definition with neither a binding nor an
    // error. Locals still need to know it exists until a value is supplied.
    [
      ...global.waiting,
      ...globals.flatMap((v) =>
        v.kind === "text" && !v.value.trim() ? [v.name] : [],
      ),
    ],
  )
  return { global, notebook }
}

export type StoredGlobals = { variables: NotebookVariable[]; revision: number }

export const readStoredGlobals = async (): Promise<StoredGlobals> => {
  const stored = await getNotebookGlobals()
  return {
    variables: normalizeVariables(stored?.variables),
    revision: stored?.revision ?? 0,
  }
}

// Values prepared before an edit are good for it only while it still leaves
// the settings they were prepared for, and the globals are the same.
export const preparedForSettings = (
  prepared: PreparedNotebookVariables | undefined,
  settings: NotebookSettings,
  globals: NotebookVariable[],
): PreparedNotebookVariables | undefined =>
  prepared &&
  variablesEqual(prepared.global.settings.variables ?? [], globals) &&
  changedVariableNames(
    prepared.notebook.settings.variables ?? [],
    settings.variables ?? [],
  ).length === 0 &&
  sameTimeRange(prepared.notebook.settings.timeRange, settings.timeRange)
    ? prepared
    : undefined

// Throws a GlobalsChangedError when the globals it was prepared with are no
// longer the stored ones.
export const commitNotebookVariables = async (
  bufferId: number,
  prepared: PreparedNotebookVariables,
  globalsRevision: number,
  saveSettings: () => Promise<void>,
  signal: AbortSignal,
  partial = false,
): Promise<void> => {
  await commitVariables(
    GLOBAL_OPTIONS_OWNER,
    prepared.global,
    () =>
      commitVariables(
        notebookOptionsOwner(bufferId),
        prepared.notebook,
        async () => {
          await assertNotebookGlobalsRevision(globalsRevision, signal)
          await saveSettings()
        },
        signal,
        partial,
      ),
    signal,
    partial,
  )
}

const resolveDeclareEntries = async (
  fetcher: Fetcher,
  bufferId: number,
  settings: NotebookSettings,
  globals: StoredGlobals,
): Promise<HeadlessDeclareEntries> => {
  const prepared = await prepareNotebookVariables(
    fetcher,
    bufferId,
    settings,
    globals.variables,
  )
  // Stores the fetched values, unless they are for globals since replaced.
  await enqueueBufferTask(bufferId, () =>
    commitNotebookVariables(
      bufferId,
      prepared,
      globals.revision,
      () => Promise.resolve(),
      fetcher.signal,
      fetcher.partial,
    ),
  ).catch((error) => {
    if (!(error instanceof GlobalsChangedError)) throw error
  })
  return {
    entries: prepared.notebook.entries,
    report: [...prepared.global.report, ...prepared.notebook.report],
  }
}

export const resolveHeadlessDeclareEntries = (args: {
  bufferId: number
  quest: Client
  settings: NotebookSettings
  globals: StoredGlobals
  signal: AbortSignal
  // Resolves only the variables this SQL uses, so it does not wait for a list
  // it does not read. Left out: all of them.
  sql?: string
}): Promise<HeadlessDeclareEntries> => {
  const { sql, settings, globals } = args
  const locals = settings.variables ?? []
  const names =
    sql === undefined
      ? null
      : requiredVariableNames(sql, [...globals.variables, ...locals])
  const used = (variables: NotebookVariable[]) =>
    names ? variables.filter(({ name }) => names.has(lower(name))) : variables
  return resolveDeclareEntries(
    {
      quest: args.quest,
      signal: args.signal,
      force: new Set(),
      validateAll: true,
      partial: names !== null,
    },
    args.bufferId,
    { ...settings, variables: used(locals) },
    { ...globals, variables: used(globals.variables) },
  )
}

const storedListOptions = async (owner: string) =>
  Object.fromEntries(
    (await loadStoredOptions(owner)).map((row) => [row.name, row]),
  )

// The values a cell of a notebook that is not open would be sent now, from
// the stored list values: it sends no request.
export const storedCellDeclareEntries = async (
  bufferId: number,
  settings: NotebookSettings,
  cell: NotebookCell,
): Promise<DeclareEntry[]> => {
  const globals = buildDeclareEntries(
    { variables: normalizeVariables((await getNotebookGlobals())?.variables) },
    await storedListOptions(GLOBAL_OPTIONS_OWNER),
  )
  return withCellTime(
    buildDeclareEntries(
      settings,
      await storedListOptions(notebookOptionsOwner(bufferId)),
      globals,
    ),
    settings.timeRange,
    cell,
  )
}

const forcedByDiff = (
  variables: NotebookVariable[],
  diff: VariableSettingsDiff,
): Set<string> =>
  new Set(
    [
      ...listsAffectedByChange(variables, diff.changed, diff.redefined),
      ...(diff.timeRangeChanged ? listsAffectedByTimeRange(variables) : []),
    ].map((list) => lower(list.name)),
  )

export const syncHeadlessVariableOptions = async (
  bufferId: number,
  deps: DexieControllerDeps,
  diff: VariableSettingsDiff,
  signal: AbortSignal | undefined,
): Promise<VariableValuesEntry[]> => {
  const { settings, globals } = await enqueueBufferTask(bufferId, async () => ({
    settings: (await readNotebookView(bufferId)).settings ?? {},
    globals: await readStoredGlobals(),
  }))
  const { report } = await resolveDeclareEntries(
    {
      quest: deps.getQuest(),
      signal: signal ?? new AbortController().signal,
      force: forcedByDiff(
        [...globals.variables, ...(settings.variables ?? [])],
        diff,
      ),
      validateAll: true,
    },
    bufferId,
    settings,
    globals,
  )
  return report
}
