import { describe, expect, it } from "vitest"
import type {
  DeclareEntry,
  ListVariable,
  NotebookCell,
  NotebookVariable,
  TimeRange,
} from "../../../../store/notebook"
import { buildDeclareEntries, expressions } from "../../../../test/variables"
import { requestEntries } from "../declareUtils"
import {
  cellTimeEntries,
  parseTimeShift,
  readCellTime,
  readsNewTime,
  describeCellTime,
  withCellTime,
  type NotebookDeclarations,
} from "./cellTime"
import { createListVariable } from "./variableDrafts"
import { TIME_PRESETS } from "../../TimeRangePicker/presets"

const values = (entries: DeclareEntry[]) =>
  Object.fromEntries(entries.map((entry) => [entry.name, entry.value]))

describe("parseTimeShift", () => {
  it.each([
    ["-1s", -1, "s"],
    ["-30m", -30, "m"],
    ["+6h", 6, "h"],
    ["-1d", -1, "d"],
    ["+2w", 2, "w"],
    ["-1M", -1, "M"],
    ["+9999y", 9999, "y"],
  ])("accepts %s", (token, amount, unit) => {
    expect(parseTimeShift(token)).toEqual({ amount, unit })
  })

  it.each([
    ["1d", "no sign"],
    ["--1d", "double sign"],
    ["-0d", "zero"],
    ["-01d", "leading zero"],
    ["-10000d", "over the cap"],
    ["-1ms", "two-letter unit"],
    ["-1H", "undocumented uppercase hour"],
    ["-1D", "uppercase day"],
    ["", "empty"],
    [" -1d", "leading space"],
  ])("rejects %s (%s)", (token) => {
    expect(parseTimeShift(token)).toBeNull()
  })
})

describe("cellTimeEntries", () => {
  it("returns today's entries for an override without a shift", () => {
    // Given
    const cell = { timeRange: { from: "now-15m", to: "now" } }

    // When
    const entries = values(cellTimeEntries({ from: "now-1h", to: "now" }, cell))

    // Then
    expect(entries).toEqual({
      timeTo: "now()",
      timeFrom: "dateadd('m', -15, @timeTo)",
      timeFilter: "interval(@timeFrom, @timeTo)",
    })
  })

  it("shifts a relative range once, through the now() anchor", () => {
    // Given a relative from that hangs off @timeTo
    const cell = { timeShift: "-1d" }

    // When
    const entries = values(cellTimeEntries({ from: "now-6h", to: "now" }, cell))

    // Then @timeFrom is not wrapped again
    expect(entries.timeTo).toBe("dateadd('d', -1, now())")
    expect(entries.timeFrom).toBe("dateadd('h', -6, @timeTo)")
    expect(entries.timeFilter).toBe("interval(@timeFrom, @timeTo)")
  })

  it("shifts both bounds when to is not now", () => {
    // Given
    const cell = { timeShift: "+2h" }

    // When
    const entries = values(
      cellTimeEntries({ from: "now-1h", to: "now-5m" }, cell),
    )

    // Then each bound anchors on the shifted now()
    expect(entries.timeTo).toBe("dateadd('m', -5, dateadd('h', 2, now()))")
    expect(entries.timeFrom).toBe("dateadd('h', -1, dateadd('h', 2, now()))")
  })

  it("wraps absolute bounds in the shift", () => {
    // Given
    const cell = {
      timeRange: { from: "2026-01-10T06:30:00Z", to: "2026-01-10T07:00:00Z" },
      timeShift: "-1w",
    }

    // When
    const entries = values(cellTimeEntries(undefined, cell))

    // Then
    expect(entries.timeFrom).toBe(
      "dateadd('w', -1, '2026-01-10T06:30:00.000Z'::timestamp)",
    )
    expect(entries.timeTo).toBe(
      "dateadd('w', -1, '2026-01-10T07:00:00.000Z'::timestamp)",
    )
  })

  it("declares nothing for a shift without any range", () => {
    // Given
    const cell = { timeShift: "-1d" }

    // When
    const entries = cellTimeEntries(undefined, cell)

    // Then
    expect(entries).toEqual([])
  })
})

const queryList = (
  name: string,
  query: string,
  patch: Partial<ListVariable> = {},
): ListVariable => ({
  ...createListVariable(name),
  source: { type: "query", query },
  ...patch,
})

