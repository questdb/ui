// The QWP transport of the console's page, with the QWP client it uses. It is
// a chunk of its own, which loadQwpTransport() loads when the console starts
// with QWP on, so that a console using HTTP only never downloads it.
import { connectQwpBrowserEgress } from "@questdb/browser-client"
import { QwpTransport } from "./transport"

/** The QWP query endpoint beside the console's `exec`, on the same origin. */
export const qwpEgressUrl = (base: string) => {
  const url = new URL("read/v1", base)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url
}

const BEARER = /^Bearer (\S+)$/i

/**
 * Opens QWP query connections from the console's page, each authenticated as
 * the login of this tab. `authorization` returns the `Authorization` value its
 * SQL carries over HTTP, read again for every connection, so it can be renewed.
 *
 * A token, the SSO sign-in's or the REST token of a password sign-in, travels
 * in the WebSocket subprotocol, and the server ignores the session cookie. Every
 * tab of the console's origin shares that cookie, and another tab may have
 * signed in as another user. Without a token, under the browser's own Basic
 * authentication and the single user of the open-source edition, the browser
 * sends the cookie session with each upgrade, as it does with `exec` requests.
 */
export const createBrowserQwpTransport = (
  authorization: () => string | undefined,
) =>
  new QwpTransport(
    (signal) => {
      const token = BEARER.exec(authorization() ?? "")?.[1]
      return connectQwpBrowserEgress(
        {
          url: qwpEgressUrl(document.baseURI),
          ...(token ? { auth: { type: "bearer" as const, token } } : {}),
          // A lost connection fails its query rather than running it again:
          // a statement the console sent must not execute twice.
          reconnect: false,
          // Zstd decompression runs on the page's main thread, and costs more
          // than it saves on a local network.
          compression: "raw",
          connectTimeoutMs: 10_000,
        },
        signal,
      )
    },
    // A query whose send fails fails too, rather than being sent again on a
    // new connection or over HTTP: the server may have received it.
    { resendFailedRequests: false },
  )
