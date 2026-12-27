// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, waitFor, within } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import { getHook, queryHook, renderComponent } from "../../../test/component"
import type { ConversationMessage } from "../../../providers/AIConversationProvider/types"
import {
  AIOperationStatus,
  type StatusEntry,
} from "../../../providers/AIStatusProvider"
import { ChatMessages } from "./ChatMessages"
import { SCROLL_TO_END_KEYS } from "./scrollToEndShortcut"

vi.mock("react-redux", () => ({ useDispatch: vi.fn(), useSelector: () => [] }))
vi.mock("../../../providers/AIStatusProvider", async (load) => ({
  ...(await load<typeof import("../../../providers/AIStatusProvider")>()),
  useAIStatus: () => ({ status: AIOperationStatus.UsingAgentTools }),
}))

type Observed = { notify: ResizeObserverCallback; targets: Element[] }
const observed: Observed[] = []

beforeEach(() => {
  observed.length = 0
  vi.stubGlobal(
    "ResizeObserver",
    class {
      targets: Element[] = []
      constructor(notify: ResizeObserverCallback) {
        observed.push({ notify, targets: this.targets })
      }
      observe(target: Element) {
        this.targets.push(target)
      }
      disconnect() {
        this.targets.length = 0
      }
    },
  )
})

const resized = (target: Element) =>
  act(() => {
    for (const { notify, targets } of observed)
      if (targets.includes(target))
        notify(
          [{ target } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
  })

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
    // Given the user scrolled back to the bottom and follows it again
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

// The transcript's room and content as the browser lays them out.
const layOut = (
  transcript: HTMLElement,
  { room, content }: { room: number; content: number },
) => {
  Object.defineProperties(transcript, {
    clientHeight: { value: room, configurable: true },
    scrollHeight: { value: content, configurable: true },
  })
}

const renderTranscript = async (inProgress: boolean) => {
  vi.useFakeTimers()
  const scrollIntoView = vi.fn()
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  })
  const element = (isRunning: boolean, answer: string, question = "user") => (
    <ChatMessages
      messages={[
        { id: question, role: "user", timestamp: 0, content: "Explain trades" },
        {
          id: "a",
          role: "assistant",
          timestamp: 1,
          content: answer,
          operationHistory: [
            { type: AIOperationStatus.RetrievingTables, timestamp: 1 },
          ],
        },
      ]}
      onOpenInEditor={vi.fn()}
      onScrollToMessageComplete={vi.fn()}
      isOperationInProgress={isRunning}
      isStreaming={isRunning}
    />
  )
  const view = renderComponent(element(inProgress, "An answer"))
  await act(() => vi.advanceTimersByTimeAsync(1))
  const transcript = getHook("chat-messages-container")
  return {
    transcript,
    scrollIntoView,
    content: transcript.firstElementChild!,
    stream: (answer: string) => view.rerender(element(true, answer)),
    retry: () => view.rerender(element(true, "Again", "retried")),
    endAnswer: () => view.rerender(element(false, "An answer")),
  }
}

it("drops scroll-to-bottom once the finished answer fits, without a scroll event", async () => {
  try {
    // Given an answer that ends taller than the window for a moment
    const { transcript, content, endAnswer } = await renderTranscript(true)
    layOut(transcript, { room: 600, content: 740 })
    endAnswer()

    // When its content settles at a size that fits
    layOut(transcript, { room: 600, content: 600 })
    resized(content)
    await act(() => vi.advanceTimersByTimeAsync(1000))

    // Then there is nothing to scroll to
    expect(queryHook("chat-scroll-to-end")).not.toBeInTheDocument()

    // And content that grows out of view, like an opened step, offers it
    layOut(transcript, { room: 600, content: 900 })
    resized(content)
    expect(getHook("chat-scroll-to-end")).toBeVisible()
    expect(transcript.scrollTop).toBe(0)
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    vi.useRealTimers()
  }
})

