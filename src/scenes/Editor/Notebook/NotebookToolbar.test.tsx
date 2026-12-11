// @vitest-environment jsdom
import React from "react"
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { renderWithRedux } from "../../../test/renderWithRedux"
import { bufferStore } from "../../../store/buffers"
import { db } from "../../../store/db"
import { chartSyncOf } from "./cellVirtualization/chartZoomStore"
import { Notebook } from "./index"

vi.hoisted(() =>
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null),
)
const editor = vi.hoisted(() => ({
  activeBuffer: {
    id: 47,
    label: "Metrics",
    position: 0,
    value: "",
    notebookViewState: { cells: [] },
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
  useAIStatus: () => ({ canUse: false, status: null }),
  isBlockingAIStatus: () => false,
}))

it("keeps the selected crosshair and tooltips when toggling linked zoom", async () => {
  // Given a notebook whose user enables shared crosshairs and tooltips
  const user = userEvent.setup()
  vi.stubGlobal("matchMedia", () => ({ matches: false }))
  await db.buffers.put(editor.activeBuffer)
  renderWithRedux(<Notebook />)
  const open = async () =>
    user.click(await screen.findByRole("button", { name: "Link time charts" }))
  const item = (name: string) => screen.getByRole("menuitemcheckbox", { name })
  const tooltips = "Shared crosshair and tooltips"
  const zoom = "Zoom time charts together"
  await open()
  await user.click(item(tooltips))

  // When zoom linking is toggled on and back off
  for (const enabled of [true, false]) {
    await open()
    await user.click(item(zoom))

    // Then the saved document and the reopened menu retain both choices
    const expected = { crosshair: "tooltip", zoom: enabled }
    await waitFor(async () => {
      const stored = await bufferStore.getById(47)
      expect(stored?.notebookViewState?.settings?.chartSync).toEqual(expected)
    })
    expect(chartSyncOf(47)).toEqual(expected)
    await open()
    expect(item(tooltips)).toBeChecked()
    expect(item(zoom)).toHaveAttribute("aria-checked", String(enabled))
    await user.keyboard("{Escape}")
  }
})
