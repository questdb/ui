// @vitest-environment jsdom
import React, { useState } from "react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { getHook, queryHook, renderComponent } from "../../../test/component"
import {
  AIOperationStatus,
  useAIStatus,
} from "../../../providers/AIStatusProvider"
import { LOCAL_AGENT_MODEL } from "../../../utils/localAgent/localAgentModel"
import { Button } from "../../../components"
import { LocalAgentContext } from "../../../utils/localAgent/LocalAgentContext"
import type {
  LocalAgentChannel,
  LocalAgentSnapshot,
} from "../../../utils/localAgent/localAgentChannel"
import type { AgentQuestionMessage } from "../../../utils/localAgent/protocol"
import { EXPECTED_MCP_VERSION } from "../../../utils/mcp/protocolVersion"
import type { EffortControl } from "./ComposerControls/modelOptions"
import {
  ChatInput,
  getQueueHold,
  getQueueRow,
  type ChatQueue,
  type QueuedEntry,
  type QueueRowFacts,
} from "./ChatInput"

let composerEffort: EffortControl | null = null

vi.mock("react-redux", () => ({ useSelector: () => [] }))
vi.mock("../../../providers/AIStatusProvider", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../providers/AIStatusProvider")
  >()),
  useAIStatus: vi.fn(),
}))
vi.mock("./ComposerControls", () => ({ ComposerControls: () => null }))
vi.mock("./ComposerControls/useComposerModel", () => ({
  useComposerModel: () => ({
    effort: composerEffort,
    usesAgent: useAIStatus().currentModel === LOCAL_AGENT_MODEL,
  }),
}))

const configure = (
  status: AIOperationStatus | null,
  currentModel: string,
  overrides: Partial<ReturnType<typeof useAIStatus>> = {},
) =>
  vi.mocked(useAIStatus).mockReturnValue({
    status,
    currentModel,
    aiAssistantSettings: {},
    getOperationSignal: () => new AbortController().signal,
    ...overrides,
  } as ReturnType<typeof useAIStatus>)

const fakeChannel = (
  id: string,
  model?: {
    id: string
    current: string
    choices: { value: string; name: string }[]
  },
  options?: { label?: string; sessionId?: string },
) => {
  const info = { id, label: options?.label ?? id }
  const snapshot = {
    info,
    state: "ready",
    acceptsImages: true,
    config: { model },
    questions: [],
    commands: [{ name: "summary", description: "Summarize", hint: null }],
  }
  return {
    info,
    ...(options?.sessionId && { sessionId: options.sessionId }),
    getSnapshot: () => snapshot,
    isTransportReady: () => true,
    subscribe: () => () => undefined,
  } as unknown as LocalAgentChannel
}

const renderInput = (
  initial: LocalAgentChannel | null = null,
  onCommandNote?: React.ComponentProps<typeof ChatInput>["onCommandNote"],
  extraProps?: Partial<React.ComponentProps<typeof ChatInput>>,
  initialQueue: ChatQueue = {},
) => {
  let submitted: ChatQueue = initialQueue
  const Input = ({
    channel,
    id,
  }: {
    channel: LocalAgentChannel | null
    id: string
  }) => {
    const [queue, setQueueState] = useState<ChatQueue>(initialQueue)
    submitted = queue
    return (
      <LocalAgentContext.Provider value={channel}>
        <Button>Outside chat</Button>
        <ChatInput
          key={id}
          conversationId={id}
          localAgentTransportReady={channel !== null}
          queue={queue}
          setQueue={(update) => {
            const next = update(submitted)
            if (next === submitted) return false
            submitted = next
            setQueueState(next)
            return true
          }}
          onCommandNote={onCommandNote}
          onContextClick={vi.fn()}
          {...extraProps}
        />
      </LocalAgentContext.Provider>
    )
  }
  const view = renderComponent(<Input channel={initial} id="c1" />)
  return {
    submitted: (id = "c1") => submitted[id],
    rerender: (channel = initial, id = "c1") =>
      view.rerender(<Input channel={channel} id={id} />),
  }
}

it("keeps a queued agent command an API model cannot run, until the user edits it", async () => {
  // Given a command queued for the agent
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
  const view = renderInput(fakeChannel("original"))
  await userEvent.type(getHook("chat-input-textarea"), "/summary{Enter}")
  const entry = view.submitted()

  // When an API model is selected, and the composer remounts
  configure(null, "openai:gpt-5-mini")
  view.rerender(null, "c2")
  view.rerender(null, "c1")

  // Then the command waits, saying why
  expect(view.submitted()).toBe(entry)
  expect(getHook("chat-queued-message")).toHaveTextContent(
    "The selected model does not have this command. Edit or remove it.",
  )
  expect(getHook("chat-input-textarea")).toHaveValue("")

  await userEvent.click(screen.getByRole("button", { name: "Edit" }))
  expect(view.submitted()).toBeUndefined()
  expect(queryHook("chat-queued-message")).not.toBeInTheDocument()
  expect(getHook("chat-input-textarea")).toHaveValue("/summary")
})

it("cannot send now, or add to, a queued image an API model does not read", async () => {
  // Given an image queued for the agent
  const steerOperation = vi.fn()
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL, { steerOperation })
  const agent = fakeChannel("agent")
  const view = renderInput(agent)
  const input = getHook("chat-input-textarea")
  await userEvent.upload(
    getHook("chat-attach-image-input"),
    new File(["chart"], "chart.png", { type: "image/png" }),
  )
  await screen.findByRole("img", { name: "Attachment 1" })
  await userEvent.type(input, "Explain it{Enter}")
  const entry = view.submitted()

  // When an API model is selected
  configure(AIOperationStatus.Processing, "openai:gpt-5-mini", {
    steerOperation,
  })
  view.rerender()

  // Then neither Send now nor a new message moves it
  expect(getHook("chat-queued-message")).toHaveTextContent(
    "The selected model does not read images. Edit or remove this message.",
  )
  expect(getHook("chat-queued-send-now")).toBeDisabled()
  await userEvent.type(input, "New draft{Enter}")
  await userEvent.keyboard("{Control>}{Enter}{/Control}")
  expect(steerOperation).not.toHaveBeenCalled()
  expect(view.submitted()).toBe(entry)
  expect(input).toHaveValue("New draft")
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Edit or remove the queued message before sending.",
  )

  // And it can go once the agent is selected again
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL, { steerOperation })
  view.rerender()
  expect(queryHook("chat-attach-error")).not.toBeInTheDocument()
  await userEvent.click(getHook("chat-queued-send-now"))
  expect(steerOperation).toHaveBeenCalledOnce()
})

let originalScrollIntoView: PropertyDescriptor | undefined

