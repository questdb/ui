// @vitest-environment jsdom
import React from "react"
import { act, render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Buffer } from "../store/buffers"
import { useSelectTab } from "./useSelectTab"

const mocks = vi.hoisted(() => ({
  setActiveBuffer: vi.fn(),
  getById: vi.fn(),
  info: vi.fn<[content: unknown, options?: unknown], void>(),
  // Closed-tab preview identity is held by the provider, not in storage.
  previewedBufferId: null as number | null,
  // The script lock as the provider's getter reads it.
  tabsLocked: false,
}))
vi.mock("../providers/EditorProvider", () => ({
  useEditor: () => ({
    getPreviewedBufferId: () => mocks.previewedBufferId,
    setActiveBuffer: mocks.setActiveBuffer,
    getTabsDisabled: () => mocks.tabsLocked,
  }),
}))
vi.mock("../store/buffers", () => ({
  bufferStore: { getById: mocks.getById },
}))
vi.mock("../components/Toast", () => ({ toast: { info: mocks.info } }))

// Matches the canActivate check a switch is given.
const ANY_FUNCTION: unknown = expect.any(Function)

const notebook = (fields: Partial<Buffer> = {}): Buffer => ({
  id: 42,
  label: "Notebook",
  value: "",
  position: 3,
  notebookViewState: { cells: [] },
  ...fields,
})

const mountSelectTab = () => {
  let selectTab!: ReturnType<typeof useSelectTab>
  const Probe = () => {
    selectTab = useSelectTab()
    return null
  }
  render(<Probe />)
  return (bufferId: number) =>
    act(async () => {
      await selectTab(bufferId)
    })
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.previewedBufferId = null
  mocks.tabsLocked = false
  mocks.setActiveBuffer.mockResolvedValue(true)
})

describe("selecting a tab as the tab bar does", () => {
  // What the stored tab is when the tab is selected, and what selecting it
  // does: the tab bar's click and the "View" of a notebook that became ready
  // in the background share this path.
  it.each([
    {
      stored: "an open notebook",
      tab: notebook(),
      locked: false,
      switched: true,
      notice: [],
    },
    {
      stored: "the visible preview of a closed tab",
      tab: notebook({ archived: true, archivedAt: 1 }),
      previewed: true,
      locked: false,
      switched: true,
      notice: [],
    },
    {
      stored: "a closed tab with an obsolete stored preview flag",
      tab: notebook({ archived: true, archivedAt: 1, isTemporary: true }),
      locked: false,
      switched: false,
      notice: [],
    },
    {
      stored: "a visible preview while a script locks the tabs",
      tab: notebook({ archived: true, archivedAt: 1 }),
      previewed: true,
      locked: true,
      switched: false,
      notice: [
        [
          "A script is running. Open the tab once it finishes.",
          { toastId: "script-running" },
        ],
      ],
    },
    {
      stored: "a closed tab",
      tab: notebook({ archived: true, archivedAt: 1 }),
      locked: false,
      switched: false,
      notice: [],
    },
    {
      stored: "no tab (deleted)",
      tab: undefined,
      locked: false,
      switched: false,
      notice: [],
    },
    {
      stored: "an open notebook while a script locks the tabs",
      tab: notebook(),
      locked: true,
      switched: false,
      notice: [
        [
          "A script is running. Open the tab once it finishes.",
          { toastId: "script-running" },
        ],
      ],
    },
  ])(
    "selecting $stored switches to it: $switched",
    async ({ tab, previewed, locked, switched, notice }) => {
      // Given the stored tab, the preview on screen, and the script lock
      mocks.getById.mockResolvedValue(tab)
      mocks.previewedBufferId = previewed ? 42 : null
      mocks.tabsLocked = locked
      const selectTab = mountSelectTab()

      // When the tab is selected
      await selectTab(42)

      // Then only an open tab or visible preview can come to the front,
      // using the fresh stored row as the source of its content.
      expect(mocks.getById).toHaveBeenCalledWith(42)
      const selected = previewed ? { ...tab, isTemporary: true } : tab
      expect(mocks.setActiveBuffer.mock.calls).toEqual(
        switched ? [[selected, { canActivate: ANY_FUNCTION }]] : [],
      )
      expect(mocks.info.mock.calls).toEqual(notice)
    },
  )

  it("does not select a preview dismissed while its switch waits", async () => {
    // Given a closed tab under preview and a switch that waits its turn
    const stored = notebook({ archived: true, archivedAt: 1 })
    mocks.getById.mockResolvedValue(stored)
    mocks.previewedBufferId = 42
    mocks.setActiveBuffer.mockImplementation(
      (_tab: Buffer, options: { canActivate: () => boolean }) => {
        mocks.previewedBufferId = null
        return Promise.resolve(options.canActivate())
      },
    )
    const selectTab = mountSelectTab()

    // When the preview is selected, but dismissed before the switch runs
    await selectTab(42)

    // Then the switch is refused at its last check
    expect(mocks.setActiveBuffer.mock.calls).toEqual([
      [{ ...stored, isTemporary: true }, { canActivate: ANY_FUNCTION }],
    ])
    expect(
      await (mocks.setActiveBuffer.mock.results[0].value as Promise<boolean>),
    ).toBe(false)
  })

  it("does not switch when a script locks the tabs while the switch waits", async () => {
    // Given a switch that waits its turn, during which a script starts
    mocks.getById.mockResolvedValue(notebook())
    mocks.setActiveBuffer.mockImplementation(
      (_tab: Buffer, options: { canActivate: () => boolean }) => {
        mocks.tabsLocked = true
        return Promise.resolve(options.canActivate())
      },
    )
    const selectTab = mountSelectTab()

    // When the tab is selected
    await selectTab(42)

    // Then the switch is refused at its last check
    expect(
      await (mocks.setActiveBuffer.mock.results[0].value as Promise<boolean>),
    ).toBe(false)
  })
})
