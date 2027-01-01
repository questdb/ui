// What the statements of a notebook have to be sent, written down apart from the
// code: the definitions of a scope, a model that resolves them by the rules, and
// a server that reads the `variables` parameter as QuestDB does.
import type {
  ListVariable,
  NotebookVariable,
  TimeRange,
} from "../../../../src/store/notebook"
import type { CellTime } from "../../../../src/scenes/Editor/Notebook/variables/cellTime"

const key = (name: string) => name.toLowerCase()
const namesIn = (sql: string) => [
  ...new Set(Array.from(sql.matchAll(/@(\w+)/g), ([, name]) => key(name))),
]

export type Definition = {
  variable: NotebookVariable
  // Its value as SQL. null: it has none, whatever the others have.
  value: string | null
  query?: string
  rows?: string[] | Error
  // The server refuses the value: where it is used, or wherever it is sent.
  refused?: "used" | "sent"
}

/** Half of a character: what is left of an emoji that was cut in two. */
export const HALF = "\ud83d"
// No URL can hold that, so a variable with such a value has none.
const inUrl = (value: string | null): string | null =>
  value?.includes(HALF) ? null : value

const asList = (values: string[]): string | null =>
  values.length === 0
    ? null
    : values.length === 1
      ? values[0]
      : `(${values.join(", ")})`
const picks = (values: string[]) =>
  values.map((value) => ({ value, label: value }))

const listVariable = (
  name: string,
  source: ListVariable["source"],
  picked: string[] | undefined,
): ListVariable => ({
  name,
  kind: "list",
  source,
  sort: "none",
  multi: true,
  includeAll: picked === undefined,
  all: { mode: "list" },
  selected: picked === undefined ? "all" : picks(picked),
})

export const fixed = (
  name: string,
  value = `'${name}'`,
  refused?: Definition["refused"],
): Definition => ({
  variable: { name, kind: "expression", value },
  value: inUrl(value),
  ...(refused && { refused }),
})
export const textbox = (name: string, value: string): Definition => ({
  variable: { name, kind: "text", value },
  value: value.trim() === "" ? null : inUrl(value),
})
/** A list of typed values, on All or with picks. */
export const typed = (
  name: string,
  entries: string[],
  picked?: string[],
): Definition => ({
  variable: listVariable(
    name,
    { type: "custom", entries: entries.join(", ") },
    picked,
  ),
  value: inUrl(asList(picked ?? entries)),
})
/** A list of what a query returns. An Error stands for a failed read. */
export const queried = (
  name: string,
  {
    where = "1",
    rows = ["x", "y"],
    picked,
  }: {
    where?: string
    rows?: string[] | Error
    picked?: string[]
  } = {},
): Definition => {
  const query = `SELECT v FROM ${name}_source WHERE ${where}`
  const read = rows instanceof Error ? [] : rows.map((row) => `'${row}'`)
  return {
    variable: listVariable(name, { type: "query", query }, picked),
    value: inUrl(asList(picked ?? read)),
    query,
    rows,
  }
}

export type Scope = {
  shared: Definition[]
  local: Definition[]
  timeRange?: TimeRange
}

// The three names of a range, as the server reads them.
const timeValues = (range: TimeRange, shift?: string) => {
  const [, sign, amount, unit] = /^([+-])(\d+)(\w)$/.exec(shift ?? "") ?? []
  const now = shift
    ? `dateadd('${unit}', ${sign === "-" ? "-" : ""}${amount}, now())`
    : "now()"
  const [, back, backUnit] = /^now-(\d+)(\w)$/.exec(range.from)!
  const from = `dateadd('${backUnit}', -${back}, ${now})`
  return {
    timeto: now,
    timefrom: from,
    timefilter: `interval(${from}, ${now})`,
  }
}
const TIME_KEYS = ["timeto", "timefrom", "timefilter"]

export type Binding = {
  key: string
  name: string
  // With what it reads filled in. null: it is not declared.
  value: string | null
  // Why not: nothing above defines a name that it reads, it (or what it reads)
  // has no value yet, or its values could not be read.
  problem?: "undefined" | "waits" | "failed"
  refused?: Definition["refused"]
  isUnchecked?: true
  reads: Binding[]
}

