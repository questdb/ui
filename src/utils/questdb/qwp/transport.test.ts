import { describe, expect, it, vi } from "vitest"
import {
  QWP_COLUMN_TYPE,
  QWP_EGRESS_CAPABILITY,
  QWP_ERROR_SOURCE,
  QWP_STATUS,
  QwpEgressQueryError,
  QwpEgressRowWindowUnsupportedError,
  QwpEgressServiceAccountUnsupportedError,
  QwpEgressSessionClosedError,
  QwpEgressVariablesUnsupportedError,
  QwpSendClosedError,
  QwpSendError,
  QwpSendTimeoutError,
  type QwpEgressSession,
  type QwpQueryCompletion,
  type QwpResultBatch,
} from "@questdb/browser-client"
import { QwpConnectionLostError, QwpQueryFailure } from "./errors"
import {
  QwpTransport,
  type QwpQueryRequest,
  type QwpTransportOptions,
} from "./transport"

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => undefined)
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

type FakeQuery = {
  batches?: QwpResultBatch[]
  completion: Promise<QwpQueryCompletion>
  cancel?: () => Promise<void>
}

const egressQuery = ({ batches = [], completion, cancel }: FakeQuery) => {
  const cancelMock = vi.fn(cancel ?? (() => Promise.resolve()))
  return {
    completion,
    cancel: cancelMock,
    cancelMock,
    async *[Symbol.asyncIterator]() {
      for (const batch of batches) yield batch
      await completion
    },
  }
}

const resultEnd = (
  rowCount?: number,
  totalRows = 0,
  designatedTimestamp = -1,
): QwpQueryCompletion =>
  ({
    kind: "result-end",
    totalRows: BigInt(totalRows),
    rowCount: rowCount === undefined ? undefined : BigInt(rowCount),
    designatedTimestamp,
  }) as QwpQueryCompletion

const batch = (values: number[]) =>
  ({
    rowCount: values.length,
    columns: [{ name: "x", type: QWP_COLUMN_TYPE.INT, values }],
  }) as unknown as QwpResultBatch

type Session = QwpEgressSession & {
  queryMock: ReturnType<typeof vi.fn>
  wasClosed: () => boolean
}

const fakeSession = (
  queries: Array<() => Promise<unknown>>,
  capabilities: number = QWP_EGRESS_CAPABILITY.QUERY_DETAILS,
): Session => {
  const closed = deferred<void>()
  let isClosed = false
  const queryMock = vi.fn(() => {
    const next = queries.shift()
    return next ? next() : Promise.reject(new Error("no query"))
  })
  return {
    serverInfo: { capabilities },
    closed: closed.promise,
    close: () => {
      isClosed = true
      closed.resolve()
      return Promise.resolve()
    },
    query: queryMock,
    queryMock,
    wasClosed: () => isClosed,
  } as unknown as Session
}

const request = (
  overrides: Partial<QwpQueryRequest> = {},
): QwpQueryRequest => ({
  sql: "select x",
  window: { skipRows: 0, maxRows: 1000 },
  countRows: true,
  signal: new AbortController().signal,
  onSend: () => undefined,
  ...overrides,
})

// The transport's default, and the console's choice.
const resendModes: Array<[string, QwpTransportOptions]> = [
  ["by default", {}],
  ["with resending off", { resendFailedRequests: false }],
]

// A transport whose first request has opened a working connection.
const readyTransport = async (
  session: Session,
  options?: QwpTransportOptions,
) => {
  const connect = vi.fn(() => Promise.resolve(session as QwpEgressSession))
  const transport = new QwpTransport(connect, options)
  await expect(transport.execute(request())).resolves.toEqual({
    kind: "unavailable",
    reopenSession: false,
  })
  await flush()
  return { transport, connect }
}

