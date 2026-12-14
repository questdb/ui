// What the query client needs to tell the outcomes of a QWP request apart. It
// loads with the console, so it imports nothing from the QWP client, which
// loads later and only when SQL runs over QWP.

/**
 * `QWP_STATUS.SECURITY_ERROR` of `@questdb/browser-client`: the server refused
 * the query for lack of permission. `/exec` answers it with HTTP 403.
 */
export const QWP_STATUS_SECURITY_ERROR = 8

/**
 * The server ended the query with an error. `errorSource` is "variables" when
 * the error lies in the variables the query declared outside its SQL text:
 * `position` is then an offset into them, as `/exec` reports such an error.
 */
export class QwpQueryFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly position?: number,
    readonly errorSource?: "variables",
  ) {
    super(message)
    this.name = "QwpQueryFailure"
  }
}

/**
 * The connection was lost while the request was sent, or after: it may have
 * run.
 */
export class QwpConnectionLostError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : "QWP connection lost")
    this.name = "QwpConnectionLostError"
  }
}