const resolve = (
  { shared, local, timeRange }: Scope,
  cell: CellTime,
  ofNotebook?: Binding[],
): Binding[] => {
  const range = cell.timeRange ?? timeRange
  const bindings: Binding[] = []
  // Each of the three reads the ones before it.
  for (const [name, value] of Object.entries(
    range ? timeValues(range, cell.timeShift) : {},
  ))
    bindings.push({ key: name, name, value, reads: [...bindings] })
  for (const [index, definition] of [...shared, ...local].entries()) {
    const { variable, value, query = "", rows, refused } = definition
    // A notebook's variable can have a name that the range has since taken. The
    // range then declares the name.
    if (range && TIME_KEYS.includes(key(variable.name))) continue
    const find = (names: string[], above: Binding[]) =>
      names.map((name) => above.findLast((binding) => binding.key === name))
    const reads = find(namesIn(value ?? ""), bindings)
    // A list keeps the values that it has in the notebook, whose range its
    // query reads: a cell's own range does not read the list again.
    const queryReads = find(
      namesIn(query),
      ofNotebook ? ofNotebook.slice(0, index) : bindings,
    )
    const inputs = [...reads, ...queryReads]
    const isUndefined = namesIn(`${query} ${value ?? ""}`).some(
      (name) =>
        !TIME_KEYS.includes(name) && !bindings.some((b) => b.key === name),
    )
    const problem: Binding["problem"] = isUndefined
      ? "undefined"
      : inputs.some((input) => !input || input.value === null)
        ? (inputs.find((input) => input?.problem)?.problem ?? "waits")
        : value !== null
          ? undefined
          : rows instanceof Error
            ? "failed"
            : "waits"
    const isUnchecked =
      !problem && ofNotebook !== undefined && ofNotebook[index].value === null
    bindings.push({
      key: key(variable.name),
      name: variable.name,
      value: problem
        ? null
        : value!.replace(
            /@(\w+)/g,
            (_, name: string) =>
              reads.find((input) => input!.key === key(name))!.value!,
          ),
      ...(problem && { problem }),
      refused: refused ?? inputs.find((input) => input?.refused)?.refused,
      ...(isUnchecked && { isUnchecked: true }),
      reads: reads.filter((input): input is Binding => input !== undefined),
    })
  }
  return bindings
}

export const bindingsOf = (scope: Scope, cell: CellTime = {}): Binding[] => {
  return resolve(
    scope,
    cell,
    cell.timeRange && !scope.timeRange ? resolve(scope, {}) : undefined,
  )
}

export type Statement = {
  sql: string
  // What it reads itself, and what it declares itself, in lower case.
  names: string[]
  own?: string[]
}

const closure = (binding: Binding): Binding[] => [
  binding,
  ...binding.reads.flatMap(closure),
]
const isTime = ({ key: name }: Binding) => TIME_KEYS.includes(name)

/**
 * What the parameter of a statement has to declare, by lower-case name: the
 * value of each name it reads (null: none, so that the server refuses the
 * statement and names it), and of each other one that a view can use.
 */
