// @vitest-environment jsdom
import React, { useEffect } from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { editor, IPosition, IRange } from "monaco-editor"
import type { Monaco } from "@monaco-editor/react"
import { findHook, renderComponent, requestUrl } from "../../../test/component"
import rootReducer from "../../../store/reducers"
import queryActions from "../../../store/Query/actions"
import { NotificationType, RunningType } from "../../../store/Query/types"
import { Type } from "../../../utils/questdb/types"
import { questExecution } from "../../../utils/questdb/queryExecution"
import { eventBus } from "../../../modules/EventBus"
import { EventType } from "../../../modules/EventBus/types"
import { db } from "../../../store/db"
import { bufferStore, makeBuffer } from "../../../store/buffers"
import { LocalStorageProvider } from "../../../providers/LocalStorageProvider"
import { AIStatusProvider } from "../../../providers/AIStatusProvider"
import { AIConversationProvider } from "../../../providers/AIConversationProvider"
import {
  EditorProvider,
  useEditor,
  type EditorContext,
} from "../../../providers/EditorProvider"
import { toast } from "../../../components/Toast"
import { setDefaultQueryTimeoutMs } from "../../../utils/queryTimeout"
import MonacoEditor from "."

// jsdom cannot run Monaco: the editor is a stand-in that mounts with an empty
// model and records the actions the console registers on it.
const monacoStandIn = vi.hoisted(() => ({
  mount: undefined as
    | undefined
    | ((
        onMount: (editor: editor.IStandaloneCodeEditor, monaco: Monaco) => void,
      ) => void),
}))
vi.mock("@monaco-editor/react", () => {
  const EditorStandIn = ({
    onMount,
  }: {
    onMount: (editor: editor.IStandaloneCodeEditor, monaco: Monaco) => void
  }) => {
    useEffect(() => monacoStandIn.mount?.(onMount), [])
    return null
  }
  return {
    loader: {
      init: () => new Promise(() => undefined),
      config: () => undefined,
    },
    default: EditorStandIn,
  }
})
vi.mock("./questdb-sql/useSchemaCompletionProvider", () => ({
  useSchemaCompletionProvider: () => undefined,
}))
vi.mock("../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))

const disposable = { dispose: () => undefined }
let editorActions: editor.IActionDescriptor[] = []

const fakeModel = (value: string) => {
  const lines = value.split("\n")
  const getOffsetAt = (position: IPosition) =>
    lines
      .slice(0, position.lineNumber - 1)
      .reduce((offset, line) => offset + line.length + 1, 0) +
    position.column -
    1
  const getPositionAt = (offset: number) => {
    let remaining = offset
    for (let index = 0; index < lines.length; index++) {
      if (remaining <= lines[index].length)
        return { lineNumber: index + 1, column: remaining + 1 }
      remaining -= lines[index].length + 1
    }
    return { lineNumber: lines.length, column: lines.at(-1)!.length + 1 }
  }
  return {
    uri: { toString: () => "inmemory://model" },
    getValue: () => value,
    getValueLength: () => value.length,
    getLineCount: () => lines.length,
    getLineContent: (lineNumber: number) => lines[lineNumber - 1],
    getLineMaxColumn: (lineNumber: number) => lines[lineNumber - 1].length + 1,
    getOffsetAt,
    getPositionAt,
    getValueInRange: (range: IRange) =>
      value.substring(
        getOffsetAt({
          lineNumber: range.startLineNumber,
          column: range.startColumn,
        }),
        getOffsetAt({
          lineNumber: range.endLineNumber,
          column: range.endColumn,
        }),
      ),
    getVersionId: () => 1,
    getFullModelRange: () => ({}),
    isDisposed: () => false,
    dispose: () => undefined,
  }
}

// The whole text of the editor's model, as a Monaco selection.
const selectAll = (model: ReturnType<typeof fakeModel>) => {
  const end = model.getPositionAt(model.getValueLength())
  const range = {
    startLineNumber: 1,
    startColumn: 1,
    endLineNumber: end.lineNumber,
    endColumn: end.column,
  }
  return {
    ...range,
    getStartPosition: () => ({ lineNumber: 1, column: 1 }),
    getEndPosition: () => end,
    isEmpty: () => model.getValueLength() === 0,
  }
}

const fakeMonaco = {
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { Enter: 1, F9: 2, KeyE: 3, KeyF: 4, KeyK: 5, KeyL: 6, KeyT: 7 },
  editor: { createModel: fakeModel, setModelMarkers: () => undefined },
  Range: class {
    constructor(
      public startLineNumber: number,
      public startColumn: number,
      public endLineNumber: number,
      public endColumn: number,
    ) {}
  },
} as unknown as Monaco

const fakeEditor = () => {
  let model = fakeModel("")
  let selection: ReturnType<typeof selectAll> | null = null
  return {
    getModel: () => model,
    setModel: (next: typeof model) => {
      model = next
      selection = null
    },
    getValue: () => model.getValue(),
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    getSelection: () => selection,
    // Test-only: the user selects the model's whole text.
    selectAll: () => {
      selection = selectAll(model)
    },
    getVisibleRanges: () => [],
    getContainerDomNode: () => document.createElement("div"),
    updateOptions: () => undefined,
    deltaDecorations: () => [],
    addGlyphMarginWidget: () => undefined,
    removeGlyphMarginWidget: () => undefined,
    saveViewState: () => null,
    restoreViewState: () => undefined,
    setSelection: () => undefined,
    focus: () => undefined,
    dispose: () => undefined,
    onDidChangeCursorPosition: () => disposable,
    onDidChangeModelContent: () => disposable,
    onDidChangeModel: () => disposable,
    onDidScrollChange: () => disposable,
    addCommand: () => null,
    addAction: (action: editor.IActionDescriptor) => {
      editorActions.push(action)
      return disposable
    },
  }
}

// Runs the editor action with this label, as its key binding does.
const runEditorAction = (label: string) => {
  const action = editorActions.find((action) => action.label === label)
  if (!action) throw new Error(`No editor action "${label}"`)
  void action.run(fakeEditor() as unknown as editor.IStandaloneCodeEditor)
}

// The latest context value, read after every provider render.
let editorContext: EditorContext
const Probe = () => {
  editorContext = useEditor()
  return <div data-hook="editor-ready" />
}

const renderEditor = (store = createStore(rootReducer)) =>
  renderComponent(
    <Provider store={store}>
      <LocalStorageProvider>
        <EditorProvider>
          <AIConversationProvider>
            <AIStatusProvider>
              <MonacoEditor />
              <Probe />
            </AIStatusProvider>
          </AIConversationProvider>
        </EditorProvider>
      </LocalStorageProvider>
    </Provider>,
  )

// The stored open tabs; a read waits for the tab writes started before it.
const openTabLabels = async () =>
  (await db.buffers.toArray())
    .filter((buffer) => !buffer.archived)
    .sort((left, right) => left.position - right.position)
    .map((buffer) => buffer.label)

// The editor the console mounted.
let mountedEditor: ReturnType<typeof fakeEditor>

beforeEach(async () => {
  editorActions = []
  monacoStandIn.mount = (onMount) => {
    mountedEditor = fakeEditor()
    onMount(
      mountedEditor as unknown as editor.IStandaloneCodeEditor,
      fakeMonaco,
    )
  }
  vi.stubGlobal(
    "matchMedia",
    () =>
      ({
        matches: false,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  )
  await db.open()
  await db.buffers.clear()
  const id = await db.buffers.add(makeBuffer({ label: "Script", position: 0 }))
  await bufferStore.setActiveId(id)
})

describe("MonacoEditor: Add new tab (Alt+T)", () => {
  it.each([
    { lock: "free", expected: ["Script", "SQL 1"] },
    { lock: "set and rendered", expected: ["Script"] },
    // A script has just started: the lock is set, React has not rendered it
    { lock: "set but not yet rendered", expected: ["Script"] },
  ])(
    "adds a tab only while the tabs are free: lock $lock",
    async ({ lock, expected }) => {
      // Given the SQL editor mounted on one tab, and the tab lock a running
      // script holds
      renderEditor()
      await findHook("editor-ready")
      await vi.waitFor(() => expect(editorActions).not.toHaveLength(0))
      if (lock === "set and rendered") {
        act(() => editorContext.setTabsDisabled(true))
      }

      // When the user presses Alt+T (act holds React's renders until the
      // action has run)
      await act(async () => {
        if (lock === "set but not yet rendered") {
          editorContext.setTabsDisabled(true)
        }
        runEditorAction("Add new tab")
        await Promise.resolve()
      })

      // Then a new tab is added only when no script holds the tabs
      expect(await openTabLabels()).toEqual(expected)
    },
  )
})

describe("MonacoEditor: run selected queries after a tab switch", () => {
  it("runs them as the notebook of the tab on screen before React renders the switch", async () => {
    // Given the SQL editor on the Script tab, and a second SQL tab with two
    // queries
    const secondId = await db.buffers.add(
      makeBuffer({
        label: "Second",
        value: "select 1;\nselect 2;",
        position: 1,
      }),
    )
    renderEditor()
    await findHook("editor-ready")
    await vi.waitFor(() => expect(editorActions).not.toHaveLength(0))
    const second = (await bufferStore.getById(secondId))!

    // When the user switches to it and runs both queries before React renders
    // the switch (act holds React's renders until the action has run)
    await act(async () => {
      expect(await editorContext.setActiveBuffer(second)).toBe(true)
      mountedEditor.selectAll()
      runEditorAction("Execute command")
      await Promise.resolve()
    })

    // Then the queries open as a notebook of the Second tab, which comes to
    // the front
    await vi.waitFor(async () =>
      expect(await openTabLabels()).toEqual([
        "Script",
        "Second",
        "Second – notebook",
      ]),
    )
    const notebook = (await db.buffers.toArray()).find(
      (buffer) => buffer.label === "Second – notebook",
    )!
    await vi.waitFor(() =>
      expect(editorContext.getActiveBufferId()).toBe(notebook.id),
    )
  })
})

describe("MonacoEditor: refresh a result from another tab", () => {
  it.each([
    { outcome: "success", type: NotificationType.SUCCESS, count: 2 },
    { outcome: "error", type: NotificationType.ERROR, count: 1 },
  ])(
    "records $outcome under the displayed result's source tab",
    async ({ outcome, type, count }) => {
      // Given a result from the source tab still displayed on a different tab
      const sourceId = (await db.buffers.toArray())[0].id!
      const sql = "select x from long_sequence(2)"
      const selectedId = await db.buffers.add(
        makeBuffer({ label: "Other", value: "select 99", position: 1 }),
      )
      await bufferStore.setActiveId(selectedId)
      const resultData = { query: sql, columns: [{ name: "x", type: "LONG" }] }
      const store = createStore(rootReducer)
      store.dispatch(
        queryActions.setResult(
          {
            ...resultData,
            type: Type.DQL,
            dataset: [[1]],
            count: 1,
            error: undefined,
            notice: undefined,
            timings: {
              compiler: 0,
              authentication: 0,
              count: 0,
              execute: 0,
              fetch: 0,
            },
          },
          sourceId,
        ),
      )
      let respond!: (response: Response) => void
      const execQueries: (string | null)[] = []
      vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
        const url = requestUrl(input)
        if (!url.pathname.endsWith("/exec")) {
          return Promise.resolve(Response.json([]))
        }
        execQueries.push(url.searchParams.get("query"))
        return new Promise<Response>((resolve) => {
          respond = resolve
        })
      })
      renderEditor(store)
      await findHook("editor-ready")
      await vi.waitFor(() => expect(editorActions.length).toBeGreaterThan(0))
      expect(editorContext.activeBuffer.id).toBe(selectedId)
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const sourceLogTypes = () =>
        Object.values(
          store.getState().query.queryNotifications[sourceId] ?? {},
        ).map(({ latest }) => latest.type)

      // When the grid publishes Re-run, the editor runs that SQL but still
      // owns the cancellable execution.
      act(() => {
        eventBus.publish(EventType.MSG_QUERY_EXEC, {
          q: sql,
          sourceBufferId: sourceId,
        })
      })
      expect(execQueries).toEqual([sql])
      expect(questExecution.getActive()?.bufferId).toBe(selectedId)
      expect(store.getState().query.running).toBe(RunningType.REFRESH)
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(sourceLogTypes()).toEqual([NotificationType.LOADING])
      await act(async () => {
        respond(
          outcome === "success"
            ? Response.json({ ...resultData, dataset: [[1], [2]], count: 2 })
            : Response.json(
                { query: sql, error: "Table unavailable", position: 14 },
                { status: 400 },
              ),
        )
        await Promise.resolve()
      })

      // Then the refresh outcome is recorded alongside the result's source
      const { result, resultSource, queryNotifications, running } =
        store.getState().query
      expect(result).toMatchObject({ query: sql, count })
      expect(resultSource?.bufferId).toBe(sourceId)
      expect(sourceLogTypes()).toEqual([type])
      expect(queryNotifications[selectedId]).toBeUndefined()
      expect(running).toBe(RunningType.NONE)
      expect(questExecution.getActive()).toBeNull()
    },
  )
})

describe("MonacoEditor: Run all of a script", () => {
  const SCRIPT = "select 1;\nselect 2;"
  // The cells of the notebook an earlier Run all of SCRIPT created.
  const EARLIER_CELLS = [
    { id: "earlier-1", position: 0, value: "select 1" },
    { id: "earlier-2", position: 1, value: "select 2" },
  ]

  type Row = {
    state: string
    // The script text the earlier Run all ran, from the Script tab unless
    // fromOtherTab is set.
    earlierScript: string
    fromOtherTab?: boolean
    // What happened to the earlier notebook before this Run all.
    change?: (notebookId: number) => Promise<void>
    // Closed tabs that fill the store up to the tab limit.
    atTabLimit?: boolean
    expected: "reuse" | "new notebook" | "refused"
  }

  const rows: Row[] = [
    { state: "same text", earlierScript: SCRIPT, expected: "reuse" },
    {
      state: "one-character difference",
      earlierScript: "select 1;\nselect 3;",
      expected: "new notebook",
    },
    {
      state: "whitespace difference",
      earlierScript: `${SCRIPT}\n`,
      expected: "new notebook",
    },
    {
      state: "other source tab",
      earlierScript: SCRIPT,
      fromOtherTab: true,
      expected: "new notebook",
    },
    {
      state: "archived notebook",
      earlierScript: SCRIPT,
      change: (id) => editorContext.archiveBuffer(id),
      expected: "new notebook",
    },
    {
      state: "edited notebook",
      earlierScript: SCRIPT,
      change: async (id) => {
        await bufferStore.update(id, {
          notebookViewState: {
            cells: [EARLIER_CELLS[0], { ...EARLIER_CELLS[1], value: "drop" }],
          },
        })
      },
      expected: "new notebook",
    },
    {
      state: "renamed notebook",
      earlierScript: SCRIPT,
      change: async (id) => {
        await bufferStore.update(id, { label: "Kept results" })
      },
      expected: "new notebook",
    },
    {
      state: "deleted notebook",
      earlierScript: SCRIPT,
      change: (id) => editorContext.deleteBuffer(id),
      expected: "new notebook",
    },
    {
      state: "at tab limit with a reusable notebook",
      earlierScript: SCRIPT,
      atTabLimit: true,
      expected: "reuse",
    },
    {
      state: "at tab limit without a reusable notebook",
      earlierScript: "select 1;\nselect 3;",
      atTabLimit: true,
      expected: "refused",
    },
  ]

  it.each(rows)(
    "$state: $expected",
    async ({ earlierScript, fromOtherTab, change, atTabLimit, expected }) => {
      // Given the Script tab holding SCRIPT, and the notebook an earlier Run
      // all created
      const scriptId = (await db.buffers.toArray())[0].id!
      await db.buffers.update(scriptId, { value: SCRIPT })
      const otherId = await db.buffers.add(
        makeBuffer({ label: "Other", value: SCRIPT, position: 1 }),
      )
      const notebookId = await db.buffers.add({
        ...makeBuffer({
          label: "Earlier – notebook",
          position: 2,
          notebookViewState: { cells: EARLIER_CELLS },
        }),
        runAllSource: {
          bufferId: fromOtherTab ? otherId : scriptId,
          script: earlierScript,
        },
      })
      if (atTabLimit) {
        const stored = await db.buffers.count()
        await db.buffers.bulkAdd(
          Array.from({ length: 100 - stored }, (_, index) =>
            makeBuffer({
              label: `Closed ${index}`,
              position: -1,
              archived: true,
              archivedAt: index + 1,
            }),
          ),
        )
      }
      const toastError = vi.spyOn(toast, "error")
      renderEditor()
      await findHook("editor-ready")
      await vi.waitFor(() => expect(editorActions).not.toHaveLength(0))
      await act(async () => {
        await change?.(notebookId)
      })
      const before = await db.buffers.count()

      // When the user runs all queries and confirms
      await act(async () => {
        runEditorAction("Run script")
        await Promise.resolve()
      })
      fireEvent.click(await findHook("run-all-queries-confirm"))

      // Then
      if (expected === "reuse") {
        // the earlier notebook comes to the front and runs its own cells,
        // and no tab is added
        await vi.waitFor(() =>
          expect(editorContext.getActiveBufferId()).toBe(notebookId),
        )
        expect(editorContext.takeNotebookBatch(notebookId)?.cells).toEqual([
          { id: "earlier-1", sql: "select 1" },
          { id: "earlier-2", sql: "select 2" },
        ])
        expect(await db.buffers.count()).toBe(before)
        expect(toastError).not.toHaveBeenCalled()
      } else if (expected === "new notebook") {
        // a new notebook of the Script tab comes to the front
        await vi.waitFor(async () =>
          expect(await openTabLabels()).toContain("Script – notebook"),
        )
        const created = (await db.buffers.toArray()).find(
          (buffer) => buffer.label === "Script – notebook",
        )!
        await vi.waitFor(() =>
          expect(editorContext.getActiveBufferId()).toBe(created.id),
        )
        expect(created.runAllSource).toEqual({
          bufferId: scriptId,
          script: SCRIPT,
        })
      } else {
        // nothing runs in the editor or a notebook: an error says why
        await vi.waitFor(() =>
          expect(toastError).toHaveBeenCalledWith(
            "Tab limit reached (100). Run all needs a free tab for its notebook. Delete closed tabs from Tab history or the Tabs panel (Include closed tabs) to free up space.",
          ),
        )
        expect(await db.buffers.count()).toBe(before)
        expect(editorContext.getActiveBufferId()).toBe(scriptId)
        expect(editorContext.takeNotebookBatch(notebookId)).toBeUndefined()
      }
    },
  )

  it("says in the confirmation that the queries run in a notebook", async () => {
    // Given the Script tab holding SCRIPT
    const scriptId = (await db.buffers.toArray())[0].id!
    await db.buffers.update(scriptId, { value: SCRIPT })
    renderEditor()
    await findHook("editor-ready")
    await vi.waitFor(() => expect(editorActions).not.toHaveLength(0))

    // When the user runs all queries
    await act(async () => {
      runEditorAction("Run script")
      await Promise.resolve()
    })

    // Then the confirmation says where the queries run
    const text = await screen.findByText(/^You are about to run all/)
    expect(text.textContent).toBe(
      "You are about to run all queries of this tab in a notebook. This action may modify or delete your data permanently.",
    )
  })
})

describe("MonacoEditor: query timeout", () => {
  const execTimeoutHeaders: (string | undefined)[] = []

  beforeEach(() => {
    execTimeoutHeaders.length = 0
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input).pathname.endsWith("/exec")) {
        const headers = (init?.headers ?? {}) as Record<string, string>
        execTimeoutHeaders.push(headers["Statement-Timeout"])
      }
      return Promise.resolve(Response.json({ ddl: "OK" }))
    })
  })

  const renderTabWith = async (value: string) => {
    const scriptId = (await db.buffers.toArray())[0].id!
    await db.buffers.update(scriptId, { value })
    renderEditor()
    await findHook("editor-ready")
    await vi.waitFor(() => expect(editorActions).not.toHaveLength(0))
  }

  it("sends the editor default timeout with a query run from the editor", async () => {
    // Given an editor default timeout of 5 minutes
    setDefaultQueryTimeoutMs(300_000)
    await renderTabWith("select 1")

    // When the user runs the query
    await act(async () => {
      runEditorAction("Execute command")
      await Promise.resolve()
    })

    // Then the request carries the timeout
    await vi.waitFor(() => expect(execTimeoutHeaders).toEqual(["300000"]))
  })

  it("sends no timeout without an editor default", async () => {
    // Given no editor default timeout
    await renderTabWith("select 1")

    // When the user runs the query
    await act(async () => {
      runEditorAction("Execute command")
      await Promise.resolve()
    })

    // Then the server applies its own default
    await vi.waitFor(() => expect(execTimeoutHeaders).toEqual([undefined]))
  })

  it("hands off selected queries without freezing the editor timeout", async () => {
    // Given an editor default timeout of 5 minutes and two queries
    setDefaultQueryTimeoutMs(300_000)
    await renderTabWith("select 1;\nselect 2;")

    // When the user runs both queries
    await act(async () => {
      mountedEditor.selectAll()
      runEditorAction("Execute command")
      await Promise.resolve()
    })

    // Then the notebook receives both statements, not a stale preference
    await vi.waitFor(async () =>
      expect(await openTabLabels()).toContain("Script – notebook"),
    )
    const notebook = (await db.buffers.toArray()).find(
      (buffer) => buffer.label === "Script – notebook",
    )!
    await vi.waitFor(() =>
      expect(editorContext.getActiveBufferId()).toBe(notebook.id),
    )
    const batch = editorContext.takeNotebookBatch(notebook.id!)
    expect(batch?.cells.map(({ sql }) => sql)).toEqual(["select 1", "select 2"])
    expect(batch).not.toHaveProperty("statementTimeoutMs")
  })

  it.each(["dql", "ddl"] as const)(
    "retires the loading notification and commits %s outcome if Monaco unmounts right as a query resolves",
    async (kind) => {
      // Given a prior DQL result and a slow query whose HTTP 200 body finishes after unmount
      const sql =
        kind === "dql" ? "select 200 as new_val" : "create table t (x int)"
      const store = createStore(rootReducer)
      const scriptId = (await db.buffers.toArray())[0].id!
      store.dispatch(
        queryActions.setResult(
          {
            type: Type.DQL,
            query: "select 100 as old_val",
            columns: [{ name: "old_val", type: "INT" }],
            dataset: [[100]],
            count: 1,
            error: undefined,
            notice: undefined,
            timings: {
              compiler: 0,
              authentication: 0,
              count: 0,
              execute: 0,
              fetch: 0,
            },
          },
          scriptId,
        ),
      )
      const onSchema = vi.fn()
      eventBus.subscribe(EventType.MSG_QUERY_SCHEMA, onSchema)
      let resolveBody!: (text: string) => void
      vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
        if (!requestUrl(input).pathname.endsWith("/exec")) {
          return Promise.resolve(Response.json([]))
        }
        const bodyPromise = new Promise<string>((resolve) => {
          resolveBody = resolve
        })
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          text: () => bodyPromise,
        } as unknown as Response)
      })
      await db.buffers.update(scriptId, { value: sql })
      const view = renderEditor(store)
      await findHook("editor-ready")
      await vi.waitFor(() => expect(editorActions).not.toHaveLength(0))

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        // When the query passes 1s, Monaco unmounts, and the HTTP 200 body then resolves
        act(() => {
          runEditorAction("Execute command")
        })
        act(() => {
          vi.advanceTimersByTime(1000)
        })
        expect(store.getState().query.activeNotification?.type).toBe(
          NotificationType.LOADING,
        )

        view.unmount()
        await act(async () => {
          resolveBody(
            JSON.stringify(
              kind === "dql"
                ? {
                    query: sql,
                    columns: [{ name: "new_val", type: "INT" }],
                    dataset: [[200]],
                    count: 1,
                    timings: {
                      compiler: 0,
                      authentication: 0,
                      count: 0,
                      execute: 0,
                      fetch: 0,
                    },
                  }
                : { ddl: "OK" },
            ),
          )
          await Promise.resolve()
        })

        // Then the shared Log, Result store, and schema event reflect the completed query
        expect(store.getState().query.activeNotification?.type).toBe(
          NotificationType.SUCCESS,
        )
        expect(store.getState().query.resultSource?.bufferId).toBe(scriptId)
        if (kind === "dql") {
          expect(store.getState().query.result).toMatchObject({
            type: Type.DQL,
            query: sql,
            dataset: [[200]],
          })
          expect(onSchema).not.toHaveBeenCalled()
        } else {
          expect(store.getState().query.result).toMatchObject({
            type: Type.DDL,
          })
          expect(onSchema).toHaveBeenCalledTimes(1)
        }
      } finally {
        eventBus.unsubscribe(EventType.MSG_QUERY_SCHEMA, onSchema)
        vi.useRealTimers()
      }
    },
  )
})
