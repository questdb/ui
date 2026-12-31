// What the console can store, the read tools return and the write tools take
// back, and nothing changes. A write is stored as it was sent, or refused with a
// reason that names the variable or the cell, and then nothing changes. The
// decision is the same with and without Read and in both apply tools, except
// where it needs a value the agent may not see.
import "../../../src/test/stubBrowserGlobals"
import Ajv, { type AnySchema } from "ajv"
import isEqual from "lodash.isequal"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { normalizeVariable } from "../../../src/scenes/Editor/Notebook/variables/normalizeVariables"
import { db } from "../../../src/store/db"
import type {
  ListVariable,
  NotebookCell,
  NotebookSettings,
  NotebookVariable,
} from "../../../src/store/notebook"
import type { ModelToolsClient } from "../../../src/utils/ai/aiAssistant"
import {
  buildSnapshot,
  formatSnapshot,
} from "../../../src/utils/ai/notebookSnapshot"
import { registerNotebookAgentDeps } from "../../../src/utils/notebooks/notebookAIBridge"
import type { Client } from "../../../src/utils/questdb/client"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import { aiTools, mcpTools } from "../../../src/utils/tools/tools"

vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

type Wire = Record<string, unknown>
type Answer = {
  refused: boolean
  message: string
  body: Wire & {
    variables?: Wire[]
    time_range?: unknown
    cells?: Wire[]
    variable_values?: Wire[]
  }
}

// ── The server ────────────────────────────────────────────────────────────

// Every check and query it received.
const requests: string[] = []
let holdQuery = Promise.resolve()

// It refuses a variable that nothing above it declares.
const verdict = (query: string) => {
  const declared = new Set<string>()
  for (const [, name, assigned] of query.matchAll(/@(\w+)(\s*:=)?/g)) {
    if (assigned) declared.add(name.toLowerCase())
    else if (!declared.has(name.toLowerCase()))
      return { query, position: 0, error: `undeclared variable @${name}` }
  }
  return { query, columns: [], timestamp: -1 }
}
const validate = (sql: string, _signal?: AbortSignal, variables?: string) => {
  const query = variables ? `DECLARE ${variables}\n${sql}` : sql
  requests.push(query)
  return Promise.resolve(verdict(query))
}
const quest = {
  validateQuery: validate,
  queryRaw: (sql: string, options?: { variables?: string }) => {
    requests.push(sql)
    const rows = options?.variables?.includes("@n := 2") ? 2 : 1
    return {
      queryId: 1,
      promise: holdQuery.then(() =>
        sql.includes("gone")
          ? { type: "error", error: "no such table", position: 0, query: sql }
          : {
              type: "dql",
              columns: [{ name: "v", type: "INT" }],
              dataset: Array.from({ length: rows }, (_, i) => [i + 1]),
              count: rows,
              // As when it has more rows than the server sends.
              ...(sql.includes("cut") && { dataset: [[null], [1]], count: 3 }),
            },
      ),
    }
  },
  abort: () => undefined,
}

const call = async (
  tool: string,
  input: object,
  read = true,
): Promise<Answer> => {
  const { content, is_error } = await dispatchTool(
    tool,
    input,
    {} as ModelToolsClient,
    () => undefined,
    { grantSchemaAccess: true, read, write: false },
    validate as Parameters<typeof dispatchTool>[5],
  )
  let body: Answer["body"] = {}
  try {
    body = JSON.parse(content) as Answer["body"]
  } catch {
    // An answer in plain text.
  }
  return {
    refused: is_error === true,
    message: typeof body.message === "string" ? body.message : content,
    body,
  }
}

// ── Storage ───────────────────────────────────────────────────────────────

const NOTE = {
  id: "c",
  position: 0,
  type: "markdown",
  value: "Notes",
} as const satisfies NotebookCell
const SQL = {
  id: "c",
  position: 0,
  value: "SELECT 1 AS a",
  paneView: "editor_result",
} as const satisfies NotebookCell

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const seedNotebook = (
  settings: NotebookSettings,
  cells: NotebookCell[] = [NOTE],
) =>
  db.buffers.put({
    id: 1,
    label: "Notebook",
    position: 0,
    value: "",
    notebookViewState: { formatVersion: 3, cells, settings },
  })
const seedShared = (variables: NotebookVariable[]) =>
  db.notebook_globals.put({ id: "globals", variables, revision: 1 })
const storedNotebook = async () =>
  plain((await db.buffers.get(1))!.notebookViewState!)
const readNotebook = async (read = true) =>
  (await call("get_notebook_state", { buffer_id: 1 }, read)).body
const applyNotebook = (input: object, read = true) =>
  call(
    "apply_notebook_state",
    { buffer_id: 1, cells: [{ id: "c", preserve_value: true }], ...input },
    read,
  )

// The two tools that take the `variables` array, closed notebook.
const tools = {
  apply_notebook_state: {
    seed: (variables: NotebookVariable[]) => seedNotebook({ variables }),
    read: async (read: boolean) => (await readNotebook(read)).variables ?? [],
    write: (variables: unknown[], read: boolean) =>
      applyNotebook({ variables }, read),
    stored: async () => (await storedNotebook()).settings?.variables ?? [],
    readValues: async (read: boolean) =>
      (await readNotebook(read)).variable_values,
  },
  apply_global_variables: {
    seed: seedShared,
    read: async (read: boolean) =>
      (await call("get_global_variables", {}, read)).body.variables ?? [],
    write: async (variables: unknown[], read: boolean) =>
      call(
        "apply_global_variables",
        {
          variables,
          expected_revision: (await db.notebook_globals.get("globals"))!
            .revision,
          time_range: null,
        },
        read,
      ),
    stored: async () =>
      plain((await db.notebook_globals.get("globals"))!.variables),
    readValues: async (read: boolean) =>
      (await call("get_global_variables", {}, read)).body.variable_values,
  },
}
const surfaces = Object.entries(tools).flatMap(([tool, surface]) =>
  [true, false].map((read) => ({ tool, surface, read })),
)

beforeEach(async () => {
  holdQuery = Promise.resolve()
  requests.length = 0
  registerNotebookAgentDeps({ getQuest: () => quest as unknown as Client })
  await Promise.all([
    db.buffers.clear(),
    db.notebook_globals.clear(),
    db.notebook_options.clear(),
  ])
})

// ── Every state of one variable ───────────────────────────────────────────

const ONE = { value: "1", label: "One" }
const TWO = { value: "2", label: "Two" }

const productOf = <T extends Record<string, readonly unknown[]>>(
  fields: T,
): { [K in keyof T]: T[K][number] }[] =>
  Object.entries(fields).reduce<Record<string, unknown>[]>(
    (rows, [key, values]) =>
      rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value }))),
    [{}],
  ) as { [K in keyof T]: T[K][number] }[]

// What the normalizer lets into storage from a dialog, a click, an agent, an
// older version or a file. It drops repeats and nothing else.
const states: NotebookVariable[] = [
  ...productOf({
    kind: ["expression", "text"],
    value: ["1", "", " ", "1 < 2", "1, 2"],
    valueAuthored: [true, undefined],
    label: ["Label", undefined],
  }),
  ...productOf({
    kind: ["list"],
    source: [
      { type: "custom", entries: "1 as One, 2 as Two, 3" },
      { type: "query", query: "SELECT v FROM t", labelColumn: "l", regex: "1" },
      { type: "query", query: "" },
      { type: "query", query: "SELECT v FROM t", regex: "(" },
      { type: "custom", entries: "" },
    ],
    sort: ["alphaAsc"],
    multi: [true, false],
    includeAll: [true, false],
    all: [
      { mode: "list" },
      { mode: "custom", value: "'%'" },
      { mode: "custom", value: "" },
      { mode: "custom", value: "1, 2" },
    ],
    selected: ["all", [], [ONE], [ONE, TWO]],
    valueAuthored: [true, undefined],
  }),
]
  .map((raw, index) => plain(normalizeVariable({ ...raw, name: `v${index}` })!))
  .filter(
    (state, index, all) =>
      all.findIndex((other) =>
        isEqual({ ...other, name: "" }, { ...state, name: "" }),
      ) === index,
  )

