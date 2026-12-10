// @vitest-environment jsdom
import "../auth/support/authHarness"
import React from "react"
import { act, render } from "@testing-library/react"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"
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
const reactTestGlobals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }

// Telemetry runs on fake timers while vi.waitFor polls in real time, so the
// providers update outside act by design.
beforeAll(() => {
  reactTestGlobals.IS_REACT_ACT_ENVIRONMENT = false
})

afterAll(() => {
  reactTestGlobals.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  stopEpics.next()
  stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type SentRequest = {
  path: string
  body: Record<string, unknown>
  sql: string | null
}

describe("Hourly usage telemetry", () => {
  it("sends usage every hour after the first batch", async () => {
    // Given a server that answers like QuestDB and the telemetry endpoint do
    vi.useFakeTimers({
      toFake: [
        "Date",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
      ],
    })
    vi.setSystemTime(new Date("2026-12-10T10:00:00.000Z"))
    const requests: SentRequest[] = []
    const servedCreated: string[] = []
    const respond = (input: string, init?: RequestInit): Response => {
      const url = new URL(input, location.href)
      const sql = url.searchParams.get("query")
      requests.push({
        path: url.pathname,
        body: init?.body
          ? (JSON.parse(init.body as string) as Record<string, unknown>)
          : {},
        sql,
      })
      if (url.pathname === "/settings")
        return Response.json({
          config: {
            "release.type": "OSS",
            "acl.enabled": false,
          },
        })
      if (url.pathname === "/warnings") return Response.json([])
      if (url.pathname === "/assets/console-configuration.json")
        return Response.json({})
      if (url.pathname.startsWith("/assets/"))
        throw new TypeError("Image preload is outside this fixture")
      if (url.pathname === "/exec") {
        if (sql === "telemetry_config limit -1")
          return Response.json({
            columns: ["id", "enabled", "version", "os", "package"].map(
              (name) => ({
                name,
                type: name === "enabled" ? "BOOLEAN" : "STRING",
              }),
            ),
            dataset: [["instance-id", true, "9.0.0", "linux", "docker"]],
            count: 1,
          })
        // The newest row was created a second ago. As for every console
        // query (src=con), QuestDB returns the LONG as a string.
        const createdMicros = `${Date.now() - 1000}000`
        if (sql?.includes("max(created)"))
          return Response.json({
            columns: [{ name: "max(created)::long", type: "LONG" }],
            dataset: [[createdMicros]],
            count: 1,
          })
        if (sql?.includes("with tel as")) {
          servedCreated.push(createdMicros)
          return Response.json({
            columns: [
              { name: "created::long", type: "LONG" },
              { name: "event", type: "SHORT" },
              { name: "origin", type: "SHORT" },
            ],
            dataset: [[createdMicros, 1, 2]],
            count: 1,
          })
        }
        return Response.json({
          columns: [{ name: "x", type: "LONG" }],
          dataset: [["1"]],
          count: 1,
        })
      }
      // The endpoint's cursor: an ISO date with millisecond precision.
      if (url.pathname === "/config")
        return Response.json({
          cta: false,
          lastUpdated: "2026-12-10T09:00:00.000Z",
        })
      if (url.pathname === "/console-events-config") return Response.json({})
      if (["/add", "/add-ent", "/add-console-events"].includes(url.pathname))
        return Response.json({})
      throw new Error(`Unexpected request: ${input}`)
    }
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) =>
        Promise.resolve().then(() => respond(input, init)),
      ),
    )
    const epic = createEpicMiddleware<StoreAction, StoreAction, StoreShape>()
    const store = createStore(rootReducer, undefined, applyMiddleware(epic))
    epic.run((...args) => rootEpic(...args).pipe(takeUntil(stopEpics)))
    const usageWindows = () =>
      requests
        .filter((request) => request.sql?.includes("with tel as"))
        .map(({ sql }) =>
          /created > '([^']+)' and created <= '([^']+)'/
            .exec(sql ?? "")
            ?.slice(1),
        )
    const adds = () => requests.filter((request) => request.path === "/add")

    // When the console loads and stays open for three hours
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
    await vi.waitFor(() => expect(adds()).toHaveLength(1))
    for (let hour = 0; hour < 3; hour++)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOUR)
      })

    // Then every hour sends the rows up to the newest one, and the next
    // batch starts after it
    expect(adds()).toHaveLength(4)
    expect(adds().map(({ body }) => body.dataset)).toEqual(
      servedCreated.map((created) => [[created, 1, 2]]),
    )
    const batchEnds = servedCreated.map((created) =>
      new Date(Number(created) / 1000).toISOString(),
    )
    expect(usageWindows()).toEqual(
      batchEnds.map((end, hour) => [
        hour === 0 ? "2026-12-10T09:00:00.000Z" : batchEnds[hour - 1],
        end,
      ]),
    )
  })
})
