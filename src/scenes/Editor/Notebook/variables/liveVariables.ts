import type {
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import type { Client } from "../../../../utils/questdb/client"
import { createRequestLimiter } from "../../../../utils/questdb/requestLimiter"
import {
  declaredNames,
  variableToDeclareEntry,
  type Declaration,
  type ListOptionsState,
} from "./declareEntries"
import { customListOptions } from "./listOptions"
import {
  isQueryList,
  type FetchedVariableOptions,
  type PrefetchedVariableOptions,
  type VariableValuesEntry,
} from "./options/fetchVariableOptions"
import {
  ownRecord,
  sendVariableRequest,
  type PreparedVariables,
  type VariableErrors,
} from "./prepareVariables"
import { isLiteralListSelection } from "./queryChecks"
import {
  isReplacedByRange,
  resolveVariable,
  withVariable,
  type VariableRead,
  type VariableRequest,
  type VariablesAbove,
  type VariableState,
} from "./resolveVariables"

export type VariableOptionsState = ListOptionsState & {
  status: "loading" | "ready" | "error"
  context?: string
  columns: string[]
  fetchedAt?: number
  truncated: boolean
  warnings: string[]
  skippedNulls?: number
  error?: string
}
export type VariableOptionsByName = Record<string, VariableOptionsState>

export type LiveState = {
  listOptions: VariableOptionsByName
  errors: VariableErrors
  // The names in `errors` whose value stands all the same.
  stale: string[]
  // The names in `errors` that only wait for a value or a time range.
  waiting: string[]
  // Whether an answer is still to come, also for what is above.
  isLoading: boolean
}

export const EMPTY_LIVE_STATE: LiveState = {
  listOptions: {},
  errors: {},
  stale: [],
  waiting: [],
  // Until the definitions and the stored values are read.
  isLoading: true,
}

/** The definitions in use, and what is above them. */
export type LiveScope = { settings: NotebookSettings; above: VariablesAbove }

/** The variables that a run started with, and what they are worth by now. */
export type FrozenVariables = {
  variables: NotebookVariable[]
  below: VariablesAbove
  // The names (lower case) that wait for an answer which is still to come.
  asked: string[]
}

// A variable as it was decided last.
type Decided = { variable: NotebookVariable; state: VariableState }

type Deps = {
  quest: Client
  // Null until the definitions are known.
  getScope: () => LiveScope | null
  loadStored: () => Promise<PrefetchedVariableOptions>
  store: (name: string, fetched: FetchedVariableOptions) => void
  onChange: (state: LiveState) => void
}

// Cells that refresh by themselves ask no more often than this about a variable
// that got no answer, all of them together.
const RECHECK_PAUSE_MS = 500

// A browser opens six connections to a server. Lists leave some to the cells.
const limitListRequest = createRequestLimiter(4)

const listState = ({
  status,
  problem,
  fetched,
}: VariableState): VariableOptionsState => ({
  ...(fetched ?? { options: [], columns: [], truncated: false, warnings: [] }),
  status: status === "loading" || status === "ready" ? status : "error",
  error: problem?.message,
})

// The server has nothing to refuse in a literal, however it was entered.
const isLiteral = (variable: NotebookVariable): boolean => {
  if (variable.kind !== "list")
    return isLiteralListSelection([
      { label: "", value: "", ...variableToDeclareEntry(variable, {}) },
    ])
  if (variable.selected !== "all" && !isLiteralListSelection(variable.selected))
    return false
  if (
    variable.source.type === "custom" &&
    !isLiteralListSelection(customListOptions(variable))
  )
    return false
  if (
    variable.includeAll &&
    variable.all.mode === "custom" &&
    variable.all.value.trim() !== "" &&
    !isLiteralListSelection([{ label: "", value: variable.all.value }])
  )
    return false
  return true
}

// A variable has one request of each kind at a time. Another id replaces it.
const requestKey = ({ kind, variable }: VariableRequest) =>
  `${kind} ${variable.name}`
const requestId = (request: VariableRequest) =>
  request.kind === "fetch" ? request.context : request.sql

// What an Apply was answered, if that answers this request too. Values from
// before the list was asked to be read again do not.
const answerFrom = (
  { fetched, failure, check }: VariableRead,
  request: VariableRequest,
  askedAt = 0,
): VariableRead | undefined => {
  if (request.kind === "check")
    return check?.sql === request.sql ? { check } : undefined
  if (failure)
    return failure.context === request.context ? { failure } : undefined
  return fetched?.context === request.context &&
    !fetched.stale &&
    fetched.fetchedAt >= askedAt
    ? { fetched, failure: undefined }
    : undefined
}

/**
 * The variables of a notebook, or the shared ones, as they are in use. It keeps
 * what the server answered, each answer with its request, and nothing else.
 * Every change ends in `update`, which decides each state anew, asks the server
 * for what is missing, and ends the requests that no state needs any more.
 */
export class LiveVariables {
  state = EMPTY_LIVE_STATE
  private phase: "new" | "running" | "stopped" = "new"
  private below: VariablesAbove | null = null
  private decided: Decided[] = []
  // By name, as `asked` and `trusted`.
  private reads = new Map<string, VariableRead>()
  private requests = new Map<
    string,
    { id: string; controller: AbortController }
  >()
  // When a list was asked to be read again, although it has its values.
  private asked = new Map<string, number>()
  // Values that were checked before the notebook, or the console, was closed.
  private trusted = new Set<string>()
  private isOpened = false
  private applying = new Set<ReadonlySet<string>>()
  private listeners = new Set<() => void>()

  constructor(private deps: Deps) {}

  // Nothing is known before the values from the last time are read. Without
  // them, every list waits for the server.
  start() {
    this.phase = "new"
    const run = (stored: PrefetchedVariableOptions) => {
      if (this.phase === "stopped") return
      for (const [name, fetched] of Object.entries(stored))
        if (fetched.context !== undefined) this.reads.set(name, { fetched })
      this.phase = "running"
      this.update()
    }
    this.deps.loadStored().then(run, () => run({}))
  }

  stop() {
    this.phase = "stopped"
    for (const { controller } of this.requests.values()) controller.abort()
    this.requests.clear()
    this.wake()
  }

  update() {
    this.decide()
  }

  /** These variables have another value or definition. */
  changed(names: readonly string[]) {
    for (const name of names) {
      this.trusted.delete(name)
      // A list that could not be read gets another try.
      if (this.reads.get(name)?.failure) this.asked.set(name, Date.now())
    }
    this.forgetUnanswered(new Set(names.map((name) => name.toLowerCase())))
    this.decide()
  }

  /**
   * Asks the server again about what it gave no answer to: the check of a value,
   * or the read of a list that has no value for the cells. Of these names (lower
   * case), or of all. What it refused stays refused.
   */
  recheck(names?: ReadonlySet<string>, { isByUser = true } = {}) {
    const until = isByUser ? Infinity : Date.now() - RECHECK_PAUSE_MS
    if (this.forgetUnanswered(names, until)) this.decide()
  }

  // Returns whether there is one.
  private forgetUnanswered(names?: ReadonlySet<string>, until = Infinity) {
    const isDue = (answer: { unansweredAt?: number } = {}) =>
      answer.unansweredAt !== undefined && answer.unansweredAt <= until
    let isFound = false
    for (const { variable, state } of this.decided) {
      const { name } = variable
      const read = this.reads.get(name)
      const isUnchecked = isDue(read?.check)
      const isUnread =
        state.sentTo !== "all" && isDue(read?.failure) && !this.asked.has(name)
      if (!isUnchecked && !isUnread) continue
      if (names && !names.has(name.toLowerCase())) continue
      if (isUnchecked) this.reads.set(name, { ...read, check: undefined })
      if (isUnread) this.asked.set(name, Date.now())
      isFound = true
    }
    return isFound
  }

  /** Reads a list again. The ones that read it follow if its values change. */
  refresh(name: string) {
    this.asked.set(name, Date.now())
    this.forgetUnanswered(new Set([name.toLowerCase()]))
    this.decide()
  }

  /** Reads the lists among the names (lower case) that have no good values. */
  retry(names: ReadonlySet<string>) {
    const { listOptions, stale } = this.state
    const missing = Object.entries(listOptions).filter(
      ([name, { status, options }]) =>
        names.has(name.toLowerCase()) &&
        status === "error" &&
        (options.length === 0 || stale.includes(name)),
    )
    for (const [name] of missing) this.asked.set(name, Date.now())
    if (missing.length > 0) this.decide()
  }

  /**
   * Aborts in-flight list fetches whose variable was removed, redefined, or
   * replaced by a different query context so they cannot write stale cache rows
   * behind `keepListValues`.
   */
  abortObsoleteFetches({ settings, options }: PreparedVariables) {
    const queryLists = new Set(
      (settings.variables ?? [])
        .filter(isQueryList)
        .map((variable) => variable.name),
    )
    const preparedOptions = ownRecord(options)
    for (const [key, { id, controller }] of this.requests) {
      if (!key.startsWith("fetch ")) continue
      const name = key.slice("fetch ".length)
      const matches =
        queryLists.has(name) && preparedOptions[name]?.context === id
      if (!matches) {
        controller.abort()
        this.requests.delete(key)
      }
    }
  }

  /** Goes on from what an Apply was answered, as far as that is needed here. */
  adopt({ reads = {} }: PreparedVariables) {
    for (const [name, { fetched, failure, check }] of Object.entries(reads)) {
      const isTrusted = this.trusted.has(name)
      const isSame = this.reads.get(name)?.check?.sql === check?.sql
      // The refusal of a value that was corrected since says nothing here.
      if (check?.isRefused && (isTrusted || isSame)) {
        // Opening took it as good here, without asking.
        this.trusted.delete(name)
        this.reads.set(name, { ...this.reads.get(name), check })
      }
      if (!fetched || fetched.stale || failure || this.asked.has(name)) continue
      // The Apply read the list again: what is here is from before that.
      const { fetched: own, failure: ownFailure } = this.reads.get(name) ?? {}
      const isNewer =
        own !== undefined &&
        own.context === fetched.context &&
        fetched.fetchedAt > own.fetchedAt
      if (ownFailure || isNewer) this.asked.set(name, fetched.fetchedAt)
    }
    this.forgetUnanswered()
    this.decide(reads)
  }

  /** The same for a change that sets no variable, but read lists again. */
  adoptLists(prepared: PreparedVariables) {
    const before = new Map(this.reads)
    this.adopt(prepared)
    for (const [name, { fetched }] of this.reads)
      if (fetched && fetched !== before.get(name)?.fetched)
        this.deps.store(name, fetched)
  }

  /**
   * Statements that name one of these wait until the returned call, after which
   * the caller updates.
   */
  beginApply(names: ReadonlySet<string>): () => void {
    this.applying.add(names)
    return () => this.applying.delete(names)
  }

  /** Whether no answer that is still to come can change one of the names. */
  isDecided(names: ReadonlySet<string>): boolean {
    const { below } = this
    if (this.phase === "stopped") return true
    if (!below) return false
    return ![...names].some(
      (name) =>
        below.undecided.has(name) ||
        [...this.applying].some((changing) => changing.has(name)),
    )
  }

  whenDecided(names: ReadonlySet<string>): Promise<void> {
    return this.when(() => this.isDecided(names))
  }

  /** The names that each Apply can change which has not ended. */
  getApplying(): ReadonlySet<string>[] {
    return [...this.applying]
  }

  /**
   * The variables as they are now, for a run: what is set, defined or deleted
   * from now on is for the next one. The returned call says what they are worth
   * with the answers that have come since. Only a variable that has no value yet
   * and is not asking for one, or that an Apply is about to change, is taken as
   * it is by then. Null until the definitions and the stored values are read.
   */
  freeze(applying: readonly ReadonlySet<string>[]) {
    const nameOf = ({ variable }: Decided) => variable.name.toLowerCase()
    const isApplied = (name: string) => applying.some((set) => set.has(name))
    // The names with a value, or with one to come.
    const known = new Set([
      ...declaredNames(this.getEntries()).map((name) => name.toLowerCase()),
      ...(this.below?.undecided ?? []),
    ])
    const isFrozen = (entry: Decided) =>
      known.has(nameOf(entry)) && !isApplied(nameOf(entry))
    const frozen = new Map(
      this.decided.filter(isFrozen).map((entry) => [nameOf(entry), entry]),
    )
    return (
      above: VariablesAbove,
      hasTimeRange: boolean,
    ): FrozenVariables | null => {
      if (!this.below) return null
      // A new one does not hide what had a value, and a deleted one stays.
      const entries = this.decided.filter(
        (entry) => frozen.has(nameOf(entry)) || !isFrozen(entry),
      )
      const started = [...frozen.values()]
      for (const [index, entry] of started.entries()) {
        if (entries.some((other) => nameOf(other) === nameOf(entry))) continue
        const previous = index > 0 && nameOf(started[index - 1])
        const position = entries.findIndex((it) => nameOf(it) === previous) + 1
        entries.splice(position, 0, entry)
      }

      const names = entries.map(({ variable }) => variable.name)
      const asked: string[] = []
      const variables = entries.map((entry) => {
        const start = frozen.get(nameOf(entry))
        const { variable } = start ?? entry
        let state = start?.state
        if (!state || state.isUndecided) {
          state = this.resolve(variable, above, hasTimeRange)
          if (start) frozen.set(nameOf(start), { variable, state })
        }
        const isAsked = state.requests.some((it) => this.isRunning(it))
        if (state.isUndecided && isAsked) asked.push(nameOf(entry))
        if (!isReplacedByRange(variable, hasTimeRange))
          above = withVariable(above, variable, state, names)
        return variable
      })
      const changing = this.getApplying().flatMap((set) => [...set])
      const undecided = new Set([
        ...above.undecided,
        ...changing.filter(isApplied),
      ])
      return { variables, below: { ...above, undecided }, asked }
    }
  }

  // What a variable is worth with the answers that are here. Nobody checks a
  // value any more that has been replaced on screen. It is taken as it is: the
  // server's answer to the statement says if it is wrong.
  private resolve(
    variable: NotebookVariable,
    above: VariablesAbove,
    hasTimeRange: boolean,
  ): VariableState {
    const { name } = variable
    let read = this.reads.get(name) ?? {}
    for (;;) {
      const state = resolveVariable(variable, above, read, {
        hasTimeRange,
        isRefreshed: this.asked.has(name),
      })
      const unchecked = state.requests.find(
        (request) => request.kind === "check" && !this.isRunning(request),
      )
      if (!unchecked) return state
      const sql = requestId(unchecked)
      read = { ...read, check: { sql, problem: null } }
    }
  }

  /** What failed, once nothing is loading. */
  async settle(): Promise<VariableValuesEntry[]> {
    await this.when(
      () =>
        this.phase === "stopped" ||
        (this.below !== null &&
          !this.state.isLoading &&
          this.applying.size === 0),
    )
    const { errors } = this.state
    return Object.entries(errors).map(([name, error]) => ({ name, error }))
  }

  getEntries(): Declaration[] {
    return this.below?.entries ?? []
  }

  /** What the variables of a notebook find above them. */
  getBelow(): VariablesAbove | null {
    return this.below
  }

  // `answers` are those of an Apply, by name.
  private decide(answers: Record<string, VariableRead> = {}) {
    const scope = this.phase === "running" ? this.deps.getScope() : null
    if (!scope) return
    const { settings } = scope
    let { above } = scope
    const variables = settings.variables ?? []
    const names = variables.map(({ name }) => name)
    const hasTimeRange = settings.timeRange !== undefined
    if (!this.isOpened) {
      this.isOpened = true
      for (const variable of variables) {
        this.trusted.add(variable.name)
        if (isQueryList(variable)) this.asked.set(variable.name, Date.now())
      }
    }

    const needed = new Set<string>()
    const decided: Decided[] = []
    const next: LiveState = {
      listOptions: ownRecord({}),
      errors: ownRecord({}),
      stale: [],
      waiting: [],
      isLoading: above.undecided.size > 0,
    }
    for (const variable of variables) {
      const { name } = variable
      const known = (request: VariableRequest): VariableRead | undefined => {
        const answer = answerFrom(
          answers[name] ?? {},
          request,
          this.asked.get(name),
        )
        if (answer) return answer
        if (request.kind !== "check" || request.isLong) return undefined
        const isKnown =
          isLiteral(variable) || (this.trusted.has(name) && !request.hasExtras)
        return isKnown
          ? { check: { sql: request.sql, problem: null } }
          : undefined
      }
      let state: VariableState
      let isAnswered: boolean
      do {
        state = resolveVariable(variable, above, this.reads.get(name) ?? {}, {
          hasTimeRange,
          isRefreshed: this.asked.has(name),
        })
        isAnswered = state.requests.some((request) => {
          const answer = known(request)
          if (answer) this.remember(request, answer)
          return answer !== undefined
        })
      } while (isAnswered)
      if (state.status !== "loading") this.trusted.delete(name)
      decided.push({ variable, state })
      for (const request of state.requests) needed.add(this.send(request))
      if (!isReplacedByRange(variable, hasTimeRange))
        above = withVariable(above, variable, state, names)

      const { status, problem, sentTo } = state
      if (isQueryList(variable)) next.listOptions[name] = listState(state)
      if (status === "loading") next.isLoading = true
      if (!problem) continue
      next.errors[name] = problem.message
      if (sentTo === "all") next.stale.push(name)
      if (problem.waits) next.waiting.push(name)
    }
    for (const [id, { controller }] of this.requests)
      if (!needed.has(id)) {
        controller.abort()
        this.requests.delete(id)
      }
    this.below = above
    this.decided = decided
    this.state = next
    this.deps.onChange(next)
    this.wake()
  }

  private remember({ kind, variable }: VariableRequest, read: VariableRead) {
    const { name } = variable
    this.reads.set(name, { ...this.reads.get(name), ...read })
    if (kind === "fetch") this.asked.delete(name)
  }

  private isRunning(request: VariableRequest): boolean {
    const running = this.requests.get(requestKey(request))
    return running?.id === requestId(request)
  }

  // Sends a request, unless the same one is running. Returns its key.
  private send(request: VariableRequest): string {
    const sentAs = requestKey(request)
    if (this.isRunning(request)) return sentAs
    this.requests.get(sentAs)?.controller.abort()
    const controller = new AbortController()
    const { signal } = controller
    this.requests.set(sentAs, { id: requestId(request), controller })
    const { quest } = this.deps
    const ask = () =>
      sendVariableRequest(request, {
        quest,
        validate: (sql) => quest.validateQuery(sql, signal),
        signal,
      })
    const answer =
      request.kind === "fetch" ? limitListRequest(ask, signal) : ask()
    answer.then(
      (read) => {
        if (signal.aborted) return
        this.requests.delete(sentAs)
        this.remember(request, read)
        this.keepValues(request)
        this.update()
      },
      // It ended because nothing needs it any more.
      () => undefined,
    )
    return sentAs
  }

  // Keeps the values of a list for the next time.
  private keepValues(request: VariableRequest) {
    if (request.kind !== "fetch") return
    const { name } = request.variable
    const { fetched, failure } = this.reads.get(name) ?? {}
    if (fetched?.context === request.context)
      this.deps.store(name, failure ? { ...fetched, stale: true } : fetched)
  }

  /** Resolves once it is true. It is asked again after each decision. */
  when(isTrue: () => boolean): Promise<void> {
    if (isTrue()) return Promise.resolve()
    return new Promise((resolve) => {
      const check = () => {
        if (!isTrue()) return
        this.listeners.delete(check)
        resolve()
      }
      this.listeners.add(check)
    })
  }

  private wake() {
    for (const listener of [...this.listeners]) listener()
  }
}
