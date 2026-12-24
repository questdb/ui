import "../test/stubBrowserGlobals"
import { parameterResponse } from "../test/serverParameters"
import { afterEach, describe, expect, it, vi } from "vitest"
import { authSessionState } from "../modules/OAuth2/authSessionState"
import type { AuthPayload } from "../modules/OAuth2/types"
import { Client } from "./questdb/client"
import { getCopyEnabled, getServerParameters } from "./questdb/serverParameters"
import {
  readTelemetryConfig,
  TELEMETRY_STARTUP_QUERY_OPTIONS,
} from "./telemetryQueries"

const token = (expiresIn = 300_000): AuthPayload => ({
  access_token: "idle-session",
  refresh_token: "refresh",
  token_type: "Bearer",
  expires_at: new Date(Date.now() + expiresIn).toISOString(),
})

const isParameterQuery = (input: string) =>
  new URL(input, location.href).searchParams
    .get("query")
    ?.includes("SHOW PARAMETERS")

const configResponse = () =>
  Response.json({
    columns: [
      { name: "id", type: "STRING" },
      { name: "enabled", type: "BOOLEAN" },
    ],
    dataset: [["instance", true]],
    count: 1,
  })

afterEach(() => {
  authSessionState.endSession()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("telemetry config queries", () => {
  it("shares only concurrent parameter reads from the same login", async () => {
    // Given two callers at startup and a response that arrives after logout
    const client = new Client()
    const query = vi.spyOn(client, "query")
    let copyAvailable = true
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        copyAvailable
          ? parameterResponse()
          : Response.json({
              columns: [{ name: "property_path" }, { name: "value" }],
              dataset: [["cairo.sql.copy.root", "null"]],
              count: 1,
            }),
      ),
    )

    // When
    const first = getServerParameters(client, { background: true })
    expect(getServerParameters(client, { background: true })).toBe(first)
    authSessionState.endSession()
    const next = getServerParameters(client, { background: true })
    const csv = getCopyEnabled(client)

    // Then
    expect(next).not.toBe(first)
    await Promise.allSettled([first, next])
    expect(await csv).toBe(true)
    expect(query).toHaveBeenCalledTimes(2)
    copyAvailable = false
    expect((await next).copyEnabled).toBe(true)
    // The import panel can mount after the startup check has already completed.
    expect(await getCopyEnabled(client)).toBe(true)
    expect(query).toHaveBeenCalledTimes(2)
    expect(
      (await getServerParameters(client, { background: true })).copyEnabled,
    ).toBe(false)
    expect(await getCopyEnabled(client)).toBe(false)
    expect(query).toHaveBeenCalledTimes(3)
  })

  it.each(["FALSE", "0", "no", ""])(
    "keeps both reads in the background and reads the flag %j as false, like the server",
    async (flag) => {
      // Given an installation the server keeps enabled: outside strict
      // validation it reads any value except "true" as false
      authSessionState.setAuthPayload(token())
      const client = new Client()
      const query = vi.spyOn(client, "query")
      const params = Promise.withResolvers<Response>()
      vi.stubGlobal("fetch", (input: string) =>
        isParameterQuery(input)
          ? params.promise
          : Promise.resolve(configResponse()),
      )

      // When
      const pending = readTelemetryConfig(client)
      const options = { refreshAuth: false, background: true }
      expect(query).toHaveBeenCalledWith("telemetry_config limit -1", options)
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("SHOW PARAMETERS"),
        options,
      )
      expect(client.hasActiveRequests()).toBe(false)
      expect(client.hasSentRequests()).toBe(false)
      params.resolve(parameterResponse(flag, "other."))

      // Then
      await expect(pending).resolves.toEqual({
        config: { id: "instance", enabled: true },
        walTable: "other.telemetry_wal",
      })
    },
  )

  it.each(
    [[], ["true"], ["TRUE"], ["false", "true"], ["false", "false"], [null]].map(
      (values) => [values] as const,
    ),
  )("does not authorize telemetry from %j", async (values) => {
    // Given a stale enabled row and no unambiguous permission
    const client = {
      query: vi.fn().mockImplementation((sql: string) => {
        const data = sql.includes("SHOW PARAMETERS")
          ? values.map((value) => ({
              property_path: "telemetry.disable.completely",
              value,
            }))
          : [{ id: "persisted-id", enabled: true }]
        return Promise.resolve({ type: "dql", data, count: data.length })
      }),
    }
    // When
    const result = readTelemetryConfig(client)
    // Then an explicit opt-out stops the loop; a failed read can be retried.
    if (values.length === 1 && values[0]?.toLowerCase() === "true")
      await expect(result).resolves.toBeUndefined()
    else
      await expect(result).rejects.toThrow(
        "Cannot verify telemetry configuration",
      )
  })

  it.each(["near expiry", "rejected bearer"])(
    "skips %s without refreshing or ending the SSO session",
    async (scenario) => {
      authSessionState.setAuthPayload(
        token(scenario === "near expiry" ? 20_000 : 300_000),
      )
      const session = authSessionState.capture()
      const payload = authSessionState.getAuthPayload()
      const client = new Client()
      const refresh = vi.fn()
      client.refreshTokenMethod = refresh
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(new Response("", { status: 401 }))),
      )
      await expect(readTelemetryConfig(client)).rejects.toMatchObject({
        authRefreshUnavailable: true,
        requestNotSent: true,
      })
      expect(refresh).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledTimes(scenario === "near expiry" ? 0 : 2)
      expect(session.isCurrent()).toBe(true)
      expect(authSessionState.getAuthPayload()).toBe(payload)
      expect(authSessionState.hasRefreshFailed()).toBe(false)
      expect(client.hasActiveRequests()).toBe(false)
    },
  )

  it.each(["near expiry", "after a failed renewal"])(
    "sends the startup read %s, as a refusal is not retried",
    async (scenario) => {
      // Given a login whose token expires within the refresh window, or whose
      // last renewal failed while the token still works
      authSessionState.setAuthPayload(
        token(scenario === "near expiry" ? 20_000 : 300_000),
      )
      if (scenario === "after a failed renewal") {
        authSessionState.markRefreshFailed()
      }
      const client = new Client()
      const renewed: AuthPayload = { ...token(), access_token: "renewed" }
      const refresh = vi.fn(() => {
        authSessionState.setAuthPayload(renewed)
        return Promise.resolve(renewed)
      })
      client.refreshTokenMethod = refresh
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string) =>
          Promise.resolve(
            isParameterQuery(input) ? parameterResponse() : configResponse(),
          ),
        ),
      )

      // When the console reads both parts of the config at startup
      const response = readTelemetryConfig(
        client,
        TELEMETRY_STARTUP_QUERY_OPTIONS,
      )

      // Then both requests share a single renewal if it is due.
      await expect(response).resolves.toMatchObject({
        config: { enabled: true },
        walTable: "sys.telemetry_wal",
      })
      expect(fetch).toHaveBeenCalledTimes(2)
      for (const [, init] of vi.mocked(fetch).mock.calls)
        expect(init?.headers).toMatchObject({
          Authorization:
            scenario === "near expiry"
              ? "Bearer renewed"
              : "Bearer idle-session",
        })
      expect(refresh).toHaveBeenCalledTimes(scenario === "near expiry" ? 1 : 0)
      expect(client.hasActiveRequests()).toBe(false)
    },
  )
})
