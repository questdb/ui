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
  // The script lock as the provider's getter reads it.
  tabsLocked: false,
}))
vi.mock("../providers/EditorProvider", () => ({
  useEditor: () => ({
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
      stored: "the preview of a closed tab",
      tab: notebook({ archived: true, isTemporary: true }),
      locked: false,
      switched: true,
      notice: [],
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
    async ({ tab, locked, switched, notice }) => {
      // Given the stored tab, and the script lock
      mocks.getById.mockResolvedValue(tab)
      mocks.tabsLocked = locked
      const selectTab = mountSelectTab()

      // When the tab is selected
      await selectTab(42)

      // Then it comes to the front only when it is open and the tabs are free
      expect(mocks.getById).toHaveBeenCalledWith(42)
      expect(mocks.setActiveBuffer.mock.calls).toEqual(
        switched ? [[tab, { canActivate: ANY_FUNCTION }]] : [],
      )
      expect(mocks.info.mock.calls).toEqual(notice)
    },
  )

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
