import { describe, expect, it, vi } from "vitest"
import {
  affectedVariables,
  bindingKey,
  createBindingKeys,
  createValidateWithGlobals,
  effectiveQueryOf,
  explainError,
  isValidVariableName,
  mapVariablesError,
  parseDeclareBlock,
  renderDeclareBlock,
  renderVariablesParameter,
  stripLeadingAt,
  usesVariables,
  validateVariableShape,
  variablesParameterFor,
} from "./declareUtils"
import type { ListVariable, NotebookVariable } from "../../../store/notebook"
import { findVariableReferences } from "./declareClause"

const vars = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({ name, value }))

describe("affectedVariables", () => {
  it("follows chains and cycles without treating quoted references as edges", () => {
    const affected = affectedVariables(
      ["BASE"],
      [
        { name: "base", kind: "expression", value: "@third" },
        { name: "second", kind: "expression", value: "@BASE * 2" },
        { name: "third", kind: "expression", value: "@second + 1" },
        { name: "quoted", kind: "expression", value: "'@second'" },
      ],
    )
    expect(affected).toEqual(new Set(["base", "second", "third"]))
  })
})

it("recognizes stale snapshots for derived variables but not unrelated changes", () => {
  const old = vars({ current: "'east'", selected: "@current", unrelated: "1" })
  const sql = "select @selected"
  const previous = bindingKey(
    sql,
    effectiveQueryOf(sql, renderVariablesParameter(old)),
  )
  const now = (values: Record<string, string>) =>
    createBindingKeys().current(sql, vars(values))
  expect(
    now({ current: "'west'", selected: "@current", unrelated: "1" }),
  ).not.toBe(previous)
  expect(now({ current: "'east'", selected: "@current", unrelated: "2" })).toBe(
    previous,
  )
})

describe("saved statement bindings", () => {
  const keys = createBindingKeys()
  const savedKey = (sql: string, values: Record<string, string>) =>
    keys.of(sql, effectiveQueryOf(sql, renderVariablesParameter(vars(values))))

  it("resolves a global's dependencies before the statement shadows them", () => {
    const sql = "DECLARE @a := 5 SELECT @a, @b"
    const old = { a: "1", b: "@a + 1" }
    expect(savedKey(sql, old)).toBe(keys.current(sql, vars(old)))
    expect(savedKey(sql, old)).not.toBe(
      keys.current(sql, vars({ ...old, a: "2" })),
    )
    for (const prefix of ["", "EXPLAIN ", "EXPLAIN (FORMAT JSON) "]) {
      const localOnly = prefix + "DECLARE @A := 5 SELECT @a"
      expect(savedKey(localOnly, old)).toBe(
        keys.current(localOnly, vars({ ...old, a: "2" })),
      )
    }
  })

  it("retains global reads in an earlier local assignment", () => {
    const sql = "DECLARE @earlier := @name, @name := 5 SELECT @earlier"
    expect(savedKey(sql, { name: "1" })).not.toBe(savedKey(sql, { name: "2" }))
  })

  it("restores the old merged DECLARE and the new separate parameter to the same key", () => {
    const sql = "DECLARE @local := @global + 1 SELECT @local"
    const oldMergedSql =
      "DECLARE\n  @global := 10,\n  @local := @global + 1 SELECT @local"
    expect(keys.of(sql, oldMergedSql)).toBe(
      savedKey(sql, { global: "10", local: "40" }),
    )
    expect(keys.of(sql, oldMergedSql)).not.toBe(
      savedKey(sql, { global: "20", local: "40" }),
    )
  })

  it("recovers complete parameter values independently of the editor's SQL grammar", () => {
    const sql = "select @b, ??? from t"
    const a = "(select 'quoted\n, @not_a_variable := 1' from t) -- @not_read"
    const values = { a, b: "@a + ???suffix", c: "1" }
    expect(savedKey(sql, values)).toBe(keys.current(sql, vars(values)))
    expect(savedKey(sql, values)).not.toBe(
      keys.current(sql, vars({ ...values, b: "@a + ???other" })),
    )
    expect(savedKey(sql, values)).toBe(
      keys.current(sql, vars({ ...values, c: "2" })),
    )
  })
})

