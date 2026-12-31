import {
  QWP_EGRESS_CAPABILITY,
  QWP_ERROR_SOURCE,
  QWP_STATUS,
  QwpEgressQueryAbandonedError,
  QwpEgressQueryError,
  QwpEgressRowWindowUnsupportedError,
  QwpEgressServiceAccountUnsupportedError,
  QwpEgressSessionClosedError,
  QwpEgressVariablesUnsupportedError,
  type QwpEgressQuery,
  type QwpEgressSession,
  type QwpQueryStats,
} from "@questdb/browser-client"
import type { ColumnDefinition, DatasetType } from "../types"
import { QwpConnectionLostError, QwpQueryFailure } from "./errors"
import type { RowWindow } from "./exec"
import { QwpUnsupportedColumnError } from "./format"
import { QwpResultCollector } from "./result"
import {
  QwpSessionPool,
  type QwpLease,
  type QwpSessionFactory,
} from "./sessionPool"

export type QwpQueryRequest = {
  sql: string
  /**
   * Variables the query declares outside its SQL text, as the `variables`
   * parameter of `/exec` carries them; none when undefined or empty.
   */
  variables?: string
  window: RowWindow
  countRows: boolean
  signal: AbortSignal
  /** Called before the request may reach the server. */
  onSend: () => void
}

export type QwpQueryOutcome =
  | {
      kind: "result"
      columns: ColumnDefinition[]
      dataset: DatasetType[]
      /** The rows of the whole result, whatever the row window streamed. */
      rowCount: number
      /** The designated timestamp column, or -1, as `/exec` reports it. */
      timestamp: number
      stats?: QwpQueryStats
    }
  | { kind: "statement"; operationType: number; stats?: QwpQueryStats }
  /**
   * Nothing reached the server, QWP cannot carry the result or the console
   * cannot render it, or a send failed and `resendFailedRequests` is on: run
   * the request over HTTP.
   * After a failed QWP connection, the request reopens the cookie session,
   * which authenticates the QWP connections that offer no token, and reports
   * its success with `noteHttpSuccess()`.
   */
  | { kind: "unavailable"; reopenSession: boolean }

/** The account a query named, and the login it was sent for. */
type SentAs = {
  readonly serviceAccount: string | null
  readonly generation: number
}

/** The server does not offer what the console needs from QWP. */
class QwpCapabilityError extends Error {
  constructor() {
    super("QWP endpoint does not advertise QUERY_DETAILS")
    this.name = "QwpCapabilityError"
  }
}

// Result types the server cannot send over QWP, such as INTERVAL and the type
// of the NULL literal from a QuestDB that speaks only QWP version 1. `/exec`
// renders them.
const UNSUPPORTED_TYPE = /^QWP egress: unsupported (column|array element) type/

// A row, or the result's schema and the symbol values new to a batch, too
// large for one frame of the server's send buffer: `http.send.buffer.size`,
// 2 MiB by default, which an array of 262,138 doubles outgrows. QWP sends a
// row whole, while `/exec` sends a row's values, and an array's elements, in
// parts.
const EXCEEDS_SEND_BUFFER =
  /^egress: (single row exceeds|table block header does not fit) send buffer/

/** The server cannot send the query's result over QWP, and `/exec` can. */
const isUnsendable = ({ status, message }: QwpEgressQueryError) =>
  UNSUPPORTED_TYPE.test(message) ||
  (status === QWP_STATUS.LIMIT_EXCEEDED && EXCEEDS_SEND_BUFFER.test(message))

// QWP connections that may fail, each followed by an HTTP request that
// reopened the cookie session, before QWP is given up for HTTP.
const MAX_CONNECT_FAILURES = 2

const abortError = () => new DOMException("Aborted", "AbortError")

const isAbortError = (error: unknown) =>
  error instanceof DOMException && error.name === "AbortError"

const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => reject(abortError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })

const hasQueryDetails = (session: QwpEgressSession) =>
  ((session.serverInfo?.capabilities ?? 0) &
    QWP_EGRESS_CAPABILITY.QUERY_DETAILS) !==
  0

type State =
  // No connection is known to work: the next request starts a probe.
  | "unknown"
  | "probing"
  | "ready"
  // A connection failed. Requests use HTTP and reopen the cookie session
  // until one succeeds; a stale session cookie fails the QWP upgrades that
  // offer no token.
  | "reopening"
  // QWP does not work here, while HTTP does: a proxy without WebSocket
  // support, or a server without QUERY_DETAILS.
  | "disabled"

export type QwpTransportOptions = {
  maxSessions?: number
  idleTimeoutMs?: number
  /**
   * Whether a request whose send fails is sent again: on a new connection,
   * and if that send fails too, over HTTP. On by default. A failed send may
   * have reached the server, so a statement can run more than once. Off, the
   * request rejects with `QwpConnectionLostError` instead, unless it was
   * certainly not sent.
   */
  resendFailedRequests?: boolean
}