beforeEach(() => {
  // jsdom has no list scrolling; only exercise composer behavior.
  originalScrollIntoView = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollIntoView",
  )
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  })
  composerEffort = null
})

it("joins messages sent during a reply into the queued one, text and images in order", async () => {
  // Given a reply in progress and a queued text message
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
  const view = renderInput(fakeChannel("agent"))
  const user = userEvent.setup()
  const input = getHook("chat-input-textarea")
  const attach = async (name: string, count: number) => {
    await user.upload(
      getHook("chat-attach-image-input"),
      new File([name], `${name}.png`, { type: "image/png" }),
    )
    await screen.findByRole("img", { name: `Attachment ${count}` })
  }
  await user.type(input, "first{Enter}")

  // When a message with an image follows, then an image-only one
  await attach("chart", 1)
  await user.type(input, "second{Enter}")
  await attach("table", 1)
  await user.click(screen.getByRole("button", { name: "Queue message" }))

  // Then one queued message holds both texts and both images, oldest first
  expect(view.submitted()).toMatchObject({
    text: "first\n\nsecond",
    images: [
      { mimeType: "image/png", data: btoa("chart") },
      { mimeType: "image/png", data: btoa("table") },
    ],
  })
  expect(getHook("chat-queued-message")).toHaveTextContent("2 images")
  expect(input).toHaveValue("")
})

it("keeps a native slash command as a draft while an earlier message is queued", async () => {
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
  const view = renderInput(fakeChannel("agent"))
  const input = getHook("chat-input-textarea")
  await userEvent.type(input, "Explain the sample{Enter}")
  const first = view.submitted()
  await userEvent.type(input, "/sum")
  await userEvent.click(await screen.findByRole("option", { name: /summary/ }))
  expect(view.submitted()).toBe(first)
  expect(input).toHaveValue("/summary")
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Agent commands must send separately",
  )
})

it("keeps a draft agent command separate from an ordinary queue on Edit and Stop", async () => {
  // Given an agent command that cannot join an earlier message
  const reply = new AbortController()
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL, {
    getOperationSignal: () => reply.signal,
    abortOperation: () => reply.abort(),
  })
  const view = renderInput(fakeChannel("agent"))
  const input = getHook("chat-input-textarea")
  await userEvent.type(
    input,
    "Explain the sample{Enter}/summary formatting{Enter}",
  )

  // When the user tries Edit and then stops the answer
  const edit = screen.getByRole("button", { name: "Edit" })
  await userEvent.click(edit)
  expect(input).toHaveValue("/summary formatting")
  expect(edit).toBeDisabled()
  await userEvent.click(getHook("chat-stop-button"))
  configure(null, LOCAL_AGENT_MODEL)
  view.rerender()

  // Then neither recovery path merges the text, and the command can still be sent alone
  expect(view.submitted()).toMatchObject({
    text: "Explain the sample",
    holdReason: "stopped",
  })
  expect(input).toHaveValue("/summary formatting")
  await userEvent.click(
    screen.getByRole("button", { name: "Remove queued message" }),
  )
  await userEvent.click(screen.getByRole("button", { name: "Send message" }))
  expect(view.submitted()).toMatchObject({
    text: "/summary formatting",
    agentCommand: true,
  })
})

it("does not append ordinary text to a native slash command in the queue", async () => {
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
  const view = renderInput(fakeChannel("agent"))
  const input = getHook("chat-input-textarea")
  await userEvent.type(input, "/summary{Enter}")
  expect(view.submitted()).toMatchObject({
    text: "/summary",
    agentCommand: true,
  })
  await userEvent.type(input, "Explain the sample{Enter}")
  expect(view.submitted()).toMatchObject({
    text: "/summary",
    agentCommand: true,
  })
  expect(input).toHaveValue("Explain the sample")
})

it.each(["text", "image"])(
  "keeps queued command Edit separate from a draft with %s",
  async (draft) => {
    configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
    const view = renderInput(fakeChannel("agent"))
    const user = userEvent.setup()
    const input = getHook("chat-input-textarea")
    await user.type(input, "/summary{Enter}")
    const queued = view.submitted()
    if (draft === "text") await user.type(input, "Separate draft")
    else {
      await user.upload(
        getHook("chat-attach-image-input"),
        new File(["sample"], "draft.png", { type: "image/png" }),
      )
      await screen.findByRole("img", { name: "Attachment 1" })
    }

    await user.click(screen.getByRole("button", { name: "Edit" }))
    expect(view.submitted()).toBe(queued)
    expect(getHook("chat-queued-message")).toHaveTextContent(
      "then choose Edit again to restore the queued command",
    )
    if (draft === "text") {
      expect(input).toHaveValue("Separate draft")
      await user.clear(input)
    } else {
      expect(input).toHaveValue("")
      expect(screen.getByRole("img", { name: "Attachment 1" })).toBeVisible()
      await user.click(screen.getByRole("button", { name: "Remove image 1" }))
    }
    await user.click(screen.getByRole("button", { name: "Edit" }))
    expect(view.submitted()).toBeUndefined()
    expect(input).toHaveValue("/summary")
    expect(input).toHaveFocus()
    expect(queryHook("chat-image-attachments")).not.toBeInTheDocument()
  },
)

const mixedClipboard = () =>
  ({
    items: [
      {
        kind: "file",
        type: "image/png",
        getAsFile: () =>
          new File(["sample"], "chart.png", { type: "image/png" }),
      },
    ],
    getData: (type: string) =>
      ["text/plain", "text"].includes(type) ? "row counts" : "",
  }) as unknown as DataTransfer

it.each(["API model", "text-only agent"])(
  "inserts mixed-paste text at the selection for a %s",
  async (model) => {
    const channel = fakeChannel("agent")
    channel.getSnapshot().acceptsImages = false
    configure(
      null,
      model === "API model" ? "openai:gpt-5-mini" : LOCAL_AGENT_MODEL,
    )
    renderInput(channel)
    const user = userEvent.setup()
    const input = getHook("chat-input-textarea") as HTMLTextAreaElement
    await user.type(input, "Show chart here")
    input.setSelectionRange(5, 10)
    await user.paste(mixedClipboard())
    expect(input).toHaveValue("Show row counts here")
    expect(queryHook("chat-image-attachments")).not.toBeInTheDocument()
    expect(queryHook("chat-attach-error")).not.toBeInTheDocument()
  },
)

it("attaches the image rather than inserting mixed-paste text for an image-capable agent", async () => {
  configure(null, LOCAL_AGENT_MODEL)
  renderInput(fakeChannel("agent"))
  const user = userEvent.setup()
  const input = getHook("chat-input-textarea")
  await user.type(input, "Existing draft")
  await user.paste(mixedClipboard())
  expect(await screen.findByRole("img", { name: "Attachment 1" })).toBeVisible()
  expect(input).toHaveValue("Existing draft")
})