describe("usesVariables", () => {
  const changed = new Set(["σx", "desk"])

  it("recognizes complete variable names regardless of case or script", () => {
    expect(usesVariables("select @Σx", changed)).toBe(true)
    expect(usesVariables("select @DESK", changed)).toBe(true)
    expect(usesVariables("select @desk2, @deské", changed)).toBe(false)
  })

  it("ignores quoted text and comments containing variable names", () => {
    expect(
      usesVariables(`select '@desk', "@Σx" -- @desk\n/* @Σx */`, changed),
    ).toBe(false)
  })

  it("parses a statement with its own DECLARE once", () => {
    const sql = "DECLARE @desk := @city SELECT @desk, @venue"
    const names = findVariableReferences(sql)
    expect([...names]).toEqual(["city", "venue"])
    expect(findVariableReferences(sql)).toBe(names)
  })

  it.each([
    {
      case: "value-list RHS reading the outer variable of the same name",
      sql: "DECLARE @x := (@x, 'ETH') SELECT sym FROM trades WHERE sym IN @x",
      expected: ["x"],
    },
    {
      case: "subquery RHS reading the outer variable of the same name",
      sql: "DECLARE @x := (SELECT max(v) FROM t WHERE k = @x) SELECT * FROM @x",
      expected: ["x"],
    },
    {
      case: "subquery RHS reading outer @timeFrom",
      sql: "DECLARE @timeFrom := (SELECT dateadd('h', -1, @timeFrom)) SELECT * FROM t WHERE ts >= @timeFrom",
      expected: ["timefrom"],
    },
    {
      case: "later assignment and query body shadowed by an earlier local DECLARE",
      sql: "DECLARE @x := 1, @y := @x SELECT @x, @y",
      expected: [],
    },
    {
      case: "later self-shadowing assignment shadowed by an earlier local DECLARE",
      sql: "DECLARE @x := 1, @x := (@x, 2) SELECT @x",
      expected: [],
    },
    {
      case: "nested DECLARE inside an RHS still shadows its inner query",
      sql: "DECLARE @x := (DECLARE @x := 1 SELECT @x) SELECT @x",
      expected: [],
    },
  ])("scopes local DECLARE after its RHS: $case", ({ sql, expected }) => {
    // Given a statement with local DECLARE assignments
    // When finding outer variable references
    const names = findVariableReferences(sql)

    // Then RHS outer references are reported while LHS and shadowed reads are not
    expect([...names]).toEqual(expected)
  })
})

describe("isValidVariableName", () => {
  it.each(["x", "X", "_x", "symbol", "from_time", "v1", "_"])(
    "accepts %s",
    (n) => {
      expect(isValidVariableName(n)).toBe(true)
    },
  )
  it.each([
    "café",
    "日本語",
    "Σx",
    "naïve",
    "한국",
    "Москва",
    "ø",
    "θ_x",
    "x_中文",
  ])(
    "accepts Unicode identifier %s (BMP above 0x80, like QuestDB lexer)",
    (n) => {
      expect(isValidVariableName(n)).toBe(true)
    },
  )
  it.each([
    "",
    "1x", // leading digit
    "-x", // leading hyphen (would be UnaryMinus)
    "+x", // leading plus
    ".x", // leading dot
    "@x", // leading @
    " x", // leading space
    "x-y", // QuestDB Minus operator
    "x+y", // QuestDB Plus operator
    "x.y", // QuestDB Dot operator
    "x:y", // QuestDB Colon / :=
    "x y", // whitespace
    "x'y", // single-quote starts string
    'x"y', // double-quote starts identifier
    "x`y", // backtick starts identifier
    "x@y", // our reference-start marker
    "x\\y", // escape safety
  ])("rejects %s", (n) => {
    expect(isValidVariableName(n)).toBe(false)
  })
})

