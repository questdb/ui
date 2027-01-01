import "../../../../test/stubBrowserGlobals"
import { describe, expect, it, vi } from "vitest"
import type { Client } from "../../../../utils/questdb/client"
import { captureExecution } from "./captureExecution"

const client = () => ({
  validateQuery: vi.fn((query: string) =>
    Promise.resolve({
      query,
      columns: [],
      timestamp: -1,
    }),
  ),
  queryRaw: vi.fn(
    (
      _sql: string,
      _options?: { variables?: string },
    ): {
      queryId: string
      promise: Promise<unknown>
    } => ({
      queryId: "q",
      promise: Promise.resolve({
        type: "dql",
        columns: [],
        dataset: [],
        count: 0,
      }),
    }),
  ),
  abort: vi.fn(),
})

describe("captureExecution", () => {
  it("reads the present values once it has waited, as a refresh does, and keeps them across statements", async () => {
    // Given
    const quest = client()
    let finish!: () => void
    const ready = new Promise<void>((resolve) => {
      finish = resolve
    })
    let entries = [{ name: "a", value: "1" }]
    const read = vi.fn(() => entries)
    // When
    const pending = captureExecution(
      quest as unknown as Client,
      () => ready,
      read,
    )
    expect(read).not.toHaveBeenCalled()
    entries = [{ name: "a", value: "2" }]
    finish()
    const execution = await pending
    await execution.executeSingle("SELECT @a")
    entries = [{ name: "a", value: "3" }]
    await execution.executeSingle("SELECT @a + 1")
    // Then
    expect(
      quest.queryRaw.mock.calls.map(([, options]) => options?.variables),
    ).toEqual(["@a := 2", "@a := 2"])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("stops waiting as soon as the signal aborts", async () => {
    // Given variables that never finish loading
    const quest = client()
    const controller = new AbortController()
    const read = vi.fn(() => [])
    const pending = captureExecution(
      quest as unknown as Client,
      () => new Promise(() => undefined),
      read,
      controller.signal,
    )
    // When the run is cancelled
    controller.abort()
    // Then the capture rejects at once and reads nothing
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(read).not.toHaveBeenCalled()
  })

  it("sends a cell's own declaration to QuestDB for validation and execution", async () => {
    // Given
    const quest = client()
    const execution = await captureExecution(
      quest as unknown as Client,
      () => Promise.resolve(),
      () => [],
    )
    // When
    const sql = "DECLARE @a := 5 SELECT @a"
    await execution.validateWithGlobals(sql)
    const result = await execution.executeSingle(sql)
    // Then
    expect(quest.validateQuery.mock.calls.map(([query]) => query)).toEqual([
      sql,
    ])
    expect(quest.queryRaw.mock.calls.map(([query]) => query)).toEqual([sql])
    expect(result.type).toBe("dql")
  })

  it("marks a background read as background on the request", async () => {
    // Given
    const quest = client()
    const execution = await captureExecution(
      quest as unknown as Client,
      () => Promise.resolve(),
      () => [],
    )
    // When
    await execution.executeSingle("SELECT 1", undefined, 100, {
      background: true,
    })
    // Then
    expect(quest.queryRaw).toHaveBeenCalledWith(
      "SELECT 1",
      expect.objectContaining({ background: true }),
    )
  })

  it("returns QuestDB's error when a referenced variable has no declaration", async () => {
    // Given
    const quest = client()
    quest.queryRaw.mockImplementation(() => ({
      queryId: "q",
      promise: Promise.resolve({
        type: "error",
        error: "undeclared variable: @a",
        columns: [],
        dataset: [],
        count: 0,
      }),
    }))
    const execution = await captureExecution(
      quest as unknown as Client,
      () => Promise.resolve(),
      () => [],
    )

    // When
    const result = await execution.executeSingle("SELECT @a")

    // Then
    expect(quest.queryRaw.mock.calls.map(([query]) => query)).toEqual([
      "SELECT @a",
    ])
    expect(result).toMatchObject({
      type: "error",
      error: "undeclared variable: @a",
    })
  })

  it("forwards defined variables to both validateWithGlobals and executeSingle", async () => {
    // Given an unselected list variable and a server failing on @symbol
    const sql = "SELECT * FROM trades WHERE symbol = @symbol"
    const quest = client()
    quest.validateQuery.mockResolvedValue({
      query: sql,
      error: "Invalid column: @symbol",
      position: 36,
    } as never)
    quest.queryRaw.mockImplementation(() => ({
      queryId: "q",
      promise: Promise.resolve({
        type: "error",
        error: "Invalid column: @symbol",
        position: 36,
      }),
    }))
    const unselected = [
      {
        name: "symbol",
        kind: "list" as const,
        source: { type: "custom" as const, entries: "'BTC', 'ETH'" },
        sort: "none" as const,
        multi: false,
        includeAll: false,
        all: { mode: "list" as const },
        selected: [],
      },
    ]

    // When capturing with readVariables and running both validation and execution
    const execution = await captureExecution(
      quest as unknown as Client,
      () => Promise.resolve(),
      () => [],
      undefined,
      () => unselected,
    )
    const validated = await execution.validateWithGlobals(sql)
    const executed = await execution.executeSingle(sql)

    // Then both validation and execution include the selection hint
    const expected =
      "Invalid column: @symbol. Pick a value for @symbol in the variables bar."
    expect(validated).toMatchObject({ error: expected })
    expect(executed).toMatchObject({ type: "error", error: expected })
  })
})
