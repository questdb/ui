// @vitest-environment jsdom
// What becomes of a change of a notebook, its variables or the shared ones:
// every kind of change x what else happens. Each case says what is stored, what
// is on screen and sent to the server, what the user or the agent who makes the
// change is told, and that the next changes are stored too. `expectedOf` holds
// the rules. Another browser tab is a write to the database, which is all that
// this tab sees of one.
import "fake-indexeddb/auto"
import { Dexie } from "dexie"
import React from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../src/test/renderWithRedux"
import { db } from "../../../src/store/db"
import { bufferStore, type Buffer } from "../../../src/store/buffers"
import type {
  NotebookCell,
  NotebookVariable,
  NotebookViewState,
} from "../../../src/store/notebook"
import { replaceNotebookGlobals } from "../../../src/store/notebookGlobals"
import type { StoreOutcome } from "../../../src/store/storeChange"
import { ToastContainer, toast } from "../../../src/components/Toast"
import { dispatchTool } from "../../../src/utils/tools/dispatch"
import {
  registerNotebookAgentDeps,
  signalUserEdit,
} from "../../../src/utils/notebooks/notebookAIBridge"
import { enqueueBufferTask } from "../../../src/utils/notebooks/notebookBufferQueue"
import { migratePersistedNotebookView } from "../../../src/utils/notebooks/notebookDexieView"
import { resolveHeadlessDeclareEntries } from "../../../src/utils/notebooks/notebookVariableOptions"
import type { Client } from "../../../src/utils/questdb/client"
import { QuestContext } from "../../../src/providers/QuestProvider"
import { QueryExecutionManager } from "../../../src/utils/questdb"
import { Type } from "../../../src/utils/questdb/types"
import {
  NotebookProvider,
  useNotebookActions,
  useNotebookVariablesState,
  type NotebookActions,
} from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { sanitizeBuffer } from "../../../src/scenes/Editor/Monaco/importTabs"
import { VariablesBar } from "../../../src/scenes/Editor/Notebook/variables/bar/VariablesBar"
import { VariablesDialog } from "../../../src/scenes/Editor/Notebook/variables/editor/VariablesDialog"
import {
  GlobalVariablesProvider,
  useGlobalVariablesActions,
  type GlobalVariablesActions,
} from "../../../src/scenes/Editor/Notebook/variables/globals/GlobalVariablesProvider"

vi.mock("../../../src/providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: (id: number, patch: Partial<Buffer>) =>
      bufferStore.update(id, patch),
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))

// ── The notebook ──────────────────────────────────────────────────────────
// Two cells; @desk, @side and @sym, a list of the symbols of @desk; and the
// shared @region.

const LIST = "SELECT v FROM t WHERE d = @desk"
const text = (name: string, value: string): NotebookVariable => ({
  name,
  kind: "text",
  value,
  valueAuthored: true,
})
const fixed = (name: string, value: string): NotebookVariable => ({
  name,
  kind: "expression",
  value,
  valueAuthored: true,
})
const variables: NotebookVariable[] = [
  text("desk", "'US'"),
  { name: "side", kind: "expression", value: "'BUY'" },
  {
    name: "sym",
    kind: "list",
    source: { type: "query", query: LIST },
    sort: "none",
    multi: false,
    includeAll: true,
    all: { mode: "list" },
    selected: "all",
  },
]
const region = text("region", "'EU'")
const HOUR = { from: "now-1h", to: "now" }

let ID = 8000
let actions: NotebookActions
let globals: GlobalVariablesActions
let pending = true
const Probe = () => {
  actions = useNotebookActions()
  globals = useGlobalVariablesActions()
  pending = useNotebookVariablesState().variablesPending
  return null
}

// A server that answers at once, or holds its answers until `answerAll`.
let holding = false
const held: (() => void)[] = []
const reads: string[] = []
const answer = <T,>(value: T, signal?: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    signal?.addEventListener("abort", () =>
      reject(new DOMException("Aborted", "AbortError")),
    )
    if (holding) held.push(() => resolve(value))
    else resolve(value)
  })
const answerAll = () => {
  holding = false
  held.splice(0).forEach((resolve) => resolve())
}
const isAsked = () => waitFor(() => expect(held).not.toHaveLength(0))
const quest = {
  validateQuery: (query: string, signal?: AbortSignal) =>
    answer({ query, columns: [], timestamp: -1 }, signal),
  queryRaw: (query: string, { variables = "" } = {}) => {
    reads.push(`${query} | ${variables}`)
    const name = /d = (@\w+)/.exec(query)?.[1]
    const desk =
      new RegExp(`${name} := '(\\w+)'`).exec(variables)?.[1] ?? "none"
    const dataset = [[`${desk}1`], [`${desk}2`]]
    const columns = [{ name: "v", type: "SYMBOL" }]
    return {
      queryId: "q",
      promise: answer({ type: Type.DQL, query, columns, dataset, count: 2 }),
    }
  },
  abort: () => undefined,
} as unknown as Client

const seed = async (cells?: NotebookCell[]) => {
  ID += 1
  await db.notebook_globals.put({
    id: "globals",
    variables: [region],
    revision: 1,
  })
  await db.buffers.put({
    id: ID,
    label: "Notebook",
    position: 0,
    value: "",
    notebookViewState: {
      cells: cells ?? [
        { id: "c", position: 0, value: "SELECT 1" },
        { id: "d", position: 1, value: "SELECT 2" },
      ],
      settings: { variables },
    },
  })
}
const pause = (ms = 5) => act(() => new Promise((r) => setTimeout(r, ms)))
const open = async ({ preview = false, dialog = false, bar = false } = {}) => {
  const initialState = migratePersistedNotebookView(
    (await db.buffers.get(ID))!.notebookViewState!,
  )
  const context = {
    questExecution: new QueryExecutionManager(),
    quest,
  } as unknown as React.ContextType<typeof QuestContext>
  const tree = renderWithRedux(
    <QuestContext.Provider value={context}>
      <ToastContainer />
      <GlobalVariablesProvider>
        <NotebookProvider
          bufferId={ID}
          initialState={initialState}
          preview={preview}
        >
          {dialog && <VariablesDialog />}
          {bar && <VariablesBar />}
          <Probe />
        </NotebookProvider>
      </GlobalVariablesProvider>
    </QuestContext.Provider>,
  )
  await waitFor(() => expect(pending).toBe(false))
  await pause()
  return tree
}
// Stores what waits for the debounce, as leaving the page does.
const flush = () =>
  act(async () => {
    window.dispatchEvent(new Event("pagehide"))
    await enqueueBufferTask(ID, () => undefined)
  })

// ── Storage ───────────────────────────────────────────────────────────────

const put = Reflect.get(IDBObjectStore.prototype, "put") as (
  ...args: unknown[]
) => IDBRequest<IDBValidKey>
/**
 * A browser without room, for anything or for the values of lists only. It
 * refuses the write, or accepts it and then aborts the transaction.
 */
