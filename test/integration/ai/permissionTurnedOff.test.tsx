// @vitest-environment jsdom
import {
  chatServer,
  fixtures,
  gate,
  getByHook,
  openChat,
  queryByHook,
  renderChat,
  sendMessage,
  settingsWithRead,
} from "./support/chatHarness"
import { expect, it } from "vitest"
import { act, fireEvent, waitFor } from "@testing-library/react"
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