const errorsOf = (names: string[]) =>
  Object.fromEntries(names.map((name) => [name, "error"]))

// The blocked variables have an error, so the notebook does not declare them.
const notebookOf = (
  variables: NotebookVariable[],
  {
    blocked = [],
    globals = [],
    blockedGlobals = [],
    timeRange,
  }: {
    blocked?: string[]
    globals?: NotebookVariable[]
    blockedGlobals?: string[]
    timeRange?: TimeRange
  } = {},
): NotebookDeclarations => {
  const globalEntries = buildDeclareEntries(
    { variables: globals },
    {},
    [],
    errorsOf(blockedGlobals),
  )
  return {
    timeRange,
    globals,
    globalEntries,
    variables,
    entries: buildDeclareEntries(
      { variables, timeRange },
      {},
      globalEntries,
      errorsOf(blocked),
    ),
  }
}

describe("withCellTime", () => {
  const hour = { from: "now-1h", to: "now" }

  it("replaces the three time entries and keeps the rest in order", () => {
    // Given
    const notebook = notebookOf(
      expressions({ venue: "'LSE'", pair: "('EURUSD', 'GBPUSD')" }),
      { timeRange: hour },
    )
    const cell = { timeRange: { from: "now-15m", to: "now" } }

    // When
    const entries = withCellTime(notebook, cell)

    // Then
    expect(entries.map((entry) => entry.name)).toEqual([
      "timeTo",
      "timeFrom",
      "timeFilter",
      "venue",
      "pair",
    ])
    expect(values(entries).timeFrom).toBe("dateadd('m', -15, @timeTo)")
  })

  it.each([
    ["sets nothing", hour, {}],
    ["has a shift but no range to shift", undefined, { timeShift: "-1d" }],
  ])("returns the same array when the cell %s", (_, timeRange, cell) => {
    // Given a variable from before the time range took its name
    const notebook = notebookOf(expressions({ timeFrom: "'2020-01-01'" }), {
      timeRange,
    })

    // When
    const entries = withCellTime(notebook, cell)

    // Then
    expect(entries).toBe(notebook.entries)
  })

  const recent = "ts in @timeFilter"
  it.each<[string, NotebookDeclarations, [string, string][]]>([
    [
      "completes what reads the range, itself or through another, in place",
      notebookOf(
        expressions({
          venue: "'LSE'",
          recent,
          both: "@recent and @venue",
          n: "5",
        }),
        { blocked: ["recent", "both"] },
      ),
      [
        ["venue", "'LSE'"],
        ["recent", recent],
        ["both", "@recent and @venue"],
        ["n", "5"],
      ],
    ],
    [
      "completes a shared variable and one of the notebook that reads it",
      notebookOf(expressions({ both: "@recent and x" }), {
        globals: expressions({ recent, n: "5" }),
        blocked: ["both"],
        blockedGlobals: ["recent"],
      }),
      [
        ["recent", recent],
        ["n", "5"],
        ["both", "@recent and x"],
      ],
    ],
    [
      "lets a variable of the notebook hide the shared one of its name",
      notebookOf(
        expressions({
          early: "@day",
          day: "@timeFrom",
          late: "@day",
          week: "'2021'",
          end: "@week",
        }),
        {
          globals: expressions({ day: "'2020'", week: "@timeTo" }),
          blocked: ["day", "late"],
          blockedGlobals: ["week"],
        },
      ),
      [
        ["__global_day", "'2020'"],
        ["early", "@__global_day"],
        ["day", "@timeFrom"],
        ["late", "@day"],
        ["week", "'2021'"],
        ["end", "@week"],
      ],
    ],
    [
      "keeps a list whose other choice reads the range",
      notebookOf([
        {
          ...createListVariable("start"),
          source: { type: "custom", entries: "'2020', @timeFrom" },
          selected: [{ value: "'2020'", label: "2020" }],
        },
      ]),
      [["start", "'2020'"]],
    ],
    [
      "leaves out a variable with an error of its own, and one that also waits for something else",
      notebookOf(
        expressions({
          timeFrom: "'2020'",
          broken: "f(@timeFrom)",
          empty: "",
          mixed: "@timeFilter and @empty",
        }),
        { blocked: ["broken", "mixed"] },
      ),
      [],
    ],
    [
      "leaves out a list whose query reads the range, and what reads the list",
      notebookOf(
        [
          queryList("sym", "select s from t where ts in @timeFilter", {
            selected: [{ value: "'A'", label: "A" }],
          }),
          ...expressions({ both: "@timeFilter and s = @sym" }),
        ],
        { blocked: ["sym", "both"] },
      ),
      [],
    ],
  ])("without a notebook range %s", (_, notebook, expected) => {
    // When the cell has a range of its own
    const entries = withCellTime(notebook, { timeRange: hour })

    // Then
    expect(entries.map(({ name, value }) => [name, value])).toEqual([
      ["timeTo", "now()"],
      ["timeFrom", "dateadd('h', -1, @timeTo)"],
      ["timeFilter", "interval(@timeFrom, @timeTo)"],
      ...expected,
    ])
  })

  it("isolates unrelated time-range queries from unvalidated cell-completed variables", () => {
    // Given a no-range notebook with unvalidated shared, local, and chained time variables alongside a valid variable
    const notebook = notebookOf(
      expressions({
        venue: "'LSE'",
        localBad: "@timeFrom +",
        derived: "@localBad",
      }),
      {
        globals: expressions({
          globalBad: "(SELECT max(v) FROM missing WHERE ts IN @timeFilter)",
        }),
        blockedGlobals: ["globalBad"],
        blocked: ["localBad", "derived"],
      },
    )

    // When a cell supplies its own time range
    const entries = withCellTime(notebook, { timeRange: hour })

    // Then cell-completed entries are marked refused, excluded from unrelated time queries, and still sent when named
    expect(
      entries.slice(3).map(({ name, isRefused }) => [name, Boolean(isRefused)]),
    ).toEqual([
      ["globalBad", true],
      ["venue", false],
      ["localBad", true],
      ["derived", true],
    ])
    expect(
      requestEntries(
        "SELECT * FROM trades WHERE ts IN @timeFilter",
        entries,
      ).map(({ name }) => name),
    ).toEqual(["timeTo", "timeFrom", "timeFilter", "venue"])
    expect(
      requestEntries("SELECT @derived", entries).map(({ name }) => name),
    ).toEqual(["timeTo", "timeFrom", "venue", "localBad", "derived"])
    expect(
      requestEntries("SELECT @globalBad", entries).map(({ name }) => name),
    ).toEqual(["timeTo", "timeFrom", "timeFilter", "globalBad", "venue"])
  })
})