const describeState = ({ name: _, ...state }: NotebookVariable) =>
  JSON.stringify(state)

describe("a saved variable, read and sent back", () => {
  it.each(surfaces)(
    "$tool takes back every state and stores no change (Read: $read)",
    async ({ surface, read }) => {
      // Given every state a variable can have, 40 to a notebook
      const refused: string[] = []
      const changed: string[] = []
      for (let start = 0; start < states.length; start += 40) {
        let saved = states.slice(start, start + 40)
        for (;;) {
          await surface.seed(saved)

          // When an agent sends back what it read
          const answer = await surface.write(await surface.read(read), read)

          // Then it is stored as it was. A refusal names the variable, which
          // is left out to look at the others.
          if (!answer.refused) break
          const at = /variables\[(\d+)\]|Variable (v\d+)/.exec(answer.message)
          if (!at) throw new Error(answer.message)
          const culprit = at[1]
            ? saved[Number(at[1])]
            : saved.find(({ name }) => name === at[2])!
          refused.push(describeState(culprit))
          saved = saved.filter((variable) => variable !== culprit)
        }
        const stored = await surface.stored()
        saved.forEach((variable, index) => {
          if (!isEqual(stored[index], variable))
            changed.push(describeState(variable))
        })
      }
      expect({ refused, changed }).toEqual({ refused: [], changed: [] })
    },
  )

  it.each(
    Object.entries({ ai: aiTools, mcp: mcpTools }).flatMap(([surface, all]) =>
      all
        .filter(({ name }) => name in tools)
        .map(({ name, inputSchema }) => ({
          surface,
          name: name as keyof typeof tools,
          schema: inputSchema.properties.variables as AnySchema,
        })),
    ),
  )("fits the $surface schema of $name", async ({ name, schema }) => {
    // Given every state
    await tools[name].seed(states)
    const fits = new Ajv({ allowUnionTypes: true }).compile(schema)

    // When it is read, then the published schema takes it as it is
    const misfits = (await tools[name].read(true)).flatMap((wire, index) =>
      fits([wire])
        ? []
        : [`${states[index].kind}: ${fits.errors?.[0].message}`],
    )
    expect([...new Set(misfits)]).toEqual([])
  })
})

// ── One change ────────────────────────────────────────────────────────────

const source = (fields: Wire) => ({
  type: "query",
  query: null,
  label_column: null,
  entries: null,
  regex: null,
  ...fields,
})
const entries = source({ type: "custom", entries: "5, 6" })
const changes: Record<string, Wire> = {
  "a label": { label: "New" },
  "no label": { label: "" },
  "a description": { description: "New" },
  "a sort": { sort: "numDesc" },
  multi: { multi: true },
  single: { multi: false },
  "with All": { include_all: true },
  "without All": { include_all: false },
  "a list All": { all: { mode: "list", value: null } },
  "a custom All": { all: { mode: "custom", value: "'x%'" } },
  "a custom All without its value": { all: { mode: "custom", value: null } },
  "a list All with a value": { all: { mode: "list", value: "1" } },
  "a blank custom All": { all: { mode: "custom", value: "" } },
  "All selected": { selected: "all" },
  "nothing selected": { selected: [] },
  "one pick": { selected: [ONE] },
  "two picks": { selected: [ONE, TWO] },
  "a pick with a comma": { selected: [{ value: "1, 2", label: null }] },
  "a value": { value: "7" },
  "an authored value": { value: "7", authored: true },
  "a blank value": { value: "" },
  "a value with a comma": { value: "1, 2" },
  "other entries": { source: entries },
  "another query": { source: source({ query: "SELECT 1" }) },
  "a blank query": { source: source({ query: " " }) },
  "no entries": { source: source({ type: "custom", entries: "" }) },
  "a broken regex": { source: source({ query: "SELECT 1", regex: "[" }) },
  "a regex for entries": { source: { ...entries, regex: "a" } },
  "the kind expression": { kind: "expression" },
  "the kind text": { kind: "text" },
  "the kind list": { kind: "list" },
  "an expression": { kind: "expression", value: "7" },
  "a text": { kind: "text", value: "7" },
  "a list": { kind: "list", source: entries },
  "a list and a value": { kind: "list", source: entries, value: "5" },
  "a source for an expression": {
    kind: "expression",
    value: "7",
    source: entries,
  },
}

// What a stored variable holds, under the tool's names.
const holds = (variable: NotebookVariable): Wire => {
  const shown = {
    kind: variable.kind,
    label: variable.label ?? "",
    description: variable.description ?? "",
  }
  if (variable.kind !== "list") return { ...shown, value: variable.value }
  const { source: from, all, selected } = variable
  return {
    ...shown,
    // As an older client sends a pick.
    ...(selected !== "all" &&
      selected.length === 1 && { value: selected[0].value }),
    source: {
      type: from.type,
      ...(from.type === "query"
        ? {
            query: from.query,
            label_column: from.labelColumn,
            regex: from.regex,
          }
        : { entries: from.entries }),
    },
    sort: variable.sort,
    multi: variable.multi,
    include_all: variable.includeAll,
    all,
    selected,
  }
}

// The fields of `sent` that are not in storage. Null asks for nothing.
const lostFields = (sent: unknown, stored: unknown, path = ""): string[] => {
  if (sent == null || isEqual(sent, stored)) return []
  if (typeof sent !== "object" || typeof stored !== "object" || !stored)
    return [path]
  if (Array.isArray(sent) && sent.length !== (stored as unknown[]).length)
    return [path]
  return Object.entries(sent).flatMap(([key, value]) =>
    lostFields(value, (stored as Wire)[key], path ? `${path}.${key}` : key),
  )
}

// The fields that `sent` leaves out or null, and that are not as they were.
const movedFields = (sent: Wire, stored: Wire, before: Wire): string[] =>
  Object.keys(before).filter(
    (key) => sent[key] == null && !isEqual(stored[key], before[key]),
  )

// A field of a list that asks a Fixed variable or a Textbox for nothing.
const isIdle = (value: unknown) =>
  isEqual(value, false) ||
  isEqual(value, []) ||
  isEqual(value, { mode: "list", value: null })

// The same picks each run: a linear congruential generator.
let seed = 611
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const oneOf = <T>(items: readonly T[]): T =>
  items[Math.floor(random() * items.length)]

const scalars = states.filter(({ kind }) => kind !== "list")
const lists = states.filter(({ kind }) => kind === "list")
// A list that has something in every field of its source.
const labelled = lists.find(
  (list) => list.kind === "list" && "labelColumn" in list.source,
)!

