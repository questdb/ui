import "../../test/stubBrowserGlobals"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "./client"
import { stringifyWithBigInts } from "./serialize"
import { Type } from "./types"
import { authSessionState } from "../../modules/OAuth2/authSessionState"
import { AuthRefreshUnavailableError } from "../../modules/OAuth2/session"
import { eventBus } from "../../modules/EventBus"
import { EventType } from "../../modules/EventBus/types"
import type { AuthPayload } from "../../modules/OAuth2/types"
import type { ErrorResult, QueryRawResult, TableKind } from "./types"

const response = (body: Record<string, unknown>): Response =>
  ({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(body)),
  }) as Response

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  authSessionState.endSession()
})

describe("Client queryRaw HTTP errors", () => {
  const query = "SELECT 1"

  it("does not return an HTTP 400 result when a connection listener ends its session", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "bad query", position: 0 }), {
          status: 400,
        }),
      ),
    )
    const endSession = () => authSessionState.endSession()
    eventBus.subscribe(EventType.MSG_CONNECTION_OK, endSession)

    try {
      await expect(new Client().queryRaw(query)).rejects.toMatchObject({
        type: Type.ERROR,
        sessionEnded: true,
      })
    } finally {
      eventBus.unsubscribe(EventType.MSG_CONNECTION_OK, endSession)
    }
  })

  it("does not publish an HTTP 400 result after its session ends during the body read", async () => {
    let finishBody!: (body: string) => void
    const reply = new Response(null, { status: 400 })
    const readBody = vi.spyOn(reply, "text").mockReturnValue(
      new Promise<string>((resolve) => {
        finishBody = resolve
      }),
    )
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply))
    const publish = vi.spyOn(eventBus, "publish")
    const result = new Client().queryRaw(query).catch((error: unknown) => error)

    await vi.waitFor(() => expect(readBody).toHaveBeenCalled())
    authSessionState.endSession()
    finishBody(JSON.stringify({ error: "bad query", position: 0 }))

    await expect(result).resolves.toMatchObject({
      type: Type.ERROR,
      sessionEnded: true,
    })
    expect(publish).not.toHaveBeenCalledWith(EventType.MSG_CONNECTION_OK)
  })

  it.each([
    ["null body", "null"],
    ["missing error", "{}"],
    ["object error", '{"error":{"message":"bad query"}}'],
    ["array body", "[]"],
    ["HTML body", "<html>Bad request</html>"],
    ["success-shaped body", '{"ddl":true}'],
  ])("rejects a %s with a renderable error", async (_, body) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(body, { status: 400, statusText: "Bad Request" }),
        ),
    )

    await expect(new Client().queryRaw(query)).rejects.toMatchObject({
      query,
      error: "Bad Request",
      position: -1,
      type: Type.ERROR,
      status: 400,
    })
  })

  it.each([undefined, null, "3", -2, 0.5, 9])(
    "does not expose invalid error position %s to the editor",
    async (position) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ error: "bad query", position }), {
            status: 400,
          }),
        ),
      )

      await expect(new Client().queryRaw(query)).rejects.toMatchObject({
        error: "bad query",
        position: -1,
      })
    },
  )

  it.each([0, query.length])(
    "preserves valid position %s",
    async (position) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({ error: "bad query", query, position }),
            {
              status: 400,
            },
          ),
        ),
      )

      await expect(new Client().queryRaw(query)).rejects.toMatchObject({
        query,
        error: "bad query",
        position,
        type: Type.ERROR,
        status: 400,
      })
    },
  )

  it("sends the variables parameter and keeps the position of an error in it", async () => {
    // Given a server that reports an error past the end of the query, in the
    // variables
    const variables = "@a := 1, @b := nope()"
    const fetchMock = vi.fn((_url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: "unknown function name",
            query,
            position: 15,
            errorSource: "variables",
          }),
          { status: 400 },
        ),
      ),
    )
    vi.stubGlobal("fetch", fetchMock)

    // When the query runs with the variables
    const result = new Client().queryRaw(query, { variables })

    // Then the request carries them, and the error keeps its position in them
    await expect(result).rejects.toMatchObject({
      position: 15,
      errorSource: "variables",
    })
    const url = new URL(fetchMock.mock.calls[0][0], "http://host/")
    expect(url.searchParams.get("query")).toBe(query)
    expect(url.searchParams.get("variables")).toBe(variables)
  })

  it("validates a query with the variables parameter, and without it when there are none", async () => {
    // Given a server that accepts any query
    const fetchMock = vi.fn((_url: string) =>
      Promise.resolve(
        new Response(JSON.stringify({ query, columns: [], timestamp: -1 }), {
          status: 200,
        }),
      ),
    )
    vi.stubGlobal("fetch", fetchMock)
    const variables = "@a := 1\n, @b := 'x & y'"

    // When the query is validated with variables, and then without them
    await new Client().validateQuery(query, undefined, variables)
    await new Client().validateQuery(query)

    // Then the first request carries them unchanged, and the second has none
    const [withVariables, withoutVariables] = fetchMock.mock.calls.map(
      ([url]) => new URL(url, "http://host/"),
    )
    expect(withVariables.pathname).toBe("/api/v1/sql/validate")
    expect(withVariables.searchParams.get("query")).toBe(query)
    expect(withVariables.searchParams.get("variables")).toBe(variables)
    expect(withoutVariables.searchParams.has("variables")).toBe(false)
  })

  const symbols = (count: number) =>
    `(${Array.from({ length: count }, (_, i) => `'S-${100_000 + i}'`).join(", ")})`
  const TOO_LONG =
    "The request is probably too long: the server gave no answer. Shorten the SQL or select fewer values."

  it.each([
    {
      what: "two short lists",
      sql: query,
      variables: `@a := ${symbols(100)}\n, @b := ${symbols(100)}`,
      told: "An error occurred, please try again",
      announced: 1,
    },
    {
      what: "two long lists",
      sql: query,
      variables: `@a := ${symbols(1000)}\n, @b := ${symbols(1000)}`,
      told: TOO_LONG,
      announced: 0,
    },
    {
      what: "a long statement",
      sql: `SELECT * FROM t WHERE sym IN ${symbols(2000)}`,
      variables: undefined,
      told: TOO_LONG,
      announced: 0,
    },
  ])(
    "tells a dropped request with $what from a lost connection",
    async ({ sql, variables, told, announced }) => {
      // Given a server that gives no answer
      const lost = new TypeError("Failed to fetch")
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(lost))
      const onLost = vi.fn()
      eventBus.subscribe(EventType.MSG_CONNECTION_ERROR, onLost)

      // When the statement runs, and is checked
      const client = new Client()
      const run = client.queryRaw(sql, { variables })
      await expect(run).rejects.toMatchObject({ error: told })
      eventBus.unsubscribe(EventType.MSG_CONNECTION_ERROR, onLost)
      const check = client.validateQuery(sql, undefined, variables)

      // Then only the request that the server takes says that it is away
      expect(onLost).toHaveBeenCalledTimes(announced)
      await expect(check).rejects.toThrow(announced ? lost.message : told)
    },
  )

  // A list reads its query again after such an error, but not after a refusal.
  it("marks an answer that breaks off as a lost connection", async () => {
    // Given a server that goes away after the start of its answer
    const body = new ReadableStream({
      start: (stream) => {
        stream.enqueue(new TextEncoder().encode('{"query":'))
        stream.error(new TypeError("network error"))
      },
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)))

    // When
    const result = new Client().queryRaw(query)

    // Then
    await expect(result).rejects.toMatchObject({
      error: "Failed to read response: TypeError: network error",
      connectionError: true,
    })
  })

  const page = "<html>Busy</html>"
  const denied = "Access denied [SELECT on t]"
  it.each<[string, () => Promise<Response> | Response, boolean]>([
    [
      "a login that cannot be renewed",
      () => Promise.reject(new AuthRefreshUnavailableError()),
      true,
    ],
    ["status 401", () => new Response("", { status: 401 }), true],
    ["status 429", () => new Response("", { status: 429 }), true],
    ["a page with status 200", () => new Response(page), true],
    ["a page with status 400", () => new Response(page, { status: 400 }), true],
    [
      "a text with status 403",
      () => new Response(denied, { status: 403 }),
      true,
    ],
    [
      "a JSON error with status 200",
      () => Response.json({ error: "timeout" }),
      false,
    ],
    [
      "a JSON error with status 400",
      () => Response.json({ error: "bad query" }, { status: 400 }),
      false,
    ],
    [
      "a JSON error with status 403",
      () => Response.json({ error: denied }, { status: 403 }),
      false,
    ],
  ])(
    "tells for %s if a list reads its query again",
    async (_, answer, isLost) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => answer()),
      )

      const isMarked = new Client()
        .queryRaw(query)
        .catch((error: ErrorResult) => error.connectionError === true)

      await expect(isMarked).resolves.toBe(isLost)
    },
  )

  it("keeps other fields of an HTTP 400 error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: "bad query", position: 0, errorCode: 42 }),
            { status: 400 },
          ),
        ),
    )

    await expect(new Client().queryRaw(query)).rejects.toMatchObject({
      error: "bad query",
      position: 0,
      errorCode: 42,
    })
  })

  // An error raised after rows started streaming keeps HTTP 200 and follows
  // the partial dataset, with the position named errorPos.
  it("rejects an HTTP 200 error raised while rows stream", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          query,
          columns: [{ name: "1", type: "INT" }],
          timestamp: -1,
          dataset: [[1]],
          count: 1,
          error: "timeout, query aborted",
          errorPos: 7,
        }),
      ),
    )

    await expect(new Client().queryRaw(query)).rejects.toMatchObject({
      query,
      error: "timeout, query aborted",
      position: 7,
      type: Type.ERROR,
    })
  })

  it.each([
    ["invalid position", { error: "bad query", position: 99 }, "bad query", -1],
    [
      "object error",
      { error: { message: "bad" }, position: 0 },
      "Query failed",
      0,
    ],
  ])(
    "normalizes an HTTP 200 error body with an %s",
    async (_, body, error, position) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(body)))

      await expect(new Client().queryRaw(query)).rejects.toMatchObject({
        query,
        error,
        position,
        type: Type.ERROR,
      })
    },
  )
})