it("keeps what the server refuses apart, also in what the range completes", () => {
  // Given a value that the server refuses, and one that also reads the range
  const variables = expressions({
    broken: "nope(1)",
    since: "f(@broken, @timeFrom)",
  })
  const refused = { name: "broken", value: "nope(1)", isRefused: true as const }
  const notebook = { ...notebookOf(variables), entries: [refused] }

  // When
  const entries = withCellTime(notebook, {
    timeRange: { from: "now-1h", to: "now" },
  })

  // Then a statement that names neither is sent neither
  expect(entries.slice(3)).toEqual([
    refused,
    { name: "since", value: "f(@broken, @timeFrom)", isRefused: true },
  ])
  expect(requestEntries("SELECT * FROM a_view", entries)).toEqual([])
})

describe("describeCellTime", () => {
  it("names a preset range and appends the signed shift after a comma", () => {
    // Given
    const cell = { timeRange: { from: "now-30m", to: "now" }, timeShift: "-1d" }

    // When / Then
    expect(describeCellTime(cell, TIME_PRESETS)).toBe("Last 30 minutes, -1d")
    expect(describeCellTime({ timeShift: "+1d" }, TIME_PRESETS)).toBe("+1d")
    expect(describeCellTime({}, TIME_PRESETS)).toBeNull()
  })

  it("writes the full time for an absolute range", () => {
    // Given
    const cell = {
      timeRange: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z" },
    }

    // When / Then
    expect(describeCellTime(cell, TIME_PRESETS)).toBe(
      "2025-01-01 00:00:00 - 2025-01-02 00:00:00 (UTC)",
    )
  })
})

describe("readCellTime", () => {
  it("keeps valid fields and drops invalid ones", () => {
    // Given
    const raw = {
      timeRange: { from: "now-1h", to: "now" },
      timeShift: "1d",
      showTimeRange: true,
    }

    // When
    const time = readCellTime(raw, undefined)

    // Then the bad shift and removed header flag are dropped while the valid range stays
    expect(time).toEqual({
      timeRange: { from: "now-1h", to: "now" },
    })
  })

  it("drops everything on a markdown cell", () => {
    // Given
    const raw = {
      timeRange: { from: "now-1h", to: "now" },
      timeShift: "-1d",
    }

    // When
    const time = readCellTime(raw, "markdown")

    // Then
    expect(time).toEqual({})
  })
})