describe("one change to a saved variable", () => {
  it.each(
    Object.entries(changes).map(([title, change]) => ({
      title,
      change,
      sample: [oneOf(scalars), oneOf(lists), labelled],
    })),
  )("$title is stored as sent or refused", async ({ change, sample }) => {
    const wrong = new Set<string>()
    for (const saved of sample) {
      const fail = (what: string) =>
        wrong.add(`${what} | ${describeState(saved)}`)
      // The rest of the variable is null, or sent back as it was read.
      for (const echo of [false, true]) {
        const outcomes: { refused: boolean; stored: NotebookVariable }[] = []
        for (const { surface, read } of surfaces) {
          // Given one saved variable
          await surface.seed([saved])
          const sent = {
            ...(echo ? (await surface.read(read))[0] : { name: saved.name }),
            ...change,
          } as Wire

          // When an agent changes one thing
          const { refused, message } = await surface.write([sent], read)
          const [stored] = await surface.stored()
          outcomes.push({ refused, stored })

          // Then a refusal names the variable and leaves it as it was
          if (refused) {
            if (!isEqual(stored, saved)) fail("refused, but changed")
            if (!/variables\[0\]|Variable v\d+/.test(message))
              fail(`refused without a name: ${message}`)
            continue
          }
          // Or what was sent is stored, and the rest as it was. Which one it
          // is when a kind changes and the old fields are sent along is open.
          const held = holds(stored)
          const lost = lostFields(sent, { ...held, name: saved.name })
            .filter((path) => path !== "authored")
            .filter((path) => !isIdle(sent[path.split(".")[0]]))
            // An empty value beside a selection asks for nothing.
            .filter((path) => !(path === "value" && sent.value === ""))
          if (lost.length > 0 && !(echo && change.kind))
            fail(`not stored: ${lost.join()}`)
          const before = holds(saved)
          const moved = movedFields(sent, held, before).filter(
            (key) =>
              stored.kind === saved.kind &&
              !(key === "value" && sent.selected != null) &&
              !(key === "selected" && sent.value != null) &&
              // Without All, a kept All becomes an empty selection.
              !(key === "selected" && sent.include_all === false),
          )
          // The same inside a source, as long as its type stays.
          const [from, to] = [before.source, held.source] as (Wire | null)[]
          if (sent.source && from && to && from.type === to.type)
            moved.push(...movedFields(sent.source as Wire, to, from))
          if (moved.length > 0) fail(`changed too: ${moved.join()}`)
        }
        // And both tools decide the same, with and without Read
        if (outcomes.some((outcome) => !isEqual(outcome, outcomes[0])))
          fail(
            `decided differently (${surfaces
              .map(({ tool, read }, i) =>
                [tool, read, outcomes[i].refused ? "refused" : "stored"].join(
                  " ",
                ),
              )
              .join(", ")})`,
          )
      }
    }
    expect([...wrong]).toEqual([])
  })

  it.each(surfaces)(
    "$tool keeps the mark of a value sent back with authored: null (Read: $read)",
    async ({ surface, read }) => {
      // Given a value its author shares. The schema says of `authored`: "Leave
      // null when keeping a value from a snapshot."
      const saved: NotebookVariable = {
        name: "x",
        kind: "text",
        value: "1",
        valueAuthored: true,
      }
      await surface.seed([saved])

      // When an agent keeps the value and adds a label
      const answer = await surface.write(
        [{ name: "x", value: "1", label: "X" }],
        read,
      )

      // Then the value is still shown
      expect(answer.refused, answer.message).toBe(false)
      expect(await surface.stored()).toEqual([{ ...saved, label: "X" }])
    },
  )

  it.each(surfaces)(
    "$tool preserves scalar value and authorship across expression <-> text conversions (Read: $read)",
    async ({ surface, read }) => {
      // Given hidden and authored scalars plus an authored blank textbox
      const hiddenExpression: NotebookVariable = {
        name: "hiddenExpr",
        kind: "expression",
        value: "'NYSE'",
      }
      const hiddenText: NotebookVariable = {
        name: "hiddenTxt",
        kind: "text",
        label: "Hidden",
        value: "'NASDAQ'",
      }
      const authoredExpression: NotebookVariable = {
        name: "authoredExpr",
        kind: "expression",
        value: "'LSE'",
        valueAuthored: true,
      }
      const authoredText: NotebookVariable = {
        name: "authoredTxt",
        kind: "text",
        label: "Authored",
        value: "'CME'",
        valueAuthored: true,
      }
      const blankText: NotebookVariable = {
        name: "blankTxt",
        kind: "text",
        value: "",
        valueAuthored: true,
      }
      await surface.seed([
        hiddenExpression,
        hiddenText,
        authoredExpression,
        authoredText,
        blankText,
      ])
      const beforeRead = await surface.read(read)
      expect(beforeRead[0]).toMatchObject({ value: null, authored: null })
      expect(beforeRead[1]).toMatchObject({ value: null, authored: null })

      // When converting hidden scalars with value: null and authored scalars echoing value with authored null/omitted
      const converted = await surface.write(
        [
          {
            name: "hiddenExpr",
            kind: "text",
            value: null,
            authored: null,
          },
          {
            name: "hiddenTxt",
            kind: "expression",
            label: null,
            value: null,
            authored: null,
          },
          {
            name: "authoredExpr",
            kind: "text",
            value: "'LSE'",
            authored: null,
          },
          {
            name: "authoredTxt",
            kind: "expression",
            label: null,
            value: "'CME'",
          },
          { name: "blankTxt" },
        ],
        read,
      )

      // Then scalar values and authorship stay intact on storage and next read
      expect(converted.refused, converted.message).toBe(false)
      expect(await surface.stored()).toEqual([
        { name: "hiddenExpr", kind: "text", value: "'NYSE'" },
        { name: "hiddenTxt", kind: "expression", value: "'NASDAQ'" },
        {
          name: "authoredExpr",
          kind: "text",
          value: "'LSE'",
          valueAuthored: true,
        },
        {
          name: "authoredTxt",
          kind: "expression",
          value: "'CME'",
          valueAuthored: true,
        },
        blankText,
      ])
      const afterRead = await surface.read(read)
      expect(afterRead[0]).toMatchObject({
        kind: "text",
        value: null,
        authored: null,
      })
      expect(afterRead[1]).toMatchObject({
        kind: "expression",
        label: null,
        value: null,
        authored: null,
      })
      expect(afterRead[2]).toMatchObject({
        kind: "text",
        value: "'LSE'",
        authored: true,
      })
      expect(afterRead[3]).toMatchObject({
        kind: "expression",
        label: null,
        value: "'CME'",
        authored: true,
      })

      // And converting the authored blank textbox to expression with value: null is refused
      const blankConversion = await surface.write(
        [
          { name: "hiddenExpr" },
          { name: "hiddenTxt" },
          { name: "authoredExpr" },
          { name: "authoredTxt" },
          { name: "blankTxt", kind: "expression", value: null },
        ],
        read,
      )
      expect(blankConversion.refused).toBe(true)
      expect(blankConversion.message).toContain(
        "Variable blankTxt: Give the variable a value.",
      )
    },
  )

  it.each(surfaces)(
    "$tool refuses a non-empty label on an expression variable (Read: $read)",
    async ({ surface, read }) => {
      // Given a saved Fixed variable
      const saved = fixed("x")
      await surface.seed([saved])

      // When an agent sets a non-empty label on it or on a new default-kind variable
      const onSaved = await surface.write([{ name: "x", label: "X" }], read)
      const onNew = await surface.write(
        [{ name: "x" }, { name: "y", kind: null, label: "Y", value: "2" }],
        read,
      )

      // Then both calls are refused by index and leave storage unchanged
      expect(onSaved.refused).toBe(true)
      expect(onSaved.message).toContain(
        'variables[0] has label, which expression (Fixed) variables do not store; send label: null, or use kind: "text" or "list".',
      )
      expect(onNew.refused).toBe(true)
      expect(onNew.message).toContain(
        'variables[1] has label, which expression (Fixed) variables do not store; send label: null, or use kind: "text" or "list".',
      )
      expect(await surface.stored()).toEqual([saved])
    },
  )
})

// ── Names, and what an import can bring ───────────────────────────────────

const fixed = (name: string, value = "1"): NotebookVariable => ({
  name,
  kind: "expression",
  value,
  valueAuthored: true,
})
const HOUR = { from: "now-1h", to: "now" }

