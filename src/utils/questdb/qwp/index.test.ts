import "../../../test/stubBrowserGlobals"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createBrowserQwpTransport, isQwpEnabled, qwpEgressUrl } from "."
import { StoreKey } from "../../localStorage/types"

const { connectQwpBrowserEgress } = vi.hoisted(() => ({
  connectQwpBrowserEgress: vi.fn<
    [options: Record<string, unknown>, signal?: AbortSignal],
    Promise<unknown>
  >(),
}))
vi.mock("@questdb/browser-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@questdb/browser-client")>()),
  connectQwpBrowserEgress,
}))

afterEach(() => {
  localStorage.clear()
  connectQwpBrowserEgress.mockReset()
  vi.unstubAllGlobals()
})

describe("qwpEgressUrl", () => {
  it.each([
    ["http://localhost:9000/", "ws://localhost:9000/read/v1"],
    ["https://db.example.com/", "wss://db.example.com/read/v1"],
    [
      "https://db.example.com/ci/console/",
      "wss://db.example.com/ci/console/read/v1",
    ],
    ["http://localhost:9999/index.html", "ws://localhost:9999/read/v1"],
  ])("opens connections from %s at %s", (base, url) => {
    expect(qwpEgressUrl(base).toString()).toBe(url)
  })
})

describe("isQwpEnabled", () => {
  it("is on unless this browser turned it off", () => {
    expect(isQwpEnabled()).toBe(true)
    localStorage.setItem(StoreKey.USE_QWP, "false")
    expect(isQwpEnabled()).toBe(false)
    localStorage.setItem(StoreKey.USE_QWP, "true")
    expect(isQwpEnabled()).toBe(true)
  })
})

describe("createBrowserQwpTransport", () => {
  // The first request opens a connection in the background, which never
  // completes here, and goes over HTTP meanwhile. Returns the options of the
  // connection it opened.
  const openConnection = async (
    transport: ReturnType<typeof createBrowserQwpTransport>,
  ) => {
    connectQwpBrowserEgress.mockReturnValue(new Promise(() => {}))
    const opened = connectQwpBrowserEgress.mock.calls.length
    await transport.execute({
      sql: "select 1",
      window: { skipRows: 0 },
      countRows: true,
      signal: new AbortController().signal,
      onSend: () => {},
    })
    expect(connectQwpBrowserEgress).toHaveBeenCalledTimes(opened + 1)
    return connectQwpBrowserEgress.mock.calls[opened][0]
  }

  it.each([
    ["an SSO sign-in", "Bearer sso-access-token"],
    ["the REST token of a password sign-in", "Bearer rest-token"],
  ])(
    "authenticates the connections of %s with its token",
    async (_login, authorization) => {
      // Given a tab whose SQL carries a token
      vi.stubGlobal("document", { baseURI: "http://localhost:9000/" })
      const transport = createBrowserQwpTransport(() => authorization)

      // When it opens a QWP connection
      const options = await openConnection(transport)

      // Then the upgrade offers the token, which the server authenticates
      // instead of the session cookie that every tab of the origin shares
      expect(options.auth).toEqual({
        type: "bearer",
        token: authorization.slice("Bearer ".length),
      })
      expect(String(options.url)).toBe("ws://localhost:9000/read/v1")
    },
  )

  it.each([
    ["the browser's own Basic authentication", undefined],
    ["a password sign-in of the open-source edition", "Basic YWRtaW46cXVlc3Q="],
  ])(
    "authenticates the connections of %s with the cookie session",
    async (_login, authorization) => {
      // Given a tab whose SQL carries no token
      vi.stubGlobal("document", { baseURI: "http://localhost:9000/" })

      // When it opens a QWP connection
      const options = await openConnection(
        createBrowserQwpTransport(() => authorization),
      )

      // Then the upgrade offers no credential, and the browser's cookie counts
      expect(options).not.toHaveProperty("auth")
    },
  )

  it("reads the token again for each connection", async () => {
    // Given a connection opened with one token
    vi.stubGlobal("document", { baseURI: "http://localhost:9000/" })
    let authorization = "Bearer first"
    const transport = createBrowserQwpTransport(() => authorization)
    expect((await openConnection(transport)).auth).toEqual({
      type: "bearer",
      token: "first",
    })

    // When the token is renewed, and the next connection opens
    authorization = "Bearer renewed"
    transport.reset()
    const options = await openConnection(transport)

    // Then that connection offers the renewed token
    expect(options.auth).toEqual({ type: "bearer", token: "renewed" })
  })
})