const fillStorage = (
  refuses: "write" | "transaction" = "write",
  what: "all" | "list values" = "all",
) => {
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (what === "list values" && this.name !== "notebook_options")
      return put.apply(this, args)
    if (refuses === "write")
      throw new DOMException("The quota is exceeded.", "QuotaExceededError")
    const request = put.apply(this, args)
    const { transaction } = this
    queueMicrotask(() => transaction.abort())
    return request
  })
}
const freeStorage = () => vi.restoreAllMocks()

type Piece = "c" | "d" | "desk" | "side" | "range" | "region"
type State = Partial<Record<Piece, string>>

const stateOf = (
  { cells, settings = {} }: NotebookViewState,
  shared: NotebookVariable[],
): State => {
  const cell = (id: string) =>
    cells.find((other) => other.id === id)?.value ?? "deleted"
  const valueOf = (list: NotebookVariable[], name: string) => {
    const found = list.find((variable) => variable.name === name)
    return found && found.kind !== "list" ? found.value : "deleted"
  }
  return {
    c: cell("c"),
    d: cell("d"),
    desk: valueOf(settings.variables ?? [], "desk"),
    side: valueOf(settings.variables ?? [], "side"),
    range: settings.timeRange?.from ?? "none",
    region: valueOf(shared, "region"),
  }
}
const START: State = {
  c: "SELECT 1",
  d: "SELECT 2",
  desk: "'US'",
  side: "'BUY'",
  range: "none",
  region: "'EU'",
}
const storedView = async () => (await db.buffers.get(ID))?.notebookViewState
const sharedStored = async () =>
  (await db.notebook_globals.get("globals"))?.variables ?? []
const stored = async (): Promise<State | "deleted"> => {
  const view = await storedView()
  return view ? stateOf(view, await sharedStored()) : "deleted"
}
const shown = (): State =>
  stateOf(
    { cells: actions.getCellsSnapshot(), settings: actions.getSettings() },
    globals.getVariables(),
  )
// The values that the next run of a cell is sent.
const sent = () =>
  Object.fromEntries(
    actions.getDeclareEntries().map(({ name, value }) => [name, value]),
  )
