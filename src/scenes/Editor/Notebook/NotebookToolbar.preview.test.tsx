// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import type { NotebookMode } from "../../../store/notebook"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { NotebookToolbar } from "./NotebookToolbar"

const notebook = vi.hoisted(() => ({
  mode: "edit" as NotebookMode,
  fullscreen: false,
  archived: false,
  actions: {
    updateSettings: vi.fn(),
    setNotebookMode: vi.fn(() => true),
    setFullscreen: vi.fn(),
    stopBatchRun: vi.fn(),
  },
  track: vi.fn(),
}))
vi.mock("./NotebookProvider", () => ({
  useNotebookSettings: () => ({}),
  useNotebookCellsState: () => ({
    cells: [],
    batchRun: null,
    batchSummary: null,
    notebookMode: notebook.mode,
    fullscreen: notebook.fullscreen,
  }),
  useNotebookActions: () => notebook.actions,
  useNotebookBufferId: () => 1,
  useNotebookPreview: () => false,
}))
vi.mock("./useNotebookTelemetry", () => ({
  useNotebookTelemetry: () => notebook.track,
}))
vi.mock("../../../providers/EditorProvider", () => ({
  useEditor: () => {
    const buffer = {
      id: 1,
      label: "Dashboard",
      archived: notebook.archived,
      notebookViewState: { cells: [] },
    }
    return {
      activeBuffer: buffer,
      buffers: [buffer],
      duplicateNotebook: vi.fn(),
      updateBuffer: vi.fn(),
    }
  },
}))
vi.mock("../../../providers/AIConversationProvider", () => ({
  useAIConversationActions: () => ({ openNotebookChat: vi.fn() }),
}))
vi.mock("../../../providers/AIStatusProvider", () => ({
  isBlockingAIStatus: () => false,
  useAIStatus: () => ({ canUse: true, unavailableReason: null, status: null }),
}))
vi.mock("../../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
// The controls stand in by name; each has its own tests.
vi.mock("./variables/editor/VariablesDialog", async () => {
  const { Button } = await import("../../../components")
  return { VariablesDialog: () => <Button>Variables</Button> }
})
vi.mock("./variables/NotebookTimeRangeControl", async () => {
  const { Button } = await import("../../../components")
  return { NotebookTimeRangeControl: () => <Button>Time range</Button> }
})
vi.mock("./NotebookRefreshControl", async () => {
  const { Button } = await import("../../../components")
  return { NotebookRefreshControl: () => <Button>Refresh all</Button> }
})
vi.mock("./NotebookViewToggle", async () => {
  const { Button } = await import("../../../components")
  return { NotebookLayoutToggle: () => <Button>Notebook layout</Button> }
})

const button = (name: string) => screen.queryByRole("button", { name })

beforeEach(() => {
  vi.clearAllMocks()
  notebook.mode = "edit"
  notebook.fullscreen = false
  notebook.archived = false
})

describe("NotebookToolbar", () => {
  it("offers the editing controls in Edit", () => {
    // Given / When
    renderComponent(<NotebookToolbar />)

    // Then
    for (const name of [
      "Rename notebook",
      "Variables",
      "Notebook layout",
      "Undo",
      "Redo",
      "Preview",
      "Fullscreen",
    ])
      expect(button(name), name).toBeInTheDocument()
  })

  it("keeps only the viewing controls in Preview", () => {
    // Given a notebook in Preview
    notebook.mode = "preview"

    // When
    renderComponent(<NotebookToolbar />)

    // Then the editing controls are gone
    for (const name of [
      "Rename notebook",
      "Variables",
      "Notebook layout",
      "Undo",
      "Redo",
    ])
      expect(button(name), name).not.toBeInTheDocument()
    // And the viewing controls stay
    expect(screen.getByText("Dashboard")).toBeInTheDocument()
    for (const name of [
      "Build with AI",
      "Duplicate notebook",
      "Export notebook",
      "Time range",
      "Refresh all",
      "Fullscreen",
      "Edit",
    ])
      expect(button(name), name).toBeInTheDocument()
  })

  it("hides Build with AI in Fullscreen", () => {
    // Given a notebook in Fullscreen, where the AI chat cannot dock
    notebook.fullscreen = true

    // When
    renderComponent(<NotebookToolbar />)

    // Then
    expect(button("Build with AI")).not.toBeInTheDocument()
    expect(button("Exit fullscreen")).toBeInTheDocument()
  })

  it("has no Preview or Fullscreen in a closed tab", () => {
    // Given a closed tab
    notebook.archived = true

    // When
    renderComponent(<NotebookToolbar />)

    // Then
    expect(button("Preview")).not.toBeInTheDocument()
    expect(button("Fullscreen")).not.toBeInTheDocument()
  })

  it("switches the mode and Fullscreen from its buttons", async () => {
    // Given a notebook in Edit
    renderComponent(<NotebookToolbar />)

    // When the user enters Preview and Fullscreen
    await userEvent.click(button("Preview")!)
    await userEvent.click(button("Fullscreen")!)

    // Then both are stored and reported as button changes
    expect(notebook.actions.setNotebookMode).toHaveBeenCalledWith("preview")
    expect(notebook.actions.setFullscreen).toHaveBeenCalledWith(true)
    expect(notebook.track).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_MODE_CHANGE,
      { mode: "preview", trigger: "button" },
    )
    expect(notebook.track).toHaveBeenCalledWith(
      ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE,
      { fullscreen: true, trigger: "button" },
    )
  })
})
