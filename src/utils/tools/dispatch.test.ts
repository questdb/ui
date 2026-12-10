import { READ_DETAILS_WITHHELD } from "./agentReadPolicy"
import { describe, it, expect, beforeEach, vi } from "vitest"
import type { Permissions } from "./permissions"
import { __resetNotebookAIBridgeForTests } from "../notebooks/notebookAIBridge"
import { dispatchTool, withPicture } from "./dispatch"

const noop = () => undefined

// Every agent surface supplies permissions and a validator; tests that do not
// exercise gating use the widest grant and a validator that classifies as DQL.
const ALL_GRANTED: Permissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}
const dqlValidator = () =>
  Promise.resolve({ query: "", columns: [], timestamp: 0 })

beforeEach(() => {
  __resetNotebookAIBridgeForTests()
})

describe("dispatch — create/duplicate/activate", () => {
  const makeClient = (
    overrides: Partial<Parameters<typeof dispatchTool>[2]> = {},
  ) =>
    ({
      createNotebook: vi.fn(() => Promise.resolve({ bufferId: 9, label: "n" })),
      duplicateNotebook: vi.fn(() =>
        Promise.resolve({ bufferId: 9, label: "copy" }),
      ),
      activateNotebook: vi.fn(() => Promise.resolve(true)),
      ...overrides,
    }) as unknown as Parameters<typeof dispatchTool>[2]

  it("create_notebook tells the agent it was built in the background", async () => {
    // Given a client that creates notebooks
    const client = makeClient()

    // When the agent creates a notebook
    const res = await dispatchTool(
      "create_notebook",
      { label: "n" },
      client,
      noop,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the response carries a hint (the exact wording is pinned in toolDispatch.test.ts)
    const parsed = JSON.parse(res.content) as { hint?: string }
    expect(typeof parsed.hint).toBe("string")
  })

  it("duplicate_notebook tells the agent it was built in the background", async () => {
    // Given a client that duplicates notebooks
    const client = makeClient()

    // When the agent duplicates a notebook
    const res = await dispatchTool(
      "duplicate_notebook",
      { buffer_id: 1 },
      client,
      noop,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then the response carries a hint (the exact wording is pinned in toolDispatch.test.ts)
    const parsed = JSON.parse(res.content) as { hint?: string }
    expect(typeof parsed.hint).toBe("string")
  })

  it("create_notebook forwards the dispatch signal", async () => {
    // Given a cancellable create operation
    const createNotebook = vi.fn(() =>
      Promise.resolve({ bufferId: 9, label: "n" }),
    )
    const client = makeClient({ createNotebook })
    const signal = new AbortController().signal

    // When dispatch creates the notebook
    await dispatchTool(
      "create_notebook",
      { label: "n" },
      client,
      noop,
      ALL_GRANTED,
      dqlValidator,
      signal,
    )

    // Then the per-call signal reaches the model tools client
    expect(createNotebook).toHaveBeenCalledWith("n", signal)
  })

  it("duplicate_notebook forwards the dispatch signal", async () => {
    // Given a cancellable duplicate operation
    const duplicateNotebook = vi.fn(() =>
      Promise.resolve({ bufferId: 9, label: "copy" }),
    )
    const client = makeClient({ duplicateNotebook })
    const signal = new AbortController().signal

    // When dispatch duplicates the notebook
    await dispatchTool(
      "duplicate_notebook",
      { buffer_id: 1 },
      client,
      noop,
      ALL_GRANTED,
      dqlValidator,
      signal,
    )

    // Then the per-call signal reaches the model tools client
    expect(duplicateNotebook).toHaveBeenCalledWith(1, signal)
  })

  it("activate_notebook switches to the given buffer and focuses the cell", async () => {
    // Given a client
    const activateNotebook = vi.fn(() => Promise.resolve(true))
    const client = makeClient({ activateNotebook })
    // When activate_notebook dispatches with a cell to focus
    const res = await dispatchTool(
      "activate_notebook",
      { buffer_id: 9, cell_to_focus: "c2" },
      client,
      noop,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it activated that buffer, passing the cell to focus through
    expect(activateNotebook).toHaveBeenCalledWith(9, "c2")
    expect(res.is_error).toBeUndefined()
  })

  it("activate_notebook reports activation_failed when the tab can't be opened", async () => {
    // Given activation fails
    const client = makeClient({
      activateNotebook: vi.fn(() => Promise.resolve(false)),
    })
    // When activate_notebook dispatches
    const res = await dispatchTool(
      "activate_notebook",
      { buffer_id: 9, cell_to_focus: null },
      client,
      noop,
      ALL_GRANTED,
      dqlValidator,
    )
    // Then it is an error naming the failure
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/activation_failed/)
  })
})

describe("dispatch — get_cell_image", () => {
  it("needs the read permission: a picture shows query results", async () => {
    // Given an agent without read
    const res = await dispatchTool(
      "get_cell_image",
      { buffer_id: 1, cell_id: "c" },
      {} as Parameters<typeof dispatchTool>[2],
      noop,
      { grantSchemaAccess: true, read: false, write: false },
      dqlValidator,
    )

    // Then
    expect(res.is_error).toBe(true)
    expect(res.content).toMatch(/PERMISSION_DENIED.*'read'/)
    expect(res.images).toBeUndefined()
  })

  it("sends the picture beside the text, and none with an error", () => {
    // Given
    const picture = { data: "QUJD", width: 2, height: 1 }

    // When / Then
    expect(withPicture({ content: "{}" }, picture)).toEqual({
      content: "{}",
      images: [{ data: "QUJD", mimeType: "image/png" }],
    })
    expect(withPicture({ content: "no", is_error: true }, picture)).toEqual({
      content: "no",
      is_error: true,
    })
    expect(withPicture({ content: "{}" }, null)).toEqual({ content: "{}" })
  })
})

describe("agent Read projection", () => {
  it("withholds ordinary validation diagnostics without Read", async () => {
    const diagnostic = "Example query validation diagnostic"
    const validateQuery = vi.fn(() =>
      Promise.resolve({
        valid: false as const,
        error: diagnostic,
        position: 4,
      }),
    )
    const call = (read: boolean) =>
      dispatchTool(
        "validate_query",
        { query: "SELECT unit FROM measurements" },
        { validateQuery } as unknown as Parameters<typeof dispatchTool>[2],
        noop,
        { grantSchemaAccess: true, read, write: false },
        dqlValidator,
      )
    const restricted = await call(false)
    expect(restricted.is_error).toBeFalsy()
    expect(JSON.parse(restricted.content)).toEqual({
      valid: false,
      read_withheld: READ_DETAILS_WITHHELD,
    })
    expect(JSON.parse((await call(true)).content)).toEqual({
      valid: false,
      error: diagnostic,
      position: 4,
    })
  })

  it("rechecks Read before attaching an asynchronous result", async () => {
    let read = true
    let finish!: (value: {
      valid: false
      error: string
      position: number
    }) => void
    const validateQuery = () =>
      new Promise<Parameters<typeof finish>[0]>((resolve) => {
        finish = resolve
      })
    const pending = dispatchTool(
      "validate_query",
      { query: "SELECT unit FROM measurements" },
      { validateQuery } as unknown as Parameters<typeof dispatchTool>[2],
      noop,
      () => ({ grantSchemaAccess: true, read, write: false }),
      dqlValidator,
    )
    read = false
    finish({ valid: false, error: "Example late diagnostic", position: 4 })
    const response = await pending
    expect(response.is_error).toBe(true)
    expect(response.content).toContain("Read permission")
    expect(response.content).not.toContain("Example late diagnostic")
  })
})

it("returns catalog configuration with Schema and catalog statistics with Read", async () => {
  const detail = {
    table_name: "measurements",
    walEnabled: true,
    table_row_count: 127,
    table_max_timestamp: "2026-01-01",
  }
  const getTableDetails = vi.fn(() => Promise.resolve(detail))
  const call = (read: boolean) =>
    dispatchTool(
      "get_table_details",
      { table_name: detail.table_name },
      { getTableDetails } as unknown as Parameters<typeof dispatchTool>[2],
      noop,
      { grantSchemaAccess: true, read, write: false },
      dqlValidator,
    )
  expect(JSON.parse((await call(false)).content)).toEqual({
    table_name: "measurements",
    walEnabled: true,
    read_withheld: READ_DETAILS_WITHHELD,
  })
  expect(JSON.parse((await call(true)).content)).toEqual(detail)
})
