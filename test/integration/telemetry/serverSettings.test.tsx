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
import { Provider, useSelector } from "react-redux"
import { applyMiddleware, createStore } from "redux"
import { createEpicMiddleware } from "redux-observable"
import { Subject } from "rxjs"
import { takeUntil } from "rxjs/operators"
import { ThemeProvider } from "styled-components"
import { darkTheme } from "../../../src/theme"
import { parameterResponse } from "../../../src/test/serverParameters"
import rootReducer from "../../../src/store/reducers"
import rootEpic from "../../../src/store/epics"
import actions from "../../../src/store/actions"
import selectors from "../../../src/store/selectors"
import { SettingsProvider } from "../../../src/providers/SettingsProvider"
import { QuestProvider } from "../../../src/providers/QuestProvider"
import { stop, trackEvent } from "../../../src/modules/ConsoleEventTracker"
import type { StoreAction, StoreShape } from "../../../src/types"

const stopEpics = new Subject<void>()

const ConfigConsumer = () => {
  const config = useSelector(selectors.telemetry.getConfig)
  return <output>{config?.id ?? "Waiting for telemetry config"}</output>
}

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
})

describe("Authenticated telemetry startup", () => {
  for (const [release, enabled, completelyOff] of [
    ["OSS", false, false],
    ["EE", false, false],
    ["OSS", true, false],
    ["EE", true, false],
    ["OSS", false, true],
    ["OSS", true, true],
    ["EE", true, true],
    ["EE", false, true],
  ] as const) {
    it(`${release} respects enabled=${enabled} and disable.completely=${completelyOff} after authentication`, async () => {
      // Given
      vi.useFakeTimers({
        toFake: [
          "Date",
          "setTimeout",
          "clearTimeout",
          "setInterval",
          "clearInterval",
        ],
      })
      const requests: Array<{
        path: string
        body: Record<string, unknown>
        sql: string | null
        delivery: string | null
      }> = []
      let authenticate!: () => void
      const authentication = new Promise<void>((resolve) => {
        authenticate = resolve
      })
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string, init?: RequestInit) => {
          const url = new URL(input, location.href)
          requests.push({
            path: url.pathname,
            body: init?.body
              ? (JSON.parse(init.body as string) as Record<string, unknown>)
              : {},
            sql: url.searchParams.get("query"),
            delivery: url.searchParams.get("telemetry"),
          })
          if (url.pathname === "/settings")
            return Response.json({
              config: {
                "release.type": release,
                "acl.enabled": true,
                "acl.basic.auth.realm.enabled": false,
              },
            })
          if (url.pathname === "/warnings") return Response.json([])
          if (url.pathname === "/assets/console-configuration.json")
            return Response.json({})
          if (url.pathname.startsWith("/assets/"))
            throw new TypeError("Image preload is outside this fixture")
          if (url.pathname === "/exec") {
            const sql = url.searchParams.get("query")
            if (sql === "SELECT 1") await authentication
            if (sql?.includes("SHOW PARAMETERS"))
              return parameterResponse(completelyOff, "sys.", enabled)
            if (sql === "telemetry_config limit -1")
              return Response.json({
                columns: ["id", "enabled", "version", "os", "package"].map(
                  (name) => ({
                    name,
                    type: name === "enabled" ? "BOOLEAN" : "STRING",
                  }),
                ),
                dataset: [
                  ["mock-id-123", enabled, "1.0.0", "mock-os", "mock-package"],
                ],
                count: 1,
              })
            return Response.json({
              columns: [{ name: "x", type: "LONG" }],
              dataset: [[1]],
              count: 1,
            })
          }
          if (
            url.pathname === "/config" ||
            url.pathname === "/console-events-config"
          )
            return Response.json({ lastUpdated: null })
          if (
            ["/add", "/add-ent", "/add-console-events"].includes(url.pathname)
          )
            return Response.json({})
          throw new Error(`Unexpected request: ${input}`)
        }),
      )
      await trackEvent("help_open")
      const epic = createEpicMiddleware<StoreAction, StoreAction, StoreShape>()
      const store = createStore(rootReducer, undefined, applyMiddleware(epic))
      epic.run((...args) => rootEpic(...args).pipe(takeUntil(stopEpics)))
      render(
        <ThemeProvider theme={darkTheme}>
          <Provider store={store}>
            <SettingsProvider>
              <QuestProvider>
                <ConfigConsumer />
              </QuestProvider>
            </SettingsProvider>
          </Provider>
        </ThemeProvider>,
      )
      await vi.waitFor(() =>
        expect(requests.some((request) => request.sql === "SELECT 1")).toBe(
          true,
        ),
      )
      expect(
        requests.filter(
          (request) => request.sql === "telemetry_config limit -1",
        ),
      ).toHaveLength(0)

      expect(requests.some((r) => r.sql?.includes("SHOW PARAMETERS"))).toBe(
        false,
      )
      // When
      act(() => authenticate())
      const byPath = (path: string) =>
        requests.filter((request) => request.path === path)
      const parameterReads = () =>
        requests.filter((r) => r.sql?.includes("SHOW PARAMETERS"))

      // Then the last persisted config must not authorize any collector call.
      if (completelyOff) {
        await vi.waitFor(() =>
          expect(
            requests.some((r) => r.sql === "telemetry_config limit -1"),
          ).toBe(true),
        )
        await trackEvent("help_open")
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_600_001)
        })
        expect(
          requests.filter(
            (r) =>
              [
                "/config",
                "/add-ent",
                "/add",
                "/console-events-config",
                "/add-console-events",
              ].includes(r.path) || r.delivery,
          ),
        ).toEqual([])
        expect(parameterReads()).toHaveLength(1)
        expect(store.getState().telemetry.config).toBeUndefined()
        expect(store.getState().telemetry.disableReason).toBe(
          enabled ? "disabledCompletely" : "disabled",
        )
        return
      }
      await vi.waitFor(() =>
        expect(store.getState().telemetry.config?.id).toBe("mock-id-123"),
      )
      expect(document.querySelector("output")).toHaveTextContent("mock-id-123")
      if (enabled) {
        await vi.waitFor(() => expect(byPath("/config")).toHaveLength(1))
        await vi.waitFor(() =>
          expect(byPath("/console-events-config").length).toBeGreaterThan(0),
        )
        for (const path of ["/config", "/add-ent"])
          expect(byPath(path)[0].body).toMatchObject({
            id: "mock-id-123",
            enabled: true,
            version: "1.0.0",
            os: "mock-os",
            package: "mock-package",
          })
      } else {
        expect(byPath("/config")).toHaveLength(0)
        expect(byPath("/add-ent")).toHaveLength(release === "EE" ? 1 : 0)
        expect(byPath("/console-events-config")).toHaveLength(0)
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_600_001)
      })
      expect(byPath("/add")).toHaveLength(0)
      if (enabled) expect(parameterReads().length).toBeGreaterThan(1)
      else expect(parameterReads()).toHaveLength(1)
      for (const { body } of [...byPath("/config"), ...byPath("/add-ent")])
        expect(Object.keys(body).sort()).toEqual(
          [
            "id",
            "enabled",
            "version",
            "os",
            "package",
            ...(body.sender ? ["sender", "releaseType"] : []),
          ].sort(),
        )
      for (const { body } of byPath("/add-ent"))
        expect(body.sender).toBe("console")
      for (const { body } of byPath("/config"))
        expect(body).not.toHaveProperty("sender")
      // /config returns an invalid cursor, but a successful metadata upload
      // still reports delivery independently of usage.
      expect(requests.filter((r) => r.delivery === "delivered")).toHaveLength(
        enabled || release === "EE" ? 1 : 0,
      )
      expect(
        requests.filter((request) =>
          request.sql?.includes("FROM telemetry WHERE"),
        ),
      ).toHaveLength(0)
      if (!enabled) {
        expect(byPath("/config")).toHaveLength(0)
        expect(byPath("/add-console-events")).toHaveLength(0)
        expect(byPath("/console-events-config")).toHaveLength(0)
      }
    })
  }

  it("does not run ConsoleEventTracker SQL before authCheckFinished when QuestProvider remounts with cached telemetry config", async () => {
    // Given a Redux store that still holds an enabled telemetry config while SELECT 1 is pending
    const sqlQueries: string[] = []
    let finishAuth!: () => void
    const authGate = new Promise<void>((resolve) => {
      finishAuth = resolve
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input, location.href)
        if (url.pathname === "/settings") {
          return Response.json({
            config: {
              "release.type": "OSS",
              "acl.enabled": true,
              "acl.basic.auth.realm.enabled": false,
            },
          })
        }
        if (url.pathname === "/warnings") return Response.json([])
        if (url.pathname === "/assets/console-configuration.json")
          return Response.json({})
        if (url.pathname === "/exec") {
          const sql = url.searchParams.get("query") ?? ""
          sqlQueries.push(sql)
          if (sql === "SELECT 1") await authGate
          if (sql.includes("SHOW PARAMETERS")) return parameterResponse()
          return Response.json({
            columns: [{ name: "x", type: "LONG" }],
            dataset: [[1]],
            count: 1,
          })
        }
        return Response.json({})
      }),
    )

    const store = createStore(rootReducer)
    store.dispatch(
      actions.telemetry.setConfig({
        id: "stale-id",
        enabled: true,
        version: "1.0.0",
        os: "linux",
        package: "docker",
        instance_name: "",
        instance_type: "",
        instance_desc: "",
      }),
    )

    // When QuestProvider mounts while SELECT 1 has not resolved yet
    render(
      <ThemeProvider theme={darkTheme}>
        <Provider store={store}>
          <SettingsProvider>
            <QuestProvider>
              <ConfigConsumer />
            </QuestProvider>
          </SettingsProvider>
        </Provider>
      </ThemeProvider>,
    )

    await vi.waitFor(() => expect(sqlQueries).toContain("SELECT 1"))

    // Then ConsoleEventTracker has not fired telemetry_config or SHOW PARAMETERS yet
    expect(sqlQueries).toEqual(["SELECT 1"])
    act(() => finishAuth())
  })
})
