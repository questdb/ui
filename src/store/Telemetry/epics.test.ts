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

const { mockQueryRaw, mockQuery } = vi.hoisted(() => ({
  mockQueryRaw: vi.fn(),
  mockQuery: vi.fn(),
}))

vi.mock("../../utils/questdb/queryClient", () => ({
  questClient: { queryRaw: mockQueryRaw, query: mockQuery },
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
const marker = { background: true, refreshAuth: false, telemetry: "delivered" }
const requests: string[] = []
const uploads: unknown[][] = []
const respond = (fail?: string, remote: unknown = {}) => {
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    requests.push(path)
    if (path === fail)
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
      .mockResolvedValue({ type: QuestDB.Type.DQL, data: [config] })
    mockQueryRaw.mockReset().mockResolvedValue(dql([]))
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
    vi.restoreAllMocks()
    vi.useRealTimers()
    expect(error).not.toHaveBeenCalled()
  })

  it("reports a verified empty first cycle and polls again even if the report failed", async () => {
    // Given
    mockQueryRaw
      .mockResolvedValueOnce(dql([]))
      .mockRejectedValueOnce(new Error("report failed"))
    // When
    start()
    await advance(HOUR)
    // Then
    expect(requests).toEqual(["/add-ent", "/config", "/config"])
    expect(mockQueryRaw).toHaveBeenCalledTimes(4)
    expect(mockQueryRaw).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("FROM telemetry"),
      { refreshAuth: false, background: true },
    )
    expect(mockQueryRaw).toHaveBeenNthCalledWith(2, "select 1", marker)
    expect(mockQueryRaw).toHaveBeenNthCalledWith(4, "select 1", marker)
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
      await advance(HOUR)
      // Then
      expect(requests).toEqual(["/add-ent", "/config", "/config"])
      expect(mockQueryRaw).toHaveBeenCalledTimes(3)
      expect(mockQueryRaw).toHaveBeenNthCalledWith(3, "select 1", marker)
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
      expect(mockQueryRaw).toHaveBeenCalledTimes(3)
      expect(next).not.toHaveBeenCalled()
      start()
      await advance()
      expect(mockQueryRaw).toHaveBeenCalledTimes(5)
      expect(mockQueryRaw).toHaveBeenNthCalledWith(5, "select 1", marker)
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
    "does not replay history or report delivery on a failed or malformed lookup: %s %j",
    async (path, remote) => {
      // Given
      respond(path, remote)
      // When
      start()
      await advance(HOUR)
      // Then
      expect(requests).toEqual(["/add-ent", "/config", "/config"])
      expect(mockQueryRaw).not.toHaveBeenCalled()
    },
  )

  it("retries usage without letting successful metadata suppress fallback", async () => {
    // Given
    respond("/add")
    mockQueryRaw.mockResolvedValueOnce(dql([[created, 1, 2]]))
    // When
    start()
    await advance(31_000)
    // Then
    expect(requests.filter((x) => x === "/add")).toHaveLength(6)
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
    await advance(HOUR)
    expect(requests.filter((x) => x === "/config")).toHaveLength(2)
    expect(mockQueryRaw).toHaveBeenNthCalledWith(3, "select 1", marker)
  })

  it("does not retry an upload after the server restarts with usage disabled", async () => {
    // Given
    respond("/add")
    mockQueryRaw.mockResolvedValueOnce(dql([[created, 1, 2]]))
    start()
    await advance()
    expect(requests).toEqual(["/add-ent", "/config", "/add"])

    // When
    mockQuery.mockResolvedValue({
      type: QuestDB.Type.DQL,
      data: [{ ...config, enabled: false }],
    })
    await advance(2 * HOUR)

    // Then
    expect(requests).toEqual(["/add-ent", "/config", "/add"])
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
  })

  it("reports only successful metadata when usage is off", async () => {
    // Given
    respond("/add-ent")
    // When
    start(false)
    await advance(HOUR)
    // Then
    expect(requests).toEqual(Array(4).fill("/add-ent"))
    expect(mockQueryRaw).not.toHaveBeenCalled()
    respond()
    start(false)
    await advance(HOUR)
    expect(requests).toEqual(Array(5).fill("/add-ent"))
    expect(mockQueryRaw).toHaveBeenCalledOnce()
    expect(mockQueryRaw).toHaveBeenCalledWith("select 1", marker)
  })

  it("packs three small hours into one chronological upload", async () => {
    // Given three hours of raw events followed by the WAL aggregates
    const hours = [0, 1, 2].map((i) => created + i * HOUR * 1000)
    const raw = hours.flatMap((t) =>
      Array.from({ length: 1000 }, (_, i) => [String(t + i + 1), 7, 1]),
    )
    const wal = hours.flatMap((t) =>
      [1000, 2000, 3000].map((event) => [String(t), event, 2]),
    )
    mockQueryRaw.mockResolvedValueOnce(dql([...raw, ...wal]))
    // When
    start()
    await advance()
    // Then
    expect(uploads).toEqual([
      hours.flatMap((_, i) => [
        ...wal.slice(3 * i, 3 * (i + 1)),
        ...raw.slice(1000 * i, 1000 * (i + 1)),
      ]),
    ])
    expect(mockQueryRaw).toHaveBeenNthCalledWith(2, "select 1", marker)
  })

  it("does not report a partial backfill and refreshes the cursor next hour", async () => {
    // Given the first page succeeds but the next query fails
    const time = created + HOUR * 1000
    const first = Array.from({ length: 10_000 }, (_, i) => [created + i, 7, 1])
    const second = [[time, 8, 1]]
    mockQueryRaw
      .mockResolvedValueOnce(dql([...first, ...second]))
      .mockRejectedValueOnce(new Error("second page unavailable"))
      .mockResolvedValueOnce(dql(second))
    // When
    start()
    await advance()
    // Then
    expect(uploads).toEqual([first])
    expect(mockQueryRaw).not.toHaveBeenCalledWith("select 1", marker)
    respond(undefined, { lastUpdated: "2026-12-10T10:00:00.009Z" })
    await advance(HOUR)
    expect(requests).toEqual(["/add-ent", "/config", "/add", "/config", "/add"])
    expect(uploads).toEqual([first, second])
    expect(mockQueryRaw).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining("created >= '2026-12-10T11:00:00.000Z'"),
      { background: true, refreshAuth: false },
    )
    expect(mockQueryRaw).toHaveBeenNthCalledWith(4, "select 1", marker)
  })

  it("defers the entire cut hour including WAL, and sends it in a second batch", async () => {
    // Given 10,050 raw events and one WAL bucket in each hour
    const nextHour = created + HOUR * 1000
    const rows = (n: number, t: number) =>
      Array.from({ length: n }, (_, i) => [String(t + i + 1), 1, 2])
    const first = [[created, 2000, 6200], ...rows(6200, created)]
    const second = [[nextHour, 2000, 3850], ...rows(3850, nextHour)]
    mockQueryRaw
      .mockResolvedValueOnce(
        dql([first[0], second[0], ...first.slice(1), ...second.slice(1, 3802)]),
      )
      .mockResolvedValueOnce(dql(second))
    // When
    start()
    await advance()
    // Then
    expect(uploads).toEqual([first, second])
    expect(mockQueryRaw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("created >= '2026-12-10T11:00:00.000Z'"),
      { background: true, refreshAuth: false },
    )
    expect(mockQueryRaw).toHaveBeenNthCalledWith(3, "select 1", marker)
  })

  it.each([0, 3])(
    "keeps the newest raw events and %i WAL summaries in an oversized hour, then continues",
    async (walCount) => {
      // Given: the initial lookahead cannot see the end of the first hour.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      const raw = Array.from({ length: 12_000 }, (_, i) => [
        String(created + i + 1),
        7,
        1,
      ])
      const wal = [1000, 2000, 3000]
        .slice(0, walCount)
        .map((code) => [created, code, 5])
      const limit = 10_000 - walCount
      const later = [[created + HOUR * 1000, 8, 2]]
      mockQueryRaw
        .mockResolvedValueOnce(dql([...raw.slice(0, 10_001), ...wal]))
        .mockResolvedValueOnce(dql(raw.slice(-limit)))
        .mockResolvedValueOnce(dql(later))
      // When
      start()
      await advance()
      // Then
      expect(mockQueryRaw).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining(
          "created >= '2026-12-10T10:00:00.000Z' and created < '2026-12-10T11:00:00.000Z' ORDER BY created ASC LIMIT -" +
            limit,
        ),
        { background: true, refreshAuth: false },
      )
      expect(warn.mock.calls).toEqual([
        [
          "Telemetry capped at 10000 rows for UTC hour 2026-12-10T10:00:00.000Z",
        ],
      ])
      expect(uploads).toEqual([[...wal, ...raw.slice(-limit)], later])
      expect(mockQueryRaw).toHaveBeenNthCalledWith(4, "select 1", marker)
    },
  )

  it.each([
    ["truncated", dql([[created, 1, 2]], 2)],
    ["short", dql([[created, 1, 2]])],
    ["failed", { type: QuestDB.Type.ERROR }],
    [
      "wrong hour",
      dql(Array.from({ length: 10_000 }, () => [created + HOUR * 1000, 1, 2])),
    ],
  ] as const)(
    "does not upload or report a %s oversized-hour reread",
    async (_, result) => {
      // Given
      mockQueryRaw
        .mockResolvedValueOnce(
          dql(Array.from({ length: 10_001 }, () => [created, 1, 2])),
        )
        .mockResolvedValueOnce(result)
      // When
      start()
      await advance()
      // Then
      expect(requests).toEqual(["/add-ent", "/config"])
      expect(mockQueryRaw).toHaveBeenCalledTimes(2)
    },
  )

  it.each([
    ["truncated", dql([[created, 1, 2]], 2)],
    ["invalid", dql([[null, 1, 2]])],
  ] as const)("never marks a %s hour as complete", async (_, result) => {
    // Given
    mockQueryRaw.mockResolvedValueOnce(result)
    // When
    start()
    await advance()
    // Then
    expect(requests).toEqual(["/add-ent", "/config"])
    expect(mockQueryRaw).toHaveBeenCalledTimes(1)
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
      mockQuery.mockRejectedValueOnce(failure).mockResolvedValueOnce({
        type: QuestDB.Type.DQL,
        data: [{ id: "recovered" }],
      })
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
      expect(mockQuery).toHaveBeenCalledTimes(2)
      // The one-shot startup read may renew the session: nothing retries it.
      expect(mockQuery).toHaveBeenNthCalledWith(
        1,
        "telemetry_config limit -1",
        { background: true },
      )
      expect(mockQuery).toHaveBeenNthCalledWith(
        2,
        "telemetry_config limit -1",
        { background: true },
      )
      expect(error).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ payload: { id: "recovered" } }),
      )
      sub.unsubscribe()
    },
  )
})
