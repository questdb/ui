// @vitest-environment jsdom
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { loader } from "@monaco-editor/react"
import { beforeEach, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import type { ToolDiff } from "../../providers/AIStatusProvider"
import { AgentToolDetails } from "./AgentToolDetails"

vi.mock("../../utils/monacoInit", () => ({
  getMonacoThemeName: (mode: string) => `questdb-${mode}`,
}))

// Monaco does not run in jsdom. This stands in for its models and its diff
// editor, which reports a model that is disposed of while it is shown.
const monaco = vi.hoisted(() => {
  type Model = { text: string; dispose: () => void }
  type Shown = { original: Model; modified: Model } | null
  const models = new Set<Model>()
  const errors: string[] = []
  const editors = new Set<{ model: Shown }>()
  const createModel = (text: string) => {
    const model: Model = {
      text,
      dispose: () => {
        models.delete(model)
        for (const { model: shown } of editors)
          if (shown?.original === model || shown?.modified === model)
            errors.push("TextModel got disposed before DiffEditorWidget model")
      },
    }
    models.add(model)
    return model
  }
  const codeEditor = {
    getContentHeight: () => 54,
    onDidContentSizeChange: () => undefined,
    getOption: () => true,
    setValue: () => undefined,
  }
  return {
    models,
    errors,
    editors,
    Uri: { parse: (path: string) => path },
    editor: {
      EditorOption: { readOnly: 1 },
      createModel,
      getModel: () => null,
      setTheme: () => undefined,
      onDidChangeMarkers: () => ({ dispose: () => undefined }),
      create: (_: unknown, { model }: { model: Model }) => ({
        ...codeEditor,
        getModel: () => model,
        saveViewState: () => null,
        restoreViewState: () => undefined,
        updateOptions: () => undefined,
        dispose: () => undefined,
      }),
      createDiffEditor: () => {
        const state = { model: null as Shown }
        editors.add(state)
        return {
          getModel: () => state.model,
          setModel: (model: Shown) => {
            state.model = model
          },
          getModifiedEditor: () => codeEditor,
          getOriginalEditor: () => codeEditor,
          updateOptions: () => undefined,
          dispose: () => editors.delete(state),
        }
      },
    },
  }
})

const notes: ToolDiff = { path: "/a/notes.txt", oldText: "a", newText: "b" }
const query: ToolDiff = {
  path: "/a/q.sql",
  oldText: "select 1",
  newText: "select 2",
}

beforeEach(() => {
  loader.config({ monaco: monaco as never })
  monaco.models.clear()
  monaco.editors.clear()
  monaco.errors.length = 0
})

it.each<{ label: string; after: ToolDiff[] | null; models: number }>([
  { label: "the step closes", after: null, models: 0 },
  { label: "one of the files is no longer shown", after: [notes], models: 2 },
  {
    label: "a file turns out to be new",
    after: [notes, { ...query, oldText: null }],
    models: 3,
  },
  {
    label: "a file grows too large to show",
    after: [notes, { ...query, truncated: true }],
    models: 2,
  },
])(
  "leaves no error and no model of a closed diff behind when $label",
  async ({ after, models }) => {
    // Given the open diffs of two changed files
    const view = renderComponent(<AgentToolDetails diffs={[notes, query]} />)
    await waitFor(() => expect(monaco.editors.size).toBe(2))
    expect(monaco.models.size).toBe(4)

    // When
    await act(async () => {
      if (after) view.rerender(<AgentToolDetails diffs={after} />)
      else view.unmount()
      await Promise.resolve()
    })

    // Then
    await waitFor(() => expect(monaco.models.size).toBe(models))
    expect(monaco.errors).toEqual([])
  },
)
