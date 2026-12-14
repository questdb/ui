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
import rootReducer from "../../../src/store/reducers"
import rootEpic from "../../../src/store/epics"
import { SettingsProvider } from "../../../src/providers/SettingsProvider"
import { QuestProvider } from "../../../src/providers/QuestProvider"
import { stop } from "../../../src/modules/ConsoleEventTracker"
import type { StoreAction, StoreShape } from "../../../src/types"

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
  it.each(["string", "number"])(
    "sends each batch once until disabled with LONG values returned as %s",
    async (format) => {
      // Given hourly WAL buckets and raw events older than the last WAL commit
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-10T10:30:00Z"))
      const initial = "2026-12-10T10:00:00.000Z"
      const ends = [
        "2026-12-10T10:25:00.000789Z",
        "2026-12-10T11:05:00.000000Z",
        "2026-12-10T12:15:00.000000Z",
        "2026-12-10T13:10:00.000123Z",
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
      const uploads: unknown[] = []
      const bounds: string[] = []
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
          return Response.json({ lastUpdated: initial })
        if (url.pathname === "/add") {
          const body = JSON.parse(init?.body as string) as {
            dataset: unknown[]
          }
          uploads.push(body.dataset)
        }
        if (sql === "telemetry_config limit -1") {
          if (!enabled) disabledReads++
          return dql(
            ["id:STRING", "enabled:BOOLEAN"],
            [["instance-id", enabled]],
          )
        }
        if (sql?.includes("FROM telemetry")) {
          if (sql.includes("max(created)")) {
            bounds.push(sql)
            return dql(["max:TIMESTAMP"], [[ends[uploads.length]]])
          }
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
      expect(bounds).toHaveLength(4)
      expect(windows).toHaveLength(4)
      ends.forEach((end, i) => {
        const since = i === 0 ? initial : ends[i - 1]
        expect(bounds[i]).toContain("SELECT max(created) FROM (")
        expect(bounds[i]).toContain("FROM sys.telemetry_wal")
        expect(bounds[i]).toContain(`created > '${since}'`)
        // Raw events and all three WAL aggregates use the same exact interval.
        expect(
          windows[i].match(/created > '[^']+' and created <= '[^']+'/g),
        ).toEqual(Array(4).fill(`created > '${since}' and created <= '${end}'`))
      })
    },
  )
})
