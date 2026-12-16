import "../../../test/stubBrowserGlobals"
import { afterEach, describe, expect, it, vi } from "vitest"
import { isQwpEnabled, loadQwpTransport } from "."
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

describe("isQwpEnabled", () => {
  it("is on unless this browser turned it off", () => {
    expect(isQwpEnabled()).toBe(true)
    localStorage.setItem(StoreKey.USE_QWP, "false")
    expect(isQwpEnabled()).toBe(false)
    localStorage.setItem(StoreKey.USE_QWP, "true")
    expect(isQwpEnabled()).toBe(true)
  })
})

describe("loadQwpTransport", () => {
  it("loads a transport whose connections offer the tab's credential", async () => {
    // Given the QWP client, loaded for a tab whose SQL carries a token
    vi.stubGlobal("document", { baseURI: "http://localhost:9000/" })
    connectQwpBrowserEgress.mockReturnValue(new Promise(() => {}))
    const transport = await loadQwpTransport(() => "Bearer tab-token")

    // When its first request opens a connection
    await expect(
      transport.execute({
        sql: "select 1",
        window: { skipRows: 0 },
        countRows: true,
        signal: new AbortController().signal,
        onSend: () => {},
      }),
    ).resolves.toEqual({ kind: "unavailable", reopenSession: false })

    // Then the connection offers that token
    expect(connectQwpBrowserEgress).toHaveBeenCalledOnce()
    expect(connectQwpBrowserEgress.mock.calls[0][0]).toMatchObject({
      auth: { type: "bearer", token: "tab-token" },
    })
  })
})