describe("readsNewTime", () => {
  const hour = { from: "now-1h", to: "now" }
  const sixHours = { from: "now-6h", to: "now" }
  const quarter = { from: "now-15m", to: "now" }
  const cell = (id: string, sql: string, patch: Partial<NotebookCell> = {}) =>
    ({ id, position: 0, value: sql, ...patch }) as NotebookCell

  it("distinguishes per-cell time changes from notebook-level range changes and shadowed globals", () => {
    // Given time-dependent query lists, a picked time expression, and a shadowed time global
    const globals: NotebookVariable[] = [
      ...expressions({ Win: "@timeFrom", earlyGlobal: "@win" }),
      queryList("gsym", "SELECT s FROM t WHERE ts IN @timeFilter"),
    ]
    const locals: NotebookVariable[] = [
      queryList("sym", "SELECT s FROM t WHERE ts IN @timeFilter"),
      queryList("pickedTime", "SELECT s FROM t", {
        selected: [{ value: "@timeFrom", label: "from" }],
      }),
      ...expressions({
        derivedSym: "@sym",
        start: "@timeFrom",
        WIN: "'2026-01-01'",
        derivedWin: "@win",
      }),
    ]
    const cells = [
      cell("localList", "SELECT * FROM trades WHERE s IN @sym"),
      cell("globalList", "SELECT * FROM trades WHERE s IN @gsym"),
      cell("derivedList", "SELECT * FROM trades WHERE s IN @derivedSym"),
      cell("pickedExpr", "SELECT * FROM trades WHERE ts > @pickedTime"),
      cell("timeExpr", "SELECT * FROM trades WHERE ts > @start"),
      cell("shadowed", "SELECT * FROM trades WHERE label = @win"),
      cell("derivedShadow", "SELECT * FROM trades WHERE label = @derivedWin"),
      cell("earlyGlobal", "SELECT * FROM trades WHERE ts > @earlyGlobal"),
    ]
    const before = { settings: { timeRange: hour, variables: locals }, cells }

    // When only per-cell time ranges or shifts change
    const cellEdited = {
      settings: before.settings,
      cells: cells.map((c) => ({ ...c, timeShift: "-1d" })),
    }
    const onCellShift = readsNewTime(before, cellEdited, globals)
    const onCellClear = readsNewTime(cellEdited, before, globals)
    const onCellRange = readsNewTime(
      before,
      {
        settings: before.settings,
        cells: cells.map((c) => ({ ...c, timeRange: quarter })),
      },
      globals,
    )

    // Then query-backed All lists and shadowed constants keep their zoom, while value-time readers move
    for (const check of [onCellShift, onCellClear, onCellRange]) {
      expect(check("localList", cells[0].value)).toBe(false)
      expect(check("globalList", cells[1].value)).toBe(false)
      expect(check("derivedList", cells[2].value)).toBe(false)
      expect(check("pickedExpr", cells[3].value)).toBe(true)
      expect(check("timeExpr", cells[4].value)).toBe(true)
      expect(check("shadowed", cells[5].value)).toBe(false)
      expect(check("derivedShadow", cells[6].value)).toBe(false)
      expect(check("earlyGlobal", cells[7].value)).toBe(true)
    }

    // When the notebook-level time range changes
    const onNotebookRange = readsNewTime(
      before,
      { settings: { timeRange: sixHours, variables: locals }, cells },
      globals,
    )

    // Then query-backed All lists move with the notebook range, while shadowed constants still stay
    expect(onNotebookRange("localList", cells[0].value)).toBe(true)
    expect(onNotebookRange("globalList", cells[1].value)).toBe(true)
    expect(onNotebookRange("derivedList", cells[2].value)).toBe(true)
    expect(onNotebookRange("timeExpr", cells[4].value)).toBe(true)
    expect(onNotebookRange("shadowed", cells[5].value)).toBe(false)
    expect(onNotebookRange("derivedShadow", cells[6].value)).toBe(false)
    expect(onNotebookRange("earlyGlobal", cells[7].value)).toBe(true)
  })
})
