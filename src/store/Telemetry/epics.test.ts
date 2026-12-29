import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Subject } from "rxjs"
import { StateObservable } from "redux-observable"
import { authSessionState } from "../../modules/OAuth2/authSessionState"
import { AuthRefreshUnavailableError } from "../../modules/OAuth2/session"
import {
  TelemetryAT,
  TelemetryConfigShape,
  StoreAction,
  StoreShape,
} from "../../types"
import * as QuestDB from "../../utils/questdb"
import { getServerInfo, startTelemetry } from "./epics"
import { parameterRows } from "../../test/serverParameters"

const { mockQueryRaw, mockReport, mockQuery } = vi.hoisted(() => ({
  mockQueryRaw: vi.fn<[string, unknown], Promise<unknown>>(),
  mockReport: vi.fn<[string, unknown], Promise<unknown>>(),
  mockQuery: vi.fn(),
}))

vi.mock("../../utils/questdb/queryClient", () => ({
  questClient: {
    queryRaw: (sql: string, options: unknown) =>
      sql === "select 1"
        ? mockReport(sql, options)
        : mockQueryRaw(sql, options),
    query: mockQuery,
  },
}))
vi.mock("../../utils/localStorage", () => ({ getValue: () => "EE" }))

const config: TelemetryConfigShape = {
  enabled: true,
  id: "test-id",
  os: "os",
  package: "pkg",
  version: "1",
  instance_name: "",
  instance_type: "",
  instance_desc: "",
}
const HOUR = 3_600_000
const created = Date.parse("2026-12-10T10:00:00Z") * 1000
const dql = (dataset: unknown[][], count = dataset.length) => ({
  type: QuestDB.Type.DQL,
  dataset,
  count,
  columns: [
    { name: "created", type: "LONG" },
    { name: "event", type: "SHORT" },
    { name: "origin", type: "SHORT" },
  ],
})
const serverResponse = (
  sql: string,
  disabled = false,
  prefix = "sys.",
  row = config,
  telemetryEnabled = row.enabled,
) => {
  const rows = parameterRows(disabled, prefix, telemetryEnabled)
  return Promise.resolve(
    sql.includes("SHOW PARAMETERS")
      ? {
          type: QuestDB.Type.DQL,
          count: rows.length,
          data: rows,
        }
      : { type: QuestDB.Type.DQL, count: 1, data: [row] },
  )
}
const marker = { background: true, refreshAuth: false, telemetry: "delivered" }
const requests: string[] = []
const uploads: unknown[][] = []
const respond = (fail: string | string[] = [], remote: unknown = {}) => {
  const failures = typeof fail === "string" ? [fail] : fail
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    requests.push(path)
    if (failures.includes(path))
      return Promise.resolve(new Response(null, { status: 503 }))
    if (path === "/add")
      uploads.push(
        (JSON.parse(init.body as string) as { dataset: unknown[] }).dataset,
      )
    return Promise.resolve(Response.json(path === "/config" ? remote : {}))
  })
}