describe("a notebook with variables that no request can carry", () => {
  const cases: [string, NotebookSettings, NotebookVariable[]?][] = [
    ["a name that is no identifier", { variables: [fixed("bad-name")] }],
    ["a blank name", { variables: [fixed("")] }],
    // An earlier version let an agent store this pair. The first one is read
    // with a name of its own.
    [
      "names that differ in case",
      { variables: [fixed("Sym"), fixed("sym", "2")] },
      [fixed("Sym_2"), fixed("sym", "2")],
    ],
    ["a value with a comma", { variables: [fixed("x", "1, 2")] }],
    ["a reserved name", { variables: [fixed("timeFrom")] }],
    [
      "a reserved name and a time range",
      { variables: [fixed("timeFrom")], timeRange: HOUR },
    ],
  ]
  it.each(
    cases.flatMap(([state, settings, asRead = settings.variables]) =>
      [true, false].flatMap((read) =>
        (["read back", "null"] as const).map((variables) => ({
          state,
          settings,
          asRead,
          read,
          variables,
        })),
      ),
    ),
  )(
    "takes an edit of a cell with $state, variables $variables (Read: $read)",
    async ({ settings, asRead, read, variables }) => {
      // Given such a notebook
      await seedNotebook(settings)
      const state = await readNotebook(read)

      // When an agent names a cell and leaves the variables alone
      const { message, refused } = await applyNotebook(
        {
          variables: variables === "null" ? null : state.variables,
          ...(state.time_range ? { time_range: state.time_range } : {}),
          cells: [{ id: "c", preserve_value: true, name: "Named" }],
        },
        read,
      )

      // Then the cell has its name and the variables are as they were read
      expect(refused, message).toBe(false)
      const stored = await storedNotebook()
      expect(stored.cells[0].name).toBe("Named")
      expect(stored.settings).toEqual({ ...settings, variables: asRead })
    },
  )
})

describe("a name in a write", () => {
  const shared = [fixed("venue")]
  const local = [fixed("side"), fixed("Desk")]
  const cases: {
    tool: keyof typeof tools
    title: string
    saved?: NotebookVariable[]
    write: Wire[]
    // Why it is refused, or what is stored then.
    refusal?: string
    stored?: string[]
  }[] = [
    {
      tool: "apply_notebook_state",
      title: "of a new variable without a value",
      write: [{ name: "side" }, { name: "Desk" }, { name: "new" }],
      refusal: "no current value",
    },
    {
      tool: "apply_notebook_state",
      title: "that a shared one has",
      write: [{ name: "Venue", value: "1" }],
      refusal: "Venue",
    },
    {
      tool: "apply_notebook_state",
      title: "twice, in another case",
      write: [
        { name: "a", value: "1" },
        { name: "A", value: "2" },
      ],
      refusal: "Variable A",
    },
    {
      tool: "apply_notebook_state",
      title: "of a saved variable twice",
      write: [{ name: "side" }, { name: "Desk" }, { name: "SIDE", value: "2" }],
      refusal: "Variable SIDE: This variable is already defined",
    },
    {
      tool: "apply_notebook_state",
      title: "that the time range has",
      write: [{ name: "timeto", value: "1" }],
      refusal: '"timeto" is reserved for the notebook time range',
    },
    {
      tool: "apply_notebook_state",
      title: "with an @",
      write: [{ name: "@a", value: "1" }],
      refusal: '"@a" is not a valid QuestDB identifier',
    },
    {
      tool: "apply_notebook_state",
      title: "that is blank",
      write: [{ name: "", value: "1" }],
      refusal: '"" is not a valid QuestDB identifier',
    },
    {
      tool: "apply_notebook_state",
      title: "in another case",
      write: [{ name: "side" }, { name: "DESK" }],
      stored: ["side := 1", "DESK := 1"],
    },
    {
      tool: "apply_notebook_state",
      title: "for the later one of two that a file gave one name",
      saved: [fixed("x"), fixed("y", "@x + 1"), fixed("x", "10")],
      write: [{ name: "x_2" }, { name: "y" }, { name: "z", value: "10" }],
      stored: ["x_2 := 1", "y := @x_2 + 1", "z := 10"],
    },
    {
      tool: "apply_global_variables",
      title: "of a new variable without a value",
      write: [{ name: "venue" }, { name: "new" }],
      refusal: "no current value",
    },
    {
      tool: "apply_global_variables",
      title: "that a notebook has",
      write: [{ name: "venue" }, { name: "desk", value: "1" }],
      refusal: "desk",
    },
    {
      tool: "apply_global_variables",
      title: "twice, in another case",
      write: [
        { name: "a", value: "1" },
        { name: "A", value: "2" },
      ],
      refusal: "Variable A",
    },
    {
      tool: "apply_global_variables",
      title: "that the time range has",
      write: [{ name: "timeto", value: "1" }],
      refusal: '"timeto" is reserved for the notebook time range',
    },
    {
      tool: "apply_global_variables",
      title: "with an @",
      write: [{ name: "@a", value: "1" }],
      refusal: '"@a" is not a valid QuestDB identifier',
    },
    {
      tool: "apply_global_variables",
      title: "that is blank",
      write: [{ name: "", value: "1" }],
      refusal: '"" is not a valid QuestDB identifier',
    },
    {
      tool: "apply_global_variables",
      title: "in another case",
      write: [{ name: "VENUE" }],
      stored: ["VENUE := 1"],
    },
  ]
  it.each(cases.flatMap((c) => [true, false].map((read) => ({ ...c, read }))))(
    "$title through $tool (Read: $read)",
    async ({ tool, saved = local, write, refusal, stored, read }) => {
      // Given a shared variable and those of a notebook
      await seedShared(shared)
      await seedNotebook({ variables: saved })
      const definitions = async () =>
        (await tools[tool].stored()).map(
          (variable) =>
            `${variable.name} := ${variable.kind === "list" ? "" : variable.value}`,
        )
      const before = await definitions()

      // When an agent writes the name
      const answer = await tools[tool].write(write, read)

      // Then it is refused by name, or the variable has it and keeps its value
      expect(answer.refused, answer.message).toBe(refusal !== undefined)
      if (refusal) expect(answer.message).toContain(refusal)
      expect(await definitions()).toEqual(stored ?? before)
    },
  )
})

// ── What the answer says ──────────────────────────────────────────────────

describe("an answer without Read", () => {
  it.each(Object.entries(tools))(
    "of %s tells what a removed variable breaks, but not what a hidden value reads",
    async (_, surface) => {
      // Given a value and a pick that came from a click, so an agent without
      // Read sees neither. It sees the query of the list.
      const { valueAuthored: _mark, ...clicked } = fixed("clicked", "@a + 1")
      const list = plain(
        normalizeVariable({
          ...{ name: "picks", kind: "list", selected: [ONE] },
          source: { type: "query", query: "SELECT v FROM t WHERE v > @a" },
        })!,
      ) as ListVariable
      const all: ListVariable = {
        ...list,
        name: "all",
        includeAll: true,
        source: { type: "query", query: "SELECT v FROM t" },
        selected: "all",
      }
      const variables: NotebookVariable[] = [fixed("a"), clicked, list, all]
      await surface.seed(variables)

      // When the agent sends back what it read, without the first
      const [, ...kept] = await surface.read(false)
      const answer = await surface.write(kept, false)

      // Then it hears of the list alone, and of nothing it has not set
      expect(answer.refused, answer.message).toBe(false)
      expect(await surface.stored()).toEqual(variables.slice(1))
      const { variables: _all, ...told } = answer.body
      const text = JSON.stringify(told)
      expect(text).toContain("@a is not declared above this variable")
      expect(text).toContain('"picks"')
      expect(text).not.toContain("clicked")
      expect(text).not.toContain('"all"')
    },
  )

  const list = (fields: Partial<ListVariable>): Wire => ({
    name: "picks",
    kind: "list",
    include_all: true,
    source: source({ query: "SELECT v FROM gone" }),
    ...fields,
  })
  const cases: { title: string; name: string; write: Wire[] }[] = [
    {
      title: "a variable whose input the call removed",
      name: "b",
      write: [{ name: "b" }],
    },
    {
      title: "a variable the call moved above its input",
      name: "b",
      write: [{ name: "b" }, { name: "a" }],
    },
    // Its error needs Read, but the answer must not be the one of a good list.
    {
      title: "a list whose query was not checked",
      name: "picks",
      write: [{ name: "a" }, { name: "b" }, list({})],
    },
  ]
  it.each(
    cases.flatMap((c) =>
      Object.entries(tools).map(([tool, surface]) => ({ ...c, tool, surface })),
    ),
  )("of $tool names $title", async ({ surface, name, write }) => {
    // Given b, which reads a
    await surface.seed([fixed("a"), fixed("b", "@a + 1")])

    // When the call leaves a variable that cannot work, or was not checked
    const answer = await surface.write(write, false)

    // Then it is stored, and the answer names it
    expect(answer.refused, answer.message).toBe(false)
    const { variables: _, ...told } = answer.body
    expect(JSON.stringify(told)).toContain(`"${name}"`)
  })
})