describe("stripLeadingAt", () => {
  it("strips a leading @", () => {
    expect(stripLeadingAt("@symbol")).toBe("symbol")
  })
  it("leaves names without @ untouched", () => {
    expect(stripLeadingAt("symbol")).toBe("symbol")
  })
})

describe("parseDeclareBlock", () => {
  it("returns {} when no DECLARE is present", () => {
    expect(parseDeclareBlock("SELECT 1 FROM t")).toEqual([])
  })

  it("returns {} for empty / whitespace input", () => {
    expect(parseDeclareBlock("")).toEqual([])
    expect(parseDeclareBlock("   \n  ")).toEqual([])
  })

  it("parses a single assignment", () => {
    expect(parseDeclareBlock("DECLARE @x := 10")).toEqual(vars({ x: "10" }))
  })

  it("parses multiple assignments", () => {
    expect(parseDeclareBlock("DECLARE @x := 10, @y := 'BTC'")).toEqual(
      vars({ x: "10", y: "'BTC'" }),
    )
  })

  it("preserves nested function values", () => {
    expect(
      parseDeclareBlock(
        "DECLARE @from := dateadd('d', -7, now()), @to := now()",
      ),
    ).toEqual(vars({ from: "dateadd('d', -7, now())", to: "now()" }))
  })

  it("ignores trailing SELECT", () => {
    expect(
      parseDeclareBlock("DECLARE @x := 10, @y := 5 SELECT @x + @y FROM t"),
    ).toEqual(vars({ x: "10", y: "5" }))
  })

  it("ignores trailing WITH", () => {
    expect(
      parseDeclareBlock("DECLARE @x := 10 WITH cte AS (SELECT 1) SELECT @x"),
    ).toEqual(vars({ x: "10" }))
  })

  it("ignores trailing semicolon", () => {
    expect(parseDeclareBlock("DECLARE @x := 10 ;")).toEqual(vars({ x: "10" }))
  })

  it("strips OVERRIDABLE modifier", () => {
    expect(
      parseDeclareBlock("DECLARE OVERRIDABLE @x := 1, OVERRIDABLE @y := 2"),
    ).toEqual(vars({ x: "1", y: "2" }))
  })

  it("rejects assignments using `=` (server requires `:=`)", () => {
    // QuestDB's parser refuses `DECLARE @x = …` with
    //   `expected variable assignment operator ':='`.
    // We mirror that: `=` assignments are dropped from the parsed map.
    expect(parseDeclareBlock("DECLARE @x = 1, @y := 2")).toEqual(
      vars({ y: "2" }),
    )
    expect(parseDeclareBlock("DECLARE @x = 1")).toEqual([])
  })

  it("handles multi-line input", () => {
    const text = `
DECLARE
  @from := dateadd('d', -7, now()),
  @to := now(),
  @symbol := 'BTCUSD'
SELECT * FROM trades`
    expect(parseDeclareBlock(text)).toEqual(
      vars({
        from: "dateadd('d', -7, now())",
        to: "now()",
        symbol: "'BTCUSD'",
      }),
    )
  })

  it("ignores text before DECLARE", () => {
    // (Pragmatic: clipboard might have whitespace or stray content.)
    expect(parseDeclareBlock("   DECLARE @x := 1")).toEqual(vars({ x: "1" }))
  })

  it("preserves commas inside bracket subscripts (array indexing)", () => {
    // QuestDB's array-indexing syntax `bids[1,1]` has a comma at paren
    // depth 0 but bracket depth 1 — must NOT split the assignment.
    expect(parseDeclareBlock("DECLARE @best_bid := bids[1,1]")).toEqual(
      vars({ best_bid: "bids[1,1]" }),
    )
  })

  it("handles multiple bracket-indexed values from QuestDB docs", () => {
    expect(
      parseDeclareBlock(
        "DECLARE @best_bid := bids[1,1], @volume_l1 := bids[2,1]",
      ),
    ).toEqual(vars({ best_bid: "bids[1,1]", volume_l1: "bids[2,1]" }))
  })

  it("handles array slice syntax with colon", () => {
    expect(parseDeclareBlock("DECLARE @first_four := bids[1:4]")).toEqual(
      vars({ first_four: "bids[1:4]" }),
    )
  })

  it("captures a subquery value without truncating it", () => {
    expect(parseDeclareBlock("DECLARE @c := (SELECT count(*) FROM t)")).toEqual(
      vars({ c: "(SELECT count(*) FROM t)" }),
    )
  })

  it("does not swallow the next assignment when a comma is missing", () => {
    // `DECLARE @x := 5 @y := 10` is malformed — the server would reject it.
    // We should at minimum NOT capture `@y` into `@x`'s value. Whichever
    // assignment we extract should hold its own value.
    const out = parseDeclareBlock("DECLARE @x := 5 @y := 10")
    expect(out.find((v) => v.name === "x")?.value).not.toBe("5 @y := 10")
  })

  it("rejects `@x = …` for both assignments (the server only accepts `:=`)", () => {
    expect(parseDeclareBlock("DECLARE @x = 1, @y = 2")).toEqual([])
  })
})