it.each([
  { where: "at the end of a finished answer", inProgress: false, from: 1400 },
  {
    where: "on its way to the end of a running answer",
    inProgress: true,
    from: 1400,
    grows: true,
  },
  {
    where: "reading further up in a finished answer",
    inProgress: false,
    from: 500,
    stays: true,
  },
  {
    where: "reading further up in a running answer",
    inProgress: true,
    from: 500,
    stays: true,
  },
])(
  "keeps a transcript $where in place when a card takes room",
  async ({ inProgress, from, grows = false, stays = false }) => {
    try {
      // Given
      const { transcript, stream } = await renderTranscript(inProgress)
      layOut(transcript, { room: 600, content: 2000 })
      resized(transcript)
      transcript.scrollTop = 1400
      fireEvent.scroll(transcript, { bubbles: false })
      // The scrollbar and keys send no wheel event
      transcript.scrollTop = from
      fireEvent.scroll(transcript, { bubbles: false })

      const content = grows ? 2700 : 2000
      layOut(transcript, { room: 600, content })
      if (grows) stream("An answer that grew by many lines")

      // When a question's card or a longer draft leaves it less room
      layOut(transcript, { room: 340, content })
      // The browser can move the view first, as when a draft is measured
      transcript.scrollTop -= 20
      fireEvent.scroll(transcript, { bubbles: false })
      resized(transcript)

      // Then what the card is about stays in view, unless the user left it
      expect(transcript.scrollTop).toBe(stays ? from - 20 : content)
      if (stays) expect(getHook("chat-scroll-to-end")).toBeVisible()
      else expect(queryHook("chat-scroll-to-end")).not.toBeInTheDocument()
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView")
      vi.useRealTimers()
    }
  },
)

const stepOf = () => getHook("assistant-mode-processing-collapsed")

// A running answer that the chat is scrolling to its end for.
const followRunningAnswer = async () => {
  const view = await renderTranscript(true)
  const { transcript, stream, scrollIntoView } = view
  layOut(transcript, { room: 600, content: 2000 })
  transcript.scrollTop = 1400
  fireEvent.scroll(transcript, { bubbles: false })
  layOut(transcript, { room: 600, content: 2100 })
  stream("An answer that grows")
  await act(() => vi.advanceTimersByTimeAsync(1))
  scrollIntoView.mockClear()
  let pieces = 0
  // Whether more of the answer moves the view to it.
  const follows = async () => {
    scrollIntoView.mockClear()
    stream(`An answer that grows${" on".repeat(++pieces)}`)
    await act(() => vi.advanceTimersByTimeAsync(1000))
    return scrollIntoView.mock.calls.length > 0
  }
  return { ...view, follows }
}

it.each<[string, (transcript: HTMLElement) => void, number]>([
  [
    "one wheel notch up",
    (transcript) => fireEvent.wheel(transcript, { deltaY: -100 }),
    1300,
  ],
  ["Page Up", () => fireEvent.keyDown(stepOf(), { key: "PageUp" }), 840],
  ["Arrow Up", () => fireEvent.keyDown(stepOf(), { key: "ArrowUp" }), 1360],
  ["Home", () => fireEvent.keyDown(stepOf(), { key: "Home" }), 0],
  [
    "the scrollbar, while text arrives",
    (transcript) => {
      fireEvent.mouseDown(transcript)
      transcript.scrollTop = 1350
      layOut(transcript, { room: 600, content: 2130 })
      fireEvent.scroll(transcript, { bubbles: false })
      fireEvent.mouseUp(transcript)
    },
    1350,
  ],
  [
    "a finger that pulls the view down",
    (transcript) => {
      fireEvent.touchStart(stepOf())
      transcript.scrollTop = 1350
      fireEvent.scroll(transcript, { bubbles: false })
      fireEvent.touchEnd(stepOf())
    },
    1350,
  ],
  ["opening a step", () => fireEvent.click(stepOf()), 1399],
  [
    "opening a step with Enter",
    () => fireEvent.keyDown(stepOf(), { key: "Enter" }),
    1399,
  ],
])(
  "stops following a running answer on %s, also when a scroll to the end is under way",
  async (_, input, expected) => {
    try {
      const { transcript, follows } = await followRunningAnswer()

      // When
      input(transcript)

      // Then the user's input wins
      expect(transcript.scrollTop).toBe(expected)

      // And the last of the chat's own scroll does not bring the chat back
      transcript.scrollTop = transcript.scrollHeight - 600
      fireEvent.scroll(transcript, { bubbles: false })
      expect(await follows()).toBe(false)
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView")
      vi.useRealTimers()
    }
  },
)