describe("the values of a list", () => {
  const LOADED = {
    ...{ name: "picks", count: 1 },
    fetched_at: expect.any(Number) as number,
  }
  const cases: {
    title: string
    from: string
    // Its values are from before a refresh that failed, and it fails again.
    isOlder?: true
    told: Wire
    // What is wrong is not stored.
    read: Wire
  }[] = [
    { title: "that loads", from: "t", told: LOADED, read: LOADED },
    {
      title: "that is cut and left out NULL",
      from: "cut",
      told: { ...LOADED, truncated: true, nulls_skipped: true },
      read: { ...LOADED, truncated: true, nulls_skipped: true },
    },
    {
      title: "whose last refresh failed",
      from: "t",
      isOlder: true,
      told: { ...LOADED, last_refresh_error: "no answer" },
      read: {
        ...LOADED,
        last_refresh_error: "The last refresh failed. Its error is not stored.",
      },
    },
    {
      title: "that has none",
      from: "gone",
      told: { name: "picks", error: "no such table" },
      read: { name: "picks" },
    },
  ]
  it.each(
    cases.flatMap((c) =>
      Object.entries(tools).flatMap(([tool, surface]) =>
        (["all", []] as const).map((selected) => ({
          ...{ ...c, tool, surface, selected },
          pick: selected === "all" ? "All" : "nothing",
        })),
      ),
    ),
  )(
    "$title are told by $tool and by the next read, with $pick picked",
    async ({ surface, selected, from, isOlder, told, read }) => {
      // Given a list
      const list = {
        ...{ name: "picks", kind: "list", include_all: true, selected },
        source: source({ query: `SELECT v FROM ${from}` }),
      }
      await surface.seed([])
      if (isOlder) {
        await surface.write([list], true)
        await db.notebook_options.toCollection().modify({ stale: true })
        holdQuery = Promise.reject(new Error("no answer"))
        holdQuery.catch(() => undefined)
      }

      // When an agent writes it, and reads it
      const { body } = await surface.write([list], true)

      // Then both have the values, and the answer also has what is wrong. With
      // nothing picked, no value stands: a failed refresh is an error then.
      const { last_refresh_error: lost, ...values } = told
      const unpicked = {
        error: lost ?? "Select at least one value.",
        ...values,
      }
      expect(body.variable_values).toEqual([
        selected === "all" ? told : unpicked,
      ])
      expect(await surface.readValues(true)).toEqual([read])
      expect(await surface.readValues(false)).toBeUndefined()
    },
  )
})

describe("an answer about a shared variable", () => {
  const query = (sql: string, fields: Partial<ListVariable> = {}) =>
    plain(
      normalizeVariable({
        ...{ name: "s", kind: "list", includeAll: true, selected: "all" },
        source: { type: "query", query: sql },
        ...fields,
      })!,
    )
  const states: {
    state: string
    shared: NotebookVariable[]
    outcome: "is ready" | "waits" | "failed"
  }[] = [
    {
      state: "that is ready",
      shared: [query("SELECT v FROM t")],
      outcome: "is ready",
    },
    {
      state: "that waits for a time range",
      shared: [query("SELECT v FROM t WHERE ts IN @timeFilter")],
      outcome: "waits",
    },
    {
      state: "whose expression waits for a time range",
      shared: [fixed("s", "@timeFrom")],
      outcome: "waits",
    },
    {
      state: "with nothing picked",
      shared: [query("SELECT v FROM t", { includeAll: false, selected: [] })],
      outcome: "waits",
    },
    {
      state: "that reads a blank Textbox",
      shared: [
        { name: "blank", kind: "text", value: "" },
        query("SELECT v FROM t WHERE v > @blank"),
      ],
      outcome: "waits",
    },
    {
      state: "with a choice that waits, and another one picked",
      shared: [
        query("", {
          source: { type: "custom", entries: "1, @timeFrom" },
          selected: [ONE],
        }),
      ],
      outcome: "waits",
    },
    {
      state: "whose query fails",
      shared: [query("SELECT v FROM gone")],
      outcome: "failed",
    },
    {
      state: "that reads a name nothing defines",
      shared: [fixed("s", "@missing")],
      outcome: "failed",
    },
  ]
  // Next to `s` there is `next`, which reads it.
  const uses: {
    use: string
    cell?: Partial<NotebookCell>
    own?: NotebookVariable[]
    isRead: boolean
  }[] = [
    { use: "no cell", isRead: false },
    {
      use: "a Markdown cell",
      cell: { type: "markdown", value: "See @s" },
      isRead: false,
    },
    {
      use: "a cell that reads the notebook's own @s",
      cell: { value: "SELECT @s" },
      own: [fixed("s")],
      isRead: false,
    },
    { use: "a cell", cell: { value: "SELECT @S" }, isRead: true },
    {
      use: "a cell, through a shared one",
      cell: { value: "SELECT @next" },
      isRead: true,
    },
    { use: "a variable", own: [fixed("mine", "@s")], isRead: true },
    {
      use: "the query of a list",
      own: [query("SELECT v FROM t WHERE v = @s", { name: "mine" })],
      isRead: true,
    },
    {
      use: "a variable, through a shared one",
      own: [fixed("mine", "@next")],
      isRead: true,
    },
  ]

  it.each(states)(
    "$state tells of it where it matters",
    async ({ shared, outcome }) => {
      const wrong: string[] = []
      for (const { use, cell, own = [], isRead } of uses) {
        for (const read of [true, false]) {
          // Given it is used in one way, and its values are loaded
          await seedShared([...shared, fixed("next", "@s")])
          await tools.apply_global_variables.write(
            await tools.apply_global_variables.read(true),
            true,
          )
          await seedNotebook({ variables: own }, [{ ...SQL, ...cell }])

          // When an agent applies the notebook as it is
          const { refused, message, body } = await applyNotebook({}, read)
          if (refused) throw new Error(message)

          // Then a fault is told, and a wait only where something waits for it
          const isTold =
            read && (outcome === "failed" || (outcome === "waits" && isRead))
          const told = (body.variable_values ?? [])
            .map(({ name }) => name)
            .filter((name) => name !== "mine")
          if (told.includes("s") !== isTold || (!isTold && told.length > 0))
            wrong.push(`${use} (Read: ${read}): ${told.join() || "nothing"}`)
        }
      }
      expect(wrong).toEqual([])
    },
  )
})

it("the values of the chat context can be sent back as they are", async () => {
  // Given values with the signs that could form a tag
  const variables: NotebookVariable[] = [
    fixed("cond", "price < 5 AND size > 1"),
    {
      ...(states.find(({ kind }) => kind === "list") as ListVariable),
      name: "picks",
      selected: [{ value: "'<NA>'", label: "none" }],
      valueAuthored: true,
    },
  ]
  await seedNotebook({ variables })

  // When the context of a chat is written
  const lines = formatSnapshot((await buildSnapshot(1, true))!).split("\n")

  // Then it has no tag, and its JSON is the value
  const shown = (name: string) => {
    const line = lines.find((l) => l.trim().startsWith(`${name}:`))!
    expect(line).not.toMatch(/[<>]/)
    return JSON.parse(/("|\[).*("|\])/.exec(line)![0]) as unknown
  }
  expect(shown("cond")).toBe("price < 5 AND size > 1")
  expect(shown("picks")).toEqual(["'<NA>'"])
})

// ── What a write asks the server ──────────────────────────────────────────