describe("renderDeclareBlock", () => {
  it("returns empty string for empty input", () => {
    expect(renderDeclareBlock([])).toBe("")
  })
  it("emits a multi-line DECLARE statement", () => {
    expect(renderDeclareBlock(vars({ x: "10", y: "'BTC'" }))).toBe(
      "DECLARE\n  @x := 10,\n  @y := 'BTC'",
    )
  })
  it("indents a single assignment on its own line", () => {
    expect(renderDeclareBlock(vars({ x: "10" }))).toBe("DECLARE\n  @x := 10")
  })
  it("drops invalid identifier names silently", () => {
    expect(renderDeclareBlock(vars({ "bad-name": "1", good: "2" }))).toBe(
      "DECLARE\n  @good := 2",
    )
  })
  it("round-trips through parseDeclareBlock", () => {
    const input = {
      from: "dateadd('d', -7, now())",
      to: "now()",
      symbol: "'BTCUSD'",
    }
    expect(parseDeclareBlock(renderDeclareBlock(vars(input)))).toEqual(
      vars(input),
    )
  })
})

describe("validateVariableShape", () => {
  it("accepts a plain integer literal", () => {
    expect(validateVariableShape({ name: "x", value: "1" })).toBeNull()
  })

  it("accepts a function call value", () => {
    expect(validateVariableShape({ name: "from", value: "now()" })).toBeNull()
  })

  it("accepts a string literal value", () => {
    expect(validateVariableShape({ name: "symbol", value: "'BTC'" })).toBeNull()
  })

  it("accepts a value referencing another @variable", () => {
    expect(
      validateVariableShape({ name: "derived", value: "@base + 1" }),
    ).toBeNull()
  })

  it("accepts parenthesised commas (row expression)", () => {
    expect(validateVariableShape({ name: "x", value: "(1, 2)" })).toBeNull()
  })

  it("accepts a string literal containing := and ,", () => {
    expect(
      validateVariableShape({ name: "x", value: "'a := b, c'" }),
    ).toBeNull()
  })

  it("rejects multi-assignment injection via top-level comma", () => {
    const err = validateVariableShape({
      name: "x",
      value: "1, @evil := 999",
    })
    expect(err).toEqual({ kind: "count", actual: 2 })
  })

  it("rejects multi-assignment injection with newlines", () => {
    const err = validateVariableShape({
      name: "x",
      value: "1,\n  @evil := 999",
    })
    expect(err).toEqual({ kind: "count", actual: 2 })
  })

  it("rejects multi-assignment injection with a subquery payload", () => {
    const err = validateVariableShape({
      name: "x",
      value: "1, @api_key := (select 1)",
    })
    expect(err).toEqual({ kind: "count", actual: 2 })
  })

  it("rejects an empty value", () => {
    const err = validateVariableShape({ name: "x", value: "" })
    expect(err).not.toBeNull()
  })

  it("rejects an invalid variable name", () => {
    const err = validateVariableShape({ name: "bad-name", value: "1" })
    expect(err).toEqual({ kind: "parse" })
  })
})