it.each([
  { when: "a line of a running answer", behind: 40, behavior: "smooth" },
  { when: "a running answer it fell behind", behind: 300, behavior: "instant" },
  {
    when: "what the end of an answer adds",
    behind: 300,
    behavior: "smooth",
    ends: true,
  },
])("follows $when with a $behavior scroll", async (step) => {
  try {
    // Given
    const { transcript, scrollIntoView, stream, endAnswer } =
      await renderTranscript(true)
    layOut(transcript, { room: 600, content: 2000 + step.behind })
    transcript.scrollTop = 1400
    scrollIntoView.mockClear()

    // When
    if (step.ends) endAnswer()
    else stream("An answer that grows")
    await act(() => vi.advanceTimersByTimeAsync(1))

    // Then
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: step.behavior })
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    vi.useRealTimers()
  }
})

it("waits while a finger rests on a running answer, and then goes on following it", async () => {
  try {
    const { follows } = await followRunningAnswer()
    fireEvent.touchStart(stepOf())
    expect(await follows()).toBe(false)
    fireEvent.touchEnd(stepOf())
    expect(await follows()).toBe(true)
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    vi.useRealTimers()
  }
})

it("goes on following a running answer when a step is closed", async () => {
  try {
    // Given a step that was opened, and the chat back at its end
    const { transcript, follows } = await followRunningAnswer()
    fireEvent.click(stepOf())
    fireEvent.keyDown(stepOf(), { key: "End" })
    expect(stepOf()).toHaveAttribute("aria-expanded", "true")

    // When
    fireEvent.click(stepOf())

    // Then
    expect(stepOf()).toHaveAttribute("aria-expanded", "false")
    expect(transcript).toBeVisible()
    expect(await follows()).toBe(true)
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    vi.useRealTimers()
  }
})

it.each<[string, (transcript: HTMLElement) => void]>([
  ["End", () => fireEvent.keyDown(stepOf(), { key: "End" })],
  [
    "the shortcut",
    () =>
      fireEvent.keyDown(document.body, {
        key: SCROLL_TO_END_KEYS[0] === "Ctrl" ? "End" : "ArrowDown",
        ctrlKey: SCROLL_TO_END_KEYS[0] === "Ctrl",
        metaKey: SCROLL_TO_END_KEYS[0] !== "Ctrl",
      }),
  ],
  [
    "dragging the scrollbar to the end",
    (transcript) => {
      fireEvent.mouseDown(transcript)
      transcript.scrollTop = 1500
      fireEvent.scroll(transcript, { bubbles: false })
      fireEvent.mouseUp(transcript)
    },
  ],
  [
    "a wheel scroll to where the end was",
    (transcript) => {
      fireEvent.wheel(transcript, { deltaY: 120 })
      transcript.scrollTop = 1500
      layOut(transcript, { room: 600, content: 2160 })
      fireEvent.scroll(transcript, { bubbles: false })
    },
  ],
  [
    "Page Down to where the end was",
    (transcript) => {
      fireEvent.keyDown(stepOf(), { key: "PageDown" })
      transcript.scrollTop = 1460
      layOut(transcript, { room: 600, content: 2160 })
      fireEvent.scroll(transcript, { bubbles: false })
    },
  ],
])("follows a running answer again on %s", async (_, input) => {
  try {
    // Given a user a little above the end, so that no button shows
    const { transcript, follows } = await followRunningAnswer()
    fireEvent.keyDown(stepOf(), { key: "ArrowUp" })
    for (const top of [1395, 1385]) {
      transcript.scrollTop = top
      fireEvent.scroll(transcript, { bubbles: false })
    }
    expect(queryHook("chat-scroll-to-end")).not.toBeInTheDocument()

    // When
    input(transcript)

    // Then
    expect(await follows()).toBe(true)
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    vi.useRealTimers()
  }
})

it("follows a retried question after a step of the failed answer was opened", async () => {
  try {
    // Given
    const { endAnswer, retry, scrollIntoView } = await followRunningAnswer()
    endAnswer()
    await act(() => vi.advanceTimersByTimeAsync(1))
    fireEvent.click(stepOf())
    scrollIntoView.mockClear()

    // When
    retry()
    await act(() => vi.advanceTimersByTimeAsync(1))

    // Then
    expect(scrollIntoView).toHaveBeenCalled()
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
    // And a long piece without spaces wraps, so that Retry stays in view
    expect(
      within(getHook("chat-message-error")).getByText(/^Session expired/),
    ).toHaveStyle({ overflowWrap: "anywhere" })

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
    // And it takes the full width of the box
    expect(getHook("chat-message-error")).toHaveStyle({ display: "grid" })
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
  }
})

type StepState = "done" | "open" | "failed"