export const expectedOf = (
  { names, own = [] }: Statement,
  bindings: Binding[],
): {
  named: Map<string, string | null>
  others: Map<string, string>
  open: Map<string, string | null>
  // The name of a variable that the statement needs and the server refuses.
  refused?: string
} => {
  const latest = new Map(bindings.map((binding) => [binding.key, binding]))
  const read = names.flatMap((name) => latest.get(name) ?? [])
  const sent = new Set(
    read.filter(({ value }) => value !== null).flatMap(closure),
  )
  const others = new Map<string, string>()
  // No source decides whether these are sent, and it does no harm as long as an
  // earlier shadowed binding does not leak under the name.
  const open = new Map<string, string | null>(
    own.map((name) => [name, latest.get(name)?.value ?? null]),
  )
  const long = (value: string) => encodeURIComponent(value).length > 8000
  const isFull = [...sent].some(({ value }) => value && long(value))
  for (const binding of latest.values()) {
    if (names.includes(binding.key) || own.includes(binding.key)) continue
    const all = closure(binding)
    if (sent.has(binding) || binding.value === null) {
      if (sent.has(binding)) others.set(binding.key, binding.value!)
      continue
    }
    if (
      binding.refused ||
      binding.isUnchecked ||
      all.some((input) => own.includes(input.key))
    ) {
      open.set(binding.key, binding.value)
      continue
    }
    if (
      isFull ||
      all.some(
        (input) => (isTime(input) && !sent.has(input)) || long(input.value!),
      )
    )
      continue
    others.set(binding.key, binding.value)
  }
  return {
    named: new Map(
      names.map((name) => [name, latest.get(name)?.value ?? null]),
    ),
    others,
    open,
    // Not one that only reads it: the server names the one that is wrong.
    refused: [...sent].find(
      ({ refused, reads }) =>
        refused === "sent" && !reads.some((input) => input.refused),
    )?.name,
  }
}

// The definitions that the names mean for what is below `end`, and in the same
// way those that these read in turn. The latest one above counts.
const reachedFrom = (
  definitions: Definition[],
  names: string[],
  end: number,
  textOf: (definition: Definition) => string,
): Set<Definition> => {
  const reached = new Set<Definition>()
  const visit = (name: string, before: number) => {
    const index = definitions.findLastIndex(
      ({ variable }, i) => i < before && key(variable.name) === name,
    )
    if (index < 0) return
    reached.add(definitions[index])
    for (const input of namesIn(textOf(definitions[index]))) visit(input, index)
  }
  for (const name of names) visit(name, end)
  return reached
}

/** The lists whose values the statement needs, by their query. */
export const listsOf = (scope: Scope, { names }: Statement): Set<string> => {
  const definitions = [...scope.shared, ...scope.local]
  const reached = reachedFrom(
    definitions,
    names,
    definitions.length,
    ({ query, value }) => `${query ?? ""} ${value ?? ""}`,
  )
  return new Set([...reached].flatMap(({ query }) => query ?? []))
}

/**
 * The names of the shared variables that a notebook with the statement cannot do
 * without: the statement reads them, or a definition of the notebook does, also
 * for a choice that is not picked.
 */
export const sharedNamesRead = (
  { shared, local }: Scope,
  { names }: Statement,
): string[] => {
  const definitions = [...shared, ...local]
  const textOf = ({ query, value, variable }: Definition) =>
    variable.kind === "list" && variable.source.type === "custom"
      ? `${variable.source.entries} ${value ?? ""}`
      : `${query ?? ""} ${value ?? ""}`
  const reached = new Set([
    ...reachedFrom(definitions, names, definitions.length, textOf),
    ...local.flatMap((definition, index) => [
      ...reachedFrom(
        definitions,
        namesIn(textOf(definition)),
        shared.length + index,
        textOf,
      ),
    ]),
  ])
  return shared
    .filter((definition) => reached.has(definition))
    .map(({ variable }) => variable.name)
}

export type Declared = { values: Map<string, string>; error?: string }

/**
 * Reads the parameter as QuestDB does (SqlParser.parseDeclare): in order, each
 * value with the ones before it filled in. A name that nothing before declares
 * fails the whole statement, a second value of a name replaces the first for
 * what follows, and a value cannot read its own name.
 */
export const declaredBy = (parameter: string | undefined): Declared => {
  const values = new Map<string, string>()
  if (!parameter) return { values }
  for (const assignment of parameter.split(/\s*, (?=@\w+ := )|,\n {2}(?=@)/)) {
    const [, name, text] = /^\s*@(\w+) := ([\s\S]*)$/.exec(assignment)!
    if (/[-+]\s*$/.test(text))
      return { values, error: `too few arguments (in variable @${name})` }
    // A sub-query is compiled even when nothing uses the value.
    if (/FROM missing\b/.test(text))
      return { values, error: `table does not exist (in variable @${name})` }
    const unknown = namesIn(text).find(
      (input) => input !== key(name) && !values.has(input),
    )
    if (unknown)
      return {
        values,
        error: `tried to use undeclared variable \`@${unknown}\` (in variable @${name})`,
      }
    values.set(
      key(name),
      text.replace(/@(\w+)/g, (reference, input: string) =>
        key(input) === key(name) ? reference : values.get(key(input))!,
      ),
    )
  }
  return { values }
}

