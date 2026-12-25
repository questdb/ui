// @vitest-environment jsdom
import {
  renderChat,
  chatServer,
  fixtures,
  getByHook,
  getAllByHook,
  queryByHook,
  seedChat,
  openChat,
  sendMessage,
  gate,
} from "./support/chatHarness"
import { describe, expect, it, vi } from "vitest"
import React from "react"
import userEvent from "@testing-library/user-event"
import { Button } from "../../../src/components/Button"
import { useAIQuickActions } from "../../../src/hooks/useAIQuickActions"
import { useAIConversation } from "../../../src/providers/AIConversationProvider"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import {
  raw,
  table,
} from "../../../src/scenes/Schema/TableDetailsDrawer/test/catalogFixtures"
import { emitUserAction } from "../../../src/utils/notebooks/notebookAIBridge"
import type { HealthIssue } from "../../../src/scenes/Schema/TableDetailsDrawer/healthCheck"

const finishRetries = async (releaseFirstResponse: () => void) => {
  const retryTime = Date.now()
  vi.useRealTimers()
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  })
  vi.setSystemTime(retryTime)
  await act(async () => {
    releaseFirstResponse()
    await vi.advanceTimersByTimeAsync(20000)
  })
}

describe("chat recovery", () => {
  it("opens the schema chat and reports the provider failure after bounded retries", async () => {
    // Given the real schema quick action and a provider that keeps returning HTTP 500
    const ExplainSchema = () => {
      const { handleExplainSchema } = useAIQuickActions()
      return (
        <Button
          onClick={() => {
            void handleExplainSchema(1, "test_trades", "table")
          }}
        >
          Explain schema
        </Button>
      )
    }
    const ddl = "CREATE TABLE test_trades (price DOUBLE);"
    const sqlRequests: string[] = []
    const providerBodies: Array<Record<string, unknown>> = []
    let releaseFirstResponse!: () => void
    const firstResponse = new Promise<void>((resolve) => {
      releaseFirstResponse = resolve
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request
            ? input
            : new Request(new URL(String(input), location.href), init)
        const url = new URL(request.url)
        if (url.pathname === "/exec") {
          sqlRequests.push(url.searchParams.get("query")!)
          return Response.json({
            columns: [{ name: "ddl", type: "STRING" }],
            dataset: [[ddl]],
            count: 1,
          })
        }
        expect(request.url).toBe("https://api.openai.com/v1/responses")
        providerBodies.push((await request.json()) as Record<string, unknown>)
        if (providerBodies.length === 1) await firstResponse
        return Response.json(
          { error: { type: "server_error", message: "Internal server error" } },
          { status: 500 },
        )
      }),
    )
    renderChat("openai", <ExplainSchema />)
    // When the quick action fetches the schema and exhausts the SDK and flow retries
    fireEvent.click(screen.getByRole("button", { name: "Explain schema" }))
    await waitFor(() => expect(providerBodies).toHaveLength(1))
    await finishRetries(releaseFirstResponse)

    // Then the chat shows a retryable error once the failed turn is saved.
    vi.useRealTimers()
    await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
    expect(sqlRequests).toEqual(["SHOW CREATE TABLE 'test_trades';"])
    expect(providerBodies).toHaveLength(9)
    expect(
      providerBodies.every((body) => JSON.stringify(body).includes(ddl)),
    ).toBe(true)
    expect(getByHook("ai-chat-window")).toBeVisible()
    expect(getByHook("chat-message-error")).toBeVisible()
    expect(queryByHook("chat-stop-button")).not.toBeInTheDocument()
  })
})

const suspended: HealthIssue = {
  id: "R1",
  severity: "critical",
  field: "table_suspended",
  message: "WAL is suspended",
  currentValue: "true",
}

const TableQuickActions = () => {
  const { handleExplainSchema, handleAskAIForHealthIssue } = useAIQuickActions()
  return (
    <>
      <Button onClick={() => void handleExplainSchema(1, "trades", "table")}>
        Explain schema
      </Button>
      <Button
        onClick={() => void handleAskAIForHealthIssue(1, "trades", suspended)}
      >
        Ask AI about the warning
      </Button>
    </>
  )
}