const step = (
  type: AIOperationStatus,
  timestamp: number,
  entry: Partial<StatusEntry> = {},
): StatusEntry => ({ type, timestamp, ...entry })
const processing = step(AIOperationStatus.Processing, 1)
const answerText = (timestamp: number) =>
  step(AIOperationStatus.GeneratingResponse, timestamp, {
    content: "Based on the docs,",
  })
const docsLookup = (entry: Partial<StatusEntry> = {}) =>
  step(AIOperationStatus.InvestigatingDocs, 2, {
    args: { name: "functions", callId: "docs", ...entry.args },
    ...(entry.endedAt !== undefined && { endedAt: entry.endedAt }),
  })
const finishedDocs = docsLookup({ endedAt: 3 })
const agentTool = (entry: Partial<StatusEntry> = {}) =>
  step(AIOperationStatus.UsingAgentTools, 6, {
    args: { name: "ls", callId: "ls" },
    ...entry,
  })
const openPlan = step(AIOperationStatus.Planning, 2, {
  args: {
    callId: "plan",
    plan: [
      { content: "Read the schema", status: "completed" },
      { content: "Write the query", status: "pending" },
    ],
  },
  endedAt: 2,
})
const question = step(AIOperationStatus.GeneratingResponse, 4, {
  transcriptBlock: {
    kind: "question",
    record: { questions: [{ question: "Which table?" }] },
  } as StatusEntry["transcriptBlock"],
})

const thought = step(AIOperationStatus.Thinking, 2)
const notice = step(AIOperationStatus.GeneratingResponse, 5, {
  transcriptBlock: {
    kind: "notice",
    notice: {
      severity: "warning",
      title: "The agent reached its output limit",
      description: null,
    },
  },
})

const endedEarly = { incomplete: true } as const
const sentNow = { interrupted: "replaced", incomplete: true } as const
const stopped = {
  interrupted: "cancelled",
  incomplete: true,
  error: AIOperationStatus.Aborted,
} as const
const lostConnection = { incomplete: true, error: "Connection lost" } as const