const symbolsOf = (desk: string) => {
  const name = desk.replace(/'/g, "")
  return `('${name}1', '${name}2')`
}
const toasts = () =>
  screen.queryAllByRole("alert").map(({ textContent }) => textContent ?? "")

// What another browser tab stores.
const theyStore = async (theirs: State) => {
  if (theirs.region)
    await db.notebook_globals.put({
      id: "globals",
      variables: [text("region", theirs.region)],
      revision: 2,
    })
  const { settings = {}, cells, ...view } = (await storedView())!
  await db.buffers.update(ID, {
    notebookViewState: {
      ...view,
      cells: cells.map((cell) => {
        const value = theirs[cell.id as "c" | "d"]
        return value ? { ...cell, value } : cell
      }),
      settings: {
        ...settings,
        ...(theirs.range && { timeRange: { from: theirs.range, to: "now" } }),
        variables: settings.variables?.map((variable) => {
          const value = theirs[variable.name as "desk" | "side"]
          return value ? ({ ...variable, value } as NotebookVariable) : variable
        }),
      },
    },
  })
}

/**
 * Another tab changes the notebook in the instant after this one reads it, the
 * first time only or each time. It waits for the transaction of the read. So
 * its change comes after a write in the same one, and before any other.
 */
const changeAfterRead = (
  times: "once" | "always",
  change: (view: NotebookViewState) => NotebookViewState,
) => {
  const changes: Promise<unknown>[] = []
  vi.spyOn(bufferStore, "getById").mockImplementation((id) =>
    db.buffers.get(id).then((row) => {
      if (times === "always" || changes.length === 0)
        changes.push(
          // "!": the transaction of another tab is never part of this one's.
          db.transaction("rw!", db.buffers, async () => {
            const { notebookViewState: view } = (await db.buffers.get(ID))!
            await db.buffers.update(ID, { notebookViewState: change(view!) })
          }),
        )
      return row
    }),
  )
  return { allMade: () => Promise.all(changes) }
}

// ── Who makes the change ──────────────────────────────────────────────────

type Told = { ok: boolean; text: string }
const NOT_STORED = { ok: false, text: "" }
const withValue = (value: string) => (variable: NotebookVariable) =>
  ({ ...variable, value }) as NotebookVariable
// The bar: resolves with whether the pick is in use.
const pick = (change: Promise<boolean>): Promise<Told> =>
  change.then((inUse) => ({ ...NOT_STORED, ok: inUse }))
const pickRange = (signal?: AbortSignal): Promise<Told> =>
  actions.setTimeRange(HOUR, signal).then(
    () => ({ ok: true, text: "" }),
    (error: Error) => ({ ok: false, text: error.message }),
  )
// Apply in the Variables dialog, which tells the user by the outcome.
const apply = (
  local: State,
  shared: NotebookVariable[],
  { signal } = new AbortController(),
): Promise<StoreOutcome> =>
  actions.applyVariables(
    variables.map((variable) => {
      const value = local[variable.name as "desk" | "side"]
      return value ? withValue(value)(variable) : variable
    }),
    shared,
    signal,
    () => undefined,
  )
type Agent = (
  name: string,
  input: object,
  options?: { read?: boolean; signal?: AbortSignal },
) => Promise<Told>
const callAgent: Agent = async (name, input, { read = true, signal } = {}) => {
  const { content, is_error } = await dispatchTool(
    name,
    { buffer_id: ID, ...input },
    {} as Parameters<typeof dispatchTool>[2],
    () => undefined,
    { grantSchemaAccess: true, read, write: false },
    (query) => quest.validateQuery(query),
    signal,
  )
  return { ok: !is_error, text: content }
}
const wire = (values: State = {}) => [
  { name: "desk", kind: "text", value: values.desk ?? "'US'" },
  { name: "side", value: values.side ?? "'BUY'" },
  {
    name: "sym",
    kind: "list",
    source: { type: "query", query: LIST },
    include_all: true,
    all: { mode: "list" },
    selected: "all",
  },
]
const KEEP = [
  { id: "c", preserve_value: true },
  { id: "d", preserve_value: true },
]

type Change = {
  what: string
  who: "bar" | "dialog" | "agent"
  // What the change makes of the pieces, and what another tab makes of them.
  mine: State
  theirs: State
  // Is stored once the server has answered. A pick is stored at the click.
  waits: boolean
  // The one event to test. With the others it is as another change of this list.
  only?: Event["name"]
  make: (read: boolean, stop: AbortController) => Promise<Told>
}
const CHANGES: Change[] = [
  {
    what: "a pick",
    who: "bar",
    mine: { desk: "'UK'" },
    theirs: { desk: "'DE'" },
    waits: false,
    make: () => pick(actions.updateVariable("desk", withValue("'UK'"))),
  },
  {
    what: "a shared pick",
    who: "bar",
    mine: { region: "'US'" },
    theirs: { region: "'JP'" },
    waits: false,
    make: () => pick(globals.updateVariable("region", withValue("'US'"))),
  },
  {
    what: "the time range",
    who: "bar",
    mine: { range: "now-1h" },
    theirs: { range: "now-7d" },
    waits: false,
    make: (_, { signal }) => pickRange(signal),
  },
  {
    what: "a definition and a shared one",
    who: "dialog",
    mine: { desk: "'UK'", region: "'US'" },
    theirs: { region: "'JP'" },
    waits: true,
    make: (_, stop) =>
      apply({ desk: "'UK'" }, [withValue("'US'")(region)], stop).then(
        ({ kind }) => ({ ok: kind === "stored", text: kind }),
      ),
  },
  {
    what: "a definition",
    who: "dialog",
    mine: { desk: "'UK'" },
    theirs: { desk: "'DE'" },
    waits: true,
    only: "shared variables are replaced",
    make: (_, stop) =>
      apply({ desk: "'UK'" }, [region], stop).then(({ kind }) => ({
        ok: kind === "stored",
        text: kind,
      })),
  },
  {
    what: "cell text",
    who: "agent",
    mine: { c: "SELECT 'mine'" },
    theirs: { c: "SELECT 'theirs'" },
    waits: false,
    make: (read, { signal }) =>
      callAgent(
        "update_cell",
        { cell_id: "c", value: "SELECT 'mine'" },
        { read, signal },
      ),
  },
  {
    what: "a definition",
    who: "agent",
    mine: { desk: "'UK'" },
    theirs: { desk: "'DE'" },
    waits: true,
    make: (read, { signal }) =>
      callAgent(
        "apply_notebook_state",
        { variables: wire({ desk: "'UK'" }), cells: KEEP },
        { read, signal },
      ),
  },
  {
    what: "the time range",
    who: "agent",
    mine: { range: "now-1h" },
    theirs: { range: "now-7d" },
    waits: true,
    only: "another tab stored the same piece",
    make: (read, { signal }) =>
      callAgent(
        "apply_notebook_state",
        { time_range: HOUR, cells: KEEP },
        { read, signal },
      ),
  },
  {
    what: "a shared definition",
    who: "agent",
    mine: { region: "'US'" },
    theirs: { region: "'JP'" },
    waits: true,
    make: (read, { signal }) =>
      callAgent(
        "apply_global_variables",
        {
          variables: [{ name: "region", kind: "text", value: "'US'" }],
          expected_revision: 1,
        },
        { read, signal },
      ),
  },
]
// It changes nothing in the notebook.
const isShared = ({ mine }: Change) =>
  Object.keys(mine).every((piece) => piece === "region")

// ── What else happens ─────────────────────────────────────────────────────

type Event = {
  name:
    | "another tab stored the same piece"
    | "shared variables are replaced"
    | "storage is full"
    | "storage is full at the commit"
    | "storage has no room for list values"
    | "another tab closed the notebook"
    | "another tab deleted the notebook"
    | "the user leaves the notebook"
    | "the user closes its tab"
    | "the caller stops"
  // Before the change, or while the server checks it.
  when: "before" | "during"
  applies?: (change: Change, isOpen: boolean) => boolean
  happen: (
    change: Change,
    view: { stop: AbortController; leave: () => void },
  ) => unknown
}
const EVENTS: Event[] = [
  {
    name: "another tab stored the same piece",
    when: "before",
    // The console takes over shared variables as they are stored.
    applies: ({ mine }) => mine.region === undefined,
    happen: ({ theirs }) => theyStore(theirs),
  },
  {
    name: "another tab stored the same piece",
    when: "during",
    happen: ({ theirs }) => theyStore(theirs),
  },
  {
    name: "shared variables are replaced",
    when: "during",
    applies: ({ mine }) => mine.region === undefined,
    happen: () => theyStore({ region: "'JP'" }),
  },
  {
    name: "storage is full",
    when: "before",
    happen: () => fillStorage(),
  },
  {
    name: "storage is full at the commit",
    when: "before",
    applies: ({ who }) => who === "agent",
    happen: () => fillStorage("transaction"),
  },
  {
    name: "storage has no room for list values",
    when: "before",
    happen: () => fillStorage("write", "list values"),
  },
  {
    name: "another tab closed the notebook",
    when: "before",
    applies: (change) => !isShared(change),
    happen: () => db.buffers.update(ID, { archived: true }),
  },
  {
    name: "another tab closed the notebook",
    when: "during",
    applies: (change) => !isShared(change),
    happen: () => db.buffers.update(ID, { archived: true }),
  },
  {
    name: "another tab deleted the notebook",
    when: "before",
    applies: (change) => !isShared(change),
    happen: () => db.buffers.delete(ID),
  },
  {
    name: "the user leaves the notebook",
    when: "during",
    applies: (change, isOpen) =>
      isOpen && change.who !== "dialog" && !isShared(change),
    happen: (_, { leave }) => leave(),
  },
  {
    name: "the user closes its tab",
    when: "during",
    applies: (change, isOpen) =>
      isOpen && change.who !== "dialog" && !isShared(change),
    happen: async (_, { leave }) => {
      await db.buffers.update(ID, { archived: true })
      leave()
    },
  },
  {
    name: "the caller stops",
    when: "during",
    applies: ({ who }) => who !== "bar",
    happen: (_, { stop }) => stop.abort(),
  },
]

// ── What has to come of it ────────────────────────────────────────────────

type Expected = {
  // The pieces that differ from the start.
  stored: State | "deleted"
  // As `stored` if left out. Of an open notebook only.
  shown?: State
  ok: boolean
  told?: RegExp
  // The change is in use, and the next save has it.
  isSavedLater?: true
}
const UNCHANGED: State = {}

const expectedOf = (
  { who, mine, theirs }: Change,
  { name }: Event,
): Expected => {
  switch (name) {
    case "another tab stored the same piece":
      // Replacing the shared ones requires the revision that was read.
      if (theirs.region && who === "agent")
        return { stored: theirs, ok: false, told: /state_stale/ }
      if (theirs.region && who === "dialog")
        return { stored: theirs, ok: false, told: /^globals_changed$/ }
      // Of two tabs on the notebook itself, the last save wins.
      return { stored: mine, ok: true }

    // The values of the lists are read again, with the new ones.
    case "shared variables are replaced":
      return { stored: { ...mine, region: "'JP'" }, ok: true }

    case "storage is full":
    case "storage is full at the commit":
      // An agent is told so, also without Read, and never that Read is missing.
      // The notebook shows its change, and the next save has it.
      if (who === "agent")
        return {
          stored: UNCHANGED,
          ok: false,
          told: /persist_failed/,
          ...(!mine.region && { shown: mine, isSavedLater: true as const }),
        }
      if (mine.desk && who === "bar")
        return {
          stored: UNCHANGED,
          shown: mine,
          ok: true,
          told: /is in use but could not be saved/,
          isSavedLater: true,
        }
      return {
        stored: UNCHANGED,
        ok: false,
        told: who === "dialog" ? /^full/ : /could not be saved/,
      }

    // The values of a list are kept for the next time only. So the change is
    // stored, and nobody hears that it is not.
    case "storage has no room for list values":
      return { stored: mine, ok: true }

    // A user's edit goes into the closed notebook. An agent asks before it
    // opens one that the user closed.
    case "another tab closed the notebook":
      return who === "agent"
        ? { stored: UNCHANGED, ok: false, told: /"archived"/ }
        : { stored: mine, ok: true }

    case "another tab deleted the notebook":
      return {
        stored: "deleted",
        shown: UNCHANGED,
        ok: false,
        told: /deleted|no longer available/,
      }

    // An agent's edit is made in the notebook that is not on screen any more.
    case "the user leaves the notebook":
      return { stored: mine, ok: true }
    case "the user closes its tab":
      return { stored: UNCHANGED, ok: false, told: /"archived"/ }

    case "the caller stops":
      return { stored: UNCHANGED, ok: false }
  }
}

const differences = (state: State | "deleted") =>
  state === "deleted"
    ? state
    : Object.fromEntries(
        Object.entries(state).filter(
          ([piece, value]) => START[piece as Piece] !== value,
        ),
      )

beforeEach(async () => {
  await db.open()
  await Promise.all([
    db.buffers.clear(),
    db.notebook_globals.clear(),
    db.notebook_options.clear(),
  ])
  holding = false
  held.length = 0
  reads.length = 0
  toast.dismiss?.()
  registerNotebookAgentDeps({ getQuest: () => quest })
})
afterEach(() => {
  freeStorage()
})

type Case = { change: Change; event: Event; isOpen: boolean; read: boolean }
const CASES = CHANGES.flatMap((change) =>
  EVENTS.filter(
    ({ name, when }) =>
      (when === "before" || change.waits) && (change.only ?? name) === name,
  ).flatMap((event) =>
    (change.who === "agent" ? [true, false] : [true])
      .filter((isOpen) => event.applies?.(change, isOpen) ?? true)
      .flatMap((isOpen) =>
        (change.who === "agent" && event.name === "storage is full"
          ? [true, false]
          : [true]
        ).map((read): [string, Case] => [
          `${change.what}, by ${
            change.who === "agent"
              ? `an agent ${read ? "with" : "without"} Read on ${isOpen ? "an open" : "a closed"} notebook`
              : `the user (${change.who})`
          }, when ${event.name} (${event.when})`,
          { change, event, isOpen, read },
        ]),
      ),
  ),
)

describe("stores a change and tells what came of it", () => {
  it.each(CASES)("%s", async (_, { change, event, isOpen, read }) => {
    // Given a notebook, open here or not
    await seed()
    const tree = isOpen ? await open() : undefined
    let isLeft = !isOpen
    const leave = () => {
      isLeft = true
      tree?.unmount()
    }
    const stop = new AbortController()
    const happen = () =>
      act(async () => {
        await event.happen(change, { stop, leave })
      })
    if (event.when === "before") await happen()

    // When the change is made, and something else happens
    holding = event.when === "during"
    let making!: Promise<Told>
    act(() => {
      making = change.make(read, stop)
    })
    if (event.when === "during") {
      await isAsked()
      await happen()
      act(answerAll)
    }
    let told!: Told
    await act(async () => {
      told = await making
    })
    if (isOpen) await flush()

    // Then it is stored, shown and told as it should be
    const expected = expectedOf(change, event)
    const heard = [told.text, ...toasts()].join("\n")
    expect({
      stored: differences(await stored()),
      ok: told.ok,
      ...(!isLeft && { shown: differences(shown()) }),
    }).toEqual({
      stored: expected.stored,
      ok: expected.ok,
      ...(!isLeft && { shown: expected.shown ?? expected.stored }),
    })
    if (expected.told) expect(heard).toMatch(expected.told)
    else if (isOpen) expect(toasts()).toEqual([])
    if (!expected.ok) expect(heard).not.toMatch(/Read permission/)

    // And a cell that runs now gets the values of what is shown
    if (isLeft || /closed|deleted/.test(event.name)) return
    const { desk, side } = shown()
    expect(sent()).toMatchObject({
      region: shown().region,
      desk,
      side,
      sym: symbolsOf(desk!),
    })

    // And the next changes are stored, with one that storage refused
    freeStorage()
    await act(async () => {
      await actions.updateVariable("side", withValue("'NEXT'"))
      actions.updateCell("d", { value: "SELECT 'next'" })
    })
    await flush()
    expect(differences(await stored())).toEqual({
      ...(expected.stored as State),
      ...(expected.isSavedLater && change.mine),
      side: "'NEXT'",
      d: "SELECT 'next'",
    })
  })
})

// ── Sequences ─────────────────────────────────────────────────────────────

const typeC = (value: string) => () => {
  actions.updateCell("c", { value })
  return flush()
}
const pickDesk = () => actions.updateVariable("desk", withValue("'UK'"))
const pickSide = () => actions.updateVariable("side", withValue("'SELL'"))
const agentSetsRange = () =>
  callAgent("apply_notebook_state", { time_range: HOUR, cells: KEEP })
const agentSetsBoth = () =>
  callAgent("apply_notebook_state", {
    variables: wire({ desk: "'UK'" }),
    time_range: HOUR,
    cells: KEEP,
  })
it.each<[string, (() => unknown)[], State, RegExp[]]>([
  [
    "a range an agent set with full storage, after a pick",
    [fillStorage, agentSetsRange, freeStorage, pickSide],
    { range: "now-1h", side: "'SELL'" },
    [],
  ],
  [
    "all that was typed, picked and set by an agent with full storage",
    [
      fillStorage,
      typeC("SELECT 11"),
      agentSetsBoth,
      pickSide,
      typeC("SELECT 111"),
    ],
    { c: "SELECT 111", side: "'SELL'", desk: "'UK'", range: "now-1h" },
    [/could not be saved/],
  ],
])("stores %s", async (_, steps, expected, told) => {
  // Given an open notebook in a browser whose storage fills up
  await seed()
  await open()

  // When the steps are taken, and two edits follow with room to save them
  for (const step of steps)
    await act(async () => {
      await step()
      await enqueueBufferTask(ID, () => undefined)
    })
  freeStorage()
  for (const value of ["SELECT 22", "SELECT 222"]) {
    act(() => actions.updateCell("d", { value }))
    await flush()
  }

  // Then no change is lost without a word, and none is told twice
  expect(differences(await stored())).toEqual({ ...expected, d: "SELECT 222" })
  expect(toasts()).toEqual(
    told.map((message) => expect.stringMatching(message) as string),
  )
})

// ── Moments ───────────────────────────────────────────────────────────────

it("does not store a pick in the preview of a closed notebook", async () => {
  // Given the preview of a closed notebook, which is never saved
  await seed()
  await db.buffers.update(ID, { archived: true })
  await open({ preview: true })
  reads.length = 0

  // When the user picks a value in it
  await act(async () => {
    await pickDesk()
  })

  // Then it is told, and neither stored nor used
  expect(toasts()).toEqual(["Notebook is no longer available."])
  expect(reads).toEqual([])
  expect(await stored()).toEqual(START)
  expect(shown()).toEqual(START)
})

it("keeps what another tab stores between the read and the write of an agent's edit", async () => {
  // Given a closed notebook that an agent edits
  await seed()

  // When another tab adds a variable in the instant after each read of the
  // notebook, as Copy to those notebooks does
  let copies = 0
  const otherTab = changeAfterRead("always", (view) => ({
    ...view,
    settings: {
      variables: [...view.settings!.variables!, text(`copy${++copies}`, "1")],
    },
  }))
  const told = await callAgent("update_cell", {
    cell_id: "c",
    value: "SELECT 'mine'",
  })
  await otherTab.allMade()

  // Then all of it is stored
  expect(told.ok).toBe(true)
  expect(copies).toBeGreaterThan(0)
  const { cells, settings } = (await storedView())!
  expect(cells[0].value).toBe("SELECT 'mine'")
  expect(settings?.variables).toHaveLength(variables.length + copies)
})

it("records no run on SQL that another tab writes as the run ends", async () => {
  // Given a run of a cell in a closed notebook, whose rows are on their way
  await seed()
  holding = true
  const running = callAgent("run_cell", { cell_id: "c" })
  await vi.waitFor(() => expect(held).not.toHaveLength(0))

  // When another tab replaces the cell between the read and the write of what
  // came of the run
  const theirs: NotebookCell = {
    id: "c",
    position: 0,
    value: "SELECT 'theirs'",
  }
  const otherTab = changeAfterRead("once", (view) => ({
    ...view,
    cells: view.cells.map((cell) => (cell.id === "c" ? theirs : cell)),
  }))
  answerAll()
  await running
  await otherTab.allMade()

  // Then their cell is stored, without the outcome of the other SQL
  expect((await storedView())!.cells[0]).toEqual(theirs)
})

it("refuses an agent's range for a closed notebook in which another tab adds a variable of its name", async () => {
  // Given an agent's time range that waits for the server
  await seed()
  holding = true
  const making = agentSetsRange()
  await isAsked()

  // When another tab stores a variable that the range would hide
  const theirs = [...variables, fixed("timeFrom", "'2025-01-01'")]
  await db.buffers.update(ID, {
    "notebookViewState.settings.variables": theirs,
  })
  answerAll()

  // Then the agent is told its name, and no range is set
  expect(await making).toEqual({
    ok: false,
    text: expect.stringMatching(
      /timeFrom is reserved for the notebook time/,
    ) as string,
  })
  expect((await storedView())!.settings).toEqual({ variables: theirs })
})

it.each([true, false])(
  "sends the values that a run in a closed notebook read, with room to keep them: %s",
  async (room) => {
    // Given a closed notebook whose list has no values yet
    await seed()
    if (!room) fillStorage("write", "list values")

    // When a run resolves its variables
    const { entries } = await resolveHeadlessDeclareEntries({
      bufferId: ID,
      quest,
      settings: { variables },
      globals: { variables: [region], revision: 1 },
      signal: new AbortController().signal,
      sql: "SELECT @sym",
    })

    // Then it is sent them, and they are kept if they fit
    expect(entries.find(({ name }) => name === "sym")?.value).toBe(
      symbolsOf("'US'"),
    )
    expect(await db.notebook_options.count()).toBe(room ? 1 : 0)
  },
)

it("uses the values of an agent's change that is stopped once it is on screen", async () => {
  // Given an agent's change of @desk, which the list depends on
  await seed()
  await open()

  // When the call is stopped as the change is written
  const stop = new AbortController()
  const onWrite = () => stop.abort()
  db.buffers.hook("updating", onWrite)
  await act(async () => {
    await callAgent(
      "apply_notebook_state",
      { variables: wire({ desk: "'UK'" }), cells: KEEP },
      { signal: stop.signal },
    )
  })
  db.buffers.hook("updating").unsubscribe(onWrite)
  await flush()

  // Then the notebook, its list and storage agree
  expect(differences(await stored())).toEqual({ desk: "'UK'" })
  expect(shown().desk).toBe("'UK'")
  expect(sent()).toMatchObject({ desk: "'UK'", sym: symbolsOf("'UK'") })
})

const openDialog = async () => {
  fireEvent.click(screen.getByRole("button", { name: /^Variables/ }))
  return screen.findByRole("dialog")
}
// Sets a value in the Variables dialog.
const applyInDialog = async (name: string, value: string) => {
  const dialog = await openDialog()
  fireEvent.click(within(dialog).getByText(name))
  fireEvent.change(within(dialog).getByLabelText("Value"), {
    target: { value },
  })
  fireEvent.click(screen.getByRole("button", { name: "Apply" }))
  return dialog
}

it("says in the dialog why an Apply is not stored", async () => {
  // Given a browser without room
  await seed()
  await open({ dialog: true })
  fillStorage()

  // When the user applies a value
  const dialog = await applyInDialog("@side", "'SELL'")

  // Then the dialog stays open with the reason, and nothing is changed
  expect(
    await within(dialog).findByText(/^The change could not be saved/),
  ).toBeVisible()
  expect(shown()).toEqual(START)
})

it("changes a shared variable while another notebook hides a different one", async () => {
  // Given a notebook that came with its own @region
  await seed()
  const own = [text("region", "'XX'")]
  const imported = 7001
  await db.buffers.put({
    id: imported,
    label: "Imported",
    position: 1,
    value: "",
    notebookViewState: { cells: [], settings: { variables: own } },
  })
  const zone: NotebookVariable = {
    name: "zone",
    kind: "expression",
    value: "'A'",
  }
  await replaceNotebookGlobals([region, zone], 1)
  await open({ dialog: true })

  // When the user changes @zone only
  await applyInDialog("@zone", "'B'")
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  // Then it is stored, and the other notebook keeps its variable
  expect(await sharedStored()).toMatchObject([region, { value: "'B'" }])
  expect(
    (await db.buffers.get(imported))?.notebookViewState?.settings?.variables,
  ).toEqual(own)
})

it("does not make a clicked name both a shared and a notebook variable", async () => {
  // Given a notebook without a @venue
  await seed()
  await open()

  // When a click declares it in the moment in which another tab stores a shared
  // one, which this tab has not noticed
  await act(async () => {
    const storing = replaceNotebookGlobals([region, text("venue", "'S'")], 1)
    actions.setVariableValues({ desk: "'UK'", venue: "'X'" })
    await storing
  })

  // Then the user is asked to click again, and the notebook has none of its own
  await waitFor(() =>
    expect(toasts()).toEqual([
      expect.stringContaining("Global variables changed at the same time"),
    ]),
  )
  const names = variables.map(({ name }) => name)
  const own = (await storedView())!.settings!.variables!
  expect(own.map(({ name }) => name)).toEqual(names)
  expect(actions.getVariables()!.map(({ name }) => name)).toEqual(names)
})

it("runs a cell at once while a shared pick that it does not use is checked", async () => {
  // Given a pick of @region that waits for the server
  await seed([{ id: "c", position: 0, value: "SELECT @side" }])
  await open()
  holding = true
  act(() => {
    void globals.updateVariable("region", withValue("upper('us')"))
  })
  await isAsked()
  reads.length = 0

  // When the user runs a cell that reads @side only
  act(() => {
    void actions.runCell("c")
  })

  // Then it is sent
  await waitFor(() =>
    expect(reads.map((read) => read.split(" | ")[0])).toEqual(["SELECT @side"]),
  )
  await act(async () => {
    answerAll()
    await new Promise((r) => setTimeout(r, 10))
  })
})

// ── A name that a file defines twice ──────────────────────────────────────

// Two of @desk, and below each a list of its symbols.
const REPEATED = ["'US'", "'UK'"].flatMap((desk) => [
  text("desk", desk),
  variables.at(-1)!,
])

it.each([
  [
    "a file brings now",
    (notebook: Omit<Buffer, "id">) =>
      sanitizeBuffer({ ...notebook }, [region]).buffer,
  ],
  ["was stored with a name twice", (notebook: Omit<Buffer, "id">) => notebook],
])("tells two of a name apart in a notebook that %s", async (_, received) => {
  // Given such a notebook, with a cell that reads both names
  await seed([{ id: "c", position: 0, value: "SELECT @desk, @sym" }])
  const view = { ...(await storedView())!, settings: { variables: REPEATED } }
  const { id: _id, ...notebook } = (await db.buffers.get(ID))!
  await db.buffers.put({
    ...received({ ...notebook, notebookViewState: view }),
    id: ID,
  })
  const fields = () =>
    screen
      .getAllByRole<HTMLInputElement>("textbox")
      .map(({ value, labels }) => `${labels![0].textContent} ${value}`)
  const run = async () => {
    await act(async () => {
      await actions.runCell("c")
    })
    return reads.at(-1)
  }
  const read = (desk: string) =>
    [
      "SELECT @desk, @sym | @region := 'EU'",
      `@desk_2 := 'US'\n, @sym_2 := ${symbolsOf("'US'")}`,
      `@desk := ${desk}\n, @sym := ${symbolsOf(desk)}`,
    ].join("\n, ")

  // When the user opens it and runs the cell
  const tree = await open({ bar: true })

  // Then the bar has a field for each, and the cell reads the last ones
  expect(fields()).toEqual(["@region 'EU'", "@desk_2 'US'", "@desk 'UK'"])
  expect(await run()).toBe(read("'UK'"))

  // When the user types another value, and opens the notebook again
  fireEvent.change(screen.getByLabelText("@desk"), {
    target: { value: "'DE'" },
  })
  await act(async () => {
    fireEvent.blur(screen.getByLabelText("@desk"))
    await enqueueBufferTask(ID, () => undefined)
  })
  tree.unmount()
  await open({ bar: true })

  // Then only the last one has it, and each list has kept its own values
  expect(fields()).toEqual(["@region 'EU'", "@desk_2 'US'", "@desk 'DE'"])
  expect(await run()).toBe(read("'DE'"))
  expect(
    (await db.notebook_options.where("owner").equals(`buffer:${ID}`).toArray())
      .map(({ name, options }) => `${name}: ${options[0].value}`)
      .sort(),
  ).toEqual(["sym: 'DE1'", "sym_2: 'US1'"])
})

// ── An open notebook that saves something else ────────────────────────────

// Holds the saves of the notebook back, as a slow browser storage does.
const holdSaves = () => {
  let release!: () => void
  const isReleased = new Promise<void>((resolve) => {
    release = resolve
  })
  void enqueueBufferTask(ID, () => isReleased)
  return release
}

it.each<[string, State, () => Promise<Told>]>([
  [
    "a cell",
    { d: "SELECT 'agent'" },
    () => callAgent("update_cell", { cell_id: "d", value: "SELECT 'agent'" }),
  ],
  [
    "a cell and a definition",
    { d: "SELECT 'agent'", desk: "'UK'" },
    () =>
      callAgent("apply_notebook_state", {
        variables: wire({ desk: "'UK'" }),
        cells: [KEEP[0], { id: "d", value: "SELECT 'agent'" }],
      }),
  ],
])(
  "keeps %s that an agent changes while the user edits another cell",
  async (_, mine, make) => {
    // Given an agent's change that waits for a save
    await seed()
    await open()
    const release = holdSaves()
    let making!: Promise<Told>
    await act(async () => {
      making = make()
      await new Promise((r) => setTimeout(r, 10))
    })

    // When the user types and changes the layout, which saves the document
    act(() => {
      actions.updateCell("c", { value: "SELECT 'typed'" })
      actions.updateSettings({ layoutMode: "grid" })
    })
    await act(async () => {
      release()
      await making
      await enqueueBufferTask(ID, () => undefined)
    })

    // Then all of it is stored, without another save
    expect((await making).ok).toBe(true)
    const all = { c: "SELECT 'typed'", ...mine }
    expect(differences(await stored())).toEqual(all)
    expect(differences(shown())).toEqual(all)
    expect((await storedView())!.settings!.layoutMode).toBe("grid")
  },
)

const typed = { value: "SELECT 'typed'" }
it.each<[Partial<NotebookCell>, string, Record<string, unknown>]>([
  [typed, "update_cell", { value: "SELECT 'agent'" }],
  [typed, "delete_cell", {}],
  // The time of a cell is one value, so its parts are not mixed.
  [{ timeRange: HOUR }, "set_cell_time_range", { time_shift: "-1d" }],
  [{ timeShift: "-1d" }, "set_cell_time_range", { time_range: HOUR }],
])(
  "keeps %j that the user sets in a cell while %s waits",
  async (users, tool, agents) => {
    // Given an agent's change of a cell that waits for a save
    await seed()
    await open()
    const release = holdSaves()
    let making!: Promise<Told>
    act(() => {
      making = callAgent(tool, { cell_id: "c", ...agents })
    })
    await pause()

    // When the user changes it
    act(() => {
      actions.updateCell("c", users)
      signalUserEdit(ID)
    })
    await act(async () => {
      release()
      await making
    })
    await flush()

    // Then the cell is as the user made it, and the agent has to look again
    expect(await making).toEqual({
      ok: false,
      text: expect.stringContaining("STATE_STALE") as string,
    })
    expect(differences(await stored())).toEqual(
      users.value ? { c: users.value } : {},
    )
    for (const [{ value, timeRange, timeShift }] of [
      (await storedView())!.cells,
      actions.getCellsSnapshot(),
    ])
      expect({ value, timeRange, timeShift }).toEqual({
        value: START.c,
        ...users,
      })
  },
)

it("makes an agent's edit of a cell once when the user leaves while it waits", async () => {
  // Given an agent's new cell that waits for a save
  await seed()
  const tree = await open()
  const release = holdSaves()
  let making!: Promise<Told>
  act(() => {
    making = callAgent("add_cell", { sql: "SELECT 'agent'" })
  })
  await pause()

  // When the user types and leaves the notebook
  act(() => actions.updateCell("c", { value: "SELECT 'typed'" }))
  tree.unmount()
  release()

  // Then both are stored
  expect((await making).ok).toBe(true)
  expect((await storedView())!.cells.map(({ value }) => value)).toEqual([
    "SELECT 'typed'",
    "SELECT 2",
    "SELECT 'agent'",
  ])
})

it("uses the values for both when an agent sets a variable and the range at once", async () => {
  // Given two calls of an agent, the first of which waits for the server
  await seed()
  await open()
  holding = true
  let making!: Promise<Told[]>
  act(() => {
    making = Promise.all([
      callAgent("apply_notebook_state", {
        variables: wire({ desk: "'UK'" }),
        cells: KEEP,
      }),
      callAgent("apply_notebook_state", { time_range: HOUR, cells: KEEP }),
    ])
  })
  await isAsked()

  // When the server answers
  await act(async () => {
    answerAll()
    await making
  })

  // Then both are stored, and the list has the symbols of the new desk
  expect((await making).map(({ ok }) => ok)).toEqual([true, true])
  expect(differences(await stored())).toEqual({
    desk: "'UK'",
    range: HOUR.from,
  })
  expect(sent()).toMatchObject({ desk: "'UK'", sym: symbolsOf("'UK'") })
})

it("stores an Apply of the dialog over what an agent changes while it waits its turn", async () => {
  // Given an agent's change that waits for a save, and an Apply behind it
  await seed()
  await open()
  const release = holdSaves()
  let making!: Promise<Told>
  let applying!: Promise<StoreOutcome>
  act(() => {
    making = callAgent("apply_notebook_state", {
      variables: wire({ desk: "'UK'" }),
      cells: KEEP,
    })
  })
  await waitFor(() => expect(pending).toBe(true))
  act(() => {
    applying = apply({ side: "'SELL'" }, [region])
  })

  // When the save is done
  await act(async () => {
    release()
    await applying
  })

  // Then the notebook has the variables as the Apply has them
  expect((await making).ok).toBe(true)
  expect((await applying).kind).toBe("stored")
  expect(differences(await stored())).toEqual({ side: "'SELL'" })
  expect(differences(shown())).toEqual({ side: "'SELL'" })
})

it("stores notebook variables from the dialog over an agent's local edit and leaves concurrent globals intact", async () => {
  // Given the dialog, open since before an agent changed both kinds
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal("isSecureContext", true)
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
  await seed()
  await open({ dialog: true })
  const dialog = await openDialog()
  const button = (name: string) => within(dialog).getByRole("button", { name })
  await act(async () => {
    const own = { variables: wire({ side: "'HOLD'" }), cells: KEEP }
    expect((await callAgent("apply_notebook_state", own)).ok).toBe(true)
    const shared = {
      variables: [{ name: "region", kind: "text", value: "'JP'" }],
      expected_revision: 1,
    }
    expect((await callAgent("apply_global_variables", shared)).ok).toBe(true)
  })
  await waitFor(() => expect(shown().region).toBe("'JP'"))
  expect(button("Apply")).toBeDisabled()

  // When the user edits only the local variable, copies the block and applies
  fireEvent.click(within(dialog).getByText("@side"))
  fireEvent.change(within(dialog).getByLabelText("Value"), {
    target: { value: "'SELL'" },
  })
  fireEvent.click(button("Copy"))
  await waitFor(() => expect(writeText).toHaveBeenCalled())
  fireEvent.click(button("Apply"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  // Then the agent's global change stays intact
  const expected: State = { side: "'SELL'", region: "'JP'" }
  expect(differences(await stored())).toEqual(expected)
  expect(differences(shown())).toEqual(expected)
  expect(sent()).toMatchObject(expected)
  for (const [name, value] of Object.entries(expected))
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining(`@${name} := ${value}`),
    )
  expect(toasts()).toEqual([])
})

it("blocks stale global edits in the dialog after an agent updates globals, then applies after reload", async () => {
  // Given the dialog, open since before an agent changed both kinds
  await seed()
  await open({ dialog: true })
  const dialog = await openDialog()
  const button = (name: string) => within(dialog).getByRole("button", { name })
  await act(async () => {
    const own = { variables: wire({ side: "'HOLD'" }), cells: KEEP }
    expect((await callAgent("apply_notebook_state", own)).ok).toBe(true)
    const shared = {
      variables: [{ name: "region", kind: "text", value: "'JP'" }],
      expected_revision: 1,
    }
    expect((await callAgent("apply_global_variables", shared)).ok).toBe(true)
  })
  await waitFor(() => expect(shown().region).toBe("'JP'"))

  // When the user edits the stale global and applies
  fireEvent.click(within(dialog).getByText("@region"))
  fireEvent.change(within(dialog).getByLabelText("Default value"), {
    target: { value: "'SELL'" },
  })
  fireEvent.click(button("Apply"))

  // Then the dialog stays open without overwriting the agent's global or local edits
  expect(
    await within(dialog).findByText(/Global variables changed elsewhere/),
  ).toBeVisible()
  expect(button("Apply")).toBeDisabled()
  expect(differences(await stored())).toEqual({
    side: "'HOLD'",
    region: "'JP'",
  })

  // When the user reloads globals, reviews the updated value, edits and applies again
  fireEvent.click(button("Reload globals"))
  await waitFor(() =>
    expect(within(dialog).getByLabelText("Default value")).toHaveValue("'JP'"),
  )
  fireEvent.change(within(dialog).getByLabelText("Default value"), {
    target: { value: "'SELL'" },
  })
  fireEvent.click(button("Apply"))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

  // Then the global edit applies while the agent's local edit stays intact
  const expected: State = { side: "'HOLD'", region: "'SELL'" }
  expect(differences(await stored())).toEqual(expected)
  expect(differences(shown())).toEqual(expected)
  expect(sent()).toMatchObject(expected)
  expect(toasts()).toEqual([])
})

it("keeps a shared pick that is made as the time range is stored", async () => {
  // Given a time range that is written
  await seed()
  await open()
  let picking: Promise<boolean> | undefined
  const onWrite = () => {
    // The user's pick is not part of that transaction.
    picking ??= Dexie.ignoreTransaction(() =>
      globals.updateVariable("region", withValue("'US'")),
    )
  }
  db.buffers.hook("updating", onWrite)

  // When the user picks a shared value, which is stored right after it
  let shownThen: State | undefined
  await act(async () => {
    await pickRange()
    expect(await picking).toBe(true)
    shownThen = shown()
  })
  db.buffers.hook("updating").unsubscribe(onWrite)

  // Then both are in use, and the next pick is no conflict
  expect(differences(shownThen!)).toEqual({
    region: "'US'",
    range: HOUR.from,
  })
  await act(async () => {
    expect(await globals.updateVariable("region", withValue("'JP'"))).toBe(true)
  })
  expect(await sharedStored()).toMatchObject([{ value: "'JP'" }])
  expect(toasts()).toEqual([])
})

// ── Picks, which are on screen before they are stored ─────────────────────

describe("picks at the same time", () => {
  it("are both kept when two tabs change different shared variables", async () => {
    // Given two shared variables
    await seed()
    const zone = text("zone", "'A'")
    await replaceNotebookGlobals([region, zone], 1)
    await open()

    // When another tab stores one, and the user picks the other one here before
    // this tab has noticed
    await act(async () => {
      const theirs = [withValue("'JP'")(region), zone]
      const storing = replaceNotebookGlobals(theirs, 2)
      const picking = globals.updateVariable("zone", withValue("'B'"))
      await storing
      expect(await picking).toBe(true)
    })

    // Then both are stored and on screen, and nobody is told to pick again
    const both = [withValue("'JP'")(region), withValue("'B'")(zone)]
    expect(await sharedStored()).toEqual(both)
    await waitFor(() => expect(globals.getVariables()).toEqual(both))
    expect(toasts()).toEqual([])
  })

  it("leave the last one when two tabs change the same shared variable", async () => {
    // Given a shared variable
    await seed()
    await open()

    // When another tab stores a value, and the user picks one right after
    await act(async () => {
      const storing = replaceNotebookGlobals([withValue("'JP'")(region)], 1)
      const picking = globals.updateVariable("region", withValue("'US'"))
      await storing
      await picking
    })
    await pause()

    // Then the user's stands
    expect(await sharedStored()).toEqual([withValue("'US'")(region)])
    expect(shown().region).toBe("'US'")
    expect(toasts()).toEqual([])
  })

  it("are all stored when they come quickly", async () => {
    // Given a server that does not answer
    await seed()
    await open()
    holding = true

    // When the user picks several values, some of them twice
    await act(async () => {
      void actions.updateVariable("desk", withValue("'A1'"))
      void actions.updateVariable("side", withValue("'S1'"))
      void actions.updateVariable("desk", withValue("'A2'"))
      void globals.updateVariable("region", withValue("'R1'"))
      await globals.updateVariable("region", withValue("'R2'"))
      await enqueueBufferTask(ID, () => undefined)
    })

    // Then the last of each is stored, before anything was checked
    const picked = { desk: "'A2'", side: "'S1'", region: "'R2'" }
    expect(differences(await stored())).toEqual(picked)
    expect(differences(shown())).toEqual(picked)
    act(answerAll)
    await pause()
  })

  it("stay when they are made while a time range is checked, and so does the range", async () => {
    // Given a time range that waits for the server
    await seed()
    await open()
    holding = true
    let ranging!: Promise<Told>
    act(() => {
      void actions.updateVariable("desk", withValue("'UK'"))
      ranging = pickRange()
    })
    await isAsked()

    // When the user picks another value, and the server answers
    await act(async () => {
      await pickSide()
      answerAll()
      await ranging
    })
    await waitFor(() => expect(pending).toBe(false))

    // Then all of it is stored and in use
    const all = { desk: "'UK'", side: "'SELL'", range: HOUR.from }
    expect(differences(await stored())).toEqual(all)
    expect(differences(shown())).toEqual(all)
    expect(sent()).toMatchObject({ desk: "'UK'", sym: symbolsOf("'UK'") })
  })

  it("are taken back, and told once, when another tab deleted the notebook", async () => {
    // Given a notebook that another tab deleted
    await seed()
    await open()
    await db.buffers.delete(ID)

    // When the user picks two values for a variable in a row
    await act(async () => {
      const first = actions.updateVariable("desk", withValue("'A1'"))
      expect(await actions.updateVariable("desk", withValue("'A2'"))).toBe(
        false,
      )
      await first
    })

    // Then the one from before them is back
    expect(shown().desk).toBe("'US'")
    expect(toasts()).toEqual(["Notebook is no longer available."])
  })

  it("are stored although the page reloads while a list loads", async () => {
    // Given a server that does not answer
    await seed()
    const tree = await open()
    holding = true

    // When the user picks a shared value, and the page is gone at once
    act(() => {
      void globals.updateVariable("region", withValue("'US'"))
    })
    tree.unmount()

    // Then it is stored
    await waitFor(async () =>
      expect(await sharedStored()).toMatchObject([{ value: "'US'" }]),
    )
  })

  it("does not persist an uncommitted colliding pick through an earlier queued writeDocument", async () => {
    // Given an open notebook with a queued writeDocument ahead of a colliding pick
    await seed()
    await open()
    const release = holdSaves()
    act(() => {
      actions.updateSettings({ layoutMode: "grid" })
    })
    await act(async () => {
      await replaceNotebookGlobals([region, text("venue", "'GLOBAL'")], 1)
      actions.setVariableValues({ venue: "'LOCAL'" })
      release()
      await enqueueBufferTask(ID, () => undefined)
    })

    // Then the refused local @venue is neither stored nor shown, while the settings edit survives
    await waitFor(() =>
      expect(toasts()).toEqual([
        expect.stringContaining("Global variables changed at the same time"),
      ]),
    )
    const names = variables.map(({ name }) => name)
    const view = (await storedView())!
    expect(view.settings?.layoutMode).toBe("grid")
    expect(view.settings?.variables?.map(({ name }) => name)).toEqual(names)
    expect(actions.getVariables()?.map(({ name }) => name)).toEqual(names)
  })
})

describe("non-quota browser storage errors", () => {
  it("reports a truthful error without claiming full storage or an applied open edit when failing before onAccepted", async () => {
    // Given an open notebook whose storage transactions fail with DatabaseClosedError
    await seed()
    await open()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const txSpy = vi
      .spyOn(db, "transaction")
      .mockRejectedValue(new Dexie.DatabaseClosedError())

    // When an agent edits a cell and a user picks a variable
    let agentResult!: Told
    let pickApplied = true
    await act(async () => {
      agentResult = await callAgent("update_cell", {
        cell_id: "c",
        value: "SELECT 'never_applied'",
      })
      pickApplied = await actions.updateVariable("desk", withValue("'UK'"))
    })
    txSpy.mockRestore()

    // Then nothing changed on screen or in storage, errors were logged, and neither blames full storage
    expect(agentResult.ok).toBe(false)
    expect(agentResult.text).toContain("persist_failed")
    expect(agentResult.text).not.toMatch(/full|applied in the open notebook/i)
    expect(agentResult.text).toMatch(/nothing was changed/i)
    expect(pickApplied).toBe(false)
    expect(shown()).toEqual(START)
    expect(await stored()).toEqual(START)
    expect(toasts().join("\n")).not.toMatch(/full/i)
    expect(warn).toHaveBeenCalled()
  })

  it("adopts and announces non-quota storage errors truthfully when the open change was already accepted", async () => {
    // Given an open notebook whose storage transaction fails with UnknownError after onAccepted
    await seed()
    await open()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const put = Reflect.get(IDBObjectStore.prototype, "put") as (
      ...args: unknown[]
    ) => IDBRequest<IDBValidKey>
    const putSpy = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === "buffers")
          throw new DOMException("Disk I/O error", "UnknownError")
        return put.apply(this, args)
      })

    // When an agent edits a cell
    let agentResult!: Told
    await act(async () => {
      agentResult = await callAgent("update_cell", {
        cell_id: "c",
        value: "SELECT 'accepted_in_memory'",
      })
    })
    putSpy.mockRestore()

    // Then the refusal reflects that the change is in the open notebook without blaming full storage
    expect(agentResult.ok).toBe(false)
    expect(agentResult.text).toContain("persist_failed")
    expect(agentResult.text).toMatch(/applied in the open notebook/i)
    expect(agentResult.text).not.toMatch(/full/i)
    expect(warn).toHaveBeenCalled()
  })
})