it.each([
  { action: "Explain schema", tabsClosed: false },
  { action: "Ask AI about the warning", tabsClosed: false },
  { action: "Explain schema", tabsClosed: true },
])(
  "reuses the table's chat and its answer when $action runs again (tabs closed: $tabsClosed)",
  async ({ action, tabsClosed }) => {
    // Given the quick action answered once for the table
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "The table answer."),
      fixtures.createFinalResponse("openai", "You are welcome."),
      fixtures.createFinalResponse("openai", "The newest answer."),
    ])
    server.other = (request) => {
      const url = new URL(request.url)
      if (url.pathname.endsWith(".md"))
        return new Response("## Detect suspended tables\nResume the WAL.")
      const query = url.searchParams.get("query") ?? ""
      if (query.startsWith("tables()")) return Response.json(raw([table()]))
      if (query.startsWith("SHOW CREATE"))
        return Response.json(
          raw([{ ddl: "CREATE TABLE trades (price DOUBLE);" }]),
        )
      throw new Error(`Unexpected request: ${url}`)
    }
    renderChat("openai", <TableQuickActions />)
    const run = () =>
      userEvent.click(screen.getByRole("button", { name: action }))
    await run()
    await waitFor(() =>
      expect(getByHook("chat-message-assistant")).toHaveTextContent(
        "The table answer.",
      ),
    )
    await waitFor(() =>
      expect(queryByHook("chat-stop-button")).not.toBeInTheDocument(),
    )
    // And in one case answered again in the same chat, after a tab was closed
    if (tabsClosed) {
      const settled = async (text: string) => {
        await screen.findByText(text)
        await waitFor(() =>
          expect(queryByHook("chat-stop-button")).not.toBeInTheDocument(),
        )
      }
      const closeTab = (bufferId: number) =>
        act(() =>
          emitUserAction({
            kind: "user_archived_tab",
            bufferId,
            tabKind: "sql",
            label: `Query ${bufferId}`,
          }),
        )
      vi.setSystemTime(Date.now() + 3000)
      await sendMessage("Thanks")
      await settled("You are welcome.")
      closeTab(7)
      vi.setSystemTime(Date.now() + 3000)
      await run()
      await settled("The newest answer.")
      expect(JSON.stringify(server.requests.at(-1)?.body)).toContain(
        "tabs_closed",
      )
      closeTab(8)
    }
    const asked = server.requests.length
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView

    // When the user runs it again on the same table
    vi.setSystemTime(Date.now() + 3000)
    await run()

    // Then the chat scrolls to the earlier question instead of asking again
    await waitFor(() =>
      expect(scrollIntoView.mock.instances).toContain(
        getAllByHook("chat-message-user").at(-1),
      ),
    )
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    })
    expect(asked).toBe(tabsClosed ? 3 : 1)
    expect(server.requests).toHaveLength(asked)
    expect(getAllByHook("chat-message-user")).toHaveLength(asked)
    expect(getAllByHook("chat-message-assistant")).toHaveLength(asked)
  },
)

it.each(["Explain schema", "Ask AI about the warning"])(
  "does not strand a draft or send a prompt when %s cannot open during a busy turn",
  async (action) => {
    // Given an open chat whose turn is paused in openSnapshot (session.busy, not blocking status)
    const existing = await seedChat("Active chat")
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Reply for active chat."),
    ])
    server.other = (request) => {
      const url = new URL(request.url)
      if (url.pathname.endsWith(".md"))
        return new Response("## Detect suspended tables\nResume the WAL.")
      const query = url.searchParams.get("query") ?? ""
      if (query.startsWith("tables()")) return Response.json(raw([table()]))
      if (query.startsWith("SHOW CREATE"))
        return Response.json(
          raw([{ ddl: "CREATE TABLE trades (price DOUBLE);" }]),
        )
      throw new Error(`Unexpected request: ${url}`)
    }
    let chat!: ReturnType<typeof useAIConversation>
    let quickActions!: ReturnType<typeof useAIQuickActions>
    const Capture = () => {
      chat = useAIConversation()
      quickActions = useAIQuickActions()
      return null
    }
    renderChat("openai", <Capture />)
    await openChat()
    await screen.findByText("Question about Active chat")

    const snapshotGate = gate()
    const realOpenSnapshot =
      aiConversationStore.openSnapshot.bind(aiConversationStore)
    let snapshotStarted!: () => void
    const snapshotEntered = new Promise<void>((resolve) => {
      snapshotStarted = resolve
    })
    const openSnapshotSpy = vi
      .spyOn(aiConversationStore, "openSnapshot")
      .mockImplementationOnce(async (...args) => {
        snapshotStarted()
        await snapshotGate.promise
        return realOpenSnapshot(...args)
      })

    try {
      await sendMessage("Follow up")
      await snapshotEntered

      // When the table quick action runs while active chat's session is busy
      await act(() =>
        action === "Explain schema"
          ? quickActions.handleExplainSchema(1, "trades", "table")
          : quickActions.handleAskAIForHealthIssue(1, "trades", suspended),
      )
      expect(chat.chatWindowState.activeConversationId).toBe(existing.id)
      expect(Array.from(chat.conversationMetas.keys())).toEqual([existing.id])
    } finally {
      openSnapshotSpy.mockRestore()
      await snapshotGate.release()
    }

    // Then the active chat completes alone with no stranded draft and no second prompt
    await screen.findByText("Reply for active chat.")
    expect(Array.from(chat.conversationMetas.keys())).toEqual([existing.id])
    expect(server.requests).toHaveLength(1)
  },
)