it("inserts mixed-paste text at the selection when the image slots are full", async () => {
  configure(null, LOCAL_AGENT_MODEL)
  renderInput(fakeChannel("agent"))
  const user = userEvent.setup()
  await user.upload(
    getHook("chat-attach-image-input"),
    Array.from(
      { length: 4 },
      (_, index) =>
        new File([`sample ${index}`], `chart-${index}.png`, {
          type: "image/png",
        }),
    ),
  )
  await screen.findByRole("img", { name: "Attachment 4" })
  const sources = () =>
    screen
      .getAllByRole("img", { name: /Attachment \d/ })
      .map((img) => img.getAttribute("src"))
  const original = sources()
  const input = getHook("chat-input-textarea") as HTMLTextAreaElement
  await user.type(input, "Show chart here")
  input.setSelectionRange(5, 10)
  await user.paste(mixedClipboard())
  expect(input).toHaveValue("Show row counts here")
  expect(sources()).toEqual(original)
  expect(queryHook("chat-attach-error")).not.toBeInTheDocument()
})

const renderQuestions = (...ids: string[]) => {
  // Stop cancels the turn, and the channel clears its questions.
  let stopTurn = () => {}
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL, {
    abortOperation: () => stopTurn(),
  })
  const questionFor = (requestId: string): AgentQuestionMessage => ({
    v: EXPECTED_MCP_VERSION,
    type: "agent_question",
    requestId,
    conversationId: "c1",
    message: "Choose a display style",
    fields: [
      {
        id: "style",
        kind: "choice",
        title: null,
        prompt: null,
        options: [{ value: "compact", label: "Compact", description: null }],
        multiple: false,
        required: true,
        otherFieldId: null,
      },
    ],
  })
  let snapshot: LocalAgentSnapshot = {
    ...fakeChannel("agent").getSnapshot(),
    questions: ids.map(questionFor),
  }
  let listener: (() => void) | undefined
  const answerQuestion = vi.fn<
    Parameters<LocalAgentChannel["answerQuestion"]>,
    boolean
  >((requestId) => {
    snapshot = {
      ...snapshot,
      questions: snapshot.questions.filter(
        (pending) => pending.requestId !== requestId,
      ),
    }
    listener?.()
    return true
  })
  const channel = {
    getSnapshot: () => snapshot,
    isTransportReady: () => true,
    subscribe: (notify: () => void) => {
      listener = notify
      return () => {
        listener = undefined
      }
    },
    answerQuestion,
  } as unknown as LocalAgentChannel
  stopTurn = () => {
    snapshot = { ...snapshot, questions: [] }
    listener?.()
  }
  renderInput(channel)
  const ask = (requestId: string) =>
    act(() => {
      snapshot = { ...snapshot, questions: [questionFor(requestId)] }
      listener?.()
    })
  return { answer: answerQuestion, ask }
}

it.each(["answer", "skip"])(
  "focuses the next question, then the composer after keyboard %s",
  async (action) => {
    const { answer } = renderQuestions("first", "last")
    const user = userEvent.setup()
    act(() => getHook("chat-question-option").focus())
    await user.keyboard("{Enter}")
    expect(answer).toHaveBeenLastCalledWith("first", { style: "compact" })
    expect(document.getElementById("question-last")).toHaveFocus()
    expect(queryHook("chat-input-textarea")).not.toBeInTheDocument()

    const skip = action === "skip"
    act(() =>
      getHook(skip ? "chat-question-skip" : "chat-question-option").focus(),
    )
    await user.keyboard("{Enter}")
    expect(answer).toHaveBeenLastCalledWith(
      "last",
      skip ? null : { style: "compact" },
    )
    const input = getHook("chat-input-textarea")
    expect(input).toHaveFocus()
    await user.keyboard("Follow-up")
    expect(input).toHaveValue("Follow-up")
  },
)

it("keeps the height a question needs, and shrinks only what scrolls inside", () => {
  // Given the composer beside a transcript that can scroll
  const { ask } = renderQuestions()
  const textarea = getHook("chat-input-textarea")
  const composer = textarea.closest<HTMLElement>('[class*="InputContainer"]')!
  const flexShrink = (element: Element) => getComputedStyle(element).flexShrink

  // Then a draft taller than its share scrolls in its text field
  expect(flexShrink(composer)).toBe("0")
  expect(flexShrink(textarea)).toBe("1")
  expect(getComputedStyle(textarea).overflowY).toBe("auto")

  // And a question keeps its height too: past its share, its options scroll
  // between the title with Stop and the buttons
  ask("only")
  const card = getHook("chat-question-card")
  expect(card.parentElement).toBe(composer)
  expect(flexShrink(composer)).toBe("0")
  const [header, body, footer] = Array.from(card.children)
  expect(header).toContainElement(getHook("chat-question-stop"))
  expect(footer).toContainElement(getHook("chat-question-skip"))
  expect([header, footer].map(flexShrink)).toEqual(["0", "0"])
  expect(body).toContainElement(getHook("chat-question-option"))
  expect(getComputedStyle(body).overflowY).toBe("auto")
})

it("does not answer a question with a number typed into the composer", async () => {
  // Given the user types a follow-up while the agent works
  const { answer, ask } = renderQuestions()
  const user = userEvent.setup()
  await user.type(getHook("chat-input-textarea"), "Show the top ")

  // When a question replaces the composer and the user types on
  ask("only")
  await user.keyboard("1")

  // Then the question stays open
  expect(answer).not.toHaveBeenCalled()
  expect(getHook("chat-question-option")).toBeInTheDocument()
})

it("does not steal focus from outside the chat when the last question is dismissed", () => {
  renderQuestions("last")
  const outside = screen.getByRole("button", { name: "Outside chat" })
  act(() => outside.focus())
  // Dispatch a click without moving focus off the external control.
  fireEvent.click(getHook("chat-question-skip"))
  expect(getHook("chat-input-textarea")).toBeEnabled()
  expect(outside).toHaveFocus()
})

it("returns focus to the composer when Stop removes a question", async () => {
  renderQuestions("last")
  const user = userEvent.setup()
  act(() => getHook("chat-question-stop").focus())
  await user.keyboard("{Enter}")
  expect(queryHook("chat-question-option")).not.toBeInTheDocument()
  expect(getHook("chat-input-textarea")).toHaveFocus()
})

it("does not send on the Enter that confirms an IME candidate", async () => {
  configure(null, "openai:gpt-5")
  const { submitted } = renderInput()
  const input = getHook("chat-input-textarea")
  await userEvent.type(input, "Explain this")
  fireEvent.keyDown(input, { key: "Enter", isComposing: false, keyCode: 229 })
  expect(submitted()).toBeUndefined()
  expect(input).toHaveValue("Explain this")
  await userEvent.keyboard("{Enter}")
  expect(submitted()).toMatchObject({ text: "Explain this" })
})