describe("QwpTransport", () => {
  it("serves requests over HTTP until a connection has opened", async () => {
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({
            batches: [batch([1, 2])],
            completion: Promise.resolve(resultEnd(5, 2)),
          }),
        ),
    ])
    const { transport, connect } = await readyTransport(session)

    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
      columns: [{ name: "x", type: "INT" }],
      dataset: [[1], [2]],
      rowCount: 5,
      timestamp: -1,
    })
    expect(connect).toHaveBeenCalledTimes(1)
    expect(session.queryMock).toHaveBeenCalledWith("select x", {
      errorPosition: true,
      stats: true,
      designatedTimestamp: true,
      omitBinaryValues: true,
      countRows: true,
      skipRows: 0,
      maxRows: 1000,
      serviceAccount: null,
    })
  })

  it("reports the column the server designates as the timestamp", async () => {
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({
            batches: [batch([1])],
            completion: Promise.resolve(resultEnd(1, 1, 0)),
          }),
        ),
    ])
    const { transport } = await readyTransport(session)

    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
      rowCount: 1,
      timestamp: 0,
    })
  })

  it("counts the rows it stepped through without a row count", async () => {
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({
            batches: [batch([3, 4])],
            completion: Promise.resolve(resultEnd(undefined, 2)),
          }),
        ),
    ])
    const { transport } = await readyTransport(session)

    await expect(
      transport.execute(
        request({ window: { skipRows: 2, maxRows: 2 }, countRows: false }),
      ),
    ).resolves.toMatchObject({ kind: "result", rowCount: 4 })
  })

  it("reports a statement's operation", async () => {
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({
            completion: Promise.resolve({
              kind: "exec-done",
              operationType: 9,
              rowsAffected: BigInt(0),
            } as QwpQueryCompletion),
          }),
        ),
    ])
    const { transport } = await readyTransport(session)

    await expect(transport.execute(request())).resolves.toEqual({
      kind: "statement",
      operationType: 9,
      stats: undefined,
    })
  })

  it("rejects with the server's error and its position", async () => {
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({
            completion: Promise.reject(
              new QwpEgressQueryError(
                BigInt(1),
                QWP_STATUS.PARSE_ERROR,
                "Invalid column: foo",
                7,
              ),
            ),
          }),
        ),
    ])
    const { transport } = await readyTransport(session)

    const failure = await transport.execute(request()).catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(QwpQueryFailure)
    expect(failure).toMatchObject({
      status: QWP_STATUS.PARSE_ERROR,
      message: "Invalid column: foo",
      position: 7,
    })
  })

  it.each([
    [
      // A QuestDB that speaks only QWP version 1 cannot send INTERVAL.
      "a column type QWP cannot carry",
      [],
      new QwpEgressQueryError(
        BigInt(1),
        QWP_STATUS.INTERNAL_ERROR,
        "QWP egress: unsupported column type INTERVAL",
      ),
    ],
    [
      // QWP sends a row in one frame, which `http.send.buffer.size` bounds:
      // 2 MiB by default, which an array of 262,138 doubles outgrows.
      "a row larger than the server's send buffer, after rows that fit",
      [batch([1, 2])],
      new QwpEgressQueryError(
        BigInt(1),
        QWP_STATUS.LIMIT_EXCEEDED,
        "egress: single row exceeds send buffer [colCount=1, bufferSize=2097152, rowsBuffered=1]",
      ),
    ],
    [
      // The frame carries the result's schema, and the symbol values new to
      // the batch, too.
      "a batch header larger than the server's send buffer",
      [],
      new QwpEgressQueryError(
        BigInt(1),
        QWP_STATUS.LIMIT_EXCEEDED,
        "egress: table block header does not fit send buffer [colCount=2, bufferSize=2097152, rowsBuffered=1024]",
      ),
    ],
  ])("leaves a result with %s to HTTP", async (_case, batches, error) => {
    // Given a session whose server fails a query with the error, and serves
    // the next one
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({ batches, completion: Promise.reject(error) }),
        ),
      () =>
        Promise.resolve(
          egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
        ),
    ])
    const { transport, connect } = await readyTransport(session)

    // When the query runs
    const outcome = transport.execute(request())

    // Then HTTP serves it, and the session stays in use
    await expect(outcome).resolves.toEqual({
      kind: "unavailable",
      reopenSession: false,
    })
    await flush()
    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
    })
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it("rejects a query the server ended at another limit", async () => {
    // Given a query that runs past the server's query timeout, as it would
    // over HTTP
    const timeout = new QwpEgressQueryError(
      BigInt(1),
      QWP_STATUS.LIMIT_EXCEEDED,
      "timeout, query aborted [fd=12, runtime=60001ms, timeout=60000ms]",
      0,
    )
    const session = fakeSession([
      () =>
        Promise.resolve(egressQuery({ completion: Promise.reject(timeout) })),
    ])
    const { transport } = await readyTransport(session)

    // When it runs
    const failure = await transport.execute(request()).catch((e: unknown) => e)

    // Then it fails with the server's error, rather than running again
    expect(failure).toBeInstanceOf(QwpQueryFailure)
    expect(failure).toMatchObject({
      status: QWP_STATUS.LIMIT_EXCEEDED,
      message: timeout.message,
      position: 0,
    })
  })

  it("releases an aborted request at once and cancels its query", async () => {
    const completion = deferred<QwpQueryCompletion>()
    const query = egressQuery({ completion: completion.promise })
    const session = fakeSession([
      () => Promise.resolve(query),
      () =>
        Promise.resolve(
          egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
        ),
    ])
    const { transport, connect } = await readyTransport(session)
    const controller = new AbortController()

    const running = transport.execute(request({ signal: controller.signal }))
    await flush()
    controller.abort()

    await expect(running).rejects.toMatchObject({ name: "AbortError" })
    expect(query.cancelMock).toHaveBeenCalled()

    // The session serves the next request once the server has ended the query.
    completion.reject(
      new QwpEgressQueryError(BigInt(0), QWP_STATUS.CANCELLED, "cancelled"),
    )
    await flush()
    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
    })
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it("cancels a query aborted while it was being sent", async () => {
    const sent = deferred<ReturnType<typeof egressQuery>>()
    const query = egressQuery({
      completion: deferred<QwpQueryCompletion>().promise,
    })
    const session = fakeSession([() => sent.promise])
    const { transport } = await readyTransport(session)
    const controller = new AbortController()

    const running = transport.execute(request({ signal: controller.signal }))
    await flush()
    controller.abort()
    sent.resolve(query)

    await expect(running).rejects.toMatchObject({ name: "AbortError" })
    expect(query.cancelMock).toHaveBeenCalled()
  })

  it.each(resendModes)(
    "sends a request again on a new session when its session had closed, %s",
    async (_mode, options) => {
      // Given a pooled session that the server has closed, which rejects a
      // request before sending it
      const closedSession = fakeSession([
        () => Promise.reject(new QwpEgressSessionClosedError()),
      ])
      const freshSession = fakeSession([
        () =>
          Promise.resolve(
            egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
          ),
      ])
      const sessions = [closedSession, freshSession]
      const transport = new QwpTransport(
        () => Promise.resolve(sessions.shift() as QwpEgressSession),
        options,
      )
      await transport.execute(request())
      await flush()

      // When a request runs
      const outcome = transport.execute(request())

      // Then a new session serves it, and the closed one is closed
      await expect(outcome).resolves.toMatchObject({ kind: "result" })
      expect(freshSession.queryMock).toHaveBeenCalledTimes(1)
      expect(closedSession.wasClosed()).toBe(true)
    },
  )

  it("by default, sends a request whose send failed again, on a new session and then over HTTP", async () => {
    // Given sessions whose connections close while a request is being sent
    const sendFailed = () => Promise.reject(new QwpSendClosedError())
    const first = fakeSession([sendFailed])
    const second = fakeSession([sendFailed])
    const sessions = [first, second]
    const connect = vi.fn(() =>
      Promise.resolve(sessions.shift() as QwpEgressSession),
    )
    const transport = new QwpTransport(connect)
    await transport.execute(request())
    await flush()
    const onSend = vi.fn()

    // When a request runs
    const outcome = transport.execute(request({ onSend }))

    // Then it is sent on both sessions, and then left to HTTP
    await expect(outcome).resolves.toEqual({
      kind: "unavailable",
      reopenSession: false,
    })
    expect(first.queryMock).toHaveBeenCalledTimes(1)
    expect(second.queryMock).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it.each([
    [
      "its connection closed",
      new QwpSendClosedError({ code: 1006, reason: "", wasClean: false }),
    ],
    ["its send timed out", new QwpSendTimeoutError(15_000, 57)],
    [
      "the WebSocket failed",
      new QwpSendError(
        "QWP WebSocket send failed; delivery outcome is unknown",
      ),
    ],
  ])(
    "with resending off, fails a request once %s while it was sent",
    async (_failure, error) => {
      // Given a transport that does not resend, and a session whose send
      // fails after the request may have reached the server
      const session = fakeSession([
        () => Promise.reject(error),
        () =>
          Promise.resolve(
            egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
          ),
      ])
      const { transport, connect } = await readyTransport(session, {
        resendFailedRequests: false,
      })
      const onSend = vi.fn()

      // When a request runs
      const failure = await transport
        .execute(request({ onSend }))
        .catch((e: unknown) => e)

      // Then it fails as a lost connection, sent once: neither on a new
      // session nor over HTTP
      expect(failure).toBeInstanceOf(QwpConnectionLostError)
      expect(failure).toMatchObject({ cause: error })
      expect(session.queryMock).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(connect).toHaveBeenCalledTimes(1)
      expect(transport.disabled).toBe(false)
    },
  )

  it.each(resendModes)(
    "leaves requests to HTTP when the server cannot window rows, %s",
    async (_mode, options) => {
      // Given a session whose server cannot skip or limit rows, which rejects
      // a request before sending it
      const session = fakeSession([
        () => Promise.reject(new QwpEgressRowWindowUnsupportedError(BigInt(0))),
      ])
      const { transport, connect } = await readyTransport(session, options)

      // When a request runs
      const outcome = transport.execute(request())

      // Then HTTP serves it, and every request after it
      await expect(outcome).resolves.toEqual({
        kind: "unavailable",
        reopenSession: false,
      })
      expect(transport.disabled).toBe(true)
      await expect(transport.execute(request())).resolves.toEqual({
        kind: "unavailable",
        reopenSession: false,
      })
      expect(session.queryMock).toHaveBeenCalledTimes(1)
      expect(connect).toHaveBeenCalledTimes(1)
    },
  )

  it("reports a connection lost after sending", async () => {
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({
            completion: Promise.reject(new QwpEgressSessionClosedError()),
          }),
        ),
    ])
    const { transport } = await readyTransport(session)

    await expect(transport.execute(request())).rejects.toBeInstanceOf(
      QwpConnectionLostError,
    )
  })

  it("lets a failing check before sending release its session", async () => {
    const session = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
        ),
    ])
    const { transport, connect } = await readyTransport(session)
    const ended = new Error("session ended")

    await expect(
      transport.execute(
        request({
          onSend: () => {
            throw ended
          },
        }),
      ),
    ).rejects.toBe(ended)
    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
    })
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it("reopens the cookie session over HTTP after a failed connection", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const connect = vi.fn(() => Promise.reject(new Error("upgrade failed")))
    const transport = new QwpTransport(connect)

    await transport.execute(request())
    await flush()
    await expect(transport.execute(request())).resolves.toEqual({
      kind: "unavailable",
      reopenSession: true,
    })
    expect(connect).toHaveBeenCalledTimes(1)

    // HTTP works with a reopened session: QWP may try again.
    transport.noteHttpSuccess()
    await transport.execute(request())
    await flush()
    expect(connect).toHaveBeenCalledTimes(2)

    // Failing again while HTTP works, it is given up.
    transport.noteHttpSuccess()
    await transport.execute(request())
    await flush()
    expect(connect).toHaveBeenCalledTimes(2)
    expect(transport.disabled).toBe(true)
  })

  it("reopens the cookie session over HTTP when a new connection fails after QWP worked", async () => {
    // Given a working connection, which the server then closes, as when it
    // restarts or the cookie session it was opened with expires
    const first = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
        ),
    ])
    const second = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
        ),
    ])
    const opens = [
      () => Promise.resolve(first as QwpEgressSession),
      () => Promise.reject(new Error("upgrade failed")),
      () => Promise.resolve(second as QwpEgressSession),
    ]
    const connect = vi.fn(() =>
      (opens.shift() as () => Promise<QwpEgressSession>)(),
    )
    const transport = new QwpTransport(connect)
    await transport.execute(request())
    await flush()
    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
    })
    await first.close()
    await flush()

    // When the next request opens a new connection, and it fails
    const failed = transport.execute(request())

    // Then HTTP serves it, and reopens the cookie session
    await expect(failed).resolves.toEqual({
      kind: "unavailable",
      reopenSession: true,
    })
    expect(connect).toHaveBeenCalledTimes(2)

    // When HTTP has worked, QWP connects again and serves the next requests
    transport.noteHttpSuccess()
    await expect(transport.execute(request())).resolves.toEqual({
      kind: "unavailable",
      reopenSession: false,
    })
    await flush()
    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
    })
    expect(connect).toHaveBeenCalledTimes(3)
    expect(transport.disabled).toBe(false)
  })

  it("counts no failure for a connection that a reset closed while it opened", async () => {
    // Given a working connection that the server has closed
    const first = fakeSession([])
    const second = fakeSession([])
    const opening = deferred<QwpEgressSession>()
    const opens = [
      () => Promise.resolve(first as QwpEgressSession),
      () => opening.promise,
      () => Promise.resolve(fakeSession([]) as QwpEgressSession),
    ]
    const connect = vi.fn(() =>
      (opens.shift() as () => Promise<QwpEgressSession>)(),
    )
    const transport = new QwpTransport(connect)
    await transport.execute(request())
    await flush()
    await first.close()
    await flush()

    // When the session ends while a request opens a new connection
    const running = transport.execute(request())
    await flush()
    transport.reset()
    opening.resolve(second)

    // Then the request goes over HTTP without reopening the cookie session,
    // the connection is closed, and the next request opens another one
    await expect(running).resolves.toEqual({
      kind: "unavailable",
      reopenSession: false,
    })
    expect(second.wasClosed()).toBe(true)
    expect(transport.disabled).toBe(false)
    await transport.execute(request())
    expect(connect).toHaveBeenCalledTimes(3)
  })

  it("releases a request aborted while its connection opens", async () => {
    // Given a working connection that the server has closed
    const first = fakeSession([])
    const second = fakeSession([])
    const opening = deferred<QwpEgressSession>()
    const opens = [
      () => Promise.resolve(first as QwpEgressSession),
      () => opening.promise,
    ]
    const transport = new QwpTransport(
      vi.fn(() => (opens.shift() as () => Promise<QwpEgressSession>)()),
    )
    await transport.execute(request())
    await flush()
    await first.close()
    await flush()

    // When the request is aborted while its new connection opens
    const controller = new AbortController()
    const running = transport.execute(request({ signal: controller.signal }))
    await flush()
    controller.abort()
    opening.resolve(second)

    // Then it ends as aborted, and the connection stays for the next request
    await expect(running).rejects.toMatchObject({ name: "AbortError" })
    expect(second.wasClosed()).toBe(false)
    expect(transport.disabled).toBe(false)
  })

  it("keeps trying while HTTP fails as well", async () => {
    const connect = vi.fn(() => Promise.reject(new Error("refused")))
    const transport = new QwpTransport(connect)

    await transport.execute(request())
    await flush()
    // No HTTP success: the server may be down. Requests reopen the session.
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(transport.execute(request())).resolves.toEqual({
        kind: "unavailable",
        reopenSession: true,
      })
    }
    expect(transport.disabled).toBe(false)
  })

  it("does not use a server without query details", async () => {
    const session = fakeSession([], 0)
    const connect = vi.fn(() => Promise.resolve(session as QwpEgressSession))
    const transport = new QwpTransport(connect)

    await transport.execute(request())
    await flush()

    expect(transport.disabled).toBe(true)
    expect(session.wasClosed()).toBe(true)
    await expect(transport.execute(request())).resolves.toEqual({
      kind: "unavailable",
      reopenSession: false,
    })
    expect(connect).toHaveBeenCalledTimes(1)
  })

  describe("service accounts", () => {
    const statement = (serviceAccount: string) =>
      ({
        kind: "exec-done",
        operationType: 9,
        rowsAffected: BigInt(0),
        serviceAccount,
      }) as QwpQueryCompletion

    // A query that ends as `completion` makes it, when the session runs it.
    const answering = (completion: () => Promise<QwpQueryCompletion>) => () =>
      Promise.resolve(egressQuery({ completion: completion() }))

    const accountOf = (session: Session, call: number) =>
      (session.queryMock.mock.calls[call] as unknown[])[1]

    it("runs every query as the account the last change reported, on every connection", async () => {
      // Given a query running on one connection as the user
      const running = deferred<QwpQueryCompletion>()
      const first = fakeSession([
        answering(() => running.promise),
        answering(() => Promise.resolve(statement("sa"))),
      ])
      const second = fakeSession([
        answering(() => Promise.resolve(statement("sa"))),
      ])
      const sessions = [first, second]
      const transport = new QwpTransport(() =>
        Promise.resolve(sessions.shift() as QwpEgressSession),
      )
      await transport.execute(request())
      await flush()
      const longQuery = transport.execute(request())
      await flush()

      // When another connection runs ASSUME SERVICE ACCOUNT, and the first
      // query then ends, reporting the user it ran as
      await transport.execute(request({ sql: "assume service account sa" }))
      running.resolve({ ...resultEnd(0), serviceAccount: "" })
      await longQuery

      // Then the next query, on the first connection, runs as the account
      await expect(transport.execute(request())).resolves.toMatchObject({
        kind: "statement",
      })
      expect(accountOf(first, 0)).toMatchObject({ serviceAccount: null })
      expect(accountOf(second, 0)).toMatchObject({ serviceAccount: null })
      expect(accountOf(first, 1)).toMatchObject({ serviceAccount: "sa" })
    })

    it.each([
      [
        "EXIT SERVICE ACCOUNT",
        answering(() => Promise.resolve(statement(""))),
        undefined,
      ],
      [
        "a grant the user lost",
        answering(() =>
          Promise.reject(
            new QwpEgressQueryError(
              BigInt(1),
              QWP_STATUS.SECURITY_ERROR,
              "User cannot assume service account [user=joe, service account=sa]",
              undefined,
              "",
            ),
          ),
        ),
        QwpQueryFailure,
      ],
    ])("runs as the user again after %s", async (_change, change, failure) => {
      // Given a tab that runs as a service account
      const session = fakeSession([
        answering(() => Promise.resolve(statement("sa"))),
        change,
        answering(() => Promise.resolve(resultEnd(0))),
      ])
      const { transport } = await readyTransport(session)
      await transport.execute(request({ sql: "assume service account sa" }))

      // When a query, which names the account, reports the user
      const changed = transport.execute(request())
      if (failure) await expect(changed).rejects.toBeInstanceOf(failure)
      else await changed

      // Then the next query runs as the user
      await transport.execute(request())
      expect(accountOf(session, 1)).toMatchObject({ serviceAccount: "sa" })
      expect(accountOf(session, 2)).toMatchObject({ serviceAccount: null })
    })

    it("runs the next login's queries as its user", async () => {
      // Given a tab that runs as a service account, with a query still
      // running
      const running = deferred<QwpQueryCompletion>()
      const first = fakeSession([
        answering(() => Promise.resolve(statement("sa"))),
        answering(() => running.promise),
      ])
      const second = fakeSession([
        answering(() => Promise.resolve(resultEnd(0))),
      ])
      const sessions = [first, second]
      const transport = new QwpTransport(() =>
        Promise.resolve(sessions.shift() as QwpEgressSession),
      )
      await transport.execute(request())
      await flush()
      await transport.execute(request({ sql: "assume service account sa" }))
      const longQuery = transport.execute(request())
      await flush()

      // When the login ends, and its query then ends, reporting the account
      transport.reset()
      running.resolve({ ...resultEnd(0), serviceAccount: "other" })
      await longQuery.catch(() => undefined)
      await transport.execute(request())
      await flush()

      // Then the next login's query runs as its user
      await expect(transport.execute(request())).resolves.toMatchObject({
        kind: "result",
      })
      expect(accountOf(second, 0)).toMatchObject({ serviceAccount: null })
    })

    it("fails a query that the server cannot run as the account, and runs as the user again", async () => {
      // Given a tab that runs as a service account, on a connection to a
      // server that speaks only QWP version 1, where the session refuses to
      // send a query that names an account
      const session = fakeSession([
        answering(() => Promise.resolve(statement("sa"))),
        () =>
          Promise.reject(
            new QwpEgressServiceAccountUnsupportedError(BigInt(1), "sa"),
          ),
        answering(() => Promise.resolve(resultEnd(0))),
      ])
      const { transport, connect } = await readyTransport(session)
      await transport.execute(request({ sql: "assume service account sa" }))

      // When a query runs
      const failure = await transport
        .execute(request())
        .catch((e: unknown) => e)

      // Then it fails, saying why, and the next query runs as the user, on
      // the same connection
      expect(failure).toBeInstanceOf(QwpQueryFailure)
      expect(failure).toMatchObject({
        message:
          "This QuestDB server cannot run queries as service account sa. Your next queries run as the user you signed in as.",
      })
      await expect(transport.execute(request())).resolves.toMatchObject({
        kind: "result",
      })
      expect(accountOf(session, 2)).toMatchObject({ serviceAccount: null })
      expect(connect).toHaveBeenCalledTimes(1)
    })
  })

  describe("variables", () => {
    const answered = () =>
      Promise.resolve(
        egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
      )

    const optionsOf = (session: Session, call: number) =>
      (session.queryMock.mock.calls[call] as unknown[])[1]

    it("sends the variables a notebook declares with its query", async () => {
      const session = fakeSession([answered, answered])
      const { transport } = await readyTransport(session)

      await transport.execute(
        request({ sql: "select @b", variables: "@a := 1, @b := @a + 1" }),
      )
      await transport.execute(request())

      expect((session.queryMock.mock.calls[0] as unknown[])[0]).toBe(
        "select @b",
      )
      expect(optionsOf(session, 0)).toMatchObject({
        variables: "@a := 1, @b := @a + 1",
      })
      expect(optionsOf(session, 1)).toMatchObject({ variables: undefined })
    })

    it("leaves a query whose variables the server cannot read to HTTP, unsent", async () => {
      // Given a server that would run the query without its variables
      const session = fakeSession([
        () => Promise.reject(new QwpEgressVariablesUnsupportedError(BigInt(1))),
        answered,
      ])
      const { transport, connect } = await readyTransport(session)

      // When a notebook runs a query that declares variables
      const outcome = await transport.execute(request({ variables: "@a := 1" }))

      // Then HTTP runs it, and QWP keeps serving the queries that declare none
      expect(outcome).toEqual({ kind: "unavailable", reopenSession: false })
      await expect(transport.execute(request())).resolves.toMatchObject({
        kind: "result",
      })
      expect(connect).toHaveBeenCalledTimes(1)
      expect(session.wasClosed()).toBe(false)
    })

    it.each([
      ["in the variables", QWP_ERROR_SOURCE.VARIABLES, "variables"],
      ["in the statement", QWP_ERROR_SOURCE.SQL, undefined],
    ])(
      "reports an error the server places %s",
      async (_where, errorSource, expected) => {
        const session = fakeSession([
          () =>
            Promise.resolve(
              egressQuery({
                completion: Promise.reject(
                  new QwpEgressQueryError(
                    BigInt(1),
                    QWP_STATUS.PARSE_ERROR,
                    "unexpected token [,]",
                    12,
                    "",
                    errorSource,
                  ),
                ),
              }),
            ),
        ])
        const { transport } = await readyTransport(session)

        const failure = await transport
          .execute(request({ variables: "@a := 1, @b :=, 2" }))
          .catch((e: unknown) => e)

        expect(failure).toBeInstanceOf(QwpQueryFailure)
        expect(failure).toMatchObject({
          status: QWP_STATUS.PARSE_ERROR,
          message: "unexpected token [,]",
          position: 12,
          errorSource: expected,
        })
      },
    )
  })

  it("opens new connections after a reset", async () => {
    const first = fakeSession([])
    const second = fakeSession([
      () =>
        Promise.resolve(
          egressQuery({ completion: Promise.resolve(resultEnd(0)) }),
        ),
    ])
    const sessions = [first, second]
    const connect = vi.fn(() =>
      Promise.resolve(sessions.shift() as QwpEgressSession),
    )
    const transport = new QwpTransport(connect)
    await transport.execute(request())
    await flush()

    transport.reset()
    expect(first.wasClosed()).toBe(true)
    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "unavailable",
    })
    await flush()
    await expect(transport.execute(request())).resolves.toMatchObject({
      kind: "result",
    })
    expect(connect).toHaveBeenCalledTimes(2)
  })
})
