// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { downloadQueryResult } from "./downloadQueryResult"
import { API_VERSION } from "../consts"
import { toast } from "../components/Toast"
import { authSessionState } from "../modules/OAuth2/authSessionState"

vi.mock("../components/Toast", () => ({ toast: { error: vi.fn() } }))

afterEach(() => {
  authSessionState.endSession()
  document.body.replaceChildren()
  history.replaceState(null, "", "/")
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("downloadQueryResult", () => {
  it.each(["/", "/console/"])(
    "preserves SQL characters and export parameters beneath %s",
    async (path) => {
      // Given
      history.replaceState(null, "", path)
      vi.spyOn(Date, "now").mockReturnValue(123456789)
      const query =
        "select 'İstanbul & Zürich + 50% #?' as \"city name\";\nselect 2"

      // When
      await downloadQueryResult(query, "parquet")

      // Then
      const frame = document.querySelector("iframe")!
      const url = new URL(frame.src)
      expect(url.pathname).toBe(`${path}exp`)
      expect(url.searchParams.get("query")).toBe(query)
      expect(url.searchParams.get("version")).toBe(String(API_VERSION))
      expect(url.searchParams.get("filename")).toBe("questdb-query-123456789")
      expect(url.searchParams.get("fmt")).toBe("parquet")
      expect(url.searchParams.get("rmode")).toBe("nodelay")
    },
  )

  it("sends the notebook variables in the variables parameter", async () => {
    // Given a query and the variables it reads
    const query = "select @city"
    const variables = "@city := 'İstanbul & Zürich + 50% #?'"

    // When the result is downloaded
    await downloadQueryResult(query, "csv", variables)

    // Then both reach the server unchanged
    const url = new URL(document.querySelector("iframe")!.src)
    expect(url.searchParams.get("query")).toBe(query)
    expect(url.searchParams.get("variables")).toBe(variables)
  })

  it("uses CSV parameters without Parquet's response mode", async () => {
    // Given
    const query = "select x from long_sequence(10)"

    // When
    await downloadQueryResult(query, "csv")

    // Then
    const url = new URL(document.querySelector("iframe")!.src)
    expect(url.searchParams.get("query")).toBe(query)
    expect(url.searchParams.get("fmt")).toBe("csv")
    expect(url.searchParams.has("rmode")).toBe(false)
    expect(url.searchParams.has("variables")).toBe(false)
  })

  it.each([
    {
      body: '{"error":"table does not exist"}',
      message:
        "An error occurred while downloading the file: table does not exist",
    },
    {
      body: '{"status":"unavailable"}',
      message:
        'An error occurred while downloading the file: {"status":"unavailable"}',
    },
    {
      body: "Bad Gateway",
      message: "An error occurred while downloading the file: Bad Gateway",
    },
    { body: "", message: null },
  ])(
    "handles the export response $body and removes its iframe",
    async ({ body, message }) => {
      // Given
      await downloadQueryResult("select 1", "csv")
      const frame = document.querySelector("iframe")!
      const response = document.implementation.createHTMLDocument()
      response.body.textContent = body
      Object.defineProperty(frame, "contentDocument", { value: response })

      // When
      frame.dispatchEvent(new Event("load"))

      // Then
      if (message === null) expect(toast.error).not.toHaveBeenCalled()
      else {
        expect(toast.error).toHaveBeenCalledOnce()
        expect(toast.error).toHaveBeenCalledWith(message)
      }
      expect(document.querySelector("iframe")).toBeNull()
    },
  )

  it("reports one download failure and removes the failed iframe", async () => {
    // Given
    await downloadQueryResult("select 1", "csv")
    const frame = document.querySelector("iframe")!

    // When
    frame.dispatchEvent(new Event("error"))

    // Then
    expect(toast.error).toHaveBeenCalledOnce()
    expect(toast.error).toHaveBeenCalledWith(
      "An error occurred while downloading the file",
    )
    expect(document.querySelector("iframe")).toBeNull()
  })
})

// The export request authenticates with the cookie session alone, which SQL
// over QWP does not extend.
describe("downloadQueryResult for a signed-in console", () => {
  type Fetch = (url: string, init?: RequestInit) => Promise<Response>

  const requestUrl = (fetchMock: { mock: { calls: Parameters<Fetch>[] } }) =>
    new URL(fetchMock.mock.calls[0][0], location.href)

  const fetchStub = (respond: Fetch) => {
    const fetchMock = vi.fn(respond)
    vi.stubGlobal("fetch", fetchMock)
    return fetchMock
  }

  it("renews the cookie session before the export request", async () => {
    // Given a signed-in console, whose cookie session may have expired
    authSessionState.markNonSSOAuthenticated()
    let answer: (response: Response) => void = () => {}
    const fetchMock = fetchStub(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )

    // When the result is downloaded
    const download = downloadQueryResult("select 1", "csv")

    // Then /exec renews the session before the export starts
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    expect(requestUrl(fetchMock).pathname).toBe("/exec")
    expect(requestUrl(fetchMock).searchParams.get("session")).toBe("true")
    expect(document.querySelector("iframe")).toBeNull()

    answer(
      new Response(
        JSON.stringify({
          query: "select 2",
          columns: [{ name: "2", type: "INT" }],
          dataset: [[2]],
          count: 1,
        }),
        { status: 200 },
      ),
    )
    await download
    const url = new URL(document.querySelector("iframe")!.src)
    expect(url.pathname).toBe("/exp")
    expect(url.searchParams.get("query")).toBe("select 1")
  })

  it.each<[string, Fetch]>([
    [
      "an error response",
      () => Promise.resolve(new Response("", { status: 502 })),
    ],
    [
      "a network failure",
      () => Promise.reject(new TypeError("Failed to fetch")),
    ],
  ])(
    "still downloads after %s to the session renewal",
    async (_, failedRenewal) => {
      // Given a signed-in console that cannot renew its cookie session
      authSessionState.markNonSSOAuthenticated()
      const fetchMock = fetchStub(failedRenewal)

      // When the result is downloaded
      await downloadQueryResult("select 1", "csv")

      // Then the export starts anyway, and reports its own outcome
      expect(fetchMock).toHaveBeenCalledOnce()
      const url = new URL(document.querySelector("iframe")!.src)
      expect(url.pathname).toBe("/exp")
      expect(url.searchParams.get("query")).toBe("select 1")
    },
  )

  it("does not download for a login that ended during the renewal", async () => {
    // Given a download waiting for its session renewal
    authSessionState.markNonSSOAuthenticated()
    const fetchMock = fetchStub(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          )
        }),
    )
    const download = downloadQueryResult("select 1", "csv")
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())

    // When the user signs out
    authSessionState.endSession()

    // Then the ended login sends no export request
    await download
    expect(document.querySelector("iframe")).toBeNull()
  })
})
