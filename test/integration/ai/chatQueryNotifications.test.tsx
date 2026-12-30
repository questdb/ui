// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  seedChat,
  chatServer,
  getByHook,
} from "./support/chatHarness"
import React from "react"
import { expect, it, vi } from "vitest"
import { act, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import Notifications from "../../../src/scenes/Notifications"
import { questExecution } from "../../../src/utils/questdb/queryExecution"
import { createDetachedQueryKey } from "../../../src/scenes/Editor/Monaco/utils"
import { setDefaultQueryTimeoutMs } from "../../../src/utils/queryTimeout"

it("shows a failed chat query in notifications with its SQL and conversation identity", async () => {
  // Given
  const sql = "SELECT * FROM nonexistent_table_xyz"
  const chat = await seedChat("Invalid query", {
    messages: [
      {
        id: "question",
        role: "user",
        content: "Show this table",
        timestamp: Date.now(),
      },
      {
        id: "suggestion",
        role: "assistant",
        content: "Try this query.",
        sql,
        previousSQL: "",
        timestamp: Date.now() + 1,
      },
    ],
  })
  const server = chatServer("openai", [])
  server.other = (request) => {
    expect(new URL(request.url).pathname).toBe("/exec")
    expect(new URL(request.url).searchParams.get("query")).toBe(sql)
    return Response.json(
      {
        error: "table does not exist [table=nonexistent_table_xyz]",
        query: sql,
        position: 14,
      },
      { status: 400 },
    )
  }
  questExecution.reset()
  const { store } = renderChat(
    "openai",
    <Notifications
      targetBufferId={chat.id}
      onClearNotifications={() => undefined}
    />,
  )
  await openChat()
  await waitFor(() => expect(getByHook("message-action-run-sql")).toBeEnabled())

  // When
  await userEvent.click(getByHook("message-action-run-sql"))

  // Then
  await waitFor(() =>
    expect(getByHook("error-notification")).toHaveTextContent(
      "table does not exist [table=nonexistent_table_xyz]",
    ),
  )
  expect(getByHook("error-notification")).toHaveTextContent(sql)
  const queryKey = createDetachedQueryKey(sql)
  expect(
    store.getState().query.queryNotifications[chat.id][queryKey].latest,
  ).toMatchObject({ query: queryKey, type: "error" })
  expect(server.otherRequests).toHaveLength(1)
  act(() => questExecution.reset())
})

it("sends the saved timeout and shows elapsed time while a chat query runs", async () => {
  // Given a chat suggestion and a saved 5 minute query timeout
  const sql = "SELECT 1"
  const chat = await seedChat("Slow query", {
    messages: [
      {
        id: "question",
        role: "user",
        content: "Run a query",
        timestamp: Date.now(),
      },
      {
        id: "suggestion",
        role: "assistant",
        content: "Try this query.",
        sql,
        previousSQL: "",
        timestamp: Date.now() + 1,
      },
    ],
  })
  let finishExec!: (response: Response) => void
  let timeoutHeader: string | null = null
  const server = chatServer("openai", [])
  server.other = (request) => {
    timeoutHeader = request.headers.get("Statement-Timeout")
    return new Promise<Response>((resolve) => {
      finishExec = resolve
    })
  }
  questExecution.reset()
  setDefaultQueryTimeoutMs(300_000)
  try {
    renderChat(
      "openai",
      <Notifications
        targetBufferId={chat.id}
        onClearNotifications={() => undefined}
      />,
    )
    await openChat()
    await waitFor(() =>
      expect(getByHook("message-action-run-sql")).toBeEnabled(),
    )

    // When the user runs the chat query and it takes over a second
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    fireEvent.click(getByHook("message-action-run-sql"))
    expect(timeoutHeader).toBe("300000")

    act(() => {
      vi.advanceTimersByTime(1000)
    })

    // Then the shared Editor Log shows Running... with elapsed time and the timeout limit
    const loading = getByHook("loading-notification")
    expect(loading).toHaveTextContent("Running...")
    expect(loading).toHaveTextContent("Elapsed: 1s/5m")

    await act(async () => {
      finishExec(
        Response.json({
          query: sql,
          columns: [{ name: "1", type: "INT" }],
          dataset: [[1]],
          count: 1,
        }),
      )
      await Promise.resolve()
    })
  } finally {
    vi.useRealTimers()
    setDefaultQueryTimeoutMs(undefined)
    act(() => questExecution.reset())
  }
})