describe("startTelemetry", () => {
  let actions$: Subject<StoreAction>
  const next = vi.fn()
  const error = vi.fn()
  const start = (enabled = true) =>
    actions$.next({
      type: TelemetryAT.SET_CONFIG,
      payload: { ...config, enabled },
      walTable: "sys.telemetry_wal",
    })
  const advance = async (ms = 0) => vi.advanceTimersByTimeAsync(ms)
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    authSessionState.markNonSSOAuthenticated()
    requests.length = 0
    uploads.length = 0
    respond()
    mockQuery
      .mockReset()
      .mockImplementation((sql: string) => serverResponse(sql))
    mockQueryRaw.mockReset().mockResolvedValue(dql([]))
    mockReport.mockReset().mockResolvedValue(dql([[1]]))
    actions$ = new Subject<StoreAction>()
    const state$ = new StateObservable<StoreShape>(new Subject<StoreShape>(), {
      telemetry: { config },
    } as StoreShape)
    const sub = startTelemetry(actions$, state$, undefined).subscribe({
      next,
      error,
    })
    return () => sub.unsubscribe()
  })
  afterEach(() => {
    authSessionState.endSession()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    try {
      for (const call of mockReport.mock.calls)
        expect(call).toEqual(["select 1", marker])
      expect(error).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it("reports a verified empty first cycle and polls again even if the report failed", async () => {
    // Given
    mockReport.mockRejectedValue(new Error("report failed"))
    // When
    start()
    await advance(HOUR)
    // Then
    expect(requests).toEqual(["/add-ent", "/config", "/config"])
    expect(mockQueryRaw).toHaveBeenCalledTimes(2)
    expect(mockQueryRaw).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("FROM telemetry"),
      { refreshAuth: false, background: true },
    )
    expect(mockReport).toHaveBeenCalledTimes(3)
  })

  it.each([
    new Error("connection lost"),
    new AuthRefreshUnavailableError(),
    {
      type: "error",
      error: new AuthRefreshUnavailableError().message,
      authRefreshUnavailable: true,
      requestNotSent: true,
      query: "telemetry",
      position: -1,
    },
  ])(
    "does not report a rejected query and retries next hour: %j",
    async (failure) => {
      // Given
      mockQueryRaw.mockRejectedValueOnce(failure)
      // When
      start()
      await advance()
      expect(mockReport).toHaveBeenCalledOnce() // metadata only
      await advance(HOUR)
      // Then
      expect(requests).toEqual(["/add-ent", "/config", "/config"])
      expect(mockQueryRaw).toHaveBeenCalledTimes(2)
      expect(mockReport).toHaveBeenCalledTimes(2)
    },
  )

  it.each([
    { status: 401, error: "Unauthorized" },
    {
      sessionEnded: true,
      error: "Your session has ended. Please sign in again.",
    },
  ])(
    "stops the previous poll on authentication failure and accepts a fresh login: %j",
    async (failure) => {
      // Given
      start()
      await advance()
      mockQueryRaw.mockRejectedValueOnce(failure)
      // When
      start()
      await advance(3 * HOUR)
      // Then
      expect(mockQueryRaw).toHaveBeenCalledTimes(2)
      expect(mockReport).toHaveBeenCalledTimes(3)
      expect(next).not.toHaveBeenCalled()
      start()
      await advance()
      expect(mockQueryRaw).toHaveBeenCalledTimes(3)
      expect(mockReport).toHaveBeenCalledTimes(5)
    },
  )

  it("cancels a scheduled poll at logout but accepts the next login's config", async () => {
    // Given
    start()
    await advance(1000)
    // When
    authSessionState.endSession()
    await advance(HOUR)
    // Then
    expect(requests).toEqual(["/add-ent", "/config"])
    authSessionState.markNonSSOAuthenticated()
    start()
    await advance(HOUR)
    expect(requests).toEqual([
      "/add-ent",
      "/config",
      "/add-ent",
      "/config",
      "/config",
    ])
  })

  it.each([
    ["/config", {}],
    [undefined, { lastUpdated: "not a timestamp" }],
    [undefined, []],
  ])(
    "reports only metadata on a failed or malformed lookup: %s %j",
    async (path, remote) => {
      // Given
      respond(path, remote)
      // When
      start()
      await advance(HOUR)
      // Then
      expect(requests).toEqual(["/add-ent", "/config", "/config"])
      expect(mockQueryRaw).not.toHaveBeenCalled()
      expect(mockReport).toHaveBeenCalledOnce()
    },
  )

  it("reports metadata immediately and does not report failed usage retries", async () => {
    // Given
    respond("/add")
    mockQueryRaw.mockResolvedValueOnce(dql([[created, 1, 2]]))
    // When
    start()
    await advance()
    expect(mockReport).toHaveBeenCalledOnce()
    await advance(31_000)
    // Then
    expect(requests.filter((x) => x === "/add")).toHaveLength(6)
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(mockReport).toHaveBeenCalledOnce()
    await advance(HOUR)
    expect(requests.filter((x) => x === "/config")).toHaveLength(2)
    expect(mockReport).toHaveBeenCalledTimes(2)
  })

  it("does not retry an upload after the server restarts with usage disabled", async () => {
    // Given
    respond("/add")
    mockQueryRaw.mockResolvedValueOnce(dql([[created, 1, 2]]))
    start()
    await advance()
    expect(requests).toEqual(["/add-ent", "/config", "/add"])

    // When
    mockQuery.mockImplementation((sql: string) =>
      serverResponse(sql, false, "sys.", { ...config, enabled: false }),
    )
    await advance(2 * HOUR)

    // Then
    expect(requests).toEqual(["/add-ent", "/config", "/add"])
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(mockReport).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledWith({
      type: TelemetryAT.SYNC_CONFIG,
      payload: { ...config, enabled: false },
      disableReason: "disabled",
    })
  })

  it("syncs disableCompletely opt-out to Redux without restarting metadata uploads", async () => {
    // Given an active telemetry loop
    start()
    await advance()
    expect(requests).toEqual(["/add-ent", "/config"])

    // When the server switches to telemetry.disable.completely=true while telemetry.enabled stays true
    mockQuery.mockImplementation((sql: string) =>
      serverResponse(sql, true, "sys.", config, true),
    )
    await advance(HOUR)

    // Then SYNC_CONFIG updates Redux with disableCompletely and no extra /add-ent runs
    expect(next).toHaveBeenCalledWith({
      type: TelemetryAT.SYNC_CONFIG,
      payload: undefined,
      disableReason: "disabledCompletely",
    })
    expect(requests.filter((path) => path === "/add-ent")).toHaveLength(1)
  })

  it("stops the usage loop immediately when SYNC_CONFIG reports opt-out", async () => {
    // Given an active telemetry loop waiting for its next hourly tick
    start()
    await advance()
    expect(requests).toEqual(["/add-ent", "/config"])

    // When ConsoleEventTracker syncs a mid-session opt-out to Redux
    actions$.next({
      type: TelemetryAT.SYNC_CONFIG,
      payload: { ...config, enabled: false },
      disableReason: "disabled",
    })
    await advance(2 * HOUR)

    // Then no further hourly /config checks or /add-ent uploads occur
    expect(requests).toEqual(["/add-ent", "/config"])
  })

  it.each(["/add-ent", "/add"])(
    "rechecks complete opt-out before retrying %s with stale enabled=true",
    async (path) => {
      // Given a failed upload with the next attempt still pending
      respond(path)
      mockQueryRaw.mockResolvedValueOnce(dql([[created, 1, 2]]))
      start()
      await advance()
      expect(requests).toEqual(["/add-ent", "/config", "/add"])

      // When the server restarts without updating telemetry_config
      mockQuery.mockImplementation((sql: string) => serverResponse(sql, true))
      await advance(25 * HOUR)

      // Then neither retries nor new cycles contact the collector
      expect(requests).toEqual(["/add-ent", "/config", "/add"])
      expect(mockReport).toHaveBeenCalledOnce()
    },
  )

  it.each([
    ["same instance", 2],
    ["different instance", 1],
    ["new login", 1],
  ] as const)(
    "handles a late metadata response after Retry: %s",
    async (scenario, reports) => {
      // Given a pending metadata upload and no successful usage checks
      const first = Promise.withResolvers<Response>()
      // The first cursor request now starts alongside metadata.
      respond("/config")
      const fetchCursor = globalThis.fetch
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        new URL(url).pathname === "/add-ent"
          ? first.promise
          : fetchCursor(url, init),
      )
      start()
      await advance()

      // When Retry loads the config again before the first upload completes
      respond("/config")
      if (scenario === "new login") {
        authSessionState.endSession()
        authSessionState.markNonSSOAuthenticated()
      }
      actions$.next({
        type: TelemetryAT.SET_CONFIG,
        walTable: "sys.telemetry_wal",
        payload:
          scenario === "different instance"
            ? { ...config, id: "other" }
            : config,
      })
      await advance()
      expect(mockReport).toHaveBeenCalledOnce()
      first.resolve(new Response(null, { status: 200 }))
      await advance(HOUR)

      // Then only the same login and instance can report the late success
      expect(mockReport).toHaveBeenCalledTimes(reports)
      expect(requests.filter((path) => path === "/config")).toHaveLength(3)
    },
  )

  it("reports only successful metadata when usage is off", async () => {
    // Given
    respond("/add-ent")
    // When
    start(false)
    await advance(HOUR)
    // Then
    expect(requests).toEqual(Array(4).fill("/add-ent"))
    expect(mockQueryRaw).not.toHaveBeenCalled()
    expect(mockReport).not.toHaveBeenCalled()
    respond()
    start(false)
    await advance(HOUR)
    expect(requests).toEqual(Array(5).fill("/add-ent"))
    expect(mockQueryRaw).not.toHaveBeenCalled()
    expect(mockReport).toHaveBeenCalledOnce()
  })

  it.each([
    { hour: 0, failures: ["/add-ent"] },
    { hour: 0, failures: ["/add-ent", "/config"] },
    { hour: 24, failures: ["/add-ent"] },
  ])(
    "retries metadata next hour after $failures failed at hour $hour",
    async ({ hour, failures }) => {
      // Given an outage at startup or the daily refresh
      const uploads = () =>
        requests.filter((path) => path === "/add-ent").length
      if (hour) {
        start()
        await advance(hour * HOUR - 1)
      }
      const before = uploads()
      respond(failures)
      if (!hour) start()
      await advance(10_000)
      expect(uploads() - before).toBe(4)

      // When the collector recovers, the next hour retries without a reload
      respond()
      await advance(HOUR)
      expect(uploads() - before).toBe(5)

      // Then only a successful upload starts the 24-hour wait
      await advance(23 * HOUR)
      expect(uploads() - before).toBe(5)
      await advance(HOUR)
      expect(uploads() - before).toBe(6)
    },
  )

  it.each(["/add-ent", "/config"])(
    "a stalled %s cannot block hourly retries",
    async (path) => {
      // Given metadata failed at startup and the next cycle stalls
      respond("/add-ent")
      start()
      await advance(10_000)
      const stalled = Promise.withResolvers<Response>()
      let signal: AbortSignal | null | undefined
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        const endpoint = new URL(url).pathname
        requests.push(endpoint)
        if (endpoint === path) {
          signal = init.signal
          return stalled.promise
        }
        return Promise.resolve(Response.json({}))
      })

      // When the blocked cycle expires and the collector recovers
      await advance(HOUR)
      respond()
      await advance(HOUR + 60_000)
      expect(signal?.aborted).toBe(true)
      stalled.resolve(new Response(null, { status: 503 }))
      await advance(10_000)

      // Then the abandoned request cannot retry or report a delivery
      expect(requests.filter((p) => p === "/config")).toHaveLength(3)
      expect(requests.filter((p) => p === "/add-ent")).toHaveLength(
        path === "/add-ent" ? 6 : 5,
      )
      expect(mockReport).toHaveBeenCalledTimes(path === "/add-ent" ? 4 : 3)
    },
  )

  it("uploads metadata once a day while its hourly reports pause the server's uploads", async () => {
    // Given
    const metadataUploads = () =>
      requests.filter((path) => path === "/add-ent").length
    // When
    start()
    await advance(24 * HOUR - 1)
    const beforeOneDay = metadataUploads()
    await advance(1)
    const afterOneDay = metadataUploads()
    await advance(24 * HOUR - 1)
    // Then
    expect([beforeOneDay, afterOneDay, metadataUploads()]).toEqual([1, 2, 2])
  })

  it("skips an invalid WAL prefix and retries its lookup on the next check", async () => {
    // Given
    actions$.next({
      type: TelemetryAT.SET_CONFIG,
      payload: config,
      walTable: undefined,
    })
    await advance()
    // When the prefix is still invalid on the next hourly check
    mockQuery.mockImplementation((sql: string) =>
      serverResponse(sql, false, 'bad"'),
    )
    await advance(HOUR)
    // Then
    expect(mockQueryRaw).not.toHaveBeenCalled()
    expect(mockReport).toHaveBeenCalledOnce() // metadata only
    mockQuery.mockImplementation((sql: string) => serverResponse(sql))
    await advance(HOUR)
    expect(mockQuery).toHaveBeenCalledWith(
      expect.stringContaining("SHOW PARAMETERS"),
      { background: true, refreshAuth: false },
    )
    expect(mockQueryRaw).toHaveBeenCalledOnce()
    expect(mockQueryRaw.mock.calls[0][0]).toContain('FROM "sys.telemetry_wal"')
    expect(mockReport).toHaveBeenCalledTimes(2)
  })

  it("requests chronological order across raw and WAL rows and sends them together", async () => {
    // Given the rows returned by QuestDB for three completed hours
    const hours = [0, 1, 2].map((i) => created + i * HOUR * 1000)
    const raw = hours.flatMap((t) =>
      Array.from({ length: 1000 }, (_, i) => [String(t + i + 1), 7, 1]),
    )
    const wal = hours.flatMap((t) =>
      [1000, 2000, 3000].map((event) => [String(t), event, 2]),
    )
    const rows = hours.flatMap((_, i) => [
      ...wal.slice(3 * i, 3 * (i + 1)),
      ...raw.slice(1000 * i, 1000 * (i + 1)),
    ])
    mockQueryRaw.mockResolvedValueOnce(dql(rows))
    // When
    start()
    await advance()
    // Then
    expect(mockQueryRaw.mock.calls[0][0]).toMatch(
      /^SELECT \* FROM \( .* UNION ALL SELECT created::long, event, origin FROM \( .* \) \) ORDER BY 1 ASC$/,
    )
    expect(uploads).toEqual([rows])
    expect(mockReport).toHaveBeenCalledTimes(2)
  })

  it.each([0, 1, 168])(
    "uploads 10,000 raw events plus %i hours of WAL in one request",
    async (walHours) => {
      // Given the raw limit is already applied by SQL, not by the uploader.
      const raw = Array.from({ length: 10_000 }, (_, i) => [
        String(created + i + 1),
        7,
        1,
      ])
      const wal = Array.from({ length: walHours }, (_, i) =>
        [1000, 2000, 3000].map((code) => [
          String(created + i * HOUR * 1000),
          code,
          5,
        ]),
      ).flat()
      mockQueryRaw.mockResolvedValueOnce(
        dql([...wal.slice(0, 3), ...raw, ...wal.slice(3)]),
      )

      // When
      start()
      await advance()

      // Then a later WAL-only hour must come after the last raw event.
      expect(mockQueryRaw).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining(
          "FROM telemetry WHERE created >= -9223372036854775807 AND created < timestamp_floor('h', now()) LIMIT -10_000 ) ) ORDER BY 1 ASC",
        ),
        { background: true, refreshAuth: false },
      )
      expect(requests).toEqual(["/add-ent", "/config", "/add"])
      expect(uploads).toEqual([[...wal.slice(0, 3), ...raw, ...wal.slice(3)]])
      expect(mockQueryRaw).toHaveBeenCalledOnce()
      expect(mockReport).toHaveBeenCalledTimes(2)
    },
  )

  it("skips a truncated result and resumes from the collector next hour", async () => {
    // Given a response limit cut off the last WAL-only hour.
    const raw = Array.from({ length: 10_000 }, (_, i) => [created + i, 7, 1])
    const wal = [1000, 2000, 3000].map((code) => [
      created + HOUR * 1000,
      code,
      1,
    ])
    mockQueryRaw
      .mockResolvedValueOnce(dql(raw, raw.length + wal.length))
      .mockResolvedValueOnce(dql(wal))

    // When another sender delivers the raw events before the next cycle
    start()
    await advance()
    expect(requests).toEqual(["/add-ent", "/config"])
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(mockReport).toHaveBeenCalledOnce()
    respond(undefined, { lastUpdated: "2026-12-10T10:00:00.009Z" })
    await advance(HOUR)

    // Then
    expect(requests).toEqual(["/add-ent", "/config", "/config", "/add"])
    expect(uploads).toEqual([wal])
    expect(mockQueryRaw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("created >= '2026-12-10T11:00:00.000Z'"),
      { background: true, refreshAuth: false },
    )
    expect(mockReport).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["truncated", dql([[created, 1, 2]], 2)],
    ["invalid", dql([[null, 1, 2]])],
    ["failed", { type: QuestDB.Type.ERROR }],
  ] as const)("never marks a %s hour as complete", async (_, result) => {
    // Given
    mockQueryRaw.mockResolvedValueOnce(result)
    // When
    start()
    await advance()
    // Then
    expect(requests).toEqual(["/add-ent", "/config"])
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    expect(mockReport).toHaveBeenCalledOnce()
  })
})

