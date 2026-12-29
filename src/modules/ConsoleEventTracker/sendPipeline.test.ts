import "fake-indexeddb/auto"
import { parameterRows } from "../../test/serverParameters"
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import type { MockInstance } from "vitest"
import type { _internals as InternalsType } from "./sendPipeline"
import type { db as DbType } from "../../store/db"

// Stub browser globals before db.ts singleton is created
vi.hoisted(() => {
  const storage: Record<string, string> = {}
  globalThis.localStorage = {
    getItem: (key: string) => storage[key] ?? null,
    setItem: (key: string, value: string) => {
      storage[key] = value
    },
    removeItem: (key: string) => {
      delete storage[key]
    },
    clear: () => {
      Object.keys(storage).forEach((k) => delete storage[k])
    },
    get length() {
      return Object.keys(storage).length
    },
    key: () => null,
  } as Storage

  globalThis.window = globalThis as unknown as Window & typeof globalThis
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36",
      userAgentData: {
        platform: "macOS",
        brands: [{ brand: "Google Chrome", version: "122" }],
      },
    },
  })
  ;(globalThis as Record<string, unknown>).location = {
    href: "http://localhost/",
  }
  ;(globalThis as Record<string, unknown>).history = {
    replaceState: () => {},
  }
})

vi.mock("../../consts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  API: "https://test.questdb.io",
}))

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }))

vi.mock("../../utils/questdb/queryClient", () => ({
  questClient: { query: mockQuery },
}))

let _internals: typeof InternalsType
let stopPipeline: () => void
let db: typeof DbType

let fetchSpy: MockInstance<
  [input: RequestInfo | URL, init?: RequestInit],
  Promise<Response>
>

const mockConfig = {
  id: "test-id",
  version: "1.0.0",
  os: "linux",
  package: "docker",
  enabled: true,
  instance_name: "",
  instance_type: "",
  instance_desc: "",
}

const telemetryConfigResult = (enabled: boolean) => ({
  type: "dql",
  count: 1,
  columns: [],
  data: [{ ...mockConfig, enabled }],
})

const serverResponse =
  (enabled: boolean, completelyOff = false) =>
  (sql: string) => {
    const rows = parameterRows(completelyOff, "sys.", enabled)
    return Promise.resolve(
      sql.includes("SHOW PARAMETERS")
        ? { type: "dql", count: rows.length, data: rows }
        : telemetryConfigResult(enabled),
    )
  }

const mockCheckLatestResponse = (lastUpdated: number | null) =>
  new Response(
    JSON.stringify({
      lastUpdated:
        lastUpdated !== null ? new Date(lastUpdated).toISOString() : null,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  )

const mockSendResponse = (status: number) => new Response(null, { status })

// After a successful send+cleanup, run() exits (one batch per run).
const mockFullCycle = () => {
  fetchSpy
    .mockResolvedValueOnce(mockCheckLatestResponse(0)) // checkLatest
    .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries
}

let originalBackoff: typeof _internals.backoff

beforeEach(async () => {
  vi.restoreAllMocks()
  vi.resetModules()
  ;({ db } = await import("../../store/db"))
  ;({ _internals, stopPipeline } = await import("./sendPipeline"))

  await db.events.clear()
  _internals.resetState()
  fetchSpy = vi
    .spyOn(global, "fetch")
    .mockRejectedValue(new Error("unmocked fetch"))
  mockQuery.mockImplementation(serverResponse(true))

  // Replace backoff with a no-op so tests run instantly
  originalBackoff = _internals.backoff
  _internals.backoff = async () => {}

  vi.spyOn(globalThis.localStorage, "getItem").mockReturnValue("test-client-id")
  vi.spyOn(globalThis.localStorage, "setItem").mockImplementation(() => {})
})

afterEach(() => {
  stopPipeline?.()
  _internals.backoff = originalBackoff
  vi.restoreAllMocks()
})

describe("run — happy path", () => {
  it("sends events and cleans up IDB", async () => {
    await db.events.add({ created: 100, name: "query.exec" })
    await db.events.add({ created: 200, name: "chart.draw" })

    mockFullCycle()

    _internals.setConfig(mockConfig)
    await _internals.run()

    // checkLatest + sendEntries
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    const sendCall = fetchSpy.mock.calls[1]
    const body = JSON.parse(sendCall[1]?.body as string) as {
      id: string
      client_id: string
      events: Array<{ created: number; name: string }>
    }
    expect(body.events).toHaveLength(2)
    expect(body.id).toBe("test-id")
    expect(body.client_id).toBe("test-client-id")
    expect(await db.events.count()).toBe(0)
  })

  it("cursor filtering: only sends events after cursor", async () => {
    await db.events.add({ created: 100, name: "a" })
    await db.events.add({ created: 200, name: "b" })
    await db.events.add({ created: 300, name: "c" })

    fetchSpy
      .mockResolvedValueOnce(mockCheckLatestResponse(200))
      .mockResolvedValueOnce(mockSendResponse(200))
      .mockResolvedValueOnce(mockCheckLatestResponse(300)) // 2nd pass, empty

    _internals.setConfig(mockConfig)
    await _internals.run()

    const sendCall = fetchSpy.mock.calls[1]
    const body = JSON.parse(sendCall[1]?.body as string) as {
      events: Array<{ created: number; name: string }>
    }
    expect(body.events).toHaveLength(1)
    expect(body.events[0].name).toBe("c")
  })

  it("empty IDB: only calls checkLatest once", async () => {
    fetchSpy.mockResolvedValueOnce(mockCheckLatestResponse(0))

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("sends events without browser metadata when navigator is unavailable", async () => {
    await db.events.add({ created: 100, name: "query.exec" })

    const originalNavigator = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator",
    )
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: undefined,
    })

    try {
      mockFullCycle()
      _internals.setConfig(mockConfig)
      await _internals.run()

      expect(fetchSpy).toHaveBeenCalledTimes(2)
      const sendCall = fetchSpy.mock.calls[1]
      const body = JSON.parse(sendCall[1]?.body as string) as Record<
        string,
        unknown
      >

      expect(body).not.toHaveProperty("client_os")
      expect(body).not.toHaveProperty("browser")
      expect(body).not.toHaveProperty("browser_version")
      expect(await db.events.count()).toBe(0)
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, "navigator", originalNavigator)
      }
    }
  })
})

