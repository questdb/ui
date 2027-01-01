import type { ValidateQueryResult } from "../questdb/types"
import type {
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
  withCellTime,
  type NotebookDeclarations,
} from "../../scenes/Editor/Notebook/variables/cellTime"
import {
  changedVariableNames,
  variablesEqual,
  variablesMovedBy,
} from "../../scenes/Editor/Notebook/variables/variableChanges"
import {
  referencesAny,
  requiredVariables,
  variableInputs,
  type RequiredVariables,
} from "../../scenes/Editor/Notebook/variables/references"
import type { Declaration } from "../../scenes/Editor/Notebook/variables/declareEntries"
import { fetchedFromStored } from "../../scenes/Editor/Notebook/variables/options/storedOptions"
import type { PrefetchedVariableOptions } from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import {
  blockingErrors,
  prepareVariables,
  requireNotAborted,
  type PreparedVariables,
  type VariableErrors,
  type VariableFailures,
  type VariableStep,
} from "../../scenes/Editor/Notebook/variables/prepareVariables"
import { keepNotebookListValues } from "../../scenes/Editor/Notebook/variables/keepListValues"
import {
  isTimeVariableName,
  sameTimeRange,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import { sharedNameProblem } from "../../scenes/Editor/Notebook/variables/variableDrafts"
import { NotebookToolError } from "./notebookToolError"
import { getNotebookGlobals } from "../../store/notebookGlobals"
import type { Client } from "../questdb/client"
import { enqueueBufferTask } from "./notebookBufferQueue"

type Fetcher = {
  quest: Client | undefined
  signal: AbortSignal
  // A changed binding affects dependent queries without forcing its own source.
  changed?: readonly string[]
  force: Set<string>
  validateAll: boolean
  // As in PrepareVariablesArgs, for each scope.
  only?: Pick<RequiredVariables, "shared" | "local">
  // Whether the statement needs the value of this list, and not only the query
  // of a list with a picked value does.
  isNeeded?: (name: string) => boolean
  validateEntries?: boolean
  previousErrors?: (owner: string) => VariableFailures
  validateSql?: (sql: string) => Promise<ValidateQueryResult>
  onStep?: (step: VariableStep) => void
}

// Looked for in JSON: a line break before now() is `\n` there, so no `\b`.
const CLOCK = /(now|today|tomorrow|yesterday|sysdate|systimestamp)(_ns)?\b/i
// Cells that run one after the other share what the first of them read.
const MAX_AGE_MS = 5_000

const lower = (name: string) => name.toLowerCase()

const prepareScope = async (
  {
    quest,
    signal,
    changed = [],
    force,
    validateAll,
    validateEntries,
    isNeeded,
    previousErrors,
    onStep,
    validateSql,
  }: Fetcher,
  owner: string,
  settings: NotebookSettings,
  only: ReadonlySet<string> | undefined,
  prefixEntries: Declaration[],
  prefixErrors: VariableErrors,
  prefixWaiting: string[],
): Promise<PreparedVariables> => {
  // Rows from before the values were stored with what they answer are not known
  // to be current.
  const stored = (await loadStoredOptions(owner)).filter(
    ({ context }) => context !== undefined,
  )
  const previous = previousErrors?.(owner)
  return prepareVariables({
    quest,
    settings,
    prefixEntries,
    prefixErrors,
    prefixWaiting,
    options: fetchedFromStored(stored),
    errors: previous?.errors ?? {},
    stale: previous?.stale,
    changed: [...changed, ...force],
    refresh: stored.flatMap(({ name, stale, options, context, fetchedAt }) => {
      const isAll = settings.variables?.some(
        (variable) => variable.name === name && !variableInputs(variable).value,
      )
      const isOld =
        options.length === 0 ||
        (CLOCK.test(context!) &&
          Date.now() - fetchedAt > MAX_AGE_MS &&
          isNeeded?.(name))
      const isAsked = stale || (only && isAll && isOld)
      return validateAll && isAsked ? [name] : []
    }),
    signal,
    onStep,
    validateAll,
    validateEntries,
    only,
    validateSql,
  })
}

export type PreparedNotebookVariables = {
  global: PreparedVariables
  notebook: PreparedVariables
}

/** An unchanged list keeps the values that are stored for it. */
export const prepareSharedVariables = (
  fetcher: Fetcher,
  variables: NotebookVariable[],
  timeRange: NotebookSettings["timeRange"],
): Promise<PreparedVariables> =>
  prepareScope(
    fetcher,
    GLOBAL_OPTIONS_OWNER,
    { variables, timeRange },
    fetcher.only?.shared,
    [],
    {},
    [],
  )

export const prepareNotebookVariables = async (
  fetcher: Fetcher,
  bufferId: number,
  settings: NotebookSettings,
  globals: NotebookVariable[],
): Promise<PreparedNotebookVariables> => {
  const global = await prepareSharedVariables(
    fetcher,
    globals,
    settings.timeRange,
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
    fetcher.only?.local,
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

// The values prepared for an edit, if they still fit what it stores. Every
// attempt to store it asks, with the shared variables of that moment. A closed
// notebook reads these in the transaction that stores, an open one checks their
// revision in it.
export const preparedForSettings = (
  prepared: PreparedNotebookVariables | undefined,
  settings: NotebookSettings,
  globals: NotebookVariable[],
): PreparedNotebookVariables | undefined => {
  if (!prepared) return
  const previous = prepared.global.settings.variables ?? []
  if (!variablesEqual(previous, globals)) {
    // A global may have claimed a proposed name during validation. Don't
    // block unrelated edits over shadowing already present on import.
    const known = new Set(previous.map(({ name }) => lower(name)))
    const problem = sharedNameProblem(
      settings.variables ?? [],
      globals.filter(({ name }) => !known.has(lower(name))),
    )
    if (problem) throw new NotebookToolError("validation", problem)
    return
  }
  return changedVariableNames(
    prepared.notebook.settings.variables ?? [],
    settings.variables ?? [],
  ).length === 0 &&
    sameTimeRange(prepared.notebook.settings.timeRange, settings.timeRange)
    ? prepared
    : undefined
}

const prepareAndKeep = async (
  fetcher: Fetcher,
  bufferId: number,
  settings: NotebookSettings,
  globals: StoredGlobals,
): Promise<PreparedNotebookVariables> => {
  const prepared = await prepareNotebookVariables(
    fetcher,
    bufferId,
    settings,
    globals.variables,
  )
  requireNotAborted(fetcher.signal)
  await enqueueBufferTask(bufferId, () =>
    keepNotebookListValues(bufferId, prepared, fetcher.only !== undefined, {
      expectedGlobalsRevision: globals.revision,
    }),
  )
  requireNotAborted(fetcher.signal)
  return prepared
}

const closedNotebookDeclarations = (
  { global, notebook }: PreparedNotebookVariables,
  settings: NotebookSettings,
  globals: NotebookVariable[],
): NotebookDeclarations => ({
  timeRange: settings.timeRange,
  globals,
  globalEntries: global.entries,
  variables: settings.variables ?? [],
  entries: notebook.entries,
})

export const resolveHeadlessDeclareEntries = async (args: {
  bufferId: number
  quest: Client
  settings: NotebookSettings
  globals: StoredGlobals
  signal: AbortSignal
  // Loads only the lists this SQL reads. The other variables come from what is
  // stored, as a view that the SQL or one of these lists reads can use them:
  // that sends no request and changes nothing in storage. Left out: loads all
  // of them.
  sql?: string
}): Promise<NotebookDeclarations> => {
  const { bufferId, quest, settings, globals, signal, sql } = args
  const variables = [...globals.variables, ...(settings.variables ?? [])]
  const prepared = await prepareAndKeep(
    {
      quest,
      signal,
      force: new Set(),
      validateAll: true,
      // As when a notebook opens: the server's answer to the statement names a
      // value that it refuses.
      validateEntries: false,
      only:
        sql === undefined
          ? undefined
          : requiredVariables(sql, globals.variables, settings.variables ?? []),
      isNeeded: (name) =>
        referencesAny(sql ?? "", variablesMovedBy([name], variables)),
    },
    bufferId,
    settings,
    globals,
  )
  return closedNotebookDeclarations(prepared, settings, globals.variables)
}

// Every read of a list fails here, which leaves it with what is stored for its
// query and inputs of now.
const STORED_ONLY: Fetcher = {
  quest: {
    validateQuery: () => Promise.reject(new Error("No request is sent.")),
  } as unknown as Client,
  signal: new AbortController().signal,
  force: new Set(),
  validateAll: true,
  validateEntries: false,
  // Asked only about a value that may be too long to send. A list below it that
  // has values was read with it, so the server took it.
  validateSql: (query) =>
    Promise.resolve({ query, columns: [], timestamp: -1 }),
}

/**
 * The values that the lists of a notebook that is not open have now, by name. It
 * prepares them as a run does, so a list whose stored values are for another
 * query or input has none. It sends no request.
 */
export const storedListValues = async (
  bufferId: number,
  settings: NotebookSettings,
): Promise<PrefetchedVariableOptions> => {
  const { variables: globals } = await readStoredGlobals()
  const { notebook } = await prepareNotebookVariables(
    STORED_ONLY,
    bufferId,
    settings,
    globals,
  )
  return notebook.options
}

/** The same for the shared lists. Without a notebook there is no time range. */
export const storedSharedListValues = async (
  variables: NotebookVariable[],
): Promise<PrefetchedVariableOptions> =>
  (await prepareSharedVariables(STORED_ONLY, variables, undefined)).options

// The values a cell of a notebook that is not open would be sent now, from
// the stored list values: it sends no request.
export const storedCellDeclareEntries = async (
  bufferId: number,
  settings: NotebookSettings,
  cell: NotebookCell,
): Promise<Declaration[]> => {
  const { variables: globals } = await readStoredGlobals()
  const prepared = await prepareNotebookVariables(
    {
      quest: undefined,
      signal: new AbortController().signal,
      force: new Set(),
      validateAll: false,
      // Loads none: each variable goes with the value it has.
      only: { shared: new Set(), local: new Set() },
    },
    bufferId,
    settings,
    globals,
  )
  return withCellTime(
    closedNotebookDeclarations(prepared, settings, globals),
    cell,
  )
}