const rawDqlResult = (
  columns: Array<{ name: string; type: string }>,
  dataset: Array<Array<string | number | boolean | null>>,
): QueryRawResult => ({
  columns,
  count: dataset.length,
  dataset,
  error: undefined,
  notice: undefined,
  query: "catalog()",
  timings: {
    compiler: 0,
    authentication: 0,
    count: 0,
    execute: 0,
    fetch: 0,
  },
  type: Type.DQL,
})

describe("Client catalog LONG conversion", () => {
  it("converts every LONG column to bigint without changing other columns", () => {
    const raw = rawDqlResult(
      [
        { name: "safe_long", type: "LONG" },
        { name: "max_long", type: "LONG" },
        { name: "min_long", type: "LONG" },
        { name: "nullable_long", type: "LONG" },
        { name: "ratio", type: "DOUBLE" },
        { name: "name", type: "STRING" },
      ],
      [
        [
          "42",
          "9223372036854775807",
          "-9223372036854775807",
          null,
          1.5,
          "trades",
        ],
      ],
    )

    const result = Client.transformQueryRawResult<Record<string, unknown>>(
      raw,
      { convertLongsToBigInt: true },
    )

    expect(result.type).toBe(Type.DQL)
    if (result.type !== Type.DQL) throw new Error("expected DQL result")
    expect(result.data[0]).toEqual({
      safe_long: BigInt(42),
      max_long: BigInt("9223372036854775807"),
      min_long: BigInt("-9223372036854775807"),
      nullable_long: null,
      ratio: 1.5,
      name: "trades",
    })
  })

  it("leaves regular query LONG values in their existing wire form", () => {
    const raw = rawDqlResult(
      [{ name: "value", type: "LONG" }],
      [["9007199254740993"]],
    )

    const result = Client.transformQueryRawResult<Record<string, unknown>>(raw)

    expect(result.type).toBe(Type.DQL)
    if (result.type !== Type.DQL) throw new Error("expected DQL result")
    expect(result.data[0].value).toBe("9007199254740993")
  })

  it("rejects a LONG number that has already lost integer precision", () => {
    const raw = rawDqlResult(
      [{ name: "value", type: "LONG" }],
      [[Number("9007199254740993")]],
    )

    expect(() =>
      Client.transformQueryRawResult(raw, { convertLongsToBigInt: true }),
    ).toThrow("Invalid LONG value for column value")
  })

  it("serializes bigint as a decimal string at a JSON boundary", () => {
    expect(stringifyWithBigInts({ value: BigInt("9223372036854775807") })).toBe(
      '{"value":"9223372036854775807"}',
    )
  })
})

