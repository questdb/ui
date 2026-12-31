import { describe, expect, it } from "vitest"
import type {
  DeclareEntry,
  ListVariable,
  NotebookVariable,
  TimeRange,
} from "../../../../store/notebook"
import { expressions } from "../../../../test/variables"
import type { FetchedVariableOptions } from "./options/fetchVariableOptions"
import {
  isReplacedByRange,
  nothingAbove,
  resolveVariable,
  withVariable,
  type VariableRead,
  type VariableState,
} from "./resolveVariables"
import { createListVariable } from "./variableDrafts"

const HOUR = { from: "now-1h", to: "now" }
// What is left of an emoji that was cut in two.
const HALF = "'\ud83d'"
const CANNOT_BE_SENT =
  "The value has half of a character in it, as of a cut emoji, and cannot be sent."
const fixed = (name: string, value: string) => expressions({ [name]: value })[0]
const text = (name: string, value: string): NotebookVariable => ({
  name,
  kind: "text",
  value,
})
const options = (values: string[]) =>
  values.map((value) => ({ value, label: value }))
// On All, unless values are picked.
const query = (name: string, sql: string, picked?: string[]): ListVariable => ({
  ...createListVariable(name),
  source: { type: "query", query: sql },
  selected: picked ? options(picked) : "all",
})
const typed = (name: string, entries: string, picked?: string[]) => ({
  ...query(name, "", picked),
  source: { type: "custom" as const, entries },
})
const values = (list: string[], context?: string): FetchedVariableOptions => ({
  options: options(list),
  columns: ["v"],
  truncated: false,
  warnings: [],
  fetchedAt: 1,
  context,
})

// Without its request, an answer holds for the current one.
const VALID: VariableRead = { check: { problem: null } }
const REFUSED: VariableRead = {
  check: { problem: { message: "refused", waits: false }, isRefused: true },
}
const FAILED: VariableRead = { failure: { error: "offline" } }

type Scope = {
  variables: NotebookVariable[]
  reads?: Record<string, VariableRead>
  above?: DeclareEntry[]
  timeRange?: TimeRange
  isRefreshed?: boolean
  isForStatement?: boolean
}
// Resolves the variables in order, as each place that uses them does.
const resolve = ({
  variables,
  reads = {},
  above: entries = [],
  timeRange,
  ...options
}: Scope) => {
  const hasTimeRange = timeRange !== undefined
  const names = variables.map(({ name }) => name)
  const states = new Map<string, VariableState>()
  let above = nothingAbove({ timeRange })
  above = { ...above, entries: [...above.entries, ...entries] }
  for (const variable of variables) {
    const read = reads[variable.name] ?? {}
    const state = resolveVariable(variable, above, read, {
      hasTimeRange,
      ...options,
    })
    states.set(variable.name, state)
    if (!isReplacedByRange(variable, hasTimeRange))
      above = withVariable(above, variable, state, names)
  }
  return { states, above }
}

type Row = Scope & {
  is: string
  state: Partial<Omit<VariableState, "requests" | "problem" | "fetched">>
  message?: string
  // The kinds of the requests it needs, and the values to pick from.
  asks?: string[]
  shows?: string[]
}