describe("a list the write leaves alone", () => {
  const list: NotebookVariable = plain(
    normalizeVariable({
      name: "picks",
      kind: "list",
      source: { type: "query", query: "SELECT v FROM t" },
      includeAll: true,
      multi: true,
    })!,
  )
  it.each(surfaces)(
    "is not read again by $tool (Read: $read)",
    async ({ surface, read }) => {
      // Given a list whose values are loaded
      await surface.seed([list])
      await surface.write([{ name: "picks", label: "Picks" }], read)
      requests.length = 0

      // When another variable is added
      const answer = await surface.write(
        [{ name: "picks" }, { name: "other", value: "1" }],
        read,
      )

      // Then its query is not sent
      expect(answer.refused, answer.message).toBe(false)
      expect(requests.filter((sql) => sql.includes("FROM t"))).toEqual([])
      expect(await db.notebook_options.count()).toBe(1)
    },
  )

  describe("whose shared input changes while it is read", () => {
    const picks = {
      ...{ name: "picks", kind: "list", include_all: true },
      source: source({ query: "SELECT x FROM r WHERE x <= @n" }),
    }
    const applyMeanwhile = async (variables: Wire[]) => {
      let release: () => void = () => undefined
      holdQuery = new Promise((resolve) => (release = resolve))
      const answer = applyNotebook({
        variables,
        cells: [{ id: "c", preserve_value: true, view: "editor" }],
      })
      await vi.waitFor(() =>
        expect(requests.some((sql) => sql.includes("FROM r"))).toBe(true),
      )
      await db.notebook_globals.put({
        id: "globals",
        variables: [fixed("n", "2")],
        revision: 2,
      })
      release()
      return answer
    }

    it("is reported with the values that were stored", async () => {
      // Given a shared variable that a new list reads, and a slow server
      await seedShared([fixed("n")])
      await seedNotebook({}, [SQL])

      // When the shared variable changes while the list is read
      const { body } = await applyMeanwhile([picks])

      // Then the answer counts what is stored, not the read that was dropped
      const [stored] = await db.notebook_options.toArray()
      expect(stored.options).toHaveLength(2)
      expect(body.variable_values).toMatchObject([{ name: "picks", count: 2 }])
    })
  })
})

// ── What a closed notebook knows of its lists ─────────────────────────────

describe("the values of a list whose notebook is closed", () => {
  const list = (
    name: string,
    where: string,
    fields: Partial<ListVariable> = {},
  ) =>
    plain(
      normalizeVariable({
        ...{ name, kind: "list", multi: true, includeAll: true },
        selected: "all",
        source: {
          type: "query",
          query: `SELECT v FROM ${name}_rows WHERE ${where}`,
        },
        ...fields,
      })!,
    )
  const n = (value: string) => fixed("n", value)
  const DAY = { from: "now-1d", to: "now" }
  // What changes while the notebook is closed: a shared variable in another one,
  // the rest as a user leaves it before its lists are read.
  type State = NotebookSettings & { shared?: NotebookVariable[] }
  const cases: {
    title: string
    before: State
    after?: State
    // The lists that have no values then.
    without: string[]
    // Those that the next run reads, if these are others.
    asked?: string[]
  }[] = [
    {
      title: "go with a shared input",
      before: { shared: [n("1")], variables: [list("a", "v <= @n")] },
      after: { shared: [n("2")] },
      without: ["a"],
    },
    {
      title: "go with an input of a shared input",
      before: {
        shared: [n("1"), fixed("top", "@n + 0")],
        variables: [list("a", "v <= @top")],
      },
      after: { shared: [n("2"), fixed("top", "@n + 0")] },
      without: ["a"],
    },
    {
      title: "go with an input of the notebook",
      before: { variables: [n("1"), list("a", "v <= @n")] },
      after: { variables: [n("2"), list("a", "v <= @n")] },
      without: ["a"],
    },
    {
      title: "go with the time range",
      before: { timeRange: HOUR, variables: [list("a", "ts IN @timeFilter")] },
      after: { timeRange: DAY },
      without: ["a"],
    },
    {
      title: "go without a time range, which the list then waits for",
      before: { timeRange: HOUR, variables: [list("a", "ts IN @timeFilter")] },
      after: { timeRange: undefined },
      without: ["a"],
      asked: [],
    },
    {
      title: "go with those of the list above",
      before: {
        shared: [n("1")],
        variables: [list("a", "v <= @n"), list("b", "v IN @a")],
      },
      after: { shared: [n("2")] },
      without: ["a", "b"],
    },
    {
      title: "stay below a list whose picked value stays",
      before: {
        shared: [n("1")],
        variables: [
          list("a", "v <= @n", { selected: [ONE] }),
          list("b", "v IN @a"),
        ],
      },
      after: { shared: [n("2")] },
      without: ["a"],
    },
    {
      title: "stay above the list that reads the input",
      before: {
        shared: [n("1")],
        variables: [list("a", "true"), list("b", "v IN @a AND v <= @n")],
      },
      after: { shared: [n("2")] },
      without: ["b"],
    },
    {
      title: "go with the query",
      before: { variables: [list("a", "v < 5")] },
      after: { variables: [list("a", "v < 6")] },
      without: ["a"],
    },
    {
      title: "stay when nothing that the list reads changes",
      before: {
        timeRange: HOUR,
        shared: [n("1"), fixed("other")],
        variables: [list("a", "v <= @n")],
      },
      after: { timeRange: DAY, shared: [n("1"), fixed("other", "2")] },
      without: [],
    },
    // The dialog adds a field to a source when it is filled in, and a file can
    // have them in any order.
    {
      title: "stay when the fields of the source are in another order",
      before: {
        variables: [
          {
            ...list("a", "true"),
            source: {
              labelColumn: "v",
              query: "SELECT v FROM a_rows",
              type: "query",
            },
          } as ListVariable,
        ],
      },
      after: {
        variables: [
          list("a", "true", {
            source: {
              type: "query",
              query: "SELECT v FROM a_rows",
              labelColumn: "v",
            },
          }),
        ],
      },
      without: [],
    },
    // A file can bring a variable that hides a shared one.
    {
      title: "stay above a variable that hides the input",
      before: {
        shared: [n("1")],
        variables: [list("a", "v <= @n"), fixed("n", "@n + 1")],
      },
      without: [],
    },
  ]
  const store = async ({ shared, ...settings }: State) => {
    if (shared) await seedShared(shared)
    const { cells, settings: saved } = await storedNotebook()
    await seedNotebook({ ...saved, ...settings }, cells)
  }
  const readLists = async () => (await readNotebook()).variable_values

  it.each(cases)(
    "$title",
    async ({ before, after = {}, without, asked = without }) => {
      // Given lists that a run has loaded
      const run = () => call("run_cell", { buffer_id: 1, cell_id: "c" })
      await seedNotebook({}, [{ ...SQL, value: "SELECT @a, @b" }])
      await store(before)
      await run()
      const loaded = await readLists()
      expect(loaded).toEqual(
        before
          .variables!.filter(({ kind }) => kind === "list")
          .map(({ name }) => ({
            ...{ name, count: 1 },
            fetched_at: expect.any(Number) as number,
          })),
      )

      // When the settings change, or are changed back
      await store(after)
      const changed = await readLists()
      await store(before)
      const back = await readLists()

      // Then the values that are for other inputs are not told as those of now
      expect(changed).toEqual(
        loaded!.map((entry) =>
          without.includes(entry.name as string) ? { name: entry.name } : entry,
        ),
      )
      expect(back).toEqual(loaded)

      // And they are the ones that the next run reads again
      await store(after)
      requests.length = 0
      await run()
      expect(
        ["a", "b"].filter((name) =>
          requests.some((sql) => sql.includes(`FROM ${name}_rows`)),
        ),
      ).toEqual(asked)
    },
  )
})

// ── Settings of a cell and of a notebook ──────────────────────────────────

