// @vitest-environment jsdom
import {
  chatServer,
  fixtures,
  gate,
  getByHook,
  openChat,
  queryByHook,
  renderChat,
  seedChat,
  sendMessage,
  settingsWithRead,
} from "./support/chatHarness"
import { expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { getValue, setValue } from "../../../src/utils/localStorage"

const PARTIAL = "Use SAMPLE BY to group by time."
const CANCELLED = "Operation has been cancelled"

const settingsWith = (read: boolean) => {
  const settings = settingsWithRead()
  settings.providers.openai = {
    ...settings.providers.openai!,
    grantSchemaAccess: true,
    read,
  }
  return settings
}

// Streams part of the answer, then holds its end.
const startAnswer = async (read: boolean) => {
  const hold = gate()
  const { body, ...response } = fixtures.createFinalResponse("openai", PARTIAL)
  const events = String(body)
  const end = events.indexOf("event: response.completed")
  const server = chatServer("openai", [
    () =>
      Promise.resolve({
        ...response,
        body: new ReadableStream<Uint8Array>({
          async start(stream) {
            const encoder = new TextEncoder()
            const { signal } = server.requests[0].request
            signal.addEventListener("abort", () =>
              stream.error(new DOMException("Aborted", "AbortError")),
            )
            stream.enqueue(encoder.encode(events.slice(0, end)))
            await hold.promise
            if (signal.aborted) return
            stream.enqueue(encoder.encode(events.slice(end)))
            stream.close()
          },
        }),
      }),
    fixtures.createFinalResponse("openai", "Second reply."),
  ])
  renderChat("openai", undefined, settingsWith(read))
  await openChat()
  await sendMessage("How do I group by time?")
  await waitFor(() =>
    expect(getByHook("chat-message-assistant")).toHaveTextContent(PARTIAL),
  )
  return { hold, server }
}

// The user saves other permissions, here or in another tab.
const savePermissions = (grants: {
  grantSchemaAccess: boolean
  read: boolean
}) =>
  act(async () => {
    const settings = JSON.parse(getValue(StoreKey.AI_ASSISTANT_SETTINGS)) as {
      providers: { openai: object }
    }
    Object.assign(settings.providers.openai, grants)
    const newValue = JSON.stringify(settings)
    setValue(StoreKey.AI_ASSISTANT_SETTINGS, newValue)
    fireEvent(
      window,
      new StorageEvent("storage", {
        key: StoreKey.AI_ASSISTANT_SETTINGS,
        newValue,
      }),
    )
    await Promise.resolve()
  })

// The user resets the provider, or clears all settings in another tab.
const removeSettings = (what: "provider" | "all") =>
  act(async () => {
    const settings = JSON.parse(getValue(StoreKey.AI_ASSISTANT_SETTINGS)) as {
      providers: { openai?: object }
    }
    delete settings.providers.openai
    const newValue = what === "all" ? "" : JSON.stringify(settings)
    setValue(StoreKey.AI_ASSISTANT_SETTINGS, newValue)
    fireEvent(
      window,
      new StorageEvent("storage", {
        key: StoreKey.AI_ASSISTANT_SETTINGS,
        newValue,
      }),
    )
    await Promise.resolve()
  })

it.each(["provider", "all"] as const)(
  "blames no permission when the settings of an answer are removed (%s)",
  async (what) => {
    // Given
    const { hold, server } = await startAnswer(true)

    // When
    await removeSettings(what)

    // Then
    await waitFor(() =>
      expect(getByHook("chat-message-error")).toHaveTextContent(CANCELLED),
    )
    expect(server.requests[0].request.signal.aborted).toBe(true)
    await hold.release()
  },
)

it.each([
  {
    change: "Schema access to None",
    read: false,
    act: () => savePermissions({ grantSchemaAccess: false, read: false }),
    reason: "Schema access was turned off. Retry the request.",
  },
  {
    change: "Read to None",
    read: true,
    act: () => savePermissions({ grantSchemaAccess: false, read: false }),
    reason: "Schema access was turned off. Retry the request.",
  },
  {
    change: "Read to Schema access",
    read: true,
    act: () => savePermissions({ grantSchemaAccess: true, read: false }),
    reason: "Read permission was turned off. Retry the request.",
  },
  {
    change: "nothing, but presses Stop",
    read: true,
    act: () => userEvent.click(getByHook("chat-stop-button")),
    reason: CANCELLED,
  },
])(
  "says why an answer stopped, and offers Retry, when the user changes $change",
  async ({ read, act: change, reason }) => {
    // Given an answer that streams
    const { hold, server } = await startAnswer(read)

    // When
    await change()

    // Then the answer stops, keeps its text and names the reason
    await waitFor(() =>
      expect(getByHook("chat-message-error")).toHaveTextContent(reason),
    )
    expect(server.requests[0].request.signal.aborted).toBe(true)
    expect(getByHook("chat-message-assistant")).toHaveTextContent(PARTIAL)
    await waitFor(() => expect(queryByHook("chat-stop-button")).toBeNull())
    await hold.release()

    // And Retry sends the request again
    await userEvent.click(getByHook("retry-button"))
    await waitFor(
      () =>
        expect(getByHook("chat-messages-container")).toHaveTextContent(
          "Second reply.",
        ),
      { timeout: 5000 },
    )
  },
)

it.each([
  { chat: "an older console saved without schema access", saved: {} },
  {
    chat: "had schema access before",
    saved: { schemaAccess: "granted" as const },
  },
])(
  "tells the user once that a model at None does not get a chat that $chat",
  async ({ saved }) => {
    // Given that chat, and a model whose permissions are None
    const message = { timestamp: 1, readAccess: "restricted" as const }
    await seedChat("Sampling", {
      messages: [
        {
          ...message,
          ...saved,
          id: "question",
          role: "user",
          content: "How do I sample?",
        },
        {
          ...message,
          ...saved,
          id: "answer",
          role: "assistant",
          content: "Use SAMPLE BY.",
        },
      ],
    })
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "First reply."),
      fixtures.createFinalResponse("openai", "Second reply."),
    ])
    const settings = settingsWith(false)
    settings.providers.openai!.grantSchemaAccess = false
    renderChat("openai", undefined, settings)
    await openChat()
    await screen.findByText("Use SAMPLE BY.")

    // When the user asks two follow-ups
    await sendMessage("And per hour?")
    await screen.findByText("First reply.")
    await waitFor(() => expect(getByHook("chat-model-picker")).toBeEnabled())
    vi.setSystemTime(Date.now() + 3000)
    await sendMessage("And per day?")
    await screen.findByText("Second reply.")

    // Then the model gets only those, and its first answer says why
    const requests = server.requests.map(({ body }) => JSON.stringify(body))
    expect(requests).toHaveLength(2)
    expect(requests.join()).not.toContain("How do I sample?")
    expect(requests[1]).toContain("And per hour?")
    expect(getByHook("chat-notice")).toHaveTextContent(
      "GPT 5 Mini can't see your earlier conversation" +
        "Its Schema access permission is off. You can turn it on in Assistant settings.",
    )
    expect(
      getByHook("chat-notice").closest('[data-hook="chat-message-assistant"]'),
    ).toHaveTextContent("First reply.")
  },
)