describe("getServerInfo", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  it.each([new Error("session ended"), new AuthRefreshUnavailableError()])(
    "keeps getServerInfo alive for the next START after a rejected query: %j",
    async (failure) => {
      const actions$ = new Subject<StoreAction>()
      const state$ = new StateObservable(new Subject(), {})
      mockQuery
        .mockRejectedValueOnce(failure)
        .mockImplementation((sql: string) =>
          serverResponse(sql, false, "sys.", { ...config, id: "recovered" }),
        )
      const next = vi.fn()
      const error = vi.fn()
      const sub = getServerInfo(
        actions$,
        state$ as StateObservable<StoreShape>,
        undefined,
      ).subscribe({ next, error })
      actions$.next({ type: TelemetryAT.START })
      await new Promise((resolve) => setTimeout(resolve, 0))
      actions$.next({ type: TelemetryAT.START })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mockQuery).toHaveBeenCalledTimes(4)
      // The startup read may renew the session: a refusal is not retried.
      expect(mockQuery).toHaveBeenNthCalledWith(
        1,
        "telemetry_config limit -1",
        { background: true },
      )
      expect(mockQuery).toHaveBeenNthCalledWith(
        3,
        "telemetry_config limit -1",
        { background: true },
      )
      expect(error).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: { ...config, id: "recovered" },
          walTable: "sys.telemetry_wal",
        }),
      )
      sub.unsubscribe()
    },
  )

  it("retries the startup read when only the parameter request loses its connection", async () => {
    // Given a readable config, and two failures of the parameter request
    vi.useFakeTimers()
    let failures = 2
    mockQuery.mockImplementation((sql: string) =>
      sql.includes("SHOW PARAMETERS") && failures-- > 0
        ? Promise.reject({ type: "error", connectionError: true })
        : serverResponse(sql),
    )
    const actions$ = new Subject<StoreAction>()
    const next = vi.fn()
    const sub = getServerInfo(
      actions$,
      new StateObservable(
        new Subject(),
        {},
      ) as unknown as StateObservable<StoreShape>,
      undefined,
    ).subscribe(next)

    try {
      // When
      actions$.next({ type: TelemetryAT.START })
      await vi.advanceTimersByTimeAsync(2_999)

      // Then the attempts back off: at 0, 1 and 3 seconds
      expect(mockQuery).toHaveBeenCalledTimes(4)
      expect(next).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(next).toHaveBeenCalledOnce()
      expect(next).toHaveBeenCalledWith({
        type: TelemetryAT.SET_CONFIG,
        payload: config,
        walTable: "sys.telemetry_wal",
      })
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(mockQuery).toHaveBeenCalledTimes(6)
    } finally {
      sub.unsubscribe()
      vi.useRealTimers()
    }
  })
})