// Each step's state and the header's, in the order they are shown.
it.each<{
  label: string
  cut?: Partial<ConversationMessage>
  steps: StatusEntry[]
  content?: string
  mark: "row" | "banner" | "none"
  states: StepState[]
  // The reasons shown under the steps.
  reasons?: string[]
}>([
  {
    label: "Send now before any output",
    cut: sentNow,
    steps: [processing],
    mark: "row",
    states: ["open"],
  },
  {
    label: "Send now without recorded steps",
    cut: sentNow,
    steps: [],
    content: "Based on the docs,",
    mark: "row",
    states: [],
  },
  {
    label: "Send now in the text",
    cut: sentNow,
    steps: [processing, answerText(2)],
    mark: "row",
    states: ["done", "done"],
  },
  {
    label: "Send now in the text after a finished tool",
    cut: sentNow,
    steps: [processing, finishedDocs, answerText(4)],
    mark: "row",
    states: ["done", "done", "done"],
  },
  {
    label: "Send now after a finished tool",
    cut: sentNow,
    steps: [processing, finishedDocs],
    mark: "row",
    states: ["done", "done"],
  },
  {
    label: "Send now after a tool that finished after some text",
    cut: sentNow,
    steps: [processing, answerText(2), agentTool({ endedAt: 7 })],
    mark: "row",
    states: ["done", "done", "done"],
  },
  {
    label: "Send now after a failed tool",
    cut: sentNow,
    steps: [
      processing,
      docsLookup({ endedAt: 3, args: { failed: "Not found" } }),
    ],
    mark: "row",
    states: ["done", "failed"],
    reasons: ["Not found"],
  },
  {
    label: "Send now after a cancelled tool",
    cut: sentNow,
    steps: [
      processing,
      docsLookup({ endedAt: 3, args: { cancelled: "Cancelled." } }),
    ],
    mark: "row",
    states: ["done", "open"],
    reasons: ["Cancelled."],
  },
  {
    label: "Send now while a tool runs",
    cut: sentNow,
    steps: [processing, docsLookup()],
    mark: "row",
    states: ["done", "open"],
    reasons: ["Not finished"],
  },
  {
    label: "Send now in the text while an earlier tool runs",
    cut: sentNow,
    steps: [processing, docsLookup(), answerText(4)],
    mark: "row",
    states: ["open", "done", "open"],
    reasons: ["Not finished"],
  },
  {
    label: "Send now after a finished tool while an earlier one runs",
    cut: sentNow,
    steps: [processing, docsLookup(), answerText(4), agentTool({ endedAt: 7 })],
    mark: "row",
    states: ["open", "done", "open", "done"],
    reasons: ["Not finished"],
  },
  {
    label: "Send now while a tool runs after a parallel one failed",
    cut: sentNow,
    steps: [
      processing,
      docsLookup(),
      docsLookup({ endedAt: 3, args: { callId: "b", failed: "Not found" } }),
      answerText(4),
    ],
    mark: "row",
    states: ["open", "done", "open"],
    reasons: ["Not finished", "Not found"],
  },
  {
    label: "Send now in the text after a plan with items left",
    cut: sentNow,
    steps: [processing, openPlan, answerText(4)],
    mark: "row",
    states: ["open", "done", "open"],
  },
  {
    label: "Stop after a plan with items left",
    cut: stopped,
    steps: [processing, openPlan],
    mark: "banner",
    states: ["open", "done", "open"],
  },
  {
    label: "Send now in a thought",
    cut: sentNow,
    steps: [processing, thought],
    mark: "row",
    states: ["done", "open"],
  },
  {
    label: "Send now after a question of the agent",
    cut: sentNow,
    steps: [processing, finishedDocs, question],
    mark: "row",
    states: ["done", "done", "done"],
  },
  {
    label: "Stop in the text",
    cut: stopped,
    steps: [processing, answerText(2)],
    mark: "banner",
    states: ["done", "done"],
  },
  {
    label: "Stop while a tool runs",
    cut: stopped,
    steps: [processing, docsLookup()],
    mark: "banner",
    states: ["open", "done", "open"],
    reasons: ["Not finished"],
  },
  {
    label: "Stop in a chat saved without the interruption",
    cut: { error: AIOperationStatus.Aborted },
    steps: [processing, docsLookup()],
    mark: "banner",
    states: ["open", "done", "open"],
    reasons: ["Not finished"],
  },
  {
    label: "a lost connection while a tool runs",
    cut: lostConnection,
    steps: [processing, docsLookup()],
    mark: "banner",
    states: ["failed", "done", "open"],
    reasons: ["Not finished"],
  },
  {
    label: "a lost connection after a finished tool while an earlier one runs",
    cut: lostConnection,
    steps: [processing, docsLookup(), answerText(4), agentTool({ endedAt: 7 })],
    mark: "banner",
    states: ["open", "done", "open", "done"],
    reasons: ["Not finished"],
  },
  {
    label: "nothing: the reply finished while a tool runs",
    steps: [processing, docsLookup(), answerText(4)],
    mark: "none",
    states: ["open", "done", "open"],
    reasons: ["Not finished"],
  },
  {
    label: "nothing: the reply finished with items of its plan left",
    steps: [processing, openPlan, answerText(4)],
    mark: "none",
    states: ["done", "done", "open"],
  },
  {
    label: "a notice after the agent's limit in a thought",
    cut: endedEarly,
    steps: [processing, thought, notice],
    mark: "none",
    states: ["open", "done", "open"],
  },
  {
    label: "a notice after the agent's limit in the text",
    cut: endedEarly,
    steps: [processing, thought, answerText(4), notice],
    mark: "none",
    states: ["done", "done", "done"],
  },
  {
    label: "a notice after the agent's limit with items of its plan left",
    cut: endedEarly,
    steps: [processing, openPlan, answerText(4), notice],
    mark: "none",
    states: ["open", "done", "open"],
  },
  {
    label: "nothing: the reply finished after a thought and a notice",
    steps: [processing, thought, notice],
    mark: "none",
    states: ["done", "done", "done"],
  },
  {
    label: "nothing: the reply finished",
    steps: [processing, finishedDocs, answerText(4)],
    mark: "none",
    states: ["done", "done", "done"],
  },
])(
  "says once that a reply was cut off, apart from how its steps ended: $label",
  ({ cut, steps, content = "", mark, states, reasons = [] }) => {
    // Given a reply that ended this way
    renderComponent(
      <ChatMessages
        messages={[
          { id: "u1", role: "user", timestamp: 0, content: "Explain" },
          {
            id: "a1",
            role: "assistant",
            timestamp: 1,
            content,
            operationHistory: steps,
            ...cut,
          },
        ]}
        onOpenInEditor={vi.fn()}
        onScrollToMessageComplete={vi.fn()}
        isOperationInProgress={false}
        isStreaming={false}
      />,
    )
    const reply = getHook("chat-message-assistant")

    // Then one mark says that it was cut off: the row, or the error banner
    expect(within(reply).queryAllByText(/Interrupted/)).toHaveLength(
      mark === "row" ? 1 : 0,
    )
    expect(queryHook("assistant-interrupted") !== null).toBe(mark === "row")
    expect(queryHook("chat-message-error") !== null).toBe(mark === "banner")
    expect(
      within(reply).queryByRole("img", { name: "Interrupted", hidden: true }),
    ).not.toBeInTheDocument()

    // And each step keeps its own outcome, in its icon and in words
    const icons = Array.from(
      reply.querySelectorAll('[data-hook^="assistant-mode-"] [data-state]'),
    )
    expect(icons.map((icon) => icon.getAttribute("data-state"))).toEqual(states)
    const shown = within(reply)
      .queryAllByRole("status", { hidden: true })
      .filter((element) => element !== queryHook("assistant-interrupted"))
      .map((element) => element.textContent)
    expect(shown).toEqual(reasons)
    if (reasons.includes("Not finished"))
      expect(
        reply.querySelector(
          '[data-hook="assistant-mode-investigating-docs"] [role="img"]',
        ),
      ).toHaveAccessibleName("Not finished")
  },
)