describe("run — telemetry consent", () => {
  it.each([false, true])(
    "stops before the cursor lookup on opt-out (completely=%s)",
    async (completely) => {
      // Given an event to send and a server restarted with telemetry off
      await db.events.add({ created: 100, name: "query.exec" })
      mockQuery.mockImplementation(serverResponse(completely, completely))
      _internals.setConfig(mockConfig)

      // When the pipeline runs
      await _internals.run()

      // Then nothing reaches the telemetry endpoint, and the pipeline stops
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(_internals.stopped).toBe(true)
    },
  )

  it("backs off failed consent reads and resumes delivery after recovery", async () => {
    // Given a stopped server, with the event sender polling every five seconds
    await db.events.add({ created: 100, name: "query.exec" })
    mockQuery.mockRejectedValue(new TypeError("Failed to fetch"))
    _internals.setConfig(mockConfig)
    const clock = vi.spyOn(performance, "now")
    const poll = async (seconds: number) => {
      clock.mockReturnValue(seconds * 1000)
      await _internals.run()
    }

    // When the outage outlasts the collector retry budget, cap the delay at 5m
    const attempts: number[] = []
    for (let t = 0; t < 1515; t += 5) {
      const before = mockQuery.mock.calls.length
      await poll(t)
      if (mockQuery.mock.calls.length > before) attempts.push(t)
    }
    expect(attempts).toEqual([0, 5, 15, 35, 75, 155, 315, 615, 915, 1215])
    expect(mockQuery).toHaveBeenCalledTimes(2 * attempts.length)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(_internals.stopped).toBe(false)
    expect(await db.events.count()).toBe(1)

    // Then delivery resumes only after reading that telemetry is still enabled
    mockQuery.mockImplementation(serverResponse(true))
    mockFullCycle()
    await poll(1515)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(await db.events.count()).toBe(0)

    // A new outage starts with the shortest delay again
    await db.events.add({ created: 200, name: "help.open" })
    mockQuery.mockRejectedValueOnce(new TypeError("Offline again"))
    await poll(1520)
    mockFullCycle()
    await poll(1525)
    expect(await db.events.count()).toBe(0)
  })
})

describe("run — checkLatest backoff", () => {
  it("retries checkLatest on failure then succeeds", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy
      .mockRejectedValueOnce(new Error("Network error")) // checkLatest fail
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // checkLatest ok
      .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries ok

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.checkAttempt).toBe(0)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(await db.events.count()).toBe(0)
  })

  it("checkLatest 4xx retries with backoff", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy
      .mockResolvedValueOnce(new Response(null, { status: 403 })) // checkLatest 4xx
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // checkLatest ok
      .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries ok

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.checkAttempt).toBe(0)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(await db.events.count()).toBe(0)
  })

  it("checkLatest NaN cursor retries with backoff", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ lastUpdated: "not-a-number" }), {
          status: 200,
        }),
      ) // checkLatest NaN → treated as failure
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // checkLatest ok
      .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries ok

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.checkAttempt).toBe(0)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(await db.events.count()).toBe(0)
  })
})

