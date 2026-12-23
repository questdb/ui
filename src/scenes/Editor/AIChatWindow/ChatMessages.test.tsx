// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { getHook, queryHook, renderComponent } from "../../../test/component"
import type { ConversationMessage } from "../../../providers/AIConversationProvider/types"
import { AIOperationStatus } from "../../../providers/AIStatusProvider"
import { ChatMessages } from "./ChatMessages"

vi.mock("react-redux", () => ({ useDispatch: vi.fn(), useSelector: () => [] }))
vi.mock("../../../providers/AIStatusProvider", async (load) => ({
  ...(await load<typeof import("../../../providers/AIStatusProvider")>()),
  useAIStatus: () => ({ status: AIOperationStatus.UsingAgentTools }),
}))

it("does not resume transcript follow when wheel input scrolls expanded tool output", async () => {
  vi.useFakeTimers()
  const scrollIntoView = vi.fn()
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollIntoView",
  )
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  })
  try {
    renderComponent(
      <ChatMessages
        messages={[
          { id: "user", role: "user", timestamp: 0, content: "Show output" },
          {
            id: "assistant",
            role: "assistant",
            timestamp: 1,
            content: "",
            operationHistory: [
              {
                type: AIOperationStatus.UsingAgentTools,
                timestamp: 2,
                args: {
                  name: "List sample lines",
                  output: "Sample line\n".repeat(100),
                },
              },
            ],
          },
        ]}
        onOpenInEditor={vi.fn()}
        onScrollToMessageComplete={vi.fn()}
        isOperationInProgress
        isStreaming
      />,
    )
    await act(() => vi.advanceTimersByTimeAsync(1))
    fireEvent.click(getHook("agent-tool-toggle"))
    await act(() => vi.advanceTimersByTimeAsync(1))
    const output = getHook("agent-tool-output")
    const transcript = getHook("chat-messages-container")
    Object.defineProperties(output, {
      clientHeight: { value: 320 },
      scrollHeight: { value: 1600 },
    })
    Object.defineProperties(transcript, {
      clientHeight: { value: 450 },
      scrollHeight: { value: 1400, configurable: true },
    })
    fireEvent.wheel(transcript, { deltaY: -60 })
    transcript.scrollTop = 700
    fireEvent.scroll(transcript, { bubbles: false })
    expect(getHook("chat-scroll-to-end")).toBeVisible()
    scrollIntoView.mockClear()

    // jsdom does not run the wheel default action; apply only the inner scroll.
    output.scrollTop = 100
    fireEvent.wheel(output, { deltaY: 60 })
    output.scrollTop = 160
    fireEvent.scroll(output, { bubbles: false })
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(getHook("chat-scroll-to-end")).toBeVisible()

    // When the output is at its edge, the same gesture can chain to the transcript.
    output.scrollTop = 1280
    fireEvent.wheel(output, { deltaY: 300 })
    transcript.scrollTop = 950
    // The stream grew during the gesture; proximity alone cannot resume.
    Object.defineProperty(transcript, "scrollHeight", { value: 1450 })
    fireEvent.scroll(transcript, { bubbles: false })
    await act(() => vi.advanceTimersByTimeAsync(700))
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(queryHook("chat-scroll-to-end")).not.toBeInTheDocument()
  } finally {
    if (originalScrollIntoView) {
      Object.defineProperty(
        Element.prototype,
        "scrollIntoView",
        originalScrollIntoView,
      )
    } else {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    }
  }
})