describe("a setting that can be null", () => {
  const DAY = { from: "now-1d", to: "now" }
  const guide = (value: number) => ({ type: "line", axis: "left", value })
  const saved = {
    formatVersion: 3,
    notebookMode: "preview",
    maximizedCellId: "c",
    settings: {
      layoutMode: "grid",
      layout: [{ i: "c", x: 0, y: 0, w: 6, h: 12 }],
      autoRefreshDefault: "10s",
      variables: [fixed("x")],
      timeRange: HOUR,
      chartSync: { crosshair: "line", zoom: true },
    },
    cells: [
      {
        ...SQL,
        type: "sql",
        name: "Named",
        mode: "draw",
        paneView: "result",
        topHeight: 200,
        topResized: true,
        bottomHeight: 400,
        bottomResized: true,
        autoRefresh: "5s",
        timeRange: { from: "now-7d", to: "now" },
        timeShift: "-1w",
        chartConfig: {
          xColumn: "a",
          fitXAxisToData: true,
          queries: [{ type: "scatter", yColumns: ["a"] }],
          leftAxis: { min: 0 },
          rightAxis: { min: 0 },
          horizontal: true,
          scatterColorScales: [{ column: "a", color: "blue" }],
          references: [guide(1)],
          singleQuery: 0,
        },
        highlightConfig: { identityColumns: ["a"], rules: [] },
        formats: { a: { kind: "number", decimals: 2 } },
        interactions: { click: { variable: "x", column: "a" } },
      },
    ],
  }

  // Where a setting is stored, whether the saved one stays when a call leaves it
  // out and when the call sends null, and a value, with what is stored of it.
  type Setting = {
    at: string
    staysWithout: boolean
    staysWithNull: boolean
    value: unknown
    stored: unknown
  }
  const rule =
    (staysWithout: boolean, staysWithNull: boolean) =>
    (at: string, value: unknown, stored = value): Setting => ({
      ...{ at, staysWithout, staysWithNull, value, stored },
    })
  const stays = rule(true, true)
  const nullClears = rule(true, false)
  const clears = rule(false, false)

  const cellTime = {
    time_range: nullClears("cells.0.timeRange", DAY),
    time_shift: nullClears("cells.0.timeShift", "-1d"),
  }
  const dimensions = {
    editor_height: stays("cells.0.topHeight", 150),
    result_height: stays("cells.0.bottomHeight", 500),
    view: stays("cells.0.paneView", "editor_result"),
  }
  const settings: Record<string, Record<string, Setting>> = {
    set_cell_time_range: cellTime,
    set_cell_dimensions: dimensions,
    set_cell_chart_config: {
      x_column: stays("cells.0.chartConfig.xColumn", "b"),
      fit_x_axis_to_data: stays(
        "cells.0.chartConfig.fitXAxisToData",
        false,
        null,
      ),
      queries: stays(
        "cells.0.chartConfig.queries",
        [{ type: "bar", y_columns: ["a"] }],
        [{ type: "bar", yColumns: ["a"] }],
      ),
      left_axis: stays("cells.0.chartConfig.leftAxis", { min: 1 }),
      right_axis: stays("cells.0.chartConfig.rightAxis", { min: 1 }),
      horizontal: stays("cells.0.chartConfig.horizontal", false, null),
      scatter_color_scales: stays("cells.0.chartConfig.scatterColorScales", [
        { column: "a", color: "red" },
      ]),
      references: stays("cells.0.chartConfig.references", [guide(2)]),
      single_query: stays("cells.0.chartConfig.singleQuery", -1, null),
    },
    apply_notebook_state: {
      layout_mode: stays("settings.layoutMode", "list"),
      auto_refresh_default: stays("settings.autoRefreshDefault", "1m"),
      maximized_cell_id: nullClears("maximizedCellId", "c"),
      notebook_mode: stays("notebookMode", "edit", null),
      variables: stays("settings.variables", []),
      time_range: nullClears("settings.timeRange", DAY),
      chart_sync: stays("settings.chartSync", { crosshair: "off", zoom: true }),
    },
    // The cells array is the complete desired list, so most of what it does not
    // say of a cell is cleared.
    "apply_notebook_state, a cell": {
      name: clears("cells.0.name", "Other"),
      type: stays("cells.0.type", "sql"),
      mode: stays("cells.0.mode", "draw"),
      auto_refresh: clears("cells.0.autoRefresh", "1m"),
      ...cellTime,
      ...dimensions,
      chart_config: clears(
        "cells.0.chartConfig",
        { x_column: "b", queries: [], left_axis: { min: 1 }, references: [] },
        // A chart that says nothing of fit_x_axis_to_data keeps the saved one.
        {
          xColumn: "b",
          queries: [],
          leftAxis: { min: 1 },
          fitXAxisToData: true,
        },
      ),
      grid: stays("settings.layout.0.x", { x: 6, y: 0, w: 6 }, 6),
      highlight_config: clears(
        "cells.0.highlightConfig",
        { identity_columns: ["b"], rules: [] },
        { identityColumns: ["b"], rules: [] },
      ),
      formats: clears(
        "cells.0.formats",
        [{ column: "b", kind: "number", decimals: 1 }],
        { b: { kind: "number", decimals: 1 } },
      ),
      interactions: clears("cells.0.interactions", {
        click: { variable: "x", column: "b" },
      }),
    },
  }

  const send = (tool: string, input: Wire) => {
    if (tool === "apply_notebook_state") return applyNotebook(input)
    if (tool === "apply_notebook_state, a cell")
      return applyNotebook({
        cells: [{ id: "c", preserve_value: true, ...input }],
      })
    return call(tool, { buffer_id: 1, cell_id: "c", ...input })
  }
  const valueAt = (notebook: unknown, path: string) =>
    path
      .split(".")
      .reduce((value, key) => (value as Wire | undefined)?.[key], notebook) ??
    null

  it("has its rule here if the tool takes several of them", () => {
    // Given what the published schemas let a call send as null
    const canBeNull = (properties: object) =>
      Object.entries(properties).flatMap(([name, schema]) =>
        new Ajv({ allowUnionTypes: true }).validate(schema as AnySchema, null)
          ? [name]
          : [],
      )
    const published: Record<string, string[]> = {}
    for (const { name, inputSchema } of aiTools) {
      if (!name.startsWith("set_") && name !== "apply_notebook_state") continue
      const { properties } = inputSchema
      const names = canBeNull(properties)
      if (names.length > 1) published[name] = names
      const { items } = (properties.cells ?? {}) as {
        items?: { properties: object }
      }
      // Without which cell it is, and where its text comes from.
      if (items)
        published[`${name}, a cell`] = canBeNull(items.properties).filter(
          (key) => !["id", "value", "preserve_value"].includes(key),
        )
    }

    // Then the table has each of them
    const sorted = (names: string[]) => [...names].sort()
    expect(
      Object.entries(settings).map(([tool, rules]) => [
        tool,
        sorted(Object.keys(rules)),
      ]),
    ).toEqual(
      expect.arrayContaining(
        Object.entries(published).map(([tool, names]) => [tool, sorted(names)]),
      ),
    )
  })

  it.each(
    Object.entries(settings).flatMap(([tool, rules]) => [
      { tool, sent: "none", input: {} as Wire },
      ...Object.entries(rules).flatMap(([name, { value }]) => [
        { tool, sent: `null for ${name}`, input: { [name]: null } },
        { tool, sent: `a value for ${name}`, input: { [name]: value } },
      ]),
    ]),
  )(
    "is stored as its rule says: $tool with $sent, and no other",
    async ({ tool, input }) => {
      // Given a notebook with every setting
      await seedNotebook({})
      await db.buffers.update(1, { notebookViewState: saved } as object)

      // When a call sends one of them, or none
      const { refused, message } = await send(tool, input)

      // Then those that it leaves out follow their rule too
      expect(refused, message).toBe(false)
      const notebook = await storedNotebook()
      const rules = Object.entries(settings[tool])
      expect(
        Object.fromEntries(
          rules.map(([name, { at }]) => [name, valueAt(notebook, at)]),
        ),
      ).toEqual(
        Object.fromEntries(
          rules.map(([name, { at, stored, staysWithout, staysWithNull }]) => {
            if (input[name] != null) return [name, stored]
            const stays = name in input ? staysWithNull : staysWithout
            return [name, stays ? valueAt(saved, at) : null]
          }),
        ),
      )
    },
  )
})