describe("resolveVariable", () => {
  const SQL = "SELECT v FROM t"
  const loading = { status: "loading", sentTo: "none" } as const
  const undecided = { ...loading, isUndecided: true }
  const waits = { status: "waits", sentTo: "none" } as const
  const named = { status: "failed", sentTo: "named" } as const

  // Each row is about the last variable.
  it.each<Row>([
    // What an answer is still missing for
    {
      is: "a value that nobody has checked",
      variables: [fixed("a", "1")],
      state: undecided,
      asks: ["check"],
    },
    {
      is: "a value that the server takes",
      variables: [fixed("a", "1")],
      reads: { a: VALID },
      state: { status: "ready", sentTo: "all" },
    },
    {
      is: "a value that was checked with another text",
      variables: [fixed("a", "1")],
      reads: { a: { check: { sql: "DECLARE @a := 2", problem: null } } },
      state: undecided,
      asks: ["check"],
    },
    {
      is: "a list that was never read",
      variables: [query("a", SQL)],
      state: { ...undecided, isUnread: true },
      asks: ["fetch"],
    },
    {
      is: "a list that was read",
      variables: [query("a", SQL)],
      reads: { a: { fetched: values(["1", "2"]) } },
      state: { status: "ready", sentTo: "all" },
      shows: ["1", "2"],
    },
    {
      is: "a list with values for another query",
      variables: [query("a", SQL)],
      reads: { a: { fetched: values(["1"], "of another query") } },
      state: { ...undecided, isUnread: true },
      asks: ["fetch"],
      shows: ["1"],
    },
    {
      is: "a list that is read again, on its last values",
      variables: [query("a", SQL)],
      reads: { a: { fetched: values(["1"]) } },
      isRefreshed: true,
      state: { status: "loading", sentTo: "all", isUndecided: true },
      asks: ["fetch"],
      shows: ["1"],
    },
    {
      is: "a picked value, which the query cannot change",
      variables: [query("a", SQL, ["1"])],
      reads: { a: VALID },
      state: { status: "loading", sentTo: "all" },
      asks: ["fetch"],
    },
    {
      is: "a list with nothing picked, which gets no value from its query",
      variables: [query("a", SQL, [])],
      state: { status: "loading", sentTo: "all" },
      asks: ["fetch"],
    },
    {
      is: "a picked value that lacks an input, while its query waits",
      variables: [
        text("t", ""),
        query("a", SQL),
        query("b", "SELECT v FROM t WHERE a = @a", ["@t"]),
      ],
      state: loading,
    },
    {
      is: "a variable that reads one still loading",
      variables: [query("a", SQL), fixed("b", "f(@a)")],
      state: undecided,
    },

    // What has no value
    {
      is: "a blank Textbox",
      variables: [text("a", " ")],
      state: { status: "ready", sentTo: "all" },
    },
    {
      is: "a variable that reads a blank Textbox",
      variables: [text("a", ""), fixed("b", "f(@a)")],
      state: waits,
      message: "@a has no value yet. Give it a value first.",
    },
    {
      is: "a list with nothing picked, which keeps its values to pick from",
      variables: [query("a", SQL, [])],
      reads: { a: { fetched: values(["1"]) } },
      state: waits,
      message: "Select at least one value.",
      shows: ["1"],
    },
    {
      is: "a variable that reads a list with nothing picked",
      variables: [typed("a", "1, 2", []), fixed("b", "f(@a)")],
      state: waits,
      message: "Cannot validate because @a failed.",
    },
    {
      is: "a list whose query returns nothing",
      variables: [query("a", SQL)],
      reads: { a: { fetched: values([]) } },
      state: waits,
      message:
        "The query returned no values. Cells that use @a fail until it has values.",
      shows: [],
    },
    {
      is: "a list whose query reads the time range",
      variables: [query("a", "SELECT v FROM t WHERE @timeFilter", ["1"])],
      state: waits,
      message: "Set a time range first.",
    },
    {
      is: "a variable that reads a name nothing defines",
      variables: [fixed("a", "@b")],
      state: { status: "failed", sentTo: "none" },
      message:
        "@b is not declared above this variable. Define it first, or move it up.",
    },
    {
      is: "a blank Fixed variable",
      variables: [fixed("a", "")],
      state: { status: "failed", sentTo: "none" },
      message: "Give the variable a value.",
    },
    {
      is: "all values, when they are too many to send",
      variables: [query("a", SQL)],
      reads: {
        a: {
          fetched: values(["1"]),
          check: { problem: { message: "too many", waits: true } },
        },
      },
      state: waits,
      message: "too many",
      shows: ["1"],
    },

    // What no request can carry
    {
      is: "a value with half of a character",
      variables: [fixed("a", HALF)],
      state: { status: "failed", sentTo: "none" },
      message: CANNOT_BE_SENT,
    },
    {
      is: "a picked value with half of a character, with others still to read",
      variables: [query("a", SQL, [HALF])],
      state: waits,
      message: CANNOT_BE_SENT,
      asks: ["fetch"],
    },
    {
      is: "a list whose values have half of a character",
      variables: [query("a", SQL)],
      reads: { a: { fetched: values(["'x'", HALF]) } },
      state: waits,
      message: CANNOT_BE_SENT,
      shows: ["'x'", HALF],
    },
    {
      is: "a variable that reads a value with half of a character",
      variables: [typed("a", `1, ${HALF}`), fixed("b", "f(@a)")],
      state: waits,
      message: "Cannot validate because @a failed.",
    },

    // A read that failed
    {
      is: "a list that could not be read",
      variables: [query("a", SQL)],
      reads: { a: FAILED },
      state: { status: "failed", sentTo: "none" },
      message: "offline",
    },
    {
      is: "a list that could not be read again",
      variables: [query("a", SQL)],
      reads: { a: { ...FAILED, fetched: values(["1"]) } },
      state: { status: "failed", sentTo: "all" },
      message: "offline",
      shows: ["1"],
    },
    {
      is: "a picked value of a list that could not be read",
      variables: [query("a", SQL, ["1"])],
      reads: { a: FAILED },
      state: { status: "failed", sentTo: "all" },
      message: "offline",
    },

    // Only the picked choice counts
    {
      is: "a pick next to a choice that lacks an input",
      variables: [text("t", ""), typed("a", "@t, 4", ["4"])],
      reads: { a: VALID },
      state: { status: "ready", sentTo: "all" },
      message: "@t has no value yet. Give it a value first.",
    },
    {
      is: "the same pick, for one statement",
      variables: [text("t", ""), typed("a", "@t, 4", ["4"])],
      reads: { a: VALID },
      isForStatement: true,
      state: { status: "ready", sentTo: "all" },
    },
    {
      is: "a variable that reads such a list",
      variables: [
        text("t", ""),
        typed("a", "@t, 4", ["4"]),
        fixed("b", "f(@a)"),
      ],
      reads: { a: VALID, b: VALID },
      state: { status: "ready", sentTo: "all" },
    },

    // What the server refuses goes only with a statement that names it
    {
      is: "a value that the server refuses",
      variables: [fixed("a", "nope(1)")],
      reads: { a: REFUSED },
      state: named,
      message: "refused",
    },
    {
      is: "a value whose check got no answer",
      variables: [fixed("a", "1")],
      reads: {
        a: {
          check: {
            problem: { message: "offline", waits: false },
            unansweredAt: 1,
          },
        },
      },
      state: named,
      message: "offline",
    },
    {
      is: "a picked value that the server refuses, with others still to read",
      variables: [query("a", SQL, ["nope(1)"])],
      reads: { a: REFUSED },
      state: named,
      message: "refused",
      asks: ["fetch"],
    },
    {
      is: "a value that is no single expression",
      variables: [fixed("a", "1, 2")],
      state: named,
      message:
        "Value must be a single expression: put text in quotes, like 'New York', or wrap it in parentheses if it needs commas.",
    },
    {
      is: "a variable that reads a refused one",
      variables: [fixed("a", "1, 2"), fixed("b", "f(@a)")],
      state: named,
      message: "Cannot validate because @a failed.",
    },
    {
      is: "one that also reads a variable without a value",
      variables: [text("t", ""), fixed("a", "1, 2"), fixed("b", "f(@a, @t)")],
      state: { status: "failed", sentTo: "none" },
      message: "Cannot validate because @a failed.",
    },

    // Names that a saved notebook can have
    {
      is: "a name from before the time range took it",
      variables: [fixed("timeFrom", "'2020'"), fixed("a", "@timeFrom")],
      reads: { timeFrom: VALID, a: VALID },
      state: { status: "ready", sentTo: "all" },
    },
    {
      is: "a name that the time range declares now",
      variables: [fixed("timeFrom", "'2020'")],
      timeRange: HOUR,
      state: { status: "failed", sentTo: "none" },
      message: "The time range uses this name. Rename the variable.",
    },
    {
      is: "what reads a name that the time range declares now",
      variables: [fixed("timeFrom", "1, 2"), fixed("a", "@timeFrom")],
      reads: { a: VALID },
      timeRange: HOUR,
      state: { status: "ready", sentTo: "all" },
    },
  ])("decides about $is", (row) => {
    // When
    const { states } = resolve(row)

    // Then
    const { requests, problem, fetched, ...state } = states.get(
      row.variables.at(-1)!.name,
    )!
    expect(state).toEqual({ isUndecided: false, isUnread: false, ...row.state })
    expect(problem?.message).toBe(row.message)
    expect(requests.map(({ kind }) => kind)).toEqual(row.asks ?? [])
    expect(fetched?.options.map(({ value }) => value)).toEqual(row.shows)
  })

  it("asks for a value as a statement gets it, also when it reads the one it hides", () => {
    // Given a variable of the notebook that refines the shared one of its name
    const scope: Scope = {
      above: [
        { name: "base", value: "1" },
        { name: "a", value: "f(@base)" },
        { name: "other", value: "2" },
      ],
      variables: [fixed("a", "g(@a)")],
    }

    // When
    const [request] = resolve(scope).states.get("a")!.requests
    const { entries } = resolve({ ...scope, reads: { a: VALID } }).above

    // Then the server can read both, and the check carries nothing else
    const both = "@__global_a := f(@base),\n  @a := g(@__global_a)"
    expect(request).toMatchObject({
      sql: `DECLARE\n  @base := 1,\n  ${both}\nSELECT 1`,
    })
    expect(entries.map(({ name, value }) => [name, value])).toEqual([
      ["base", "1"],
      ["__global_a", "f(@base)"],
      ["other", "2"],
      ["a", "g(@__global_a)"],
    ])
  })

  it.each([
    ["waits for a list above without a value", query("a", SQL), {}, []],
    [
      "goes when the one above has a value, although it is read again",
      query("a", SQL),
      { a: { fetched: values(["1"]) } },
      ["fetch"],
    ],
    [
      "goes when nothing is picked in the one above",
      query("a", SQL, []),
      {},
      ["fetch"],
    ],
    [
      "goes when the one above failed",
      query("a", SQL),
      { a: FAILED },
      ["fetch"],
    ],
  ])("the query of a list %s", (_, above, reads, asks) => {
    // Given a list whose query does not name the one above it: a view can read it
    const variables = [above, query("b", "SELECT v FROM a_view")]

    // When
    const { states } = resolve({ variables, reads })

    // Then
    const { requests, status } = states.get("b")!
    expect(status).toBe("loading")
    expect(requests.map(({ kind }) => kind)).toEqual(asks)
  })

  it("marks check requests isLong from the full validation query including upstream declarations", () => {
    // Given two ~10KB upstream variables whose individual values exceed SAFE_URL_LENGTH
    const big = `'${"x".repeat(10_000)}'`
    const above = [
      { name: "a", value: big },
      { name: "b", value: big },
    ]
    const downstreamExpr = fixed("c", "concat(@a, @b)")
    const downstreamSubset = typed("d", "@a, @b, 'short'", ["@a", "@b"])
    const chunkedShortLiterals = typed(
      "e",
      Array.from({ length: 400 }, (_, i) => `'sym_${i}'`).join(", "),
      ["'sym_0'"],
    )

    // When resolving each downstream variable
    const exprRequest = resolve({
      above,
      variables: [downstreamExpr],
    }).states.get("c")!.requests[0]
    const subsetRequest = resolve({
      above,
      variables: [downstreamSubset],
    }).states.get("d")!.requests[0]
    const literalRequest = resolve({
      variables: [chunkedShortLiterals],
    }).states.get("e")!.requests[0]

    // Then full-query URL size drives isLong on single and split checks without flagging short chunks
    expect(exprRequest).toMatchObject({ kind: "check", isLong: true })
    expect(subsetRequest).toMatchObject({
      kind: "check",
      isLong: true,
      checks: [
        expect.objectContaining({ isLong: true }),
        expect.objectContaining({ isLong: false, isExtra: true }),
      ],
    })
    expect(literalRequest).toMatchObject({ kind: "check", isLong: false })
  })
})