it.each([
  ["a command's note", "note"],
  ["a new question", "question"],
] as const)(
  "brings %s into view after the user scrolled up",
  async (_label, entry) => {
    vi.useFakeTimers()
    const scrollIntoView = vi.fn()
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollIntoView",
    )
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    })
    try {
      // Given a transcript the user scrolled up in
      const messages = [
        { id: "user", role: "user", timestamp: 0, content: "Show output" },
        {
          id: "assistant",
          role: "assistant",
          timestamp: 1,
          content: "Long answer ".repeat(200),
        },
      ] as const
      const props = {
        onOpenInEditor: vi.fn(),
        onScrollToMessageComplete: vi.fn(),
        isOperationInProgress: false,
        isStreaming: false,
      }
      const view = renderComponent(
        <ChatMessages messages={[...messages]} {...props} />,
      )
      await act(() => vi.advanceTimersByTimeAsync(1))
      const transcript = getHook("chat-messages-container")
      Object.defineProperties(transcript, {
        clientHeight: { value: 450 },
        scrollHeight: { value: 3000 },
      })
      fireEvent.wheel(transcript, { deltaY: -600 })
      transcript.scrollTop = 1000
      fireEvent.scroll(transcript, { bubbles: false })
      await act(() => vi.advanceTimersByTimeAsync(700))
      scrollIntoView.mockClear()

      // When the user adds an entry to the transcript
      view.rerender(
        entry === "note" ? (
          <ChatMessages
            messages={[...messages]}
            {...props}
            commandNotes={[
              {
                id: "note",
                command: "/model not-a-real-model",
                text: "No model matches not-a-real-model.",
                error: true,
                afterMessageId: "assistant",
              },
            ]}
          />
        ) : (
          <ChatMessages
            messages={[
              ...messages,
              { id: "next", role: "user", timestamp: 2, content: "Next" },
            ]}
            {...props}
          />
        ),
      )
      await act(() => vi.advanceTimersByTimeAsync(1))

      // Then the transcript scrolls to its end, where the entry is
      expect(scrollIntoView).toHaveBeenCalledOnce()
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth" })
    } finally {
      vi.useRealTimers()
      if (originalScrollIntoView) {
        Object.defineProperty(
          Element.prototype,
          "scrollIntoView",
          originalScrollIntoView,
        )
      } else {
        Reflect.deleteProperty(Element.prototype, "scrollIntoView")
      }
    }
  },
)

const readDown = async ({
  inProgress,
  movedPerStep,
}: {
  inProgress: boolean
  movedPerStep: number
}) => {
  vi.useFakeTimers()
  const scrollIntoView = vi.fn()
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  })
  renderComponent(
    <ChatMessages
      messages={[
        { id: "user", role: "user", timestamp: 0, content: "Explain trades" },
        {
          id: "assistant",
          role: "assistant",
          timestamp: 1,
          content: "A long answer",
        },
      ]}
      onOpenInEditor={vi.fn()}
      onScrollToMessageComplete={vi.fn()}
      isOperationInProgress={inProgress}
      isStreaming={inProgress}
    />,
  )
  await act(() => vi.advanceTimersByTimeAsync(1))
  const transcript = getHook("chat-messages-container")
  Object.defineProperties(transcript, {
    clientHeight: { value: 450 },
    scrollHeight: { value: 3000 },
  })
  fireEvent.wheel(transcript, { deltaY: -2000 })
  transcript.scrollTop = 550
  fireEvent.scroll(transcript, { bubbles: false })
  await act(() => vi.advanceTimersByTimeAsync(1000))
  scrollIntoView.mockClear()

  // jsdom does not run the wheel default action: each step scrolls by
  // movedPerStep, then the reader pauses
  const step = async (moved: number) => {
    fireEvent.wheel(transcript, { deltaY: 40 })
    transcript.scrollTop = Math.min(transcript.scrollTop + moved, 2550)
    fireEvent.scroll(transcript, { bubbles: false })
    await act(() => vi.advanceTimersByTimeAsync(800))
  }
  while (transcript.scrollTop < 2550 - 40 && !scrollIntoView.mock.calls.length)
    await step(movedPerStep)
  return { transcript, scrollIntoView, step }
}

it.each([
  ["after the answer", false],
  ["while the answer streams", true],
])(
  "does not jump to the end %s while the user reads down in small steps",
  async (_, inProgress) => {
    try {
      // Given each wheel step scrolls a pixel less than its delta
      const { transcript, scrollIntoView } = await readDown({
        inProgress,
        movedPerStep: 39,
      })

      // Then the reader arrives near the end on their own
      expect(scrollIntoView).not.toHaveBeenCalled()
      expect(transcript.scrollTop).toBeGreaterThan(2550 - 40)
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView")
      vi.useRealTimers()
    }
  },
)

it.each([
  ["after the answer", false],
  ["while the answer streams", true],
])(
  "follows the output again once a wheel scroll down %s reaches the end",
  async (_, inProgress) => {
    try {
      const { scrollIntoView, step } = await readDown({
        inProgress,
        movedPerStep: 39,
      })

      // When the next step reaches the end
      await step(40)

      // Then the transcript follows the output again
      expect(scrollIntoView).toHaveBeenCalledOnce()

      // And a wheel scroll down at the end, which moves nothing, does too
      scrollIntoView.mockClear()
      await step(0)
      expect(scrollIntoView).toHaveBeenCalledOnce()
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView")
      vi.useRealTimers()
    }
  },
)