describe("renderVariablesParameter", () => {
  it("renders the assignments in order and records the range of each", () => {
    // Given two variables, the second reading the first
    const variables = vars({ from: "'2026-01-01'", to: "@from + 1d" })

    // When rendered as the variables parameter
    const parameter = renderVariablesParameter(variables)!

    // Then each assignment's range covers exactly its text
    expect(parameter.text).toBe("@from := '2026-01-01'\n, @to := @from + 1d")
    expect(
      parameter.assignments.map(({ name, start, end }) => [
        name,
        parameter.text.slice(start, end),
      ]),
    ).toEqual([
      ["from", "@from := '2026-01-01'"],
      ["to", "@to := @from + 1d"],
    ])
  })

  it("ends a value's line comment before the next assignment", () => {
    // Given a value that ends in a line comment
    const variables = vars({ a: "1 -- one", b: "2" })

    // When rendered
    const { text } = renderVariablesParameter(variables)!

    // Then the comment does not swallow the next assignment
    expect(text.split("\n")).toEqual(["@a := 1 -- one", ", @b := 2"])
  })

  it("skips invalid names, and renders nothing without a valid one", () => {
    // Given variables with invalid names
    // When rendered
    // Then only the valid ones are rendered
    expect(
      renderVariablesParameter(vars({ "bad name": "1", ok: "2" }))?.text,
    ).toBe("@ok := 2")
    expect(renderVariablesParameter(vars({ "bad name": "1" }))).toBe(undefined)
    expect(renderVariablesParameter([])).toBe(undefined)
    expect(renderVariablesParameter(undefined)).toBe(undefined)
  })
})

