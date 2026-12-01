// @vitest-environment jsdom
import { FakeBroadcastChannel } from "../../../../test/fakeBroadcastChannel"
import React, { Profiler } from "react"
import { act, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { authSessionState } from "../../../../modules/OAuth2/authSessionState"
import { renderComponent } from "../../../../test/component"
import {
  parseCellClipboardPayload,
  serializeCellClipboardPayload,
  type CellClipboardPayload,
} from "./cellClipboardPayload"
import {
  COPIED_CELLS_CHANNEL,
  setCopiedCells,
  useCopiedCells,
} from "./copiedCellsStore"

const PasteButton = () => {
  const copied = useCopiedCells()
  return <span>{copied ? "can paste" : "nothing copied"}</span>
}

const CopiedValue = () => {
  const copied = useCopiedCells()
  return <span>{copied?.cells[0].cell.value ?? "nothing copied"}</span>
}

const copyOf = (id: string): CellClipboardPayload => ({
  cells: [{ cell: { id, position: 0, value: `SELECT '${id}'` } }],
})

describe("copiedCellsStore", () => {
  it("updates every subscriber in one commit", () => {
    // Given a list notebook with a Paste Cell button between each pair of
    // its 50 cells
    let commits = 0
    renderComponent(
      <Profiler id="notebook" onRender={() => (commits += 1)}>
        {Array.from({ length: 50 }, (_, index) => (
          <PasteButton key={index} />
        ))}
      </Profiler>,
    )
    commits = 0

    // When a cell is copied from a keyboard shortcut, outside a React event,
    // and React renders the update it scheduled
    act(() =>
      setCopiedCells({
        cells: [],
      } as unknown as CellClipboardPayload),
    )

    // Then the buttons update together, in one commit
    expect(commits).toBe(1)
  })

  it("clears the in-app clipboard when the session ends without a reload", () => {
    authSessionState.markNonSSOAuthenticated()
    act(() =>
      setCopiedCells({
        cells: [{ cell: { id: "copied", position: 0, value: "select 1" } }],
      }),
    )
    renderComponent(<PasteButton />)
    expect(screen.getByText("can paste")).toBeInTheDocument()

    act(() => authSessionState.endSession())

    expect(screen.getByText("nothing copied")).toBeInTheDocument()
  })
})

describe("copiedCellsStore across console tabs", () => {
  let otherTab: FakeBroadcastChannel

  beforeEach(() => {
    otherTab = new FakeBroadcastChannel(COPIED_CELLS_CHANNEL)
  })

  afterEach(() => otherTab.close())

  it("takes the cells copied last in another console tab", () => {
    // Given cell "b" copied in this tab
    act(() => setCopiedCells(copyOf("b")))
    renderComponent(<CopiedValue />)

    // When another console tab copies cell "c"
    act(() => otherTab.postMessage(serializeCellClipboardPayload(copyOf("c"))))

    // Then this tab holds cell "c"
    expect(screen.getByText("SELECT 'c'")).toBeInTheDocument()
  })

  it.each([
    ["text that is not JSON", "SELECT 'c'"],
    [
      "another format",
      JSON.stringify({ format: "other", version: 1, cells: copyOf("c").cells }),
    ],
    ["no cells", serializeCellClipboardPayload({ cells: [] })],
    ["a value that is not text", copyOf("c")],
  ])("keeps this tab's copy when another tab sends %s", (_, message) => {
    // Given cell "b" copied in this tab
    act(() => setCopiedCells(copyOf("b")))
    renderComponent(<CopiedValue />)

    // When another tab sends a message that is not a cell copy
    act(() => otherTab.postMessage(message))

    // Then this tab still holds cell "b"
    expect(screen.getByText("SELECT 'b'")).toBeInTheDocument()
  })

  it("sends this tab's copy to the other console tabs", () => {
    // Given another console tab listening
    const received: unknown[] = []
    otherTab.addEventListener("message", (event) =>
      received.push((event as MessageEvent).data),
    )

    // When this tab copies cell "b"
    act(() => setCopiedCells(copyOf("b")))

    // Then the other tab receives cell "b" in the clipboard format
    expect(received).toHaveLength(1)
    expect(
      parseCellClipboardPayload(received[0] as string)?.cells.map(
        ({ cell }) => cell.value,
      ),
    ).toEqual(["SELECT 'b'"])
  })
})