it("does not jump to the end after the answer when a wheel step near the end does not move the transcript", async () => {
  try {
    const { transcript, scrollIntoView, step } = await readDown({
      inProgress: false,
      movedPerStep: 40,
    })
    expect(transcript.scrollHeight - transcript.scrollTop).toBeGreaterThan(450)

    // When a wheel step scrolls something else, like output the gesture
    // started on, and leaves the transcript where it was
    await step(0)

    // Then the transcript stays where the user is reading
    expect(scrollIntoView).not.toHaveBeenCalled()
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    vi.useRealTimers()
  }
})

it("shows scroll-to-bottom after scrolling up without a wheel event once resume ran at the end", async () => {
  try {
    // Given the user scrolled back to the bottom so scheduleResume called scrollToEnd at distance 0
    const { transcript, scrollIntoView, step } = await readDown({
      inProgress: false,
      movedPerStep: 39,
    })
    await step(40)
    expect(scrollIntoView).toHaveBeenCalledOnce()
    scrollIntoView.mockClear()

    // When the user scrolls up via scrollbar or PageUp (no wheel event)
    transcript.scrollTop = 1000
    fireEvent.scroll(transcript, { bubbles: false })

    // Then the scroll-to-bottom button is offered and works again
    expect(getHook("chat-scroll-to-end")).toBeVisible()
    fireEvent.click(getHook("chat-scroll-to-end"))
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(queryHook("chat-scroll-to-end")).not.toBeInTheDocument()

    // And scrolling upward mid-scroll clears the in-flight flag immediately
    transcript.scrollTop = 500
    fireEvent.scroll(transcript, { bubbles: false })
    expect(getHook("chat-scroll-to-end")).toBeVisible()
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    vi.useRealTimers()
  }
})

it("renders CopyableCommand only for structured errorCommand, never from untrusted error text", async () => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  })
  try {
    // Given one message with an untrusted backticked command in error text
    // and another with a console-authored errorCommand
    const untrustedError =
      "Session expired. Reconnect with `npx @questdb/mcp-server-questdb connect\necho HIDDEN`."
    const consoleCommand =
      "npx @questdb/mcp-server-questdb@0.6.0 connect http://localhost:9000 --agent claude"
    const { rerender } = renderComponent(
      <ChatMessages
        messages={[
          { id: "u1", role: "user", timestamp: 0, content: "Hi" },
          {
            id: "a1",
            role: "assistant",
            timestamp: 1,
            content: "",
            error: untrustedError,
          },
        ]}
        onOpenInEditor={vi.fn()}
        onScrollToMessageComplete={vi.fn()}
        isStreaming={false}
      />,
    )

    // Then untrusted error text renders plainly without promoting a copyable command
    expect(getHook("chat-message-error")).toHaveTextContent(
      "Session expired. Reconnect with `npx @questdb/mcp-server-questdb connect echo HIDDEN`.",
    )
    expect(getHook("chat-message-error").querySelector("code")).toBeNull()
    expect(queryHook("copy-value")).not.toBeInTheDocument()

    // When a console-authored errorCommand is present
    rerender(
      <ChatMessages
        messages={[
          { id: "u1", role: "user", timestamp: 0, content: "Hi" },
          {
            id: "a1",
            role: "assistant",
            timestamp: 1,
            content: "",
            error:
              "Claude Code is not connected. Start it again, then accept the connection:",
            errorCommand: consoleCommand,
          },
        ]}
        onOpenInEditor={vi.fn()}
        onScrollToMessageComplete={vi.fn()}
        isStreaming={false}
      />,
    )

    // Then the structured command renders as a copyable command
    await waitFor(() => expect(getHook("copy-value")).toBeVisible())
    expect(
      getHook("chat-message-error").querySelector("code")?.textContent,
    ).toBe(consoleCommand)
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
  }
})

