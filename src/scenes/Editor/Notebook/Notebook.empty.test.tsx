// @vitest-environment jsdom
import "fake-indexeddb/auto"
import React from "react"
import { screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../test/renderWithRedux"
import { bufferStore } from "../../../store/buffers"
import { db } from "../../../store/db"
import type {
  NotebookVariable,
  NotebookViewState,
} from "../../../store/notebook"
import { GlobalVariablesProvider } from "./variables/globals/GlobalVariablesProvider"
import { Notebook } from "./index"

vi.hoisted(() =>
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null),
)

const editor = vi.hoisted(() => ({
  activeBuffer: {
    id: 48,
    label: "Empty",
    position: 0,
    value: "",
    notebookViewState: { cells: [] } as NotebookViewState,
  },
  buffers: [],
  isNavigatingFromSearchRef: { current: false },
}))

vi.mock("../../../providers/EditorProvider", () => ({
  useEditor: () => ({
    ...editor,
    updateBuffer: bufferStore.update,
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../providers/AIConversationProvider", () => ({
  useAIConversationActions: () => ({}),
}))
vi.mock("../../../providers/AIStatusProvider", () => ({
  useAIStatus: () => ({ canUse: false, unavailableReason: "", status: null }),
  isBlockingAIStatus: () => false,
}))

const TEXT_VARIABLE: NotebookVariable = {
  name: "venue",
  kind: "text",
  value: "'NYSE'",
  valueAuthored: true,
}

const LIST_VARIABLE: NotebookVariable = {
  name: "side",
  kind: "list",
  source: { type: "custom", entries: "'BUY', 'SELL'" },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: "all",
}

const GLOBAL_TEXT_VARIABLE: NotebookVariable = {
  name: "env",
  kind: "text",
  value: "'prod'",
  valueAuthored: true,
}

let nextBufferId = 100

const renderEmptyNotebook = async ({
  variables,
  globals = [],
}: {
  variables?: NotebookVariable[]
  globals?: NotebookVariable[]
}) => {
  nextBufferId += 1
  editor.activeBuffer = {
    id: nextBufferId,
    label: "Empty",
    position: 0,
    value: "",
    notebookViewState: {
      cells: [],
      settings: variables ? { variables } : undefined,
    },
  }
  await db.buffers.put(editor.activeBuffer)
  if (globals.length > 0) {
    await db.notebook_globals.put({
      id: "globals",
      variables: globals,
      revision: 1,
    })
  }
  return renderWithRedux(
    <GlobalVariablesProvider>
      <Notebook />
    </GlobalVariablesProvider>,
  )
}

describe("empty Notebook variables bar", () => {
  beforeEach(async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    await db.open()
    await Promise.all([db.buffers.clear(), db.notebook_globals.clear()])
  })

  it.each([
    [
      "a local text variable",
      { variables: [TEXT_VARIABLE] },
      "variable-text-venue",
    ],
    [
      "a local list variable",
      { variables: [LIST_VARIABLE] },
      "variable-list-side",
    ],
    [
      "a global text variable",
      { globals: [GLOBAL_TEXT_VARIABLE] },
      "variable-text-env",
    ],
  ])(
    "renders the variables bar in an empty notebook with %s",
    async (_, seed, expectedHook) => {
      // Given an empty notebook seeded with a variable that belongs in the bar
      const { container } = await renderEmptyNotebook(seed)

      // When the notebook finishes mounting
      await waitFor(() => {
        // Then the variables bar and picker are rendered
        expect(
          container.querySelector('[data-hook="notebook-variables-bar"]'),
        ).not.toBeNull()
        expect(
          container.querySelector(`[data-hook="${expectedHook}"]`),
        ).not.toBeNull()
      })
      expect(
        screen.getByRole("button", { name: "Add Cell" }),
      ).toBeInTheDocument()
    },
  )
})
