// @vitest-environment jsdom
import React from "react"
import { act, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../../../store"
import { renderComponent } from "../../../test/component"
import { NotebookProvider, useNotebookActions } from "./NotebookProvider"
import { useNotebookState } from "../../../test/notebookState"
import { QuestContext } from "../../../providers/QuestProvider"
import { questClient } from "../../../utils/questdb/queryClient"
import { QueryExecutionManager } from "../../../utils/questdb/queryExecutionManager"
import type { NotebookViewState } from "../../../store/notebook"
import { getBufferActionSeq } from "../../../utils/notebooks/notebookAIBridge"
import { enqueueBufferTask } from "../../../utils/notebooks/notebookBufferQueue"
import {
  getController,
  setNotebookModeTransition,
} from "../../../utils/notebooks/notebookController"

const editor = vi.hoisted(() => ({ updateBuffer: vi.fn() }))

vi.mock("../../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../../providers/EditorProvider", () => ({
  useEditor: () => ({
    updateBuffer: editor.updateBuffer,
    activeBuffer: { id: 999 },
    takeNotebookBatch: () => undefined,
  }),
}))
vi.mock("../../../hooks/useQueryExecution", () => ({
  useQueryExecution: () => ({ executorForRun: () => vi.fn() }),
}))
vi.mock("../../../store/notebookResults", () => ({
  pinNotebookSnapshots: () => () => {},
  pruneToRecentNotebooks: () => Promise.resolve(undefined),
  loadSnapshotCellIds: () => Promise.resolve([]),
  loadCellSnapshot: () => Promise.resolve(undefined),
  deleteCellSnapshot: () => Promise.resolve(undefined),
  copyNotebookSnapshots: () => Promise.resolve(undefined),
}))

let state!: ReturnType<typeof useNotebookState>
let actions!: ReturnType<typeof useNotebookActions>
const Probe = () => {
  state = useNotebookState()
  actions = useNotebookActions()
  return null
}

const mountNotebook = (
  initialState: NotebookViewState,
  { closedTab = false } = {},
) =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <QuestContext.Provider
        value={{
          quest: questClient,
          questExecution: new QueryExecutionManager(),
          buildVersion: { type: "oss", version: "test" },
          commitHash: "test",
        }}
      >
        <NotebookProvider
          bufferId={42}
          initialState={initialState}
          preview={closedTab}
        >
          <Probe />
        </NotebookProvider>
      </QuestContext.Provider>
    </Provider>,
  )

const lastStoredView = (): NotebookViewState | undefined => {
  const calls = editor.updateBuffer.mock.calls as [
    number,
    { notebookViewState?: NotebookViewState },
  ][]
  return calls.at(-1)?.[1].notebookViewState
}

const cells = [{ id: "c1", position: 0, value: "select 1" }]

describe("NotebookProvider display state", () => {
  it("stores Preview and Fullscreen with the notebook", async () => {
    // Given a notebook in Edit
    mountNotebook({ cells })

    // When the user switches it to Preview and Fullscreen
    act(() => {
      actions.setNotebookMode("preview")
      actions.setFullscreen(true)
    })

    // Then the notebook shows both and its document remembers them
    expect(state.notebookMode).toBe("preview")
    expect(state.fullscreen).toBe(true)
    await waitFor(() =>
      expect(lastStoredView()).toMatchObject({
        notebookMode: "preview",
        fullscreen: true,
      }),
    )
  })

  it("does not save or stale the notebook when either caller repeats its mode", async () => {
    // Given a mounted notebook already in Preview
    mountNotebook({ cells, notebookMode: "preview" })
    const seq = getBufferActionSeq(42)
    editor.updateBuffer.mockClear()

    // When both the user action and the live agent controller request Preview
    await act(async () => {
      actions.setNotebookMode("preview")
      await getController(42)!.mutate((parts) =>
        setNotebookModeTransition(parts, "preview"),
      )
      await enqueueBufferTask(42, () => undefined)
    })

    // Then neither request writes or invalidates the agent's read
    expect(state.notebookMode).toBe("preview")
    expect(editor.updateBuffer).not.toHaveBeenCalled()
    expect(getBufferActionSeq(42)).toBe(seq)
  })

  it("opens a closed tab in Edit and outside Fullscreen", () => {
    // Given a closed tab whose notebook was left in Preview and Fullscreen
    // When the tab is shown from the history
    mountNotebook(
      { cells, notebookMode: "preview", fullscreen: true },
      { closedTab: true },
    )

    // Then its SQL is visible and the console chrome stays
    expect(state.notebookMode).toBe("edit")
    expect(state.fullscreen).toBe(false)
  })
})