describe("variablesParameterFor", () => {
  const entries = vars({
    ids: "(1, 2, 3)",
    venue: "'X'",
    sym: "concat(@venue, '-A')",
  })

  // A view can use a variable that the statement does not name.
  const VIEW = "SELECT * FROM symbol_trades"
  const quoted = (length: number) => `'${"x".repeat(length)}'`

  it.each([
    {
      rule: "sends all of them to a statement that names none",
      sql: "SELECT '@ids' FROM symbol_trades -- @venue\n",
      entries,
      sent: "@ids := (1, 2, 3)\n, @venue := 'X'\n, @sym := concat(@venue, '-A')",
    },
    {
      rule: "sends them to a statement the editor cannot parse",
      sql: "SELECT ??? FROM symbol_trades",
      entries: vars({ p: "1" }),
      sent: "@p := 1",
    },
    {
      rule: "leaves out one that does not fit, and sends the next",
      sql: VIEW,
      entries: vars({ long: quoted(8000), p: "1" }),
      sent: "@p := 1",
    },
    {
      rule: "gives the space to the one the statement names and its input",
      sql: "SELECT @SYM FROM symbol_trades",
      entries: vars({ a: quoted(5000), venue: quoted(5000), sym: "@venue" }),
      sent: `@venue := ${quoted(5000)}\n, @sym := @venue`,
    },
    {
      rule: "sends a named one of any length, alone",
      sql: "SELECT @long",
      entries: vars({ p: "1", long: quoted(9000) }),
      sent: `@long := ${quoted(9000)}`,
    },
    {
      rule: "adds none to a statement that fills the URL",
      sql: `${VIEW} WHERE symbol IN (${"'A',".repeat(2900)}'A')`,
      entries: vars({ p: "1" }),
      sent: undefined,
    },
    {
      rule: "leaves out one with an input that is not declared before it",
      sql: VIEW,
      entries: vars({ a: "@b", b: "1", c: "@a" }),
      sent: "@b := 1",
    },
    {
      rule: "leaves out the time range, and what reads it",
      sql: VIEW,
      entries: vars({ timeTo: "now()", since: "@timeTo", p: "1" }),
      sent: "@p := 1",
    },
    {
      rule: "sends what reads the time range the statement names",
      sql: "SELECT @timeTo FROM symbol_trades",
      entries: vars({ timeTo: "now()", timeFrom: "0", since: "@timeTo" }),
      sent: "@timeTo := now()\n, @since := @timeTo",
    },
    {
      rule: "sends a private input only with the variable that reads it",
      sql: VIEW,
      entries: [
        { name: "__global_a", value: "1", privateInput: true },
        { name: "__global_b", value: "2", privateInput: true },
        { name: "c", value: "@__global_b" },
      ],
      sent: "@__global_b := 2\n, @c := @__global_b",
    },
    {
      rule: "keeps what each one reads when a name occurs twice",
      sql: "SELECT @b FROM symbol_trades",
      entries: [...vars({ a: "1", b: "@a", c: "@a" }), ...vars({ a: "2" })],
      sent: "@a := 1\n, @b := @a\n, @c := @a\n, @a := 2",
    },
    {
      rule: "leaves out a name the statement declares, and what reads it",
      sql: "DECLARE @p := 5 SELECT @p FROM symbol_trades",
      entries: vars({ p: "1", q: "@p", r: "2" }),
      sent: "@r := 2",
    },
    {
      rule: "sends the outer variable when a local DECLARE reads it on its RHS",
      sql: "DECLARE @x := (@x, 'ETH') SELECT sym FROM trades WHERE sym IN @x",
      entries: vars({ x: "'BTC'" }),
      sent: "@x := 'BTC'",
    },
    {
      rule: "sends outer @timeFrom when a local DECLARE reads it in a subquery RHS",
      sql: "DECLARE @timeFrom := (SELECT dateadd('h', -1, @timeFrom)) SELECT * FROM t WHERE ts >= @timeFrom",
      entries: vars({
        timeTo: "now()",
        timeFrom: "dateadd('h', -1, @timeTo)",
        timeFilter: "interval(@timeFrom, @timeTo)",
      }),
      sent: "@timeTo := now()\n, @timeFrom := dateadd('h', -1, @timeTo)",
    },
    {
      rule: "leaves out a value that would reach into the next assignment",
      sql: VIEW,
      entries: vars({
        quote: "'abc",
        bracket: "(1",
        comment: "1 /* one",
        comma: "1, 2",
        surrogate: "'\ud83d'",
        p: "'it''s' -- it's (one,",
      }),
      sent: "@p := 'it''s' -- it's (one,",
    },
  ])("$rule", ({ sql, entries, sent }) => {
    // Given a statement and the variables of its cell
    // When / Then its request carries the ones it needs or a view can use
    expect(variablesParameterFor(sql, entries)?.text).toBe(sent)
  })
})

describe("effectiveQueryOf", () => {
  it("tells apart the runs of one statement with other variable values", () => {
    // Given one statement and two values of the variable it reads
    const sql = "select @sym"
    const btc = renderVariablesParameter(vars({ sym: "'BTC-USD'" }))
    const eth = renderVariablesParameter(vars({ sym: "'ETH-USD'" }))

    // When the effective queries are compared
    // Then they differ, and are the statement itself without variables
    expect(effectiveQueryOf(sql, btc)).not.toBe(effectiveQueryOf(sql, eth))
    expect(effectiveQueryOf(sql, btc)).toContain("'BTC-USD'")
    expect(effectiveQueryOf(sql, undefined)).toBe(sql)
  })
})