it("offers Queue for an image-only draft during a reply", async () => {
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
  const view = renderInput(fakeChannel("agent"))
  await userEvent.upload(
    getHook("chat-attach-image-input"),
    new File(["sample"], "reading.png", { type: "image/png" }),
  )
  await screen.findByRole("button", { name: "Remove image 1" })
  await userEvent.click(screen.getByRole("button", { name: "Queue message" }))
  expect(getHook("chat-queued-message")).toHaveTextContent("1 image")
  expect(view.submitted()?.images).toHaveLength(1)
})

it("preserves an image draft when adding it would exceed the queued limit", async () => {
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
  renderInput(fakeChannel("agent"))
  const picker = getHook("chat-attach-image-input")
  const upload = (count: number) =>
    userEvent.upload(
      picker,
      Array.from(
        { length: count },
        (_, i) =>
          new File(["sample"], `reading-${i}.png`, { type: "image/png" }),
      ),
    )
  await upload(3)
  await screen.findByRole("button", { name: "Remove image 3" })
  await userEvent.click(screen.getByRole("button", { name: "Queue message" }))
  await upload(2)
  await screen.findByRole("button", { name: "Remove image 2" })
  await userEvent.click(screen.getByRole("button", { name: "Queue message" }))
  expect(getHook("chat-queued-message")).toHaveTextContent("3 images")
  expect(
    screen.getByRole("button", { name: "Remove image 2" }),
  ).toBeInTheDocument()
  expect(screen.getByText(/a message takes up to 4 images/i)).toBeVisible()

  const edit = screen.getByRole("button", { name: "Edit" })
  expect(edit).toBeDisabled()
  expect(getHook("chat-queued-message")).toHaveTextContent(
    /Remove draft images before editing/,
  )
  await userEvent.click(getHook("chat-input-textarea"))
  await userEvent.keyboard("{ArrowUp}")
  expect(getHook("chat-queued-message")).toHaveTextContent("3 images")
  expect(
    screen.queryByRole("button", { name: "Remove image 3" }),
  ).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Remove image 2" }))
  await userEvent.click(edit)
  expect(queryHook("chat-queued-message")).not.toBeInTheDocument()
  expect(
    screen.getByRole("button", { name: "Remove image 4" }),
  ).toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Queue message" }))
  expect(getHook("chat-queued-message")).toHaveTextContent("4 images")
})

it("keeps attached images in a draft rather than sending without them", async () => {
  configure(null, LOCAL_AGENT_MODEL)
  const view = renderInput(fakeChannel("agent"))
  await userEvent.upload(
    getHook("chat-attach-image-input"),
    new File(["sample"], "reading.png", { type: "image/png" }),
  )
  await screen.findByRole("button", { name: "Remove image 1" })
  configure(null, "openai:gpt-5-mini")
  view.rerender()

  await userEvent.type(getHook("chat-input-textarea"), "What is shown?{Enter}")

  expect(view.submitted()).toBeUndefined()
  expect(getHook("chat-image-attachments")).toBeInTheDocument()
  expect(getHook("chat-input-textarea")).toHaveValue("What is shown?")
  expect(screen.getByText(/remove the attachments/)).toBeVisible()
})

afterEach(() => {
  if (originalScrollIntoView) {
    Object.defineProperty(
      Element.prototype,
      "scrollIntoView",
      originalScrollIntoView,
    )
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView")
  }
  vi.restoreAllMocks()
})

const holdAttachment = (source: "picker" | "paste" | "drop" = "picker") => {
  const readers: FileReader[] = []
  vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
    this: FileReader,
  ) {
    readers.push(this)
  })
  if (source === "picker") {
    fireEvent.change(getHook("chat-attach-image-input"), {
      target: {
        files: [new File(["sample"], "reading.png", { type: "image/png" })],
      },
    })
  } else if (source === "paste") {
    fireEvent.paste(getHook("chat-input-textarea"), {
      clipboardData: mixedClipboard(),
    })
  } else {
    fireEvent.drop(getHook("chat-input-textarea"), {
      dataTransfer: mixedClipboard(),
    })
  }
  return () =>
    act(async () => {
      await Promise.resolve()
      const [reader] = readers
      Object.defineProperty(reader, "result", {
        value: "data:image/png;base64,c2FtcGxl",
      })
      reader.dispatchEvent(new Event("load"))
    })
}

it.each(["picker", "paste", "drop"] as const)(
  "resizes the draft without taking focus when an image from %s finishes loading",
  async (source) => {
    // Given an image is still being read in the same conversation
    configure(null, LOCAL_AGENT_MODEL)
    renderInput(fakeChannel("agent"))
    const input = screen.getByRole("textbox", {
      name: "Chat with AI assistant",
    })
    // jsdom has no layout. Supply the two-line draft's heights with and without the strip.
    Object.defineProperty(input, "scrollHeight", {
      get: () => (queryHook("chat-image-attachments") ? 116 : 80),
    })
    fireEvent.change(input, { target: { value: "First\nSecond" } })
    expect(input.style.height).toBe("80px")
    if (source === "paste") await userEvent.click(input)
    const finish = holdAttachment(source)
    expect(input).toHaveFocus()

    // When the user moves to another control before the read completes
    const outside = screen.getByRole("button", { name: "Outside chat" })
    await userEvent.click(outside)
    await finish()

    // Then the unchanged draft grows and shrinks without redirecting keyboard input
    expect(screen.getByRole("img", { name: "Attachment 1" })).toBeVisible()
    expect(outside).toHaveFocus()
    expect(input.style.height).toBe("116px")
    await userEvent.click(
      screen.getByRole("button", { name: "Remove image 1" }),
    )
    expect(input.style.height).toBe("80px")
    expect(input).toHaveValue("First\nSecond")
  },
)

it("blocks Send and both Enter shortcuts until the attachment is ready", async () => {
  configure(null, LOCAL_AGENT_MODEL)
  const { submitted } = renderInput(fakeChannel("agent"))
  await userEvent.type(getHook("chat-input-textarea"), "Read this chart")
  const finish = holdAttachment()
  const send = screen.getByRole("button", { name: "Send message" })
  expect(send).toBeDisabled()
  await userEvent.keyboard("{Enter}{Control>}{Enter}{/Control}")
  expect(submitted()).toBeUndefined()
  await finish()
  await userEvent.click(send)
  expect(submitted()).toMatchObject({
    text: "Read this chart",
    images: [{ mimeType: "image/png", data: "c2FtcGxl" }],
  })
})