describe("Client queryRaw NOTICE timings", () => {
  it("adds fetch timing when the notice carries server timings", async () => {
    // Given a notice response with the regular query timing fields
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          notice: "partition converted",
          timings: {
            compiler: 1,
            authentication: 2,
            count: 3,
            execute: 4,
          },
        }),
      ),
    )

    // When the raw query response is mapped
    const result = await new Client().queryRaw("SELECT 1")

    // Then NOTICE keeps its fields and receives the measured fetch timing
    expect(result.type).toBe(Type.NOTICE)
    if (result.type !== Type.NOTICE) throw new Error("expected notice")
    expect(result.timings).toMatchObject({
      compiler: 1,
      authentication: 2,
      count: 3,
      execute: 4,
    })
    expect(typeof result.timings?.fetch).toBe("number")
  })

  it("keeps timings absent when the notice has none", async () => {
    // Given a message-only notice response
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ notice: "hint applied" })),
    )

    // When the raw query response is mapped
    const result = await new Client().queryRaw("SELECT 1")

    // Then no partial timing object is invented
    expect(result.type).toBe(Type.NOTICE)
    expect(result).not.toHaveProperty("timings")
  })
})

const installToken = (overrides: Partial<AuthPayload> = {}): AuthPayload => {
  const payload = { access_token: "new", token_type: "Bearer", ...overrides }
  authSessionState.setAuthPayload(payload)
  return payload
}