// ── Time ranges ───────────────────────────────────────────────────────────

describe("a time range", () => {
  const daysAgo = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString()
  // `isNew` is whether the time range form takes it.
  const ranges = [
    { title: "relative", range: HOUR, isNew: true },
    {
      title: "of a whole month",
      range: { from: "now-1M/M", to: "now-1M/M" },
      isNew: true,
    },
    {
      title: "without a zone",
      range: { from: "2025-01-01 10:00", to: "2025-01-01T11:00:00.123456" },
      isNew: true,
    },
    {
      title: "in the wrong order",
      range: { from: "now", to: "now-1h" },
      isNew: false,
    },
    {
      title: "without a length",
      range: { from: "now", to: "now" },
      isNew: false,
    },
    {
      title: "that ends in the future",
      range: { from: "now", to: daysAgo(-2) },
      isNew: false,
    },
    // Fine when it was picked, in the wrong order now.
    {
      title: "that time has turned around",
      range: { from: "now-1d", to: daysAgo(3) },
      isNew: false,
    },
  ]
  const time = { timeShift: "-1d" }
  const matrix = ranges.flatMap((range) =>
    [true, false].map((read) => ({ ...range, read })),
  )

  it.each(matrix)(
    "$title is taken back as it was read (Read: $read)",
    async ({ range, read }) => {
      // Given it is the range of the notebook and of a cell
      const cell = { ...SQL, ...time, timeRange: range }
      await seedNotebook({ timeRange: range }, [cell])
      const state = await readNotebook(read)
      const { time_range, time_shift } = state.cells![0]

      // When both are sent back
      const { refused, message } = await applyNotebook(
        {
          time_range: state.time_range,
          cells: [
            {
              ...{ id: "c", preserve_value: true, view: "editor" },
              ...{ time_range, time_shift },
            },
          ],
        },
        read,
      )

      // Then nothing changes
      expect(refused, message).toBe(false)
      const stored = await storedNotebook()
      expect(stored.settings).toEqual({ timeRange: range })
      expect(stored.cells[0]).toMatchObject({ ...time, timeRange: range })
    },
  )

  it.each(matrix)(
    "$title gets one decision from every tool that takes it (Read: $read)",
    async ({ range, isNew, read }) => {
      // Given a notebook without a range
      await seedNotebook({}, [SQL])
      await seedShared([])
      const kept = { id: "c", preserve_value: true, view: "editor" }

      // When it is set through each of them
      const answers = [
        await applyNotebook({ time_range: range, cells: [kept] }, read),
        await applyNotebook({ cells: [{ ...kept, time_range: range }] }, read),
        await call(
          "set_cell_time_range",
          { buffer_id: 1, cell_id: "c", time_range: range },
          read,
        ),
        await call(
          "apply_global_variables",
          { variables: [], expected_revision: 1, time_range: range },
          read,
        ),
      ]

      // Then it is stored or refused like in the form
      expect(answers.map(({ refused }) => !refused)).toEqual(
        answers.map(() => isNew),
      )
      const stored = await storedNotebook()
      const expected = isNew ? range : undefined
      expect(stored.settings?.timeRange).toEqual(expected)
      expect(stored.cells[0].timeRange).toEqual(expected)
    },
  )

  it.each([
    { time_range: { from: "", to: "" } },
    { time_range: { from: "x", to: "now" } },
    { time_shift: "" },
    { time_shift: "1d" },
    { time_shift: "-0d" },
  ])(
    "$time_range $time_shift is refused for a cell by both tools",
    async (cell) => {
      // Given
      await seedNotebook({}, [SQL])
      // When
      const answers = [
        await applyNotebook({
          cells: [{ id: "c", preserve_value: true, ...cell }],
        }),
        await call("set_cell_time_range", {
          buffer_id: 1,
          cell_id: "c",
          ...cell,
        }),
      ]
      // Then
      expect(answers.map(({ refused }) => refused)).toEqual([true, true])
      expect((await storedNotebook()).cells).toEqual([SQL])
    },
  )

  it.each(
    [undefined, { from: "now-7d", to: "now" }].flatMap((timeRange) =>
      [true, false].map((read) => ({
        timeRange,
        read,
        before: timeRange ? "with another range" : "without a range",
      })),
    ),
  )(
    "cannot be set next to a variable of its names, in a notebook $before (Read: $read)",
    async ({ timeRange, read }) => {
      // Given a variable from before the names were reserved
      const settings = {
        variables: [fixed("timeFrom")],
        ...(timeRange && { timeRange }),
      }
      await seedNotebook(settings)

      // When a call sets a range, with the variable or without a word of it
      const answers = [
        await applyNotebook(
          { time_range: HOUR, variables: [{ name: "timeFrom" }] },
          read,
        ),
        await applyNotebook({ time_range: HOUR }, read),
      ]

      // Then it is refused either way, until the call removes the variable
      expect(answers.map(({ refused }) => refused)).toEqual([true, true])
      expect((await storedNotebook()).settings).toEqual(settings)
      const { refused, message } = await applyNotebook(
        { time_range: HOUR, variables: [] },
        read,
      )
      expect(refused, message).toBe(false)
      expect((await storedNotebook()).settings).toEqual({
        variables: [],
        timeRange: HOUR,
      })
    },
  )

  it.each([true, false])(
    "refuses a value for a variable that it replaces (Read: %s)",
    async (read) => {
      // Given a range next to a variable that had one of its names before
      const settings = { variables: [fixed("timeFrom")], timeRange: HOUR }
      await seedNotebook(settings)

      // When an agent gives the variable a value, which no cell would get
      const { refused, message } = await applyNotebook(
        { variables: [{ name: "timeFrom", value: "now()" }] },
        read,
      )

      // Then it is told what to set
      expect(refused).toBe(true)
      expect(message).toContain("set time_range instead")
      expect((await storedNotebook()).settings).toEqual(settings)
    },
  )
})

// ── Click bindings ────────────────────────────────────────────────────────

describe("a click binding", () => {
  const cases: [string, string, NotebookSettings][] = [
    ["of a variable", "desk", { variables: [fixed("desk")] }],
    ["of a variable in another case", "desk", { variables: [fixed("Desk")] }],
    ["of a name nothing declares", "desk", {}],
    [
      "of an older variable timeFrom",
      "timeFrom",
      { variables: [fixed("timeFrom")] },
    ],
    ["of timeFrom, which nothing declares", "timeFrom", {}],
    [
      "of an older timeFrom that a range replaced",
      "timeFrom",
      { variables: [fixed("timeFrom")], timeRange: HOUR },
    ],
  ]
  it.each(
    cases.flatMap(([title, variable, settings]) =>
      ["a", undefined].flatMap((column) =>
        ["apply_notebook_state", "set_cell_interactions"].map((tool) => ({
          ...{ title, settings, tool, click: { variable, column } },
          part: column ? "with a column" : "without a column",
        })),
      ),
    ),
  )(
    "$title $part is taken back by $tool",
    async ({ settings, tool, click }) => {
      // Given a cell with the binding
      const cell = plain({ ...SQL, interactions: { click } })
      await seedNotebook(settings, [cell])
      const { interactions } = (await readNotebook()).cells![0]

      // When it is sent back
      const { refused, message } =
        tool === "apply_notebook_state"
          ? await applyNotebook({
              cells: [
                { id: "c", preserve_value: true, view: "editor", interactions },
              ],
            })
          : await call(tool, {
              ...{ buffer_id: 1, cell_id: "c" },
              ...(interactions as object),
            })

      // Then it stays
      expect(refused, message).toBe(false)
      expect((await storedNotebook()).cells[0].interactions).toEqual(
        cell.interactions,
      )
    },
  )
})