it("allows the native text paste while an earlier image is still loading", async () => {
  configure(null, LOCAL_AGENT_MODEL)
  renderInput(fakeChannel("agent"))
  const finish = holdAttachment()
  const clipboardImage = new File(["sample"], "clipboard.png", {
    type: "image/png",
  })
  const textarea = getHook("chat-input-textarea")
  const clipboardData = {
    items: [
      {
        kind: "file",
        type: clipboardImage.type,
        getAsFile: () => clipboardImage,
      },
    ],
    getData: () => "Caption from the clipboard",
  }
  // jsdom does not perform the default insertion; assert the event is not cancelled.
  expect(fireEvent.paste(textarea, { clipboardData })).toBe(true)
  expect(
    fireEvent.paste(textarea, {
      clipboardData: { ...clipboardData, getData: () => "" },
    }),
  ).toBe(false)
  expect(screen.getByRole("alert")).toHaveTextContent(/finish reading/)
  await finish()
  expect(screen.getAllByRole("button", { name: /Remove image/ })).toHaveLength(
    1,
  )
})

it("does not steer a queued message while reading the current draft image", async () => {
  const steerOperation = vi.fn()
  configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL, { steerOperation })
  const { submitted } = renderInput(fakeChannel("agent"))
  await userEvent.type(getHook("chat-input-textarea"), "Follow-up{Enter}")
  const finish = holdAttachment()
  const sendNow = getHook("chat-queued-send-now")
  expect(sendNow).toBeDisabled()
  await userEvent.click(sendNow)
  await userEvent.keyboard("{Control>}{Enter}{/Control}")
  expect(steerOperation).not.toHaveBeenCalled()
  expect(submitted()?.text).toBe("Follow-up")
  await finish()
  expect(sendNow).toBeEnabled()
})

it("clears the composer on conversation change and discards a late attachment read", async () => {
  configure(null, LOCAL_AGENT_MODEL)
  const view = renderInput(fakeChannel("agent"))
  await userEvent.upload(
    getHook("chat-attach-image-input"),
    new File(["sample"], "reading.png", { type: "image/png" }),
  )
  await screen.findByRole("button", { name: "Remove image 1" })
  await userEvent.type(getHook("chat-input-textarea"), "Previous draft")
  const finish = holdAttachment()
  view.rerender(undefined, "c2")
  expect(getHook("chat-input-textarea")).toHaveValue("")
  expect(queryHook("chat-image-attachments")).not.toBeInTheDocument()
  await userEvent.type(getHook("chat-input-textarea"), "New draft")
  await finish()
  expect(queryHook("chat-image-attachments")).not.toBeInTheDocument()
  await userEvent.keyboard("{Enter}")
  expect(view.submitted("c2")).toMatchObject({ text: "New draft", images: [] })
})

it("prevents navigation and shows an alert when a non-image file is dropped", async () => {
  // Given an image-capable agent and a non-image file drop
  configure(null, LOCAL_AGENT_MODEL)
  renderInput(fakeChannel("agent"))
  const textarea = getHook("chat-input-textarea")
  const sqlFile = new File(["SELECT 1"], "query.sql", { type: "text/plain" })

  // When a non-image file (or an empty Files drag) is dropped on the composer
  const emptyFilesNotPrevented = fireEvent.drop(textarea, {
    dataTransfer: { types: ["Files"], files: [], items: [] },
  })
  const nonImageNotPrevented = fireEvent.drop(textarea, {
    dataTransfer: {
      types: ["Files"],
      files: [sqlFile],
      items: [{ kind: "file", type: sqlFile.type, getAsFile: () => sqlFile }],
    },
  })

  // Then both drops are cancelled and the unsupported-file alert appears
  expect(emptyFilesNotPrevented).toBe(false)
  expect(nonImageNotPrevented).toBe(false)
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Attach PNG, JPEG, GIF or WebP images.",
  )
})

it.each(["model", "effort"] as const)(
  "dismisses the slash menu and keeps /%s in the draft when chosen while streaming",
  async (command) => {
    // Given an active reply and a model with an effort setting
    configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
    composerEffort = {
      current: "default",
      choices: [{ value: "default", label: "Default" }],
    }
    const onCommandNote = vi.fn()
    const view = renderInput(fakeChannel("agent"), onCommandNote)
    const input = getHook("chat-input-textarea")

    // When the user activates the command from the slash menu
    await userEvent.type(input, `/${command.slice(0, 2)}`)
    expect(screen.getByRole("listbox")).toBeVisible()
    expect(
      screen.getByRole("textbox", { name: "Chat with AI assistant" }),
    ).not.toHaveAttribute("aria-expanded")
    await userEvent.keyboard("{Enter}")

    // Then the menu closes so the error note is visible and the command stays as a draft
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(queryHook("chat-command-menu")).not.toBeInTheDocument()
    expect(input).toHaveValue(`/${command}`)
    expect(onCommandNote).toHaveBeenCalledTimes(1)
    expect(onCommandNote).toHaveBeenCalledWith({
      command: `/${command}`,
      text: `Wait for the answer to finish to change the ${command}.`,
      error: true,
    })
    expect(view.submitted()).toBeUndefined()

    // And pressing Enter again does not reopen the menu or queue the draft as a chat message
    await userEvent.keyboard("{Enter}")
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(input).toHaveValue(`/${command}`)
    expect(view.submitted()).toBeUndefined()
  },
)

