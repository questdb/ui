// @vitest-environment jsdom
import React, { useEffect } from "react"
import { act } from "@testing-library/react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { editor } from "monaco-editor"
import type { Monaco } from "@monaco-editor/react"
import { findHook, renderComponent } from "../../../test/component"
import rootReducer from "../../../store/reducers"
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

const fakeModel = (value: string) => ({
  uri: { toString: () => "inmemory://model" },
  getValue: () => value,
  getValueLength: () => value.length,
  getLineCount: () => value.split("\n").length,
  getVersionId: () => 1,
  getFullModelRange: () => ({}),
  isDisposed: () => false,
  dispose: () => undefined,
})

const fakeMonaco = {
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { Enter: 1, F9: 2, KeyE: 3, KeyF: 4, KeyK: 5, KeyL: 6, KeyT: 7 },
  editor: { createModel: fakeModel, setModelMarkers: () => undefined },
} as unknown as Monaco

const fakeEditor = () => {
  let model = fakeModel("")
  return {
    getModel: () => model,
    setModel: (next: typeof model) => {
      model = next
    },
    getValue: () => model.getValue(),
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    getSelection: () => null,
    getVisibleRanges: () => [],
    getContainerDomNode: () => document.createElement("div"),
    updateOptions: () => undefined,
    deltaDecorations: () => [],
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
  } as unknown as editor.IStandaloneCodeEditor
}

// Runs the editor action with this label, as its key binding does.
const runEditorAction = (label: string) => {
  const action = editorActions.find((action) => action.label === label)
  if (!action) throw new Error(`No editor action "${label}"`)
  void action.run(fakeEditor())
}

// The latest context value, read after every provider render.
let editorContext: EditorContext
const Probe = () => {
  editorContext = useEditor()
  return <div data-hook="editor-ready" />
}

const renderEditor = () =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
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

beforeEach(async () => {
  editorActions = []
  monacoStandIn.mount = (onMount) => onMount(fakeEditor(), fakeMonaco)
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