describe("mapVariablesError", () => {
  const variables = renderVariablesParameter(vars({ a: "1", b: "nope()" }))

  it("names the variable an error in the variables falls in", () => {
    // Given an error inside the second assignment of the parameter
    const position = variables!.text.indexOf("nope")

    // When mapped to the statement
    const mapped = mapVariablesError(variables, {
      query: "select @b from t",
      error: "unknown function name",
      position,
      errorSource: "variables" as const,
    })

    // Then it names the variable and points at the start of the statement
    expect(mapped).toEqual({
      query: "select @b from t",
      error: "unknown function name (in variable @b)",
      position: 0,
    })
  })

  it("keeps an error in the statement as reported", () => {
    // Given an error in the statement itself
    const error = { error: "table does not exist", position: 15 }

    // When mapped
    // Then it is unchanged
    expect(mapVariablesError(variables, error)).toBe(error)
  })
})

describe("createValidateWithGlobals", () => {
  // The client-side parser cannot parse this statement (questdb/ui#631).
  const unparsable = "select @a, ??? from t"

  it("validates the statement as written, with the variables beside it", async () => {
    // Given a server that reports an error in the variables
    const validateQuery = vi.fn().mockResolvedValue({
      query: unparsable,
      error: "unknown function name",
      position: 6,
      errorSource: "variables",
    })
    const validate = createValidateWithGlobals({ validateQuery }, () =>
      vars({ a: "nope()" }),
    )

    // When a statement the parser cannot parse is validated
    const result = await validate(unparsable)

    // Then the server gets the statement unchanged and the variables apart,
    // and the error names the variable
    expect(validateQuery).toHaveBeenCalledWith(
      unparsable,
      undefined,
      "@a := nope()",
    )
    expect(result).toEqual({
      query: unparsable,
      error: "unknown function name (in variable @a)",
      position: 0,
    })
  })

  it("sends no variables when the notebook has none", async () => {
    // Given a notebook without variables
    const validateQuery = vi.fn().mockResolvedValue({ query: "", columns: [] })
    const validate = createValidateWithGlobals({ validateQuery }, () => [])

    // When a statement is validated
    await validate("select 1")

    // Then only the statement is sent
    expect(validateQuery).toHaveBeenCalledWith("select 1", undefined, undefined)
  })

  it("appends a selection hint when validation fails on an unselected list variable", async () => {
    // Given a defined list variable with nothing selected
    const sql = "SELECT * FROM trades WHERE symbol = @symbol"
    const unselected: ListVariable = {
      name: "symbol",
      kind: "list",
      source: { type: "custom", entries: "'BTC', 'ETH'" },
      sort: "none",
      multi: false,
      includeAll: false,
      all: { mode: "list" },
      selected: [],
    }
    const validateQuery = vi.fn().mockResolvedValue({
      query: sql,
      error: "Invalid column: @symbol",
      position: 36,
    })
    const validate = createValidateWithGlobals(
      { validateQuery },
      () => [],
      () => [unselected],
    )

    // When the statement is validated
    const result = await validate(sql)

    // Then the error directs the user to pick a value in the variables bar
    expect(result).toEqual({
      query: sql,
      error:
        "Invalid column: @symbol. Pick a value for @symbol in the variables bar.",
      position: 36,
    })
  })
})