describe("Client token refresh", () => {
  const setExpiringToken = () => {
    authSessionState.setAuthPayload({
      access_token: "stale",
      refresh_token: "refresh",
      expires_at: new Date(Date.now() + 20_000).toString(),
    } as AuthPayload)
  }

  it("keeps the current header on a rejected refresh and backs off", async () => {
    setExpiringToken()
    const fetchMock = vi.fn().mockResolvedValue(response({ notice: "hint" }))
    vi.stubGlobal("fetch", fetchMock)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const client = new Client()
    client.setCommonHeaders({ Authorization: "Bearer stale" })
    const refresh = vi.fn().mockRejectedValue(new Error("network down"))
    client.refreshTokenMethod = refresh

    // The triggering request still uses a valid token in the refresh window.
    expect((await client.queryRaw("SELECT 1")).type).toBe(Type.NOTICE)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("exec?"),
      expect.objectContaining({
        headers: { Authorization: "Bearer stale" },
      }),
    )
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to refresh the auth token",
      expect.objectContaining({ message: "network down" }),
    )
    expect(authSessionState.hasRefreshFailed()).toBe(true)

    // Subsequent queries use the current token without hammering the IdP.
    await client.queryRaw("SELECT 2")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("notifies on retry failures so a dismissed warning can be restored", async () => {
    vi.useFakeTimers()
    setExpiringToken()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ notice: "hint" })),
    )
    vi.spyOn(console, "error").mockImplementation(() => {})
    const client = new Client()
    client.refreshTokenMethod = vi.fn().mockRejectedValue(new Error("offline"))
    const onFailure = vi.fn()
    eventBus.subscribe(EventType.MSG_AUTH_REFRESH_FAILED, onFailure)
    try {
      await client.queryRaw("SELECT 1")
      await vi.advanceTimersByTimeAsync(5_000)
      await client.queryRaw("SELECT 2")
      expect(client.refreshTokenMethod).toHaveBeenCalledTimes(2)
      expect(onFailure).toHaveBeenCalledTimes(2)
    } finally {
      eventBus.unsubscribe(EventType.MSG_AUTH_REFRESH_FAILED, onFailure)
    }
  })

  it("retries after backoff and resets it after a successful refresh", async () => {
    vi.useFakeTimers()
    setExpiringToken()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ notice: "hint" })),
    )
    vi.spyOn(console, "error").mockImplementation(() => {})
    const client = new Client()
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockImplementationOnce(() => {
        const payload = {
          access_token: "new",
          refresh_token: "rotated",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        } as AuthPayload
        authSessionState.setAuthPayload(payload)
        return Promise.resolve(payload)
      })
      .mockRejectedValue(new Error("offline again"))
    client.refreshTokenMethod = refresh

    await client.queryRaw("SELECT 1")
    await vi.advanceTimersByTimeAsync(4_999)
    await client.queryRaw("SELECT 2")
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await client.queryRaw("SELECT 3")
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(authSessionState.hasRefreshFailed()).toBe(false)
    expect(fetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: { Authorization: "Bearer new" } }),
    )
    // Once the renewed token enters its window, the next failure starts a
    // new episode and must back off for 5 seconds, not 10.
    await vi.advanceTimersByTimeAsync(31_000)
    await client.queryRaw("SELECT 4")
    expect(refresh).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(4_999)
    await client.queryRaw("SELECT 5")
    expect(refresh).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    await client.queryRaw("SELECT 6")
    expect(refresh).toHaveBeenCalledTimes(4)
  })

  it("does not carry refresh backoff into a new SSO session", async () => {
    setExpiringToken()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ notice: "hint" })),
    )
    vi.spyOn(console, "error").mockImplementation(() => {})
    const client = new Client()
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => Promise.resolve(installToken()))
    client.refreshTokenMethod = refresh
    await client.queryRaw("SELECT 1")

    // A different auth payload means a fresh login, even inside the backoff.
    authSessionState.setAuthPayload({
      access_token: "another-session",
      refresh_token: "refresh",
      expires_at: new Date(Date.now() + 20_000).toString(),
    } as AuthPayload)
    await client.queryRaw("SELECT 2")
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it("updates only future requests on success and preserves other headers", async () => {
    // An in-flight request must keep its captured headers, but cannot delay
    // the refresh or new queries for minutes while its body is still loading.
    authSessionState.setAuthPayload({
      access_token: "stale",
      refresh_token: "refresh",
      expires_at: new Date(Date.now() + 60_000).toString(),
    } as AuthPayload)
    let finishFirst!: (value: Response) => void
    const firstResponse = new Promise<Response>((resolve) => {
      finishFirst = resolve
    })
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(firstResponse)
      .mockResolvedValue(response({ notice: "hint" }))
    vi.stubGlobal("fetch", fetchMock)
    const client = new Client()
    client.setCommonHeaders({
      Authorization: "Bearer stale",
      "X-Other": "keep",
    })
    const first = client.queryRaw("SELECT 1")
    expect(fetchMock).toHaveBeenCalledTimes(1)
    setExpiringToken()
    const refresh = vi.fn(() =>
      Promise.resolve(
        installToken({
          access_token: "new",
          id_token: "new-id",
          groups_encoded_in_token: true,
        }),
      ),
    )
    client.refreshTokenMethod = refresh
    const second = client.queryRaw("SELECT 2")
    expect((await second).type).toBe(Type.NOTICE)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({
        headers: { Authorization: "Bearer stale", "X-Other": "keep" },
      }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({
        headers: { Authorization: "Bearer new-id", "X-Other": "keep" },
      }),
    )
    finishFirst(response({ notice: "hint" }))
    expect((await first).type).toBe(Type.NOTICE)
  })

  it("does not log out a refreshed session for an earlier request's 401", async () => {
    vi.useFakeTimers()
    authSessionState.setAuthPayload({
      access_token: "old",
      refresh_token: "refresh",
      expires_at: new Date(Date.now() + 60_000).toString(),
    } as AuthPayload)
    let finishFirst!: (value: Response) => void
    const firstResponse = new Promise<Response>((resolve) => {
      finishFirst = resolve
    })
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(firstResponse)
      .mockResolvedValue(response({ notice: "hint" }))
    vi.stubGlobal("fetch", fetchMock)
    const client = new Client()
    client.setCommonHeaders({ Authorization: "Bearer old" })
    client.refreshTokenMethod = vi.fn(() => {
      authSessionState.setAuthPayload({
        access_token: "new",
        refresh_token: "next",
        expires_at: new Date(Date.now() + 300_000).toString(),
      } as AuthPayload)
      return Promise.resolve(authSessionState.getAuthPayload()!)
    })
    const onUnauthorized = vi.fn()
    eventBus.subscribe(EventType.MSG_CONNECTION_UNAUTHORIZED, onUnauthorized)
    try {
      const first = client.queryRaw("SELECT 1")
      await vi.advanceTimersByTimeAsync(31_000)
      expect((await client.queryRaw("SELECT 2")).type).toBe(Type.NOTICE)
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        expect.objectContaining({ headers: { Authorization: "Bearer new" } }),
      )

      finishFirst({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
      } as Response)
      expect((await first).type).toBe(Type.NOTICE)
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(onUnauthorized).not.toHaveBeenCalled()
      expect(authSessionState.getAuthPayload()?.access_token).toBe("new")
    } finally {
      eventBus.unsubscribe(
        EventType.MSG_CONNECTION_UNAUTHORIZED,
        onUnauthorized,
      )
    }
  })

  it.each([
    {
      name: "access token",
      groupsEncoded: false,
      oldAccess: "same-access",
      nextAccess: "same-access",
      oldId: "old-id",
      nextId: "next-id",
    },
    {
      name: "ID token",
      groupsEncoded: true,
      oldAccess: "old-access",
      nextAccess: "next-access",
      oldId: "same-id",
      nextId: "same-id",
    },
  ])(
    "reports a 401 after refresh when the $name bearer is unchanged",
    async ({ groupsEncoded, oldAccess, nextAccess, oldId, nextId }) => {
      vi.useFakeTimers()
      const oldPayload = {
        access_token: oldAccess,
        id_token: oldId,
        refresh_token: "refresh",
        groups_encoded_in_token: groupsEncoded,
        expires_at: new Date(Date.now() + 60_000).toString(),
      } as AuthPayload
      authSessionState.setAuthPayload(oldPayload)

      let finishFirst!: (value: Response) => void
      const firstResponse = new Promise<Response>((resolve) => {
        finishFirst = resolve
      })
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockReturnValueOnce(firstResponse)
          .mockResolvedValue(response({ notice: "hint" })),
      )
      const client = new Client()
      const bearer = groupsEncoded ? oldId : oldAccess
      client.setCommonHeaders({ Authorization: `Bearer ${bearer}` })
      client.refreshTokenMethod = () => {
        authSessionState.setAuthPayload({
          ...oldPayload,
          access_token: nextAccess,
          id_token: nextId,
          expires_at: new Date(Date.now() + 300_000).toString(),
        })
        return Promise.resolve(authSessionState.getAuthPayload()!)
      }
      const onUnauthorized = vi.fn()
      eventBus.subscribe(EventType.MSG_CONNECTION_UNAUTHORIZED, onUnauthorized)
      try {
        const first = client.queryRaw("SELECT 1")
        await vi.advanceTimersByTimeAsync(31_000)
        await client.queryRaw("SELECT 2")
        finishFirst({
          ok: false,
          status: 401,
          statusText: "Unauthorized",
        } as Response)
        await expect(first).rejects.toMatchObject({ status: 401 })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
      } finally {
        eventBus.unsubscribe(
          EventType.MSG_CONNECTION_UNAUTHORIZED,
          onUnauthorized,
        )
      }
    },
  )

  it("still reports a 401 from the current token", async () => {
    setExpiringToken()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
      } as Response),
    )
    const client = new Client()
    client.setCommonHeaders({ Authorization: "Bearer stale" })
    const onUnauthorized = vi.fn()
    eventBus.subscribe(EventType.MSG_CONNECTION_UNAUTHORIZED, onUnauthorized)
    try {
      await expect(client.queryRaw("SELECT 1")).rejects.toMatchObject({
        status: 401,
      })
      expect(onUnauthorized).toHaveBeenCalledTimes(1)
    } finally {
      eventBus.unsubscribe(
        EventType.MSG_CONNECTION_UNAUTHORIZED,
        onUnauthorized,
      )
    }
  })

  it("starts SQL timing and the request callback after refresh", async () => {
    vi.useFakeTimers()
    setExpiringToken()
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(
            () =>
              resolve(
                response({
                  columns: [],
                  count: 0,
                  dataset: [],
                  timings: {
                    compiler: 0,
                    authentication: 0,
                    count: 0,
                    execute: 0,
                  },
                }),
              ),
            20,
          )
        }),
    )
    vi.stubGlobal("fetch", fetchMock)
    let resolveRefresh!: (token: AuthPayload) => void
    const client = new Client()
    client.refreshTokenMethod = () =>
      new Promise<AuthPayload>((resolve) => {
        resolveRefresh = resolve
      })
    const onRequestStart = vi.fn()
    const onRefreshWait = vi.fn()
    const query = client.queryRaw("SELECT 1", undefined, {
      onRequestStart,
      onRefreshWait,
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onRefreshWait).toHaveBeenCalledTimes(1)
    expect(onRequestStart).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()

    resolveRefresh(installToken())
    await vi.advanceTimersByTimeAsync(20)
    const result = await query
    expect(onRefreshWait).toHaveBeenCalledTimes(1)
    expect(onRequestStart).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.not.stringMatching(/onRequestStart|onRefreshWait/),
      expect.any(Object),
    )
    expect(result.type).toBe(Type.DQL)
    if (result.type !== Type.DQL) throw new Error("expected DQL")
    expect(result.timings.fetch).toBe(20_000_000)
  })

  it("reports the refresh wait between a 401 and its retry", async () => {
    // The browser thinks the token is valid, but the server rejects it once.
    const issue = (access_token: string) => ({
      access_token,
      refresh_token: "refresh",
      token_type: "Bearer",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    })
    authSessionState.setAuthPayload(issue("stale"))
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
      } as Response)
      .mockResolvedValue(response({ notice: "hint" }))
    vi.stubGlobal("fetch", fetchMock)
    const client = new Client()
    client.setCommonHeaders({ Authorization: "Bearer stale" })
    client.refreshTokenMethod = () => {
      const payload = issue("fresh")
      authSessionState.setAuthPayload(payload)
      return Promise.resolve(payload)
    }
    const phases: string[] = []

    const result = await client.queryRaw("SELECT 1", undefined, {
      onRefreshWait: () => phases.push("refresh"),
      onRequestStart: () => phases.push("request"),
    })

    expect(result.type).toBe(Type.NOTICE)
    // A caller's request deadline must not run during the recovery refresh.
    expect(phases).toEqual(["request", "refresh", "request"])
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.not.stringMatching(/onRequestStart|onRefreshWait/),
      expect.objectContaining({ headers: { Authorization: "Bearer fresh" } }),
    )
  })

  it("releases queries across Client instances after one rejection", async () => {
    setExpiringToken()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ notice: "hint" })),
    )
    vi.spyOn(console, "error").mockImplementation(() => {})
    let rejectRefresh!: (reason: Error) => void
    const refresh = vi.fn().mockImplementation(
      () =>
        new Promise<AuthPayload>((_, reject) => {
          rejectRefresh = reject
        }),
    )
    const firstClient = new Client()
    firstClient.refreshTokenMethod = refresh
    const secondClient = new Client()
    const first = firstClient.queryRaw("SELECT 1")
    const second = secondClient.queryRaw("SELECT 2")
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
    rejectRefresh(new Error("offline"))
    expect((await first).type).toBe(Type.NOTICE)
    expect((await second).type).toBe(Type.NOTICE)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("lets a parked query cancel without cancelling the shared refresh", async () => {
    setExpiringToken()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ notice: "hint" })),
    )
    const client = new Client()
    let resolveRefresh!: (token: AuthPayload) => void
    client.refreshTokenMethod = () =>
      new Promise<AuthPayload>((resolve) => {
        resolveRefresh = resolve
      })
    const first = client.queryRaw("SELECT 1")
    const { promise, queryId } = client.queryRaw("SELECT 2", {
      cancellable: true,
    })
    client.abort(queryId)
    await expect(promise).rejects.toMatchObject({ error: "Cancelled by user" })
    expect(fetch).not.toHaveBeenCalled()
    resolveRefresh(installToken())
    expect((await first).type).toBe(Type.NOTICE)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("times out a refresh that never settles, then releases all waiters", async () => {
    vi.useFakeTimers()
    setExpiringToken()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ notice: "hint" })),
    )
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const client = new Client()
    client.setCommonHeaders({ Authorization: "Bearer stale" })
    const refresh = vi.fn(
      (_signal: AbortSignal) => new Promise<AuthPayload>(() => {}),
    )
    client.refreshTokenMethod = refresh
    const first = client.queryRaw("SELECT 1")
    const second = new Client().queryRaw("SELECT 2")
    await Promise.resolve()
    const signal = refresh.mock.calls[0][0]
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signal?.aborted).toBe(true)
    expect((await first).type).toBe(Type.NOTICE)
    expect((await second).type).toBe(Type.NOTICE)
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to refresh the auth token",
      expect.objectContaining({ message: "Request timed out" }),
    )
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("installs a late rotated token without starting overlapping refreshes", async () => {
    vi.useFakeTimers()
    setExpiringToken()
    const fetchMock = vi.fn().mockResolvedValue(response({ notice: "hint" }))
    vi.stubGlobal("fetch", fetchMock)
    vi.spyOn(console, "error").mockImplementation(() => {})
    let resolveRefresh!: (token: AuthPayload) => void
    const client = new Client()
    client.setCommonHeaders({ Authorization: "Bearer stale" })
    const refresh = vi.fn(
      () =>
        new Promise<AuthPayload>((resolve) => {
          resolveRefresh = resolve
        }),
    )
    client.refreshTokenMethod = refresh
    const first = client.queryRaw("SELECT 1")
    await vi.advanceTimersByTimeAsync(10_000)
    await first
    await vi.advanceTimersByTimeAsync(5_000)
    await client.queryRaw("SELECT 2")
    expect(refresh).toHaveBeenCalledTimes(1)
    const latePayload = {
      access_token: "late",
      refresh_token: "rotated",
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    } as AuthPayload
    authSessionState.setAuthPayload(latePayload)
    resolveRefresh(latePayload)
    await vi.advanceTimersByTimeAsync(0)
    await client.queryRaw("SELECT 3")
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: { Authorization: "Bearer late" } }),
    )
    expect(authSessionState.hasRefreshFailed()).toBe(false)
  })

  it("does not overwrite the header when no token is installed", async () => {
    setExpiringToken()
    const fetchMock = vi.fn().mockResolvedValue(response({ notice: "hint" }))
    vi.stubGlobal("fetch", fetchMock)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const client = new Client()
    client.setCommonHeaders({ Authorization: "Bearer stale" })
    client.refreshTokenMethod = vi.fn().mockResolvedValue(undefined)
    await client.queryRaw("SELECT 1")
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: { Authorization: "Bearer stale" } }),
    )
    expect(errorSpy).not.toHaveBeenCalled()
  })
})

