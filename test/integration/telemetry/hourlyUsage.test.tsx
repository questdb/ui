// @vitest-environment jsdom
import "../auth/support/authHarness"
import React from "react"
import { act, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Provider } from "react-redux"
import { applyMiddleware, createStore } from "redux"
import { createEpicMiddleware } from "redux-observable"
import { Subject } from "rxjs"
import { takeUntil } from "rxjs/operators"
import { ThemeProvider } from "styled-components"
import { darkTheme } from "../../../src/theme"
import { parameterResponse } from "../../../src/test/serverParameters"
import rootReducer from "../../../src/store/reducers"
import rootEpic from "../../../src/store/epics"
import { SettingsProvider } from "../../../src/providers/SettingsProvider"
import { QuestProvider } from "../../../src/providers/QuestProvider"
import { stop } from "../../../src/modules/ConsoleEventTracker"
import type { StoreAction, StoreShape } from "../../../src/types"

// The Console event sender polls IndexedDB every 5 seconds: 4,320 times over
// the simulated hours. serverSettings.test.tsx covers it.
vi.mock("../../../src/modules/ConsoleEventTracker/sendPipeline", () => ({
  startPipeline: vi.fn(),
  stopPipeline: vi.fn(),
}))

const HOUR = 3_600_000
const stopEpics = new Subject<void>()