describe("explainError", () => {
  const listVar = (
    name: string,
    selected: ListVariable["selected"],
  ): ListVariable => ({
    name,
    kind: "list",
    source: { type: "custom", entries: "'BTC', 'ETH'" },
    sort: "none",
    multi: false,
    includeAll: selected === "all",
    all: { mode: "list" },
    selected,
  })
  const textVar = (name: string, value: string): NotebookVariable => ({
    name,
    kind: "text",
    value,
  })

  it.each<{
    case: string
    sql: string
    error: string
    entries?: Array<{ name: string; value: string }>
    defined?: NotebookVariable[]
    expected: string
  }>([
    {
      case: "unselected list variable",
      sql: "SELECT * FROM trades WHERE symbol = @symbol",
      error: "Invalid column: @symbol",
      defined: [listVar("symbol", [])],
      expected:
        "Invalid column: @symbol. Pick a value for @symbol in the variables bar.",
    },
    {
      case: "unselected list variable matched case-insensitively",
      sql: "SELECT * FROM trades WHERE symbol = @symbol",
      error: "tried to use undeclared variable `@symbol`",
      defined: [listVar("Symbol", [])],
      expected:
        "tried to use undeclared variable `@symbol`. Pick a value for @Symbol in the variables bar.",
    },
    {
      case: "blank text variable",
      sql: "SELECT @note",
      error: "Invalid column: @note",
      defined: [textVar("note", "  ")],
      expected:
        "Invalid column: @note. Enter a value for @note in the variables bar.",
    },
    {
      case: "missing time range",
      sql: "SELECT * FROM trades WHERE ts IN @timeFilter",
      error: "Invalid column: @timeFilter",
      defined: [listVar("symbol", [])],
      expected: "Invalid column: @timeFilter. Set a time range first.",
    },
    {
      case: "local unselected list shadowing a selected global",
      sql: "SELECT * FROM trades WHERE symbol = @symbol",
      error: "Invalid column: @symbol",
      defined: [
        listVar("symbol", [{ value: "'BTC'", label: "BTC" }]),
        listVar("symbol", []),
      ],
      expected:
        "Invalid column: @symbol. Pick a value for @symbol in the variables bar.",
    },
    {
      case: "local All list shadowing an unselected global leaves error unchanged",
      sql: "SELECT * FROM trades WHERE symbol = @symbol",
      error: "Invalid column: @symbol",
      defined: [listVar("symbol", []), listVar("symbol", "all")],
      expected: "Invalid column: @symbol",
    },
    {
      case: "local set list shadowing an unselected global leaves error unchanged",
      sql: "SELECT * FROM trades WHERE symbol = @symbol",
      error: "Invalid column: @symbol",
      entries: [{ name: "symbol", value: "'BTC'" }],
      defined: [
        listVar("symbol", []),
        listVar("symbol", [{ value: "'BTC'", label: "BTC" }]),
      ],
      expected: "Invalid column: @symbol",
    },
    {
      case: "local set text shadowing a blank global leaves error unchanged",
      sql: "SELECT @note",
      error: "Invalid column: @note",
      defined: [textVar("note", ""), textVar("note", "'ok'")],
      expected: "Invalid column: @note",
    },
    {
      case: "local blank text shadowing a set global appends text hint",
      sql: "SELECT @note",
      error: "Invalid column: @note",
      defined: [textVar("note", "'ok'"), textVar("note", "")],
      expected:
        "Invalid column: @note. Enter a value for @note in the variables bar.",
    },
    {
      case: "unknown variable leaves error unchanged",
      sql: "SELECT * FROM trades WHERE symbol = @unknown",
      error: "Invalid column: @unknown",
      defined: [listVar("symbol", [])],
      expected: "Invalid column: @unknown",
    },
    {
      case: "prefix match does not misattribute @symbol to unselected @sym",
      sql: "SELECT @sym, @symbol FROM trades",
      error: "Invalid column: @symbol",
      defined: [listVar("sym", [])],
      expected: "Invalid column: @symbol",
    },
    {
      case: "locally declared variable leaves error unchanged",
      sql: "DECLARE @symbol := 'BTC' SELECT @symbol",
      error: "Invalid column: @symbol",
      defined: [listVar("symbol", [])],
      expected: "Invalid column: @symbol",
    },
  ])("$case", ({ sql, error, entries = [], defined, expected }) => {
    // Given a cell SQL statement, current declarations, and defined variables
    // When explaining a server error
    const explained = explainError(
      sql,
      entries,
      undefined,
      { error, position: 0 },
      defined,
    )

    // Then the error carries a hint only when an awaiting defined variable caused it
    expect(explained.error).toBe(expected)
  })
})
