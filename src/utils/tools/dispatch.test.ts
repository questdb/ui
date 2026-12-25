import { READ_DETAILS_WITHHELD } from "./agentReadPolicy"
import { describe, it, expect, beforeEach, vi } from "vitest"
import type { Permissions } from "./permissions"
import type { StatusCallback } from "../ai/aiAssistant"
import { __resetNotebookAIBridgeForTests } from "../notebooks/notebookAIBridge"
import { dispatchTool, withPicture } from "./dispatch"
import { PERMISSIONS_REVOKED_REASON, TOOL_DEADLINE_REASON } from "./toolStatus"
import { AIOperationStatus } from "../../providers/AIStatusProvider"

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

describe("dispatch — failed steps", () => {
  const readOnly: Permissions = {
    grantSchemaAccess: true,
    read: true,
    write: false,
  }

  it("marks the step a failed tool showed as failed, with the reason", async () => {
    // Given a table the client cannot describe
    const setStatus = vi.fn<Parameters<StatusCallback>, void>()
    const client = {
      getTableDetails: vi.fn(() => Promise.resolve(null)),
    } as unknown as Parameters<typeof dispatchTool>[2]

    // When
    const res = await dispatchTool(
      "get_table_details",
      { table_name: "trades" },
      client,
      setStatus,
      readOnly,
      dqlValidator,
    )

    // Then
    expect(res.is_error).toBe(true)
    const callId = setStatus.mock.calls[0][1]?.callId
    expect(callId).toEqual(expect.any(String))
    expect(setStatus.mock.calls).toEqual([
      [
        AIOperationStatus.InvestigatingTable,
        { name: "trades", tableOpType: "details", callId },
      ],
      [
        AIOperationStatus.InvestigatingTable,
        {
          name: "trades",
          tableOpType: "details",
          callId,
          failed: "Table details not found",
        },
      ],
    ])
  })

  it("marks the step failed when Read is revoked while the tool runs", async () => {
    // Given a table whose details the user stops the agent from reading
    // before they arrive
    const setStatus = vi.fn()
    let live = readOnly
    const client = {
      getTableDetails: vi.fn(() => {
        live = { ...readOnly, read: false }
        return Promise.resolve({ table_name: "trades", table_row_count: 127 })
      }),
    } as unknown as Parameters<typeof dispatchTool>[2]

    // When
    const res = await dispatchTool(
      "get_table_details",
      { table_name: "trades" },
      client,
      setStatus,
      () => live,
      dqlValidator,
    )

    // Then the model gets the denial, not the details, and the step failed
    expect(res).toEqual({
      content: `PERMISSION_DENIED: ${READ_DETAILS_WITHHELD}`,
      is_error: true,
    })
    expect(setStatus.mock.calls.at(-1)).toEqual([
      AIOperationStatus.InvestigatingTable,
      {
        name: "trades",
        tableOpType: "details",
        callId: expect.any(String) as string,
        failed: `PERMISSION_DENIED: ${READ_DETAILS_WITHHELD}`,
      },
    ])
  })

  it("shows a refused call as a failed step of its own", async () => {
    // Given a console that grants no access
    const setStatus = vi.fn()
    const nothingGranted: Permissions = {
      grantSchemaAccess: false,
      read: false,
      write: false,
    }

    // When
    const res = await dispatchTool(
      "get_tables",
      {},
      {} as Parameters<typeof dispatchTool>[2],
      setStatus,
      nothingGranted,
      dqlValidator,
    )

    // Then
    expect(res.is_error).toBe(true)
    expect(setStatus.mock.calls).toHaveLength(2)
    expect(setStatus.mock.calls[0]).toEqual([
      AIOperationStatus.RetrievingTables,
      { callId: expect.any(String) as string },
    ])
    const [failedStatus, failedArgs] = setStatus.mock.calls[1] as [
      AIOperationStatus,
      { failed?: string },
    ]
    expect(failedStatus).toBe(AIOperationStatus.RetrievingTables)
    // The step shows the refusal; asking the user is the model's part.
    expect(failedArgs.failed).toBe(
      "PERMISSION_DENIED: tool 'get_tables' requires the 'grantSchemaAccess' permission.",
    )
    expect(res.content).toMatch(/^PERMISSION_DENIED: .+ Ask the user to grant/)
  })

  it.each(Object.getOwnPropertyNames(Object.prototype))(
    "tells the model a tool named %s does not exist, and shows no step for it",
    async (name) => {
      // Given
      const setStatus = vi.fn()

      // When
      const res = await dispatchTool(
        name,
        {},
        {} as Parameters<typeof dispatchTool>[2],
        setStatus,
        ALL_GRANTED,
        dqlValidator,
      )

      // Then
      expect(res).toEqual({ content: `Unknown tool: ${name}`, is_error: true })
      expect(setStatus).not.toHaveBeenCalled()
    },
  )
})

