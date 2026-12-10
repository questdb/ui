import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { applyMiddleware, compose, createStore } from "redux"
import { createEpicMiddleware } from "redux-observable"
import { of } from "rxjs"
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

const config: TelemetryConfigShape = {
  id: "instance-id",
  enabled: true,
  version: "9.0.0",
  os: "linux",
  package: "docker",
  instance_name: "",
  instance_type: "development",
  instance_desc: "",
}

// The real reducer and middleware, so the cursor a cycle stores is the one
// the next cycle reads, as in the console.
const startLoop = () => {
  const epicMiddleware = createEpicMiddleware<
    StoreAction,
    StoreAction,
    StoreShape
  >()
  const store = createStore(
    rootReducer,
    undefined,
    compose(applyMiddleware(epicMiddleware)),
  )
  epicMiddleware.run(startTelemetry)
  store.dispatch(actions.telemetry.setConfig(config))
  store.dispatch(
    actions.telemetry.setRemoteConfig({
      lastUpdated: "2026-12-01T00:00:00.000Z",
    }),
  )
}

const sentCursors = () =>
  queryRaw.mock.calls.map(
    ([sql]) => /created > '([^']+)'/.exec(sql as string)?.[1],
  )

describe("hourly telemetry cursor", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    queryRaw.mockReset()
    fromFetch.mockReset()
    fromFetch.mockReturnValue(of({ error: false, data: {} }))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // /exec returns LONG values as strings for the console (src=con), and the
  // usage query casts `created` to long microseconds.
  it.each([
    ["a string", "1765300000123456"],
    ["a number", 1765300000123456],
  ])(
    "keeps sending every hour when /exec returns created as %s",
    async (_, created) => {
      queryRaw.mockResolvedValue({
        type: "dql",
        count: 1,
        columns: [],
        dataset: [[created, 1, 0]],
      })
      startLoop()

      await vi.advanceTimersByTimeAsync(3 * HOUR + 1000)

      expect(queryRaw).toHaveBeenCalledTimes(4)
      expect(fromFetch).toHaveBeenCalledTimes(4)
      // Rounded up to the next millisecond: the row sent last is not
      // selected again.
      expect(sentCursors()).toEqual([
        "2026-12-01T00:00:00.000Z",
        "2025-12-09T17:06:40.124Z",
        "2025-12-09T17:06:40.124Z",
        "2025-12-09T17:06:40.124Z",
      ])
    },
  )
})