describe("run — sendEntries backoff (independent from checkLatest)", () => {
  it("sendEntries failure restarts from checkLatest", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 1st checkLatest ok
      .mockRejectedValueOnce(new Error("Network error")) // sendEntries fail
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 2nd checkLatest ok (restart)
      .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries ok

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.checkAttempt).toBe(0)
    expect(_internals.sendAttempt).toBe(0)
    expect(fetchSpy).toHaveBeenCalledTimes(4)
    expect(await db.events.count()).toBe(0)
  })

  it("sendEntries 5xx restarts from checkLatest", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 1st checkLatest
      .mockResolvedValueOnce(mockSendResponse(500)) // sendEntries 5xx
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 2nd checkLatest
      .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries ok
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 3rd checkLatest, empty

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.sendAttempt).toBe(0)
    expect(await db.events.count()).toBe(0)
  })

  it("sendEntries 4xx retries with backoff", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 1st checkLatest
      .mockResolvedValueOnce(mockSendResponse(400)) // sendEntries 4xx
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 2nd checkLatest
      .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries ok
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 3rd checkLatest, empty

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.sendAttempt).toBe(0)
    expect(await db.events.count()).toBe(0)
  })

  it("checkLatest failures don't affect sendEntries backoff", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy
      .mockRejectedValueOnce(new Error("check fail")) // checkLatest fail
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // checkLatest ok
      .mockResolvedValueOnce(mockSendResponse(200)) // sendEntries ok

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.checkAttempt).toBe(0)
    expect(_internals.sendAttempt).toBe(0)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })
})

describe("run — IDB cleanup failure", () => {
  it("IDB cleanup failure does not affect backoff", async () => {
    await db.events.add({ created: 100, name: "a" })

    // 1st pass: send ok, cleanup fails → entry stays in IDB
    // 2nd pass: send ok (re-sent), cleanup ok → entry removed
    // 3rd pass: checkLatest → empty → break
    fetchSpy
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 1st checkLatest
      .mockResolvedValueOnce(mockSendResponse(200)) // 1st sendEntries
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 2nd checkLatest
      .mockResolvedValueOnce(mockSendResponse(200)) // 2nd sendEntries (re-send)
      .mockResolvedValueOnce(mockCheckLatestResponse(0)) // 3rd checkLatest, empty

    // Sabotage IDB cleanup only on first call
    const deleteSpy = vi
      .spyOn(await import("./db"), "deleteEntriesUpTo")
      .mockResolvedValueOnce(-1)

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(_internals.checkAttempt).toBe(0)
    expect(_internals.sendAttempt).toBe(0)

    deleteSpy.mockRestore()
  })

  it("drops events the collector already has, so the interval stops retrying them", async () => {
    // Given events left behind by a cleanup that failed after their upload
    await db.events.add({ created: 100, name: "a" })
    await db.events.add({ created: 200, name: "b" })
    fetchSpy.mockResolvedValueOnce(mockCheckLatestResponse(200))
    _internals.setConfig(mockConfig)

    // When the pipeline runs
    await _internals.run()

    // Then it sends nothing again and leaves no event for the next run
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(await db.events.count()).toBe(0)
  })
})