it.each<{
  label: string
  question?: Partial<ConversationMessage>
  after?: ConversationMessage[]
  isAnswering?: boolean
  isOutdated?: boolean
  marked: boolean
}>([
  {
    label: "the agent received the last question",
    question: { receivedBy: ["agent-session:1"] },
    marked: true,
  },
  {
    label: "the user decided on a suggestion after the last question",
    question: { receivedBy: ["agent-session:1"] },
    after: [
      {
        id: "note",
        role: "user",
        timestamp: 3,
        content: "User accepted",
        hideFromUI: true,
      },
    ],
    marked: true,
  },
  {
    label: "the last question was a quick action",
    question: {
      receivedBy: ["agent-session:1"],
      displayType: "schema_explain_request",
    },
    marked: true,
  },
  {
    label: "the last question did not reach the agent",
    question: { receivedBy: [] },
    marked: false,
  },
  { label: "nothing says who got the last question", marked: false },
  {
    label: "an answer runs",
    question: { receivedBy: ["agent-session:1"] },
    isAnswering: true,
    marked: false,
  },
  {
    label: "another tab saved the chat since",
    question: { receivedBy: ["agent-session:1"] },
    isOutdated: true,
    marked: false,
  },
  {
    label: "the question has an answer",
    question: { receivedBy: ["agent-session:1"] },
    after: [
      { id: "a2", role: "assistant", timestamp: 3, content: "The answer" },
    ],
    marked: false,
  },
])(
  "shows whether the answer to a chat's last question was cut off: $label",
  ({ question, after = [], isAnswering = false, isOutdated, marked }) => {
    // Given a saved chat with this ending, and a command's note below it
    renderComponent(
      <ChatMessages
        messages={[
          {
            id: "u1",
            role: "user",
            timestamp: 0,
            content: "Hello",
            receivedBy: ["agent-session:1"],
          },
          { id: "a1", role: "assistant", timestamp: 1, content: "Hello there" },
          {
            id: "u2",
            role: "user",
            timestamp: 2,
            content: "Create a chart",
            ...question,
          },
          ...after,
        ]}
        commandNotes={[
          {
            id: "note",
            command: "/model",
            text: "The model did not change.",
            error: false,
            afterMessageId: "u2",
          },
        ]}
        onOpenInEditor={vi.fn()}
        onScrollToMessageComplete={vi.fn()}
        isOperationInProgress={isAnswering}
        isOutdated={isOutdated}
        isStreaming={isAnswering}
      />,
    )

    // Then only a question that was cut off has the mark, right below it
    const marks = document.querySelectorAll(
      '[data-hook="assistant-interrupted"]',
    )
    expect(marks).toHaveLength(marked ? 1 : 0)
    if (marked) {
      expect(marks[0]).toHaveTextContent("Interrupted")
      const questions = document.querySelectorAll(
        '[data-hook="chat-message-user"]',
      )
      expect(marks[0].previousElementSibling).toBe(questions[1])
    }
    expect(queryHook("retry-button")).not.toBeInTheDocument()
  },
)