/** What the query client needs from a QWP transport. */
export type QwpQueryTransport = Pick<
  QwpTransport,
  "execute" | "noteHttpSuccess" | "reset"
>

/**
 * Runs console SQL over QWP. Requests that QWP cannot serve resolve as
 * `unavailable`, for the caller to send them over HTTP instead: never after
 * anything was sent, except a query whose result QWP cannot carry or the
 * console cannot render, and a request whose send failed while
 * `resendFailedRequests` is on.
 *
 * Until a connection has worked, requests go to HTTP while one connection is
 * opened in the background, so a failing WebSocket upgrade never delays a
 * query.
 */
export class QwpTransport {
  private readonly pool: QwpSessionPool
  private state: State = "unknown"
  // Failed connections since one last worked.
  private failures = 0
  private probe?: AbortController
  private readonly resendFailedRequests: boolean
  // The service account the tab's SQL runs as, null for the user who signed
  // in. Every query names it, whichever pooled connection runs the query, as
  // every `/exec` request carries the `qdbServiceAccount` cookie, and the
  // account a query reports replaces it: ASSUME SERVICE ACCOUNT, EXIT SERVICE
  // ACCOUNT and a grant the user loses change it.
  private serviceAccount: string | null = null
  // Counts resets: a query sent before one reports no account to the next
  // login.
  private generation = 0

  constructor(
    connect: QwpSessionFactory,
    {
      // As many connections as a browser opens to one HTTP/1.1 origin, which
      // bounded the console's concurrent `/exec` requests.
      maxSessions = 6,
      idleTimeoutMs = 60_000,
      resendFailedRequests = true,
    }: QwpTransportOptions = {},
  ) {
    this.resendFailedRequests = resendFailedRequests
    this.pool = new QwpSessionPool(
      async (signal) => {
        const session = await connect(signal)
        if (!hasQueryDetails(session)) {
          void session.close().catch(() => undefined)
          throw new QwpCapabilityError()
        }
        return session
      },
      maxSessions,
      idleTimeoutMs,
    )
  }

  get disabled() {
    return this.state === "disabled"
  }

  async execute(request: QwpQueryRequest): Promise<QwpQueryOutcome> {
    // A pooled session the server has closed rejects the request unsent: send
    // it once more, on a new session. A failed send may have reached the
    // server, and is sent again only with `resendFailedRequests`.
    for (let attempt = 0; attempt < 2; attempt++) {
      const lease = await this.lease(request.signal)
      if (!lease) return this.unavailable()
      try {
        request.onSend()
      } catch (error) {
        lease.release(true)
        throw error
      }
      const sent: SentAs = {
        serviceAccount: this.serviceAccount,
        generation: this.generation,
      }
      let query: QwpEgressQuery
      try {
        query = await lease.session.query(request.sql, {
          errorPosition: true,
          stats: true,
          designatedTimestamp: true,
          // The grid shows BINARY as `[]`, as `/exec` sends it, so the bytes
          // stay on the server.
          omitBinaryValues: true,
          countRows: request.countRows,
          skipRows: request.window.skipRows,
          maxRows: request.window.maxRows,
          serviceAccount: sent.serviceAccount,
          variables: request.variables,
        })
      } catch (error) {
        if (error instanceof QwpEgressServiceAccountUnsupportedError) {
          // A server that speaks only QWP version 1 would run the query as the
          // user, so nothing was sent. As after a grant the user lost, the
          // query fails, and the tab runs as the user again.
          lease.release(true)
          this.takeServiceAccount(sent, "")
          throw new QwpQueryFailure(
            QWP_STATUS.INTERNAL_ERROR,
            `This QuestDB server cannot run queries as service account ${error.serviceAccount}. Your next queries run as the user you signed in as.`,
          )
        }
        if (error instanceof QwpEgressVariablesUnsupportedError) {
          // A server that cannot read the variables would run the query
          // without them, so nothing was sent: `/exec` reads them.
          lease.release(true)
          return { kind: "unavailable", reopenSession: false }
        }
        lease.release(false)
        if (request.signal.aborted) throw abortError()
        if (error instanceof QwpEgressRowWindowUnsupportedError) {
          this.state = "disabled"
          return this.unavailable()
        }
        // The session rejects with QwpEgressSessionClosedError before it sends
        // anything. After any other failure, the server may have received the
        // request.
        if (
          !this.resendFailedRequests &&
          !(error instanceof QwpEgressSessionClosedError)
        ) {
          throw new QwpConnectionLostError(error)
        }
        continue
      }
      return this.consume(query, lease, request, sent)
    }
    return this.unavailable()
  }

  /**
   * The server answered an HTTP request sent with `reopenSession` after QWP
   * was unavailable, so it is reachable, and the cookie session is current.
   * QWP failing again after that is not transient.
   */
  noteHttpSuccess() {
    if (this.state !== "reopening") return
    if (this.failures < MAX_CONNECT_FAILURES) {
      this.state = "unknown"
      return
    }
    this.state = "disabled"
    console.warn(
      "QWP connections to QuestDB fail while HTTP works. Queries use HTTP from now on.",
    )
  }

