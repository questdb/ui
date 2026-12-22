// @vitest-environment jsdom
import React from "react"
import { act, render, type RenderResult } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Buffer } from "../../store/buffers"
import { renderComponent } from "../../test/component"
import { useSharedNotebookLink } from "./useSharedNotebookLink"

const SHARED_SQL = "select 1;\nselect 2;"

const tab = (id: number, value: string) =>
  ({
    id,
    label: `Tab ${id}`,
    value,
    position: id,
    editorViewState: {},
  }) as Buffer

const mocks = vi.hoisted(() => ({
  // The tab the last render showed, and the live one EditorProvider's
  // getters read: a switch is live before React renders it.
  renderedBuffer: undefined as unknown as Buffer,
  liveBuffer: undefined as unknown as Buffer,
  // The tab the store adds; addOrReuseBuffer returns it as added.
  addBuffer: vi.fn(),
  addOrReuseBuffer: async (...args: unknown[]) => {
    const buffer = (await mocks.addBuffer(...args)) as unknown
    return buffer && { buffer, count: 1, reused: false }
  },
  setActiveBuffer: vi.fn(),
  getById: vi.fn(),
  info: vi.fn<[content: unknown, options?: unknown], void>(),
  error: vi.fn(),
}))
vi.mock("../../providers/EditorProvider", () => ({
  useEditor: () => ({
    activeBuffer: mocks.renderedBuffer,
    buffers: [mocks.renderedBuffer, mocks.liveBuffer],
    getActiveBuffer: () => mocks.liveBuffer,
    getActiveBufferId: () => mocks.liveBuffer.id,
    addOrReuseBuffer: mocks.addOrReuseBuffer,
    setActiveBuffer: mocks.setActiveBuffer,
  }),
}))
vi.mock("../../hooks/useEditorBusy", () => ({
  useEditorBusy: () => () => false,
}))
vi.mock("../../components", () => ({
  toast: { error: mocks.error, info: mocks.info },
}))
vi.mock("../../components/Toast", () => ({
  toast: { error: mocks.error, info: mocks.info },
}))
vi.mock("../../store/buffers", async (original) => ({
  ...(await original<typeof import("../../store/buffers")>()),
  bufferStore: { getById: mocks.getById },
}))
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))

let renderer: RenderResult | undefined
const mountWithLink = () => {
  history.replaceState(
    null,
    "",
    `/console/?query=${encodeURIComponent(SHARED_SQL)}`,
  )
  const Harness = () => {
    useSharedNotebookLink()
    return null
  }
  act(() => {
    renderer = render(<Harness />)
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  const notebook = { id: 42, label: "Notebook", position: 3 }
  mocks.addBuffer.mockResolvedValue(notebook)
  mocks.getById.mockResolvedValue(notebook)
  mocks.setActiveBuffer.mockImplementation(
    (_buffer, options?: { canActivate?: () => boolean }) =>
      Promise.resolve(options?.canActivate?.() ?? true),
  )
})
afterEach(() => {
  act(() => renderer?.unmount())
  history.replaceState(null, "", "/console/")
})

describe("shared notebook link", () => {
  it("places its notebook next to the live active tab that holds the shared queries", async () => {
    // Given the console switched to tab 2, which holds the shared queries,
    // before React rendered the switch (the last render shows tab 1)
    mocks.renderedBuffer = tab(1, "select 99;")
    mocks.liveBuffer = tab(2, SHARED_SQL)

    // When a multi-statement link opens
    mountWithLink()
    await vi.waitFor(() => expect(mocks.setActiveBuffer).toHaveBeenCalled())

    // Then the notebook is named after and placed next to tab 2, and opened
    // because tab 2 is still active
    expect(mocks.addBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Tab 2 – notebook" }),
      expect.objectContaining({ activate: false, afterBufferId: 2 }),
    )
    expect(await mocks.setActiveBuffer.mock.results[0].value).toBe(true)
    expect(mocks.info).not.toHaveBeenCalled()
  })

  it("keeps its notebook in the background after a switch React has not rendered yet", async () => {
    // Given a link opened on tab 1, whose notebook is still being created
    let created!: (notebook: unknown) => void
    mocks.addBuffer.mockReturnValue(
      new Promise((resolve) => {
        created = resolve
      }),
    )
    mocks.renderedBuffer = tab(1, SHARED_SQL)
    mocks.liveBuffer = mocks.renderedBuffer
    mountWithLink()
    await vi.waitFor(() => expect(mocks.addBuffer).toHaveBeenCalled())

    // When the user switches to tab 2, and the render still shows tab 1
    mocks.liveBuffer = tab(2, "select 99;")
    await act(async () => {
      created({ id: 42, label: "Notebook", position: 3 })
      await Promise.resolve()
    })

    // Then the notebook stays in the background with the info toast
    await vi.waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(1))
    const { container, getByRole } = renderComponent(
      mocks.info.mock.calls[0][0] as React.ReactElement,
    )
    expect(container).toHaveTextContent(/^Notebook is ready\.View$/)
    expect(getByRole("button", { name: "View" })).toBeInTheDocument()
    const activations = await Promise.all(
      mocks.setActiveBuffer.mock.results.map(
        (result) => result.value as Promise<boolean>,
      ),
    )
    expect(activations).not.toContain(true)
  })
})