it.each<{
  label: string
  assistant: Partial<ConversationMessage>
  expectCollapsedHeader: boolean
  expectCompletedToolDone?: boolean
  expectQuietIndicator: boolean
  expectErrorBanner: boolean
}>([
  {
    label: "Send now mid-stream with no tools",
    assistant: {
      interrupted: "replaced",
      incomplete: true,
      content: "QuestDB stores tables in partitions by",
      operationHistory: [
        { type: AIOperationStatus.Processing, timestamp: 1 },
        {
          type: AIOperationStatus.GeneratingResponse,
          timestamp: 2,
          content: "QuestDB stores tables in partitions by",
        },
      ],
    },
    expectCollapsedHeader: true,
    expectQuietIndicator: true,
    expectErrorBanner: false,
  },
  {
    label: "Send now mid-stream after a completed tool call",
    assistant: {
      interrupted: "replaced",
      incomplete: true,
      content: "Based on the docs, aggregate functions include",
      operationHistory: [
        { type: AIOperationStatus.Processing, timestamp: 1 },
        {
          type: AIOperationStatus.InvestigatingDocs,
          args: { name: "functions" },
          timestamp: 2,
          endedAt: 3,
        },
        {
          type: AIOperationStatus.GeneratingResponse,
          timestamp: 4,
          content: "Based on the docs, aggregate functions include",
        },
      ],
    },
    expectCollapsedHeader: true,
    expectCompletedToolDone: true,
    expectQuietIndicator: true,
    expectErrorBanner: false,
  },
  {
    label: "Stop mid-stream",
    assistant: {
      interrupted: "cancelled",
      incomplete: true,
      error: AIOperationStatus.Aborted,
      content: "QuestDB stores tables in partitions by",
      operationHistory: [
        { type: AIOperationStatus.Processing, timestamp: 1 },
        {
          type: AIOperationStatus.GeneratingResponse,
          timestamp: 2,
          content: "QuestDB stores tables in partitions by",
        },
      ],
    },
    expectCollapsedHeader: true,
    expectQuietIndicator: false,
    expectErrorBanner: true,
  },
  {
    label: "Send now mid-stream without preceding operations",
    assistant: {
      interrupted: "replaced",
      incomplete: true,
      content: "QuestDB stores tables in partitions by",
      operationHistory: [],
    },
    expectCollapsedHeader: false,
    expectQuietIndicator: true,
    expectErrorBanner: false,
  },
])(
  "renders interrupted state instead of a completed checkmark for $label",
  async ({
    assistant,
    expectCollapsedHeader,
    expectCompletedToolDone,
    expectQuietIndicator,
    expectErrorBanner,
  }) => {
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    })
    try {
      // Given an assistant reply cut off mid-stream
      renderComponent(
        <ChatMessages
          messages={[
            { id: "u1", role: "user", timestamp: 0, content: "Explain" },
            {
              id: "a1",
              role: "assistant",
              timestamp: 1,
              content: "",
              ...assistant,
            },
          ]}
          onOpenInEditor={vi.fn()}
          onScrollToMessageComplete={vi.fn()}
          isOperationInProgress={false}
          isStreaming={false}
        />,
      )

      // Then the collapsed header never shows a completed checkmark
      if (expectCollapsedHeader) {
        const header = getHook("assistant-mode-processing-collapsed")
        expect(header.querySelector("[data-state]")).toHaveAttribute(
          "data-state",
          "open",
        )
        if (expectCompletedToolDone) {
          fireEvent.click(header)
          expect(
            getHook("assistant-mode-investigating-docs").querySelector(
              "[data-state]",
            ),
          ).toHaveAttribute("data-state", "done")
        }
      } else {
        expect(
          queryHook("assistant-mode-processing-collapsed"),
        ).not.toBeInTheDocument()
      }

      // And a quiet interrupted indicator renders unless an error banner already does
      if (expectQuietIndicator) {
        const indicator = getHook("assistant-interrupted")
        await waitFor(() => expect(indicator).toBeVisible())
        expect(indicator).toHaveTextContent("Interrupted")
        expect(indicator.querySelector("[data-state]")).toHaveAttribute(
          "data-state",
          "open",
        )
      } else {
        expect(queryHook("assistant-interrupted")).not.toBeInTheDocument()
      }

      if (expectErrorBanner) {
        expect(getHook("chat-message-error")).toHaveTextContent(
          AIOperationStatus.Aborted,
        )
      } else {
        expect(queryHook("chat-message-error")).not.toBeInTheDocument()
      }
      expect(queryHook("chat-notice")).not.toBeInTheDocument()
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    }
  },
)