it("lays out context badge and image attachments in flex-column flow above the textarea", async () => {
  // Given an image-capable agent with query context and multiple attached images
  configure(null, LOCAL_AGENT_MODEL)
  renderInput(fakeChannel("agent"), undefined, {
    contextSQL: "SELECT * FROM trades",
  })
  await userEvent.upload(
    getHook("chat-attach-image-input"),
    Array.from(
      { length: 4 },
      (_, index) =>
        new File([`chart-${index}`], `chart-${index}.png`, {
          type: "image/png",
        }),
    ),
  )
  await screen.findByRole("img", { name: "Attachment 4" })

  // When inspecting the composer layout elements
  const textarea = getHook("chat-input-textarea")
  const contextContainer = getHook("chat-context-badge").parentElement!
  const attachmentsContainer = getHook("chat-image-attachments").parentElement!
  const wrapper = textarea.parentElement!

  // Then badge and attachments sit in normal flex-column flow above the borderless textarea
  expect(attachmentsContainer.parentElement).toBe(wrapper)
  expect(contextContainer.parentElement).toBe(wrapper)
  expect(
    contextContainer.compareDocumentPosition(attachmentsContainer) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy()
  expect(
    attachmentsContainer.compareDocumentPosition(textarea) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy()

  const wrapperStyle = window.getComputedStyle(wrapper)
  const contextStyle = window.getComputedStyle(contextContainer)
  const attachmentsStyle = window.getComputedStyle(attachmentsContainer)
  const textareaStyle = window.getComputedStyle(textarea)
  expect(wrapperStyle.display).toBe("flex")
  expect(wrapperStyle.flexDirection).toBe("column")
  expect(contextStyle.position).not.toBe("absolute")
  expect(attachmentsStyle.position).not.toBe("absolute")
  expect(textareaStyle.paddingTop).toBe("0.8rem")
  expect(textareaStyle.borderTopWidth).toBe("0px")
})

it.each([
  {
    name: "goes offline",
    channelAfter: () => null,
    reason: "Your agent is offline.",
  },
  {
    name: "stays connected",
    channelAfter: (agent: LocalAgentChannel) => agent,
    reason: "This message was written for your agent.",
  },
])(
  "requires explicit confirmation before sending an agent-queued message to an API model when the agent $name",
  async ({ channelAfter, reason }) => {
    // Given a plain-text message queued while the local agent was selected
    const agent = fakeChannel("agent", undefined, { sessionId: "session-a" })
    configure(null, LOCAL_AGENT_MODEL)
    const view = renderInput(agent)
    await userEvent.type(
      getHook("chat-input-textarea"),
      "Analyze internal salaries{Enter}",
    )
    expect(view.submitted()).toMatchObject({
      text: "Analyze internal salaries",
      queuedForLocalAgent: true,
    })

    // When an API model takes the agent's place
    configure(null, "openai:gpt-5-mini", {
      aiAssistantSettings: {
        providers: {
          openai: {
            apiKey: "mock",
            enabledModels: ["openai:gpt-5-mini"],
            grantSchemaAccess: false,
          },
        },
      },
    })
    view.rerender(channelAfter(agent))

    // Then the queued message says why it is held, names the destination and waits for confirmation
    expect(getHook("chat-queued-message")).toHaveTextContent(
      `${reason} Send with GPT 5 Mini via API, edit, or remove this message.`,
    )
    const confirm = screen.getByRole("button", {
      name: "Send with GPT 5 Mini via API",
    })
    expect(confirm).toBeEnabled()
    expect(confirm).not.toHaveTextContent("↵")

    // And confirming clears the local-agent lock so the message can dispatch via API
    await userEvent.click(confirm)
    expect(view.submitted()).toMatchObject({
      text: "Analyze internal salaries",
      queuedForLocalAgent: false,
    })
  },
)

const baseEntry = (overrides: Partial<QueuedEntry> = {}): QueuedEntry => ({
  text: "Check latest trades",
  images: [],
  agentCommand: false,
  ...overrides,
})

describe("the alert that a draft cannot join the queued message", () => {
  const refusal = "Edit or remove the queued message before sending."
  const alertText = () => queryHook("chat-attach-error")?.textContent ?? null
  const refuse = async () => {
    configure(null, LOCAL_AGENT_MODEL)
    renderInput(fakeChannel("agent"), undefined, undefined, {
      c1: baseEntry({ queuedForLocalAgent: true, holdReason: "failed" }),
    })
    await userEvent.type(
      getHook("chat-input-textarea"),
      "Only for BTC-USD{Enter}",
    )
    expect(alertText()).toBe(refusal)
  }

  it.each(["Edit", "Remove queued message", "Send now"])(
    "goes with that message on %s",
    async (action) => {
      // Given a held message, and a draft that was refused
      await refuse()

      // When
      await userEvent.click(screen.getByRole("button", { name: action }))

      // Then
      expect(alertText()).toBeNull()
    },
  )

  it("leaves an alert about an image alone", async () => {
    // Given a refused draft, and then a file that is not an image
    await refuse()
    fireEvent.drop(getHook("chat-input-textarea"), {
      dataTransfer: {
        types: ["Files"],
        files: [new File(["SELECT 1"], "query.sql", { type: "text/plain" })],
      },
    })
    const imageAlert = "Attach PNG, JPEG, GIF or WebP images."
    await waitFor(() => expect(alertText()).toBe(imageAlert))

    // When
    await userEvent.click(
      screen.getByRole("button", { name: "Remove queued message" }),
    )

    // Then
    expect(alertText()).toBe(imageAlert)
  })

  it("goes when the user removes the image that did not fit", async () => {
    // Given a waiting message with all images it can take, and a draft with one
    configure(AIOperationStatus.Processing, LOCAL_AGENT_MODEL)
    const image = { mimeType: "image/png", data: "c2FtcGxl" } as const
    renderInput(fakeChannel("agent"), undefined, undefined, {
      c1: baseEntry({
        queuedForLocalAgent: true,
        images: [image, image, image, image],
      }),
    })
    await userEvent.upload(
      getHook("chat-attach-image-input"),
      new File(["chart"], "chart.png", { type: "image/png" }),
    )
    const remove = await screen.findByRole("button", { name: "Remove image 1" })
    await userEvent.type(getHook("chat-input-textarea"), "Compare{Enter}")
    expect(alertText()).toMatch(/^A message takes up to 4 images/)

    // When
    await userEvent.click(remove)

    // Then
    expect(alertText()).toBeNull()
  })
})

const abortedSignal = () => {
  const controller = new AbortController()
  controller.abort()
  return controller.signal
}

const queuedAgent = fakeChannel("agent", undefined, {
  label: "Agent A",
}).getSnapshot()
// Until it is ready, an agent reports neither commands nor image support.
const unreported = { commands: [], acceptsImages: false }

// An idle chat with a usable model and an empty draft.
const rowFacts: Omit<QueueRowFacts, "currentModel" | "agent"> = {
  agentSessionId: "session-a",
  destination: "Agent A",
  agentReady: true,
  composerEnabled: true,
  isAnswering: false,
  canSteer: false,
  lastReplyFailed: false,
  canRetry: false,
  draft: {
    isEmpty: true,
    isAgentCommand: false,
    imageCount: 0,
    isReadingImage: false,
  },
}
const onAgent = {
  ...rowFacts,
  currentModel: LOCAL_AGENT_MODEL,
  agent: queuedAgent,
}
const onOtherAgent = {
  ...onAgent,
  agent: { ...queuedAgent, info: { ...queuedAgent.info, label: "Agent B" } },
  agentSessionId: "session-b",
  destination: "Agent B",
}
const agentGone = { agent: null, agentSessionId: null, agentReady: false }
const onApi = {
  ...rowFacts,
  ...agentGone,
  currentModel: "openai:gpt-5-mini",
  destination: "GPT 5 Mini via API",
}
const noModel = {
  ...rowFacts,
  ...agentGone,
  currentModel: null,
  destination: null,
  composerEnabled: false,
}
const answering = { isAnswering: true }
const replyFailed = { lastReplyFailed: true, canRetry: true }
const forAgent = {
  queuedForLocalAgent: true,
  queuedForAgentSessionId: "session-a",
}
const command = { ...forAgent, text: "/summary", agentCommand: true }
const image = {
  ...forAgent,
  images: [{ mimeType: "image/png" as const, data: "eA==" }],
}
const failed = { holdReason: "failed" as const }
const stopped = { holdReason: "stopped" as const }

type QueueRowCase = [
  name: string,
  entry: Partial<QueuedEntry>,
  facts: QueueRowFacts,
  note: string | undefined,
  // The label of an enabled button that sends, or how it is not offered.
  send: string | null,
  // Whether it can be edited, and whether it stays until the user acts.
  but?: { canEdit?: boolean; held?: boolean },
]

it.each<QueueRowCase>([
  // Nothing holds it: it goes when the answer ends
  ["for the API", {}, onApi, undefined, null, { held: false }],
  [
    "for the same agent session",
    forAgent,
    onAgent,
    undefined,
    null,
    { held: false },
  ],
  [
    "while the agent answers",
    forAgent,
    { ...onAgent, ...answering, canSteer: true },
    undefined,
    "steer",
    { held: false },
  ],
  [
    "while the agent reconnects",
    command,
    { ...onAgent, agentReady: false },
    "Waiting for Agent A.",
    null,
    { held: false },
  ],
  [
    "while the agent has not reported its commands",
    command,
    { ...onAgent, agent: { ...queuedAgent, state: "starting", commands: [] } },
    "Waiting for Agent A.",
    null,
  ],
  [
    "image while the agent starts",
    image,
    {
      ...onAgent,
      agent: { ...queuedAgent, state: "starting", ...unreported },
    },
    "Waiting for Agent A.",
    null,
  ],
  [
    "image after the agent failed to start",
    image,
    { ...onAgent, agent: { ...queuedAgent, state: "error", ...unreported } },
    "Agent A is unavailable. Start it again, or edit or remove this message.",
    null,
  ],
  [
    "command after the agent failed to start",
    command,
    { ...onAgent, agent: { ...queuedAgent, state: "error", ...unreported } },
    "Agent A is unavailable. Start it again, or edit or remove this message.",
    null,
  ],
  [
    "image for an agent that reported it reads none, and then failed",
    image,
    {
      ...onAgent,
      agent: {
        ...queuedAgent,
        state: "error",
        ...unreported,
        hasReported: true,
      },
    },
    "The selected model does not read images. Edit or remove this message.",
    null,
  ],
  // Its agent is not the one selected
  [
    "for another agent session",
    forAgent,
    onOtherAgent,
    "A different agent or workspace is connected. Send with Agent B, edit, or remove this message.",
    "Send with Agent B",
  ],
  [
    "for another agent session while a reply runs",
    { ...forAgent, ...failed },
    { ...onOtherAgent, ...answering },
    "A different agent or workspace is connected. Queued message held while this reply finishes.",
    null,
  ],
  [
    "for another agent session, reconnecting",
    forAgent,
    { ...onOtherAgent, agentReady: false },
    "This message was written for a different agent or workspace. Queued message held. Waiting for Agent B.",
    null,
  ],
  [
    "for an offline agent",
    forAgent,
    onApi,
    "Your agent is offline. Send with GPT 5 Mini via API, edit, or remove this message.",
    "Send with GPT 5 Mini via API",
  ],
  [
    "for an offline agent while an API model answers",
    { ...forAgent, ...failed },
    { ...onApi, ...answering },
    "Your agent is offline. Queued message held while this reply finishes.",
    null,
  ],
  [
    "for an offline agent whose reply failed",
    { ...forAgent, ...failed },
    { ...onApi, ...replyFailed },
    "Previous reply failed and your agent is offline. Send with GPT 5 Mini via API, edit, or remove this message.",
    "Send with GPT 5 Mini via API",
  ],
  // The selected model lacks what the message needs
  [
    "command for an API model",
    command,
    onApi,
    "The selected model does not have this command. Edit or remove it.",
    null,
  ],
  [
    "image for an API model",
    image,
    { ...onApi, ...answering },
    "The selected model does not read images. Edit or remove this message.",
    "disabled",
  ],
  // No model can be used, so the composer is disabled
  [
    "with no model",
    forAgent,
    noModel,
    "Your agent is offline. Reconnect your agent or remove this message.",
    null,
    { canEdit: false },
  ],
  [
    "with no model and the agent connected",
    forAgent,
    { ...noModel, agent: queuedAgent },
    "This message was written for your agent. Select your agent or remove this message.",
    null,
    { canEdit: false },
  ],
  [
    "command with no model, beside a draft",
    command,
    { ...noModel, draft: { ...rowFacts.draft, isEmpty: false } },
    "Your agent is offline. Reconnect your agent or remove this message.",
    null,
    { canEdit: false },
  ],
  [
    "image with no model",
    image,
    noModel,
    "Your agent is offline. Reconnect your agent or remove this message.",
    null,
    { canEdit: false },
  ],
  [
    "for the API with no model",
    failed,
    noModel,
    "Queued message held. Select a model or remove it.",
    null,
    { canEdit: false },
  ],
  [
    "stopped, with no model",
    { ...command, ...stopped },
    noModel,
    "Command held. Reconnect your agent to edit it, or remove it.",
    null,
    { canEdit: false },
  ],
  // The reply it waited for failed
  [
    "after a failed reply",
    failed,
    { ...onApi, ...replyFailed },
    "Previous reply failed. Queued message held so you can retry, or send, edit, or remove it.",
    "Send now",
  ],
  [
    "after a failed reply that cannot be retried",
    failed,
    { ...onApi, lastReplyFailed: true },
    "Previous reply failed. Queued message held. Send, edit, or remove it.",
    "Send now",
  ],
  [
    "after a failed reply, reconnecting",
    failed,
    { ...onAgent, lastReplyFailed: true, agentReady: false },
    "Previous reply failed. Queued message held. Waiting for Agent A.",
    null,
  ],
  [
    "after a failed reply, beside a draft command",
    failed,
    { ...onApi, draft: { ...rowFacts.draft, isAgentCommand: true } },
    "Queued message held. Clear the draft command, then choose Edit to restore the queued message.",
    "Send now",
    { canEdit: false },
  ],
  [
    "while a reply follows the failed one",
    failed,
    { ...onApi, ...answering },
    "Queued message held while this reply finishes.",
    null,
  ],
  [
    "once a reply followed the failed one",
    failed,
    onApi,
    "Queued message held. Send, edit, or remove it.",
    "Send now",
  ],
  [
    "once a reply followed the failed one, reconnecting",
    failed,
    { ...onAgent, agentReady: false },
    "Queued message held. Waiting for Agent A.",
    null,
  ],
  [
    "command once a reply followed the failed one, while the agent starts",
    { ...command, ...failed },
    { ...onAgent, agent: { ...queuedAgent, state: "starting", commands: [] } },
    "Command held. Waiting for Agent A.",
    null,
  ],
  // The user stopped the reply it waited for: only Edit brings it back
  [
    "stopped",
    stopped,
    onApi,
    "Queued message held. Choose Edit to restore it, or remove it.",
    null,
  ],
  [
    "cancelled command",
    { ...command, waitingFor: abortedSignal() },
    onAgent,
    "Command held. Choose Edit to restore it, or remove it.",
    null,
  ],
  [
    "cancelled message of an offline agent",
    { ...forAgent, waitingFor: abortedSignal() },
    onApi,
    "Queued message held. Choose Edit to restore it, or remove it.",
    null,
  ],
  [
    "cancelled message with another agent connected",
    { ...forAgent, waitingFor: abortedSignal() },
    onOtherAgent,
    "Queued message held. Choose Edit to restore it, or remove it.",
    null,
  ],
])(
  "says why a queued message waits and offers only what works: %s",
  (_name, entry, facts, note, send, { canEdit = true, held = true } = {}) => {
    // Given a queued entry and the state of the chat
    const queued = baseEntry(entry)

    // When deciding what its row shows
    const row = getQueueRow(queued, facts)

    // Then the reason, the actions and the destination agree
    const shown =
      row.send && (row.send.disabled ? "disabled" : (row.send.label ?? "steer"))
    expect({ note: row.note, send: shown, canEdit: row.canEdit }).toEqual({
      note,
      send,
      canEdit,
    })
    // And it goes by itself only when nothing holds it
    expect(getQueueHold(queued, facts).blocksDispatch).toBe(held)
  },
)

it("holds a local-agent prompt on agent/workspace session mismatch until confirmed", async () => {
  // Given a prompt queued for Agent A
  const agentA = fakeChannel("agent-a", undefined, {
    label: "Agent A",
    sessionId: "session-a",
  })
  const agentB = fakeChannel("agent-b", undefined, {
    label: "Other local agent",
    sessionId: "session-b",
  })
  configure(null, LOCAL_AGENT_MODEL)
  const view = renderInput(agentA)
  const input = getHook("chat-input-textarea")
  await userEvent.type(input, "Prompt for workspace A{Enter}")
  expect(view.submitted()).toMatchObject({
    text: "Prompt for workspace A",
    queuedForLocalAgent: true,
    queuedForAgentSessionId: "session-a",
  })

  // When a different agent or workspace pairs on the same tab
  view.rerender(agentB)

  // Then the message is held, names Agent B, refuses merges, and updates sessionId on confirm
  expect(getHook("chat-queued-message")).toHaveTextContent(
    "A different agent or workspace is connected. Send with Other local agent, edit, or remove this message.",
  )
  await userEvent.type(input, "Extra text for B{Enter}")
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Edit or remove the queued message before sending.",
  )
  expect(view.submitted()?.text).toBe("Prompt for workspace A")

  const confirm = screen.getByRole("button", {
    name: "Send with Other local agent",
  })
  expect(confirm).toBeEnabled()
  await userEvent.click(confirm)
  expect(view.submitted()).toMatchObject({
    text: "Prompt for workspace A",
    queuedForLocalAgent: true,
    queuedForAgentSessionId: "session-b",
  })
})

it("sends a message held after a failed reply only once the user confirms", async () => {
  // Given a message whose earlier reply failed, while a retry runs
  configure(AIOperationStatus.Processing, "openai:gpt-5-mini")
  const view = renderInput(null, undefined, undefined, {
    c1: baseEntry({ text: "Follow-up after retry", holdReason: "failed" }),
  })
  expect(queryHook("chat-queued-send-now")).not.toBeInTheDocument()

  // When the retry ends and the user sends the message
  configure(null, "openai:gpt-5-mini")
  view.rerender(null)
  await userEvent.click(screen.getByRole("button", { name: "Send now" }))

  // Then nothing holds it any more
  expect(view.submitted()).toMatchObject({
    text: "Follow-up after retry",
    queuedForLocalAgent: false,
  })
  expect(view.submitted()?.holdReason).toBeUndefined()
})

it.each([
  {
    name: "promotes cancelled agent command to a durable stop hold",
    currentModel: LOCAL_AGENT_MODEL,
    channel: () => fakeChannel("agent", undefined, { sessionId: "session-a" }),
    entry: () =>
      baseEntry({
        text: "/summary",
        agentCommand: true,
        queuedForLocalAgent: true,
        queuedForAgentSessionId: "session-a",
        waitingFor: abortedSignal(),
      }),
    expected: "stopped",
  },
  {
    name: "promotes offline-fallback hold to a durable stop hold",
    currentModel: "openai:gpt-5-mini",
    channel: () => null,
    entry: () =>
      baseEntry({
        text: "Break down by department.",
        queuedForLocalAgent: true,
        queuedForAgentSessionId: "session-a",
        waitingFor: new AbortController().signal,
      }),
    expected: "stopped",
  },
  {
    name: "promotes session-mismatch hold to a durable stop hold",
    currentModel: LOCAL_AGENT_MODEL,
    channel: () =>
      fakeChannel("agent-b", undefined, {
        label: "Other agent",
        sessionId: "session-b",
      }),
    entry: () =>
      baseEntry({
        text: "Prompt for workspace A",
        queuedForLocalAgent: true,
        queuedForAgentSessionId: "session-a",
        waitingFor: new AbortController().signal,
      }),
    expected: "stopped",
  },
  {
    name: "preserves durable failed hold while clearing waitingFor",
    currentModel: "openai:gpt-5-mini",
    channel: () => null,
    entry: () =>
      baseEntry({
        text: "Follow-up after failure",
        holdReason: "failed",
        waitingFor: new AbortController().signal,
      }),
    expected: "failed",
  },
])(
  "Stop in ChatInput $name",
  async ({ currentModel, channel, entry, expected }) => {
    // Given an active reply and a held queued entry
    const abortOperation = vi.fn()
    configure(AIOperationStatus.Processing, currentModel, { abortOperation })
    const view = renderInput(channel(), undefined, undefined, { c1: entry() })

    // When the user clicks Stop in the composer
    await userEvent.click(getHook("chat-stop-button"))

    // Then the entry carries the expected durable hold with no stale waitingFor
    expect(abortOperation).toHaveBeenCalledOnce()
    expect(view.submitted()?.waitingFor).toBeUndefined()
    expect(view.submitted()?.holdReason).toBe(expected)
  },
)
