import { describe, expect, it } from "vitest"
import { makeBuffer, type Buffer } from "../../store/buffers"
import type { NotebookViewState } from "../../store/notebook"
import { endsRunAllLink, findRunAllNotebook } from "./runAllNotebook"

const SCRIPT = "select 1;\nselect 2;"
const VIEW: NotebookViewState = {
  cells: [
    { id: "c1", position: 0, value: "select 1", name: "Query 1" },
    { id: "c2", position: 1, value: "select 2", name: "Query 2" },
  ],
  focusedCellId: "c1",
}
const notebook = (extra: Partial<Buffer> = {}): Buffer => ({
  id: 7,
  ...makeBuffer({
    label: "Script – notebook",
    position: 1,
    notebookViewState: VIEW,
    runAllSource: { bufferId: 1, script: SCRIPT },
  }),
  ...extra,
})

describe("findRunAllNotebook", () => {
  it.each([
    { state: "same tab and text", buffer: notebook(), reused: true },
    {
      state: "one-character difference",
      buffer: notebook({
        runAllSource: { bufferId: 1, script: "select 1;\nselect 3;" },
      }),
      reused: false,
    },
    {
      state: "trailing whitespace difference",
      buffer: notebook({ runAllSource: { bufferId: 1, script: `${SCRIPT} ` } }),
      reused: false,
    },
    {
      state: "line ending difference",
      buffer: notebook({
        runAllSource: { bufferId: 1, script: "select 1;\r\nselect 2;" },
      }),
      reused: false,
    },
    {
      state: "case difference",
      buffer: notebook({
        runAllSource: { bufferId: 1, script: "SELECT 1;\nselect 2;" },
      }),
      reused: false,
    },
    {
      state: "other source tab",
      buffer: notebook({ runAllSource: { bufferId: 2, script: SCRIPT } }),
      reused: false,
    },
    {
      state: "closed notebook",
      buffer: notebook({ archived: true, archivedAt: 1, position: -1 }),
      reused: false,
    },
    {
      state: "closed notebook previewed from Tab history",
      buffer: notebook({ isTemporary: true }),
      reused: false,
    },
    {
      state: "no link",
      buffer: notebook({ runAllSource: undefined }),
      reused: false,
    },
    {
      state: "SQL tab with a link",
      buffer: notebook({ notebookViewState: undefined }),
      reused: false,
    },
  ])("$state: reused $reused", ({ buffer, reused }) => {
    // Given the stored tabs: the Run all's source tab and one candidate
    const source: Buffer = {
      id: 1,
      ...makeBuffer({ label: "Script", value: SCRIPT, position: 0 }),
    }

    // When a Run all of SCRIPT from tab 1 looks for its notebook
    const found = findRunAllNotebook([source, buffer], {
      bufferId: 1,
      script: SCRIPT,
    })

    // Then only an open notebook of the exact same tab and text is reused
    expect(found).toBe(reused ? buffer : undefined)
  })
})

describe("endsRunAllLink", () => {
  const cells = VIEW.cells
  it.each([
    {
      write: "closing the notebook",
      update: { archived: true, archivedAt: 1, position: -1 },
      ends: true,
    },
    { write: "renaming it", update: { label: "Kept results" }, ends: true },
    {
      write: "editing a cell's SQL",
      update: {
        notebookViewState: {
          ...VIEW,
          cells: [cells[0], { ...cells[1], value: "drop table t" }],
        },
      },
      ends: true,
    },
    {
      write: "adding a cell",
      update: {
        notebookViewState: {
          ...VIEW,
          cells: [...cells, { id: "c3", position: 2, value: "" }],
        },
      },
      ends: true,
    },
    {
      write: "reordering cells",
      update: {
        notebookViewState: { ...VIEW, cells: [cells[1], cells[0]] },
      },
      ends: true,
    },
    {
      write: "renaming a cell",
      update: {
        notebookViewState: {
          ...VIEW,
          cells: [{ ...cells[0], name: "Totals" }, cells[1]],
        },
      },
      ends: true,
    },
    {
      write: "a result and run status",
      update: {
        notebookViewState: {
          ...VIEW,
          cells: [{ ...cells[0], lastRunStatus: "success" as const }, cells[1]],
        },
      },
      ends: false,
    },
    {
      write: "moving the focus",
      update: { notebookViewState: { ...VIEW, focusedCellId: "c2" } },
      ends: false,
    },
    {
      write: "the same name",
      update: { label: "Script – notebook" },
      ends: false,
    },
    {
      write: "moving the tab",
      update: { position: 4 },
      ends: false,
    },
  ])("$write: ends $ends", ({ update, ends }) => {
    // Given a notebook a Run all created
    // When the write is applied
    // Then only a close or an authored change ends the link
    expect(endsRunAllLink(notebook(), update)).toBe(ends)
  })

  it("ignores tabs without a link", () => {
    // Given a notebook no Run all created
    // When it is closed
    // Then there is no link to end
    expect(
      endsRunAllLink(notebook({ runAllSource: undefined }), { archived: true }),
    ).toBe(false)
  })
})