describe("dispatch — a call cut off while the answer goes on", () => {
  // Tools whose request goes on after the abort, held until the test ends it.
  const held = () => {
    let finish!: () => void
    const pending = new Promise<void>((done) => {
      finish = done
    })
    const later =
      <T>(value: T) =>
      () =>
        pending.then(() => value)
    const client = {
      validateQuery: later({ valid: true }),
      runQueryRaw: later({ type: "ddl", query: "select 1" }),
      getTableSchema: later("CREATE TABLE trades (price DOUBLE);"),
    } as unknown as Parameters<typeof dispatchTool>[2]
    return { client, finish }
  }

  it.each([
    ["validate_query", { query: "select 1" }],
    ["run_query", { sql: "select 1", limit: null }],
    ["get_table_schema", { table_name: "trades" }],
  ])(
    "closes the step of %s at once, never as a success",
    async (tool, input) => {
      for (const [reason, outcome] of [
        [TOOL_DEADLINE_REASON, { failed: "Timed out." }],
        [
          PERMISSIONS_REVOKED_REASON,
          { cancelled: "Stopped: a permission was lowered." },
        ],
        [undefined, { cancelled: "Cancelled." }],
      ] as const) {
        // Given a call that waits for the server
        const { client, finish } = held()
        const aborter = new AbortController()
        const setStatus = vi.fn()
        const running = dispatchTool(
          tool,
          input,
          client,
          setStatus,
          ALL_GRANTED,
          dqlValidator,
          aborter.signal,
        )
        await vi.waitFor(() => expect(setStatus).toHaveBeenCalledTimes(1))

        // When it is cut off
        aborter.abort(reason)

        // Then its step says so, and a late result changes nothing
        const [status, step] = setStatus.mock.calls[0] as [
          AIOperationStatus,
          { callId: string },
        ]
        expect(setStatus).toHaveBeenLastCalledWith(status, {
          ...step,
          ...outcome,
        })
        finish()
        await running
        expect(setStatus).toHaveBeenCalledTimes(2)
      }
    },
  )
})

describe("dispatch — validate_query", () => {
  it("shows the query it validates, and why it is invalid", async () => {
    // Given a query the server rejects
    const setStatus = vi.fn()
    const client = {
      validateQuery: vi.fn(() =>
        Promise.resolve({
          valid: false,
          error: "unknown column: prices",
          position: 7,
        }),
      ),
    } as unknown as Parameters<typeof dispatchTool>[2]

    // When
    await dispatchTool(
      "validate_query",
      { query: "select prices from trades" },
      client,
      setStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    expect(setStatus.mock.calls).toHaveLength(2)
    const [shown, failed] = setStatus.mock.calls as Array<
      [AIOperationStatus, { content?: string; failed?: string; callId: string }]
    >
    expect(shown[0]).toBe(AIOperationStatus.ValidatingQuery)
    expect(shown[1].content).toMatch(/prices/i)
    expect(failed).toEqual([
      AIOperationStatus.ValidatingQuery,
      {
        content: shown[1].content,
        callId: shown[1].callId,
        failed: "unknown column: prices",
      },
    ])
  })
})

describe("dispatch — step timing", () => {
  it("ends the step a tool showed once the tool is done", async () => {
    // Given
    const setStatus = vi.fn()
    const client = {
      validateQuery: vi.fn(() =>
        Promise.resolve({ query: "select 1", columns: [], timestamp: 0 }),
      ),
    } as unknown as Parameters<typeof dispatchTool>[2]

    // When
    await dispatchTool(
      "validate_query",
      { query: "select 1" },
      client,
      setStatus,
      ALL_GRANTED,
      dqlValidator,
    )

    // Then
    const calls = setStatus.mock.calls as Array<
      [AIOperationStatus, Record<string, unknown>]
    >
    const [status, args] = calls[0]
    expect(calls.at(-1)).toEqual([status, { ...args, ended: true }])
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

  it.each([
    [
      "result",
      "validate_query",
      { query: "SELECT unit FROM measurements" },
      () => Promise.resolve({ valid: false, error: "Hidden", position: 4 }),
      (content: string) =>
        (JSON.parse(content) as { read_withheld: string }).read_withheld,
      READ_DETAILS_WITHHELD,
    ],
    [
      "failure",
      "get_table_details",
      { table_name: "measurements" },
      () => Promise.reject(new Error("Hidden")),
      (content: string) => content,
      `Tool execution failed. ${READ_DETAILS_WITHHELD}`,
    ],
  ])(
    "says in a %s that withholds details when a Read grant starts",
    async (_, tool, input, reply, noticeOf, withheld) => {
      // Given a turn without Read, and a tool whose details need it
      const held = { grantSchemaAccess: true, read: false, write: false }
      const call = async (nextTurn: Permissions["nextTurn"]) => {
        const { content } = await dispatchTool(
          tool,
          input,
          {
            validateQuery: reply,
            getTableDetails: reply,
          } as unknown as Parameters<typeof dispatchTool>[2],
          noop,
          { ...held, nextTurn },
          dqlValidator,
        )
        return noticeOf(content)
      }

      // When it runs before and after the user grants Read
      const before = await call(held)
      const after = await call({ ...held, read: true })

      // Then only the later one says that the grant starts with the next message
      expect(before).toBe(withheld)
      expect(after).toBe(
        `${withheld} The 'read' permission is granted, but it starts with the user's next message.`,
      )
    },
  )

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
