import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { applyMiddleware, createStore } from "redux"
import { createEpicMiddleware } from "redux-observable"
import { of, Subject } from "rxjs"
import { takeUntil } from "rxjs/operators"
import type { TelemetryConfigShape } from "./types"
import type { StoreAction, StoreShape } from "../../types"

const { queryRaw, query, fromFetch } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  query: vi.fn(),
  fromFetch: vi.fn(),
}))

vi.mock("../../utils/questdb/queryClient", () => ({
  questClient: { queryRaw, query },
}))
vi.mock("../../utils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fromFetch,
}))

import rootReducer from "../reducers"
import actions from "../actions"
import { startTelemetry } from "./epics"

const HOUR = 36e5
const HOUR_MICROS = HOUR * 1000

const config: TelemetryConfigShape = {
  id: "instance-id",
  enabled: true,
  version: "9.0.0",
  os: "linux",
  package: "docker",
  instance_name: "",
  instance_type: "",
  instance_desc: "",
}

type LongFormat = "string" | "number"

// The rows of `telemetry` and `sys.telemetry_wal`, in microseconds, and the
// telemetry.enabled the server started with.
const server = {
  enabled: true,
  longs: "string" as LongFormat,
  telemetry: [] as number[],
  wal: [] as number[],
}

const at = (time: string, extraMicros = 0) =>
  Date.parse(`2026-12-10T${time}Z`) * 1000 + extraMicros

const asLong = (micros: number) =>
  server.longs === "string" ? String(micros) : micros

const dql = (dataset: unknown[][]) =>
  Promise.resolve({ type: "dql", count: dataset.length, columns: [], dataset })

const timestampIn = (sql: string, comparison: ">" | "<=") => {
  const match = new RegExp(`created ${comparison} '([^']+)'`).exec(sql)
  return match ? Date.parse(match[1]) * 1000 : undefined
}

// Answers the newest-row query and the usage query as QuestDB does: /exec
// returns longs as strings for the console, and `sys.telemetry_wal` rows are
// counted per hour.
const answer = (sql: string) => {
  const since = timestampIn(sql, ">") ?? -Infinity
  const until = timestampIn(sql, "<=") ?? Infinity
  const inQuery = (created: number) => created > since && created <= until
  const telemetry = server.telemetry.filter(inQuery)
  const wal = server.wal.filter(inQuery)
  if (!sql.includes("with tel as")) {
    const rows = [...telemetry, ...wal]
    return dql([[rows.length > 0 ? asLong(Math.max(...rows)) : null]])
  }
  const commitsPerHour = new Map<number, number>()
  wal.forEach((created) => {
    const hour = Math.floor(created / HOUR_MICROS) * HOUR_MICROS
    commitsPerHour.set(hour, (commitsPerHour.get(hour) ?? 0) + 1)
  })
  return dql([
    ...[...commitsPerHour].map(([hour, commits]) => [
      asLong(hour),
      2000,
      commits,
    ]),
    ...telemetry.map((created) => [asLong(created), 1, 2]),
  ])
}

const uploads: Array<{ dataset: Array<[string | number, number, number]> }> = []
const walCommitsSent = () =>
  uploads
    .flatMap(({ dataset }) => dataset)
    .filter(([, event]) => event === 2000)
    .reduce((sum, [, , commits]) => sum + commits, 0)
const telemetryRowsSent = () =>
  uploads
    .flatMap(({ dataset }) => dataset)
    .filter(([, event]) => event === 1)
    .map(([created]) => Number(created))

const stopEpics = new Subject<void>()

// The real reducer and middleware, so that the cursor a cycle stores is the
// one the next cycle reads, as in the console.
const startLoop = (lastUpdated: string) => {
  const epicMiddleware = createEpicMiddleware<
    StoreAction,
    StoreAction,
    StoreShape
  >()
  const store = createStore(
    rootReducer,
    undefined,
    applyMiddleware(epicMiddleware),
  )
  epicMiddleware.run((...args) =>
    startTelemetry(...args).pipe(takeUntil(stopEpics)),
  )
  store.dispatch(actions.telemetry.setRemoteConfig({ lastUpdated }))
}

describe("hourly usage telemetry", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-10T10:30:00.000Z"))
    Object.assign(server, {
      enabled: true,
      longs: "string",
      telemetry: [],
      wal: [],
    })
    uploads.length = 0
    queryRaw.mockReset().mockImplementation(answer)
    query.mockReset().mockImplementation(() =>
      Promise.resolve({
        type: "dql",
        count: 1,
        columns: [],
        data: [{ ...config, enabled: server.enabled }],
      }),
    )
    fromFetch.mockReset().mockImplementation((_: string, init: RequestInit) => {
      uploads.push(JSON.parse(init.body as string) as (typeof uploads)[number])
      return of({ error: false, data: {} })
    })
  })

  afterEach(() => {
    stopEpics.next()
    vi.useRealTimers()
  })

  it.each([
    ["a string", "string"],
    ["a number", "number"],
  ] as const)(
    "sends each row once when /exec returns longs as %s",
    async (_, longs) => {
      // Given WAL commits newer than the newest telemetry row
      server.longs = longs
      server.telemetry.push(at("10:10:00.000", 123))
      server.wal.push(at("10:20:00.000", 456), at("10:25:00.000", 789))
      startLoop("2026-12-10T10:00:00.000Z")
      await vi.advanceTimersByTimeAsync(0)

      // When more rows arrive while the console stays open for two hours
      server.wal.push(at("11:00:00.500"))
      server.telemetry.push(at("11:05:00.000"))
      await vi.advanceTimersByTimeAsync(HOUR)
      server.wal.push(at("12:15:00.000"))
      await vi.advanceTimersByTimeAsync(HOUR)

      // Then every hour sends what is new, and no row is sent twice
      expect(uploads).toHaveLength(3)
      expect(walCommitsSent()).toBe(server.wal.length)
      expect(telemetryRowsSent()).toEqual(server.telemetry)
    },
  )

  it("stops sending once the server restarts with telemetry disabled", async () => {
    // Given a console that sent its first batch
    server.telemetry.push(at("10:10:00.000"))
    startLoop("2026-12-10T10:00:00.000Z")
    await vi.advanceTimersByTimeAsync(0)
    const uploadsBeforeOptOut = uploads.length

    // When the operator restarts the server with telemetry.enabled=false,
    // which still writes sys.telemetry_wal
    server.enabled = false
    server.wal.push(at("10:40:00.000"), at("11:40:00.000"))
    await vi.advanceTimersByTimeAsync(3 * HOUR)

    // Then nothing more is sent, and the console stops reading usage
    expect(uploadsBeforeOptOut).toBe(1)
    expect(uploads).toHaveLength(1)
    expect(query).toHaveBeenCalledTimes(2)
    expect(queryRaw).toHaveBeenCalledTimes(2)
  })
})