describe("Client catalog method wiring", () => {
  const catalogResponse = (
    tableName: string,
    rowCount: string | null,
  ): Response =>
    response({
      columns: [
        { name: "table_name", type: "STRING" },
        { name: "table_row_count", type: "LONG" },
      ],
      count: 1,
      dataset: [[tableName, rowCount]],
      timings: { compiler: 0, authentication: 0, count: 0, execute: 0 },
    })

  it("returns showTables catalog LONGs as bigint", async () => {
    // Given a tables() response whose LONG arrives as a quoted decimal string
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(catalogResponse("trades", "9007199254740993")),
    )

    // When the schema catalog is listed
    const result = await new Client().showTables()

    // Then the row count keeps its full 64-bit precision
    expect(result.type).toBe(Type.DQL)
    if (result.type !== Type.DQL) throw new Error("expected DQL result")
    expect(result.data[0].table_row_count).toBe(BigInt("9007199254740993"))
  })

  it("returns getTableDetails catalog LONGs as bigint", async () => {
    // Given a single-table tables() response
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(catalogResponse("trades", "9007199254740993")),
    )

    // When one table's details are fetched
    const result = await new Client().getTableDetails("trades")

    // Then the row count keeps its full 64-bit precision
    expect(result.type).toBe(Type.DQL)
    if (result.type !== Type.DQL) throw new Error("expected DQL result")
    expect(result.data[0].table_row_count).toBe(BigInt("9007199254740993"))
  })

  it("escapes single quotes in the table name it filters on", async () => {
    // Given a table whose name carries a single quote
    const fetchMock = vi.fn<[string], Promise<Response>>(() =>
      Promise.resolve(catalogResponse("o'brien", "1")),
    )
    vi.stubGlobal("fetch", fetchMock)

    // When its details are fetched
    await new Client().getTableDetails("o'brien")

    // Then the quote is doubled so the predicate stays a single string literal
    expect(decodeURIComponent(fetchMock.mock.calls[0][0])).toContain(
      "tables() where table_name = 'o''brien';",
    )
  })
})