describe("the lists that are read after a change", () => {
  // Reads what is missing until nothing is, and tells which lists that were.
  // A list whose query contains `fixed` always returns the same.
  const readAll = (
    variables: NotebookVariable[],
    reads: Record<string, VariableRead>,
    timeRange?: TimeRange,
  ) => {
    const read: string[] = []
    for (;;) {
      const { states } = resolve({ variables, reads, timeRange })
      const request = [...states.values()].flatMap((s) => s.requests)[0]
      if (!request) return read
      const { name } = request.variable
      if (request.kind === "check") {
        reads[name] = { ...reads[name], check: { problem: null } }
        continue
      }
      read.push(name)
      const isFixed = request.variable.source.query.includes("fixed")
      const value = isFixed ? "'same'" : `'${name} for ${request.context}'`
      reads[name] = { fetched: values([value], request.context) }
    }
  }
  const region = text("region", "'EU'")
  const venue = query("venue", "SELECT v FROM t WHERE region = @region")
  const pair = query("pair", "SELECT v FROM t WHERE venue = @Venue")
  const side = query("side", "SELECT v FROM t WHERE pair = @pair")
  const size = query("size", "SELECT v FROM t")

  it.each<[string, NotebookVariable[], NotebookVariable[], string[]]>([
    [
      "that name it, and one with another query",
      [region, venue, pair, size],
      [text("region", "'US'"), venue, pair, query("size", "SELECT 2")],
      ["venue", "pair", "size"],
    ],
    [
      "that read it through a picked value, without the list picked from",
      [
        text("rate", "1"),
        query("choice", "SELECT 4", ["@rate"]),
        query("prices", "SELECT @choice"),
      ],
      [
        text("rate", "2"),
        query("choice", "SELECT 4", ["@rate"]),
        query("prices", "SELECT @choice"),
      ],
      ["prices"],
    ],
    [
      "but none that reads it only through a choice that is not picked",
      [
        text("rate", "1"),
        typed("choice", "@rate, 4", ["4"]),
        query("prices", "SELECT @choice"),
      ],
      [
        text("rate", "2"),
        typed("choice", "@rate, 4", ["4"]),
        query("prices", "SELECT @choice"),
      ],
      [],
    ],
    [
      "that read it through a Fixed variable",
      [region, fixed("venue", "f(@region)"), pair, size],
      [text("region", "'US'"), fixed("venue", "f(@region)"), pair, size],
      ["pair"],
    ],
    [
      "that read it through other lists, in order",
      [region, venue, pair, side, size],
      [text("region", "'US'"), venue, pair, side, size],
      ["venue", "pair", "side"],
    ],
    [
      "but not what reads a list that returns the same again",
      [region, query("venue", "SELECT v FROM fixed WHERE r = @region"), pair],
      [
        text("region", "'US'"),
        query("venue", "SELECT v FROM fixed WHERE r = @region"),
        pair,
      ],
      ["venue"],
    ],
    [
      "but none when a variable that they do not name is added above them",
      [region, venue, pair],
      [fixed("limit", "10"), region, venue, pair],
      [],
    ],
  ])("are those %s", (_, before, after, expected) => {
    // Given
    const reads = {}
    readAll(before, reads)

    // When
    const read = readAll(after, reads)

    // Then
    expect(read).toEqual(expected)
  })

  it("are, after a new time range, those that read it, also through another list", () => {
    // Given
    const variables = [
      query("venue", "SELECT v FROM t WHERE ts < @timeTo"),
      pair,
      query("late", "SELECT v FROM t WHERE @timeFilter"),
      size,
    ]
    const reads = {}
    readAll(variables, reads, HOUR)

    // When
    const read = readAll(variables, reads, { from: "now-2h", to: "now-1h" })

    // Then
    expect(read).toEqual(["venue", "pair", "late"])
  })
})