  /**
   * Closes every connection: they are authenticated as the ended session. The
   * next login's SQL runs as its user.
   */
  reset() {
    this.probe?.abort()
    this.probe = undefined
    this.pool.reset()
    this.failures = 0
    this.serviceAccount = null
    this.generation++
    if (this.state !== "disabled") this.state = "unknown"
  }

  /**
   * Takes the account a query reports, the one its connection runs as after
   * the query: "" for the user. A report of the account the query named
   * changes nothing, and taking it could undo the change of a query that
   * ended before it, such as an ASSUME SERVICE ACCOUNT that ran beside it.
   */
  private takeServiceAccount(sent: SentAs, reported: string | undefined) {
    if (reported === undefined || sent.generation !== this.generation) return
    const account = reported === "" ? null : reported
    if (account !== sent.serviceAccount) this.serviceAccount = account
  }

  private unavailable(): QwpQueryOutcome {
    return { kind: "unavailable", reopenSession: this.state === "reopening" }
  }

  private async lease(signal: AbortSignal): Promise<QwpLease | undefined> {
    switch (this.state) {
      case "disabled":
      case "probing":
      case "reopening":
        return undefined
      case "unknown":
        this.startProbe()
        return undefined
      case "ready":
        try {
          return await this.pool.acquire(signal)
        } catch (error) {
          if (signal.aborted) throw abortError()
          // A reset closed the connection being opened for this request.
          if (!isAbortError(error)) this.onConnectFailure(error)
          return undefined
        }
    }
  }

  private startProbe() {
    const probe = new AbortController()
    this.probe = probe
    this.state = "probing"
    this.pool.prewarm(probe.signal).then(
      () => {
        if (this.probe !== probe) return
        this.probe = undefined
        this.state = "ready"
        this.failures = 0
      },
      (error: unknown) => {
        if (this.probe !== probe) return
        this.probe = undefined
        this.onConnectFailure(error)
      },
    )
  }

  private onConnectFailure(error: unknown) {
    if (this.state === "disabled") return
    if (error instanceof QwpCapabilityError) {
      this.state = "disabled"
      return
    }
    this.failures++
    this.state = "reopening"
  }

  private async consume(
    query: QwpEgressQuery,
    lease: QwpLease,
    { signal, window }: QwpQueryRequest,
    sent: SentAs,
  ): Promise<QwpQueryOutcome> {
    // The session serves the next request once this query has ended on the
    // server, even if its caller has moved on. An abandoned query is drained
    // before the session runs the next one. The account the query reports
    // is taken before its caller hears how it ended, so the caller's next
    // query names it.
    void query.completion.then(
      (completion) => {
        this.takeServiceAccount(sent, completion.serviceAccount)
        lease.release(true)
      },
      (error: unknown) => {
        if (error instanceof QwpEgressQueryError) {
          this.takeServiceAccount(sent, error.serviceAccount)
        }
        lease.release(
          error instanceof QwpEgressQueryError ||
            error instanceof QwpEgressQueryAbandonedError,
        )
      },
    )
    const collector = new QwpResultCollector()
    const consuming = (async () => {
      for await (const batch of query) collector.add(batch)
      return query.completion
    })()
    consuming.catch(() => undefined)
    const cancel = () => {
      void query.cancel().catch(() => undefined)
    }
    // Aborted while the request was being sent.
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
    try {
      const completion = await raceAbort(consuming, signal)
      if (completion.kind === "exec-done") {
        return {
          kind: "statement",
          operationType: completion.operationType,
          stats: completion.stats,
        }
      }
      const streamed = Number(completion.totalRows)
      return {
        kind: "result",
        columns: collector.columns,
        dataset: collector.dataset,
        // Without the count, `/exec` reports the rows it stepped through.
        rowCount:
          completion.rowCount !== undefined
            ? Number(completion.rowCount)
            : streamed > 0
              ? window.skipRows + streamed
              : 0,
        timestamp: completion.designatedTimestamp ?? -1,
        stats: completion.stats,
      }
    } catch (error) {
      if (signal.aborted) throw abortError()
      if (
        error instanceof QwpUnsupportedColumnError ||
        (error instanceof QwpEgressQueryError && isUnsendable(error))
      ) {
        // A query whose result QWP cannot carry, or the console cannot render
        // from QWP: nothing it returned was shown, and HTTP serves it.
        cancel()
        return { kind: "unavailable", reopenSession: false }
      }
      if (error instanceof QwpEgressQueryError) {
        throw new QwpQueryFailure(
          error.status,
          error.message,
          error.position,
          error.errorSource === QWP_ERROR_SOURCE.VARIABLES
            ? "variables"
            : undefined,
        )
      }
      throw new QwpConnectionLostError(error)
    } finally {
      signal.removeEventListener("abort", cancel)
    }
  }
}