describe("Client showDDL kind routing", () => {
  it("sends the kind-specific SHOW CREATE statement for every table kind", async () => {
    // Given a client whose requests are captured
    const fetchMock = vi.fn<[string], Promise<Response>>(() =>
      Promise.resolve(response({ notice: "ok" })),
    )
    vi.stubGlobal("fetch", fetchMock)
    const client = new Client()
    const kinds: TableKind[] = ["table", "matview", "view", "liveview"]

    // When DDL is requested for each kind
    for (const kind of kinds) {
      await client.showDDL("my_target", kind)
    }

    // Then each kind maps to its own SHOW CREATE statement
    const sentQueries = fetchMock.mock.calls.map(([url]) =>
      decodeURIComponent(url),
    )
    expect(sentQueries[0]).toContain("SHOW CREATE TABLE 'my_target';")
    expect(sentQueries[1]).toContain(
      "SHOW CREATE MATERIALIZED VIEW 'my_target';",
    )
    expect(sentQueries[2]).toContain("SHOW CREATE VIEW 'my_target';")
    expect(sentQueries[3]).toContain("SHOW CREATE LIVE VIEW 'my_target';")
  })
})

describe("Client interruption tracking", () => {
  const pendingFetch = () =>
    vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          )
        }),
    )

  it("never counts sent background reads as interrupted statements", async () => {
    const fetchMock = pendingFetch()
    vi.stubGlobal("fetch", fetchMock)
    const client = new Client()
    const reads: Array<Promise<unknown>> = [
      client.queryRaw("tables();", { background: true }),
      client.query("wal_tables()", { background: true }),
      client.showTables(),
      client.showColumns("trades"),
      client.getTableDetails("trades"),
      client.showMaterializedViews(),
      client.showViews(),
      client.showLiveViews(),
      client.showDDL("trades", "table"),
    ].map((request) => request.catch((error: unknown) => error))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(9))
    for (const [url] of fetchMock.mock.calls) {
      expect(url).not.toContain("background")
    }
    expect(client.hasActiveRequests()).toBe(false)
    expect(client.hasSentRequests()).toBe(false)

    // CANCEL QUERY has a side effect, so it remains an uncertain statement.
    const cancel = client
      .cancelQuery(BigInt(42))
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(10))
    expect(client.hasActiveRequests()).toBe(true)
    expect(client.hasSentRequests()).toBe(true)

    client.abort()
    await Promise.all([...reads, cancel])
    expect(client.hasActiveRequests()).toBe(false)
  })
})