describe("run — stopPipeline", () => {
  it.each(["failure", "opt-out"])(
    "ignores a late config %s after the sender restarts",
    async (outcome) => {
      // Given a config read suspended while a new sender takes over
      const { startPipeline } = await import("./sendPipeline")
      const previous =
        Promise.withResolvers<ReturnType<typeof telemetryConfigResult>>()
      mockQuery.mockReturnValueOnce(previous.promise)
      _internals.setConfig(mockConfig)
      const stale = _internals.run()
      await vi.waitFor(() => expect(mockQuery).toHaveBeenCalledTimes(2))
      stopPipeline()
      const onDisabled = vi.fn()
      fetchSpy.mockResolvedValueOnce(mockCheckLatestResponse(0))
      startPipeline(mockConfig, onDisabled)
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())

      // When the old read settles after the new sender has checked consent
      if (outcome === "failure") previous.reject(new Error("Offline"))
      else previous.resolve(telemetryConfigResult(false))
      await stale
      await db.events.add({ created: 100, name: "help.open" })
      mockFullCycle()
      await _internals.run()

      // Then the old sender can neither disable nor delay the new one
      expect(onDisabled).not.toHaveBeenCalled()
      expect(await db.events.count()).toBe(0)
    },
  )

  it("does not recheck telemetry after stopping during retry backoff", async () => {
    // Given a failed cursor lookup
    _internals.setConfig(mockConfig)
    fetchSpy.mockResolvedValueOnce(mockSendResponse(503))
    _internals.backoff = (attempt) => {
      if (attempt === 1) stopPipeline()
      return Promise.resolve()
    }

    // When the tracker stops before the next attempt
    await _internals.run()

    // Then only the initial attempt read the config and contacted the collector
    expect(_internals.stopped).toBe(true)
    expect(mockQuery).toHaveBeenCalledTimes(2)
    expect(mockQuery).toHaveBeenCalledWith("telemetry_config limit -1", {
      background: true,
      refreshAuth: false,
    })
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining("SHOW PARAMETERS"),
      { background: true, refreshAuth: false },
    )
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it("stops retrying when stopPipeline is called", async () => {
    await db.events.add({ created: 100, name: "a" })

    // checkLatest hangs until we release it
    let rejectFetch: (reason: Error) => void = () => {}
    fetchSpy.mockImplementation(
      () =>
        new Promise<Response>((_, reject) => {
          rejectFetch = reject
        }),
    )

    _internals.setConfig(mockConfig)
    const runPromise = _internals.run()

    // Let run() proceed past backoff(0) and reach the hanging fetch
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    // Now stop — run() is suspended inside checkLatest
    stopPipeline()
    // Unblock the fetch so the catch fires and the loop sees stopped=true
    rejectFetch(new Error("aborted"))
    await runPromise

    expect(_internals.stopped).toBe(true)
  })
})

describe("run — ongoing guard", () => {
  it("second run() is a no-op while first is in progress", async () => {
    await db.events.add({ created: 100, name: "a" })

    // First checkLatest hangs until we resolve it
    let resolveFirst: (value: Response) => void = () => {}
    fetchSpy.mockImplementationOnce(
      () =>
        new Promise<Response>((r) => {
          resolveFirst = r
        }),
    )

    _internals.setConfig(mockConfig)
    const firstRun = _internals.run()

    // Second run should return immediately (ongoing guard)
    await _internals.run()

    // Resolve first run's checkLatest, then let it complete
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
    fetchSpy.mockResolvedValueOnce(mockSendResponse(200))
    resolveFirst(mockCheckLatestResponse(0))
    await firstRun

    // Only the first run made fetch calls
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(await db.events.count()).toBe(0)
  })
})

describe("run — no config", () => {
  it("returns immediately without config", async () => {
    await _internals.run()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("returns immediately without config.id", async () => {
    _internals.setConfig({ ...mockConfig, id: "" })
    await _internals.run()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe("run — max attempts", () => {
  it("kills pipeline after MAX_RETRIES consecutive checkLatest failures", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy.mockRejectedValue(new Error("Network error"))

    _internals.setConfig(mockConfig)
    await _internals.run()

    expect(fetchSpy).toHaveBeenCalledTimes(_internals.MAX_RETRIES + 1)
    expect(_internals.stopped).toBe(true)
  })

  it("kills pipeline after MAX_RETRIES consecutive sendEntries failures", async () => {
    await db.events.add({ created: 100, name: "a" })

    fetchSpy.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      if (url.includes("console-events-config")) {
        return Promise.resolve(
          new Response(JSON.stringify({ lastUpdated: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        )
      }
      return Promise.reject(new Error("send failed"))
    })

    _internals.setConfig(mockConfig)
    await _internals.run()

    // Each iteration: checkLatest + sendEntries
    expect(fetchSpy).toHaveBeenCalledTimes((_internals.MAX_RETRIES + 1) * 2)
    expect(_internals.stopped).toBe(true)
  })
})

describe("getClientId", () => {
  it("returns existing client ID from localStorage", () => {
    vi.restoreAllMocks()
    vi.spyOn(globalThis.localStorage, "getItem").mockReturnValue(
      "existing-uuid",
    )
    expect(_internals.getClientId()).toBe("existing-uuid")
  })

  it("generates and stores new UUID when absent", () => {
    vi.restoreAllMocks()
    vi.spyOn(globalThis.localStorage, "getItem").mockReturnValue(null)
    const setItemSpy = vi.spyOn(globalThis.localStorage, "setItem")

    const clientId = _internals.getClientId()

    expect(clientId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
    expect(setItemSpy).toHaveBeenCalledWith("client.id", clientId)
  })
})
