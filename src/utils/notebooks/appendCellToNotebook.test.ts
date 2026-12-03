import "../../test/stubBrowserGlobals"
import { beforeEach, describe, expect, it } from "vitest"

import type { NotebookCell } from "../../store/notebook"
import type { ViewParts } from "./notebookDexieView"
import {
  __resetNotebookControllerForTests,
  registerController,
  type NotebookTransitionResult,
} from "./notebookController"
import { appendCellToNotebook } from "./appendCellToNotebook"

const BUFFER_ID = 4

const unused = () => Promise.reject(new Error("not used by an append"))

// Registers a mounted notebook showing `parts`. Its controller records each
// transition result exactly as the provider's commit would receive it.
const mountNotebook = (
  parts: ViewParts,
): NotebookTransitionResult<unknown>[] => {
  const handed: NotebookTransitionResult<unknown>[] = []
  registerController({
    bufferId: BUFFER_ID,
    kind: "live",
    mutate: (transition) => {
      const out = transition(parts)
      handed.push(out)
      return Promise.resolve(out.result)
    },
    mutateWithResultStatus: unused,
    readView: unused,
    runCell: unused,
  })
  return handed
}

beforeEach(() => {
  __resetNotebookControllerForTests()
})

describe("appendCellToNotebook", () => {
  it("hands the controller only the appended cell, its grid seat and its id", async () => {
    // Given a mounted grid notebook with one half-width cell four rows tall
    const existing: NotebookCell = {
      id: "a",
      position: 0,
      value: "SELECT 1",
    }
    const handed = mountNotebook({
      cells: [existing],
      settings: {
        layoutMode: "grid",
        layout: [{ i: "a", x: 0, y: 0, w: 6, h: 4 }],
      },
      maximizedCellId: null,
      focusedCellId: null,
      notebookMode: "preview",
      fullscreen: true,
    })

    // When a named result-only cell is appended to it
    const cellId = await appendCellToNotebook(BUFFER_ID, "trades", {
      id: "new",
      name: "trades",
      autoRefresh: false,
      paneView: "result",
    })

    // Then the transition reports the new cell last, full width below the
    // existing one, with its id, and no effect beyond those the commit applies
    expect(cellId).toBe("new")
    expect(handed).toEqual([
      {
        parts: {
          cells: [
            existing,
            expect.objectContaining({
              id: "new",
              position: 1,
              value: "trades",
              name: "trades",
              autoRefresh: false,
              paneView: "result",
            }),
          ],
          settings: {
            layoutMode: "grid",
            layout: [
              { i: "a", x: 0, y: 0, w: 6, h: 4 },
              { i: "new", x: 0, y: 4, w: 12, h: 1 },
            ],
          },
          maximizedCellId: null,
          focusedCellId: null,
          notebookMode: "preview",
          fullscreen: true,
        },
        result: "new",
        touchedCellId: "new",
      },
    ])
  })
})
