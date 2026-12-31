// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  sendMessage,
  chatServer,
  fixtures,
  gate,
  getByHook,
  queryByHook,
  getAllByHook,
  seedChat,
} from "./support/chatHarness"
import { describe, expect, it, vi } from "vitest"
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { aiConversationStore } from "../../../src/store/aiConversations"
import { makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"

const { copyToClipboard } = vi.hoisted(() => ({
  copyToClipboard: vi.fn(() => Promise.resolve()),
}))
vi.mock("../../../src/utils/copyToClipboard", () => ({ copyToClipboard }))

describe("a finished answer", () => {
  it("can be copied whole, and its token usage shows beside the assistant settings", async () => {
    // Given
    chatServer("openai", [
      fixtures.createFinalResponse(
        "openai",
        "Use `SAMPLE BY 1h` to bucket trades by hour.",
      ),
    ])
    renderChat()
    await openChat()
    expect(queryByHook("chat-token-usage")).not.toBeInTheDocument()

    // When
    await sendMessage("How do I bucket trades by hour?")
    await waitFor(() => {
      const content = getByHook("chat-response-content")
      expect(content).toHaveTextContent("Use SAMPLE BY 1h")
      expect(content).toContainElement(getByHook("chat-response-copy"))
    })
    await userEvent.click(getByHook("chat-response-copy"))

    // Then
    expect(copyToClipboard).toHaveBeenCalledWith(
      "Use `SAMPLE BY 1h` to bucket trades by hour.",
    )
    // The counter reports completed answers, not all provider spending.
    expect(getByHook("chat-token-usage")).toHaveTextContent(
      /^[\d.]+K?\/[\d.]+K?$/,
    )
    expect(getByHook("chat-token-usage")).toHaveAccessibleName(
      /for completed answers/,
    )
    expect(getByHook("chat-response-metadata")).not.toHaveTextContent(
      /\d+\/\d+/,
    )
    expect(queryByHook("chat-context-usage")).not.toBeInTheDocument()
  })

  it("is copied with the name of a picture instead of its data", async () => {
    // Given a saved answer in two parts, with a picture in the first
    await seedChat("Trades", {
      messages: [
        { id: "q", role: "user", content: "Plot trades", timestamp: 1 },
        {
          id: "a1",
          role: "assistant",
          content:
            "Prices fell.\n\n![Price chart](data:image/png;base64,iVBORw0KGgo=)\n\nSee [docs](https://questdb.com/docs).",
          timestamp: 2,
        },
        {
          id: "a2",
          role: "assistant",
          content: "The drop was at 14:00.",
          timestamp: 3,
        },
      ],
    })
    renderChat()
    await openChat()
    copyToClipboard.mockClear()

    // When
    await userEvent.click(
      await screen.findByRole("button", { name: "Copy response" }),
    )

    // Then
    expect(screen.getByRole("img", { name: "Price chart" })).toBeVisible()
    expect(copyToClipboard.mock.calls).toEqual([
      [
        "Prices fell.\n\n[image: Price chart]\n\nSee [docs](https://questdb.com/docs).\n\nThe drop was at 14:00.",
      ],
    ])
  })

  it.each(["Alpha", "Beta"] as const)(
    "keeps overlapping notebook replies separate on reopen when %s finishes first",
    async (first) => {
      // Given the second drawer opens after only the first question is saved
      const notebookBufferId = await db.buffers.add(
        makeBuffer({
          label: "Trades",
          position: 0,
          notebookViewState: { cells: [] },
        }),
      )
      const { id } = await seedChat("Trades", {
        notebookBufferId,
        messages: [],
      })
      const messages = () => aiConversationStore.getMessages(id)
      const replies = { Alpha: gate(), Beta: gate() }
      const answer = (name: keyof typeof replies) => async () => {
        await replies[name].promise
        return fixtures.createFinalResponse("openai", `${name} answer`)
      }
      const server = chatServer("openai", [
        fixtures.createToolCallResponse("openai", "suggest_query", {
          query: "SELECT 1",
        }),
        answer("Alpha"),
        answer("Beta"),
      ])
      const alpha = renderChat()
      await openChat()
      await sendMessage("Alpha question")
      await waitFor(() => expect(server.requests).toHaveLength(2))
      vi.setSystemTime(Date.now() + 3000)
      const beta = renderChat()
      await openChat()
      await waitFor(() =>
        expect(getAllByHook("chat-message-user")[1]).toHaveTextContent(
          "Alpha question",
        ),
      )
      await userEvent.type(
        getAllByHook("chat-input-textarea")[1],
        "Beta question{Enter}",
      )
      await waitFor(() => expect(server.requests).toHaveLength(3))

      // When both replies commit and the chat reopens from disk
      const second = first === "Alpha" ? "Beta" : "Alpha"
      for (const name of [first, second] as const) {
        await replies[name].release()
        await waitFor(async () =>
          expect((await messages()).map((m) => m.content)).toContain(
            `${name} answer`,
          ),
        )
      }
      beta.unmount()
      alpha.unmount()
      db.close()
      await db.open()
      renderChat()
      await openChat()

      // Then the tool round, rendered answers and copies belong to their questions
      expect(await messages()).toMatchObject([
        { role: "user", displayUserMessage: "Alpha question" },
        { role: "assistant", tool_calls: [{ name: "suggest_query" }] },
        { role: "tool", name: "suggest_query" },
        { role: "assistant", content: "Alpha answer" },
        { role: "user", displayUserMessage: "Beta question" },
        { role: "assistant", content: "Beta answer" },
      ])
      const answers = getAllByHook("chat-message-assistant")
      expect(answers).toHaveLength(2)
      copyToClipboard.mockClear()
      for (const [index, name] of ["Alpha", "Beta"].entries()) {
        expect(answers[index]).toHaveTextContent(`${name} answer`)
        await userEvent.click(
          within(answers[index]).getByRole("button", { name: "Copy response" }),
        )
      }
      expect(copyToClipboard.mock.calls).toEqual([
        ["Alpha answer"],
        ["Beta answer"],
      ])
    },
  )

  it("shows the saved model and total duration below the reply without inventing a time for older replies", async () => {
    // Given
    await seedChat("Model history", {
      messages: [
        { id: "u1", role: "user", timestamp: 1, content: "Earlier question" },
        {
          id: "a1",
          role: "assistant",
          timestamp: 2,
          content: "Earlier answer",
          model: "Sonnet",
        },
        { id: "u2", role: "user", timestamp: 3, content: "Later question" },
        {
          id: "a2",
          role: "assistant",
          timestamp: 4,
          content: "Later answer",
          model: "Claude Opus 5.5",
          turnDurationMs: 20_000,
        },
      ],
    })
    renderChat()

    // When
    await openChat()

    // Then
    await waitFor(() => {
      const [earlier, later] = getAllByHook("chat-response-metadata")
      expect(earlier).toHaveTextContent(/^Sonnet$/)
      expect(later).toHaveTextContent(/^Claude Opus 5\.5 · 20s$/)
      const reply = getAllByHook("chat-response-content")[1]
      expect(reply.nextElementSibling).toBe(later)
    })
  })
})