/** The answer to a statement: an error, or the rows of a list's query. */
export const createServer = () => {
  const lists = new Map<string, string[] | Error>()
  let isOffline = false
  const failure = (sql: string, variables: string | undefined) => {
    const declare = /^DECLARE\s([\s\S]*?)\n(?=SELECT)/.exec(sql)
    const own = declare ? declaredBy(declare[1].trim()) : declaredBy(undefined)
    const sent = declaredBy(variables)
    if (sent.error) return { error: sent.error, errorSource: "variables" }
    if (own.error) return { error: own.error }
    const known = new Map([...sent.values, ...own.values])
    const unknown = namesIn(sql).find((name) => !known.has(name))
    if (unknown)
      return { error: `tried to use undeclared variable \`@${unknown}\`` }
    const refused = [...known.values()].find((value) => value.includes("nope("))
    // Any other value is only compiled where the statement uses it.
    if (
      refused &&
      namesIn(sql.slice(declare?.[0].length ?? 0)).some((name) =>
        known.get(name)?.includes("nope("),
      )
    )
      return { error: "unknown function name: nope()" }
    const rows = lists.get(sql)
    if (rows && isOffline) return { error: "offline" }
    return rows instanceof Error ? { error: rows.message } : undefined
  }
  return {
    add: (scope: Scope) => {
      for (const { query, rows } of [...scope.shared, ...scope.local])
        if (query && rows) lists.set(query, rows)
    },
    // No list can be read.
    setOffline: (offline: boolean) => {
      isOffline = offline
    },
    failure,
    rowsOf: (sql: string): string[] => {
      const rows = lists.get(sql)
      return rows === undefined || rows instanceof Error ? ["1"] : rows
    },
  }
}

// The same numbers for the same seed (mulberry32).
const numbers = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** A scope of definitions in any order and with shared names. */
export const randomScope = (seed: number): Scope => {
  const next = numbers(seed)
  const one = <T>(items: readonly T[]): T =>
    items[Math.floor(next() * items.length)]
  const input = () =>
    one(["a", "b", "c", "d", "A", "a", "b", "timeFilter", "timeFrom"])
  const define = (name: string, where: string): Definition => {
    // No value reads its own name: see "both, local reads the shared one".
    const read = () => {
      const found = input()
      return key(found) === key(name) ? "timeTo" : found
    }
    switch (Math.floor(next() * 9)) {
      case 0:
        return fixed(name, `'${where}'`)
      case 1:
      case 2:
        return fixed(name, `f(@${read()})`)
      case 3:
        return fixed(name, `g(@${read()}, @${read()})`)
      case 4:
        return textbox(name, one(["", `'${where}'`, `t(@${read()})`]))
      case 5:
        return typed(name, ["1", `@${read()}`], one([undefined, [], ["1"]]))
      case 6:
        return queried(name, { where: `'${where}' = @${read()}` })
      case 7:
        return queried(name, {
          where: `'${where}' = '${name}'`,
          rows: one([["x"], [], new Error("table missing")]),
        })
      default:
        return queried(name, {
          where: `'${where}' = @${read()}`,
          picked: one([[], [`'${where}'`], [`@${read()}`]]),
        })
    }
  }
  const names = (count: number) => {
    const pool = ["a", "b", "c", "d"]
    return Array.from({ length: count }, () => {
      const [name] = pool.splice(Math.floor(next() * pool.length), 1)
      return next() < 0.3 ? name.toUpperCase() : name
    })
  }
  return {
    shared: names(Math.floor(next() * 4)).map((name) => define(name, "s")),
    local: names(Math.floor(next() * 4) + 1).map((name) => define(name, "l")),
  }
}