afterEach(() => {
  stopEpics.next()
  stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const dql = (columns: string[], dataset: unknown[][]) =>
  Response.json({
    columns: columns.map((column) => {
      const [name, type] = column.split(":")
      return { name, type }
    }),
    dataset,
    count: dataset.length,
  })

describe("Hourly usage telemetry", () => {
  it.each([
    ["string", "sys."],
    ["number", "custom."],
  ])(
    "sends each batch once until disabled with %s LONGs and prefix %s",
    async (format, prefix) => {
      // Given hourly WAL buckets and raw events older than the last WAL commit
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-10T11:30:00Z"))
      // The collector may have received a later row from another sender.
      const cursors = [
        "2026-12-10T09:43:00.000Z",
        "2026-12-10T10:25:00.000789Z",
        "2026-12-10T11:05:00.000000Z",
        "2026-12-10T12:00:00.000000Z",
      ]
      const at = (time: string, extraMicros = 0) => {
        const micros = Date.parse(`2026-12-10T${time}Z`) * 1000 + extraMicros
        return format === "string" ? String(micros) : micros
      }
      // Include a WAL-only hour and a final raw event with sub-ms precision.
      const batches = [
        [
          [at("10:00"), 2000, 2],
          [at("10:10", 123), 1, 2],
        ],
        [
          [at("11:00"), 2000, 1],
          [at("11:05"), 1, 2],
        ],
        [[at("12:00"), 2000, 1]],
        [[at("13:10", 123), 1, 2]],
      ]
      let enabled = true
      let disabledReads = 0
      let currentPrefix = prefix
      const parameterReads: string[] = []
      const uploads: unknown[] = []
      let checks = 0
      let reports = 0
      const windows: string[] = []
      const respond = (input: string, init?: RequestInit) => {
        const url = new URL(input, location.href)
        const sql = url.searchParams.get("query")
        if (url.pathname === "/settings")
          return Response.json({
            config: { "release.type": "OSS", "acl.enabled": false },
          })
        if (url.pathname === "/warnings") return Response.json([])
        if (url.pathname === "/config")
          return Response.json({ lastUpdated: cursors[checks++] })
        if (url.searchParams.get("telemetry") === "delivered") {
          expect(url.pathname).toBe("/exec")
          expect(sql).toBe("select 1")
          expect(url.searchParams.get("src")).toBe("con")
          reports++
        }
        if (url.pathname === "/add") {
          const body = JSON.parse(init?.body as string) as {
            dataset: unknown[]
            sender: string
          }
          expect(body.sender).toBe("console")
          uploads.push(body.dataset)
        }
        if (sql === "telemetry_config limit -1") {
          if (!enabled) disabledReads++
          return dql(
            ["id:STRING", "enabled:BOOLEAN"],
            [["instance-id", enabled]],
          )
        }
        if (sql?.includes("SHOW PARAMETERS")) {
          parameterReads.push(sql)
          return parameterResponse(false, currentPrefix)
        }
        if (sql?.includes("FROM telemetry")) {
          windows.push(sql)
          return dql(
            ["created:LONG", "event:SHORT", "origin:SHORT"],
            batches[uploads.length],
          )
        }
        if (url.pathname === "/exec") return dql(["x:LONG"], [["1"]])
        return Response.json({})
      }
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
        Promise.resolve(respond(input, init)),
      )

      const epic = createEpicMiddleware<StoreAction, StoreAction, StoreShape>()
      const store = createStore(rootReducer, undefined, applyMiddleware(epic))
      epic.run((...args) => rootEpic(...args).pipe(takeUntil(stopEpics)))

      // When the console opens and stays open for three more hours
      render(
        <ThemeProvider theme={darkTheme}>
          <Provider store={store}>
            <SettingsProvider>
              <QuestProvider>
                <output />
              </QuestProvider>
            </SettingsProvider>
          </Provider>
        </ThemeProvider>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(uploads).toEqual(batches.slice(0, 1))
      expect(reports).toBe(2) // metadata and usage
      // A restart changes the prefix, but the previous table is still readable.
      currentPrefix = "after."
      for (let hour = 1; hour <= 3; hour++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(HOUR)
        })
        expect(uploads).toEqual(batches.slice(0, hour + 1))
      }

      // Then disabling telemetry stops the loop, including subsequent reads.
      enabled = false
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * HOUR)
      })
      expect(disabledReads).toBe(1)
      expect(uploads).toEqual(batches)
      expect(checks).toBe(4)
      expect(new Set(parameterReads)).toEqual(
        new Set([
          "SELECT property_path, value FROM (SHOW PARAMETERS) WHERE property_path IN ('cairo.sql.copy.root', 'cairo.system.table.prefix', 'telemetry.disable.completely', 'telemetry.enabled')",
        ]),
      )
      expect(store.getState().telemetry.config?.enabled).toBe(false)
      expect(store.getState().telemetry.disableReason).toBe("disabled")
      expect(reports).toBe(5)
      expect(store.getState().telemetry).not.toHaveProperty("remoteConfig")
      expect(windows).toHaveLength(4)
      windows.forEach((sql, i) => {
        const walPrefix = i === 0 ? prefix : "after."
        const since = `2026-12-10T${10 + i}:00:00.000Z`
        const interval = `created >= '${since}' AND created < timestamp_floor('h', now())`
        // All three metrics share one WAL scan. Only the raw branch repeats the interval.
        expect(sql.split(interval)).toHaveLength(3)
        expect(sql.split(`FROM "${walPrefix}telemetry_wal"`)).toHaveLength(2)
        expect(sql).toContain(
          `FROM "${walPrefix}telemetry_wal" WHERE ${interval} AND rowCount > 0`,
        )
        expect(sql).toContain(
          "ceil(sum(rowCount) / 1000.0) AS r, count() AS c, max(latency) / 1000.0 AS l",
        )
        expect(sql).toContain(") CROSS JOIN long_sequence(3)")
        expect(sql).toContain(
          "(x * 1000)::short, case x when 1 then rowsK when 2 then requests else latencyMax end",
        )
        expect(
          sql.endsWith(
            `FROM telemetry WHERE ${interval} LIMIT -10_000 ) ) ORDER BY 1 ASC`,
          ),
        ).toBe(true)
        expect(sql.match(/LIMIT /g)).toHaveLength(1)
        expect(sql.match(/SAMPLE BY 1h ALIGN TO CALENDAR/g)).toHaveLength(1)
      })
    },
  )
})
