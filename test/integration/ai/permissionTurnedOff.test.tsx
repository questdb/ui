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
import { act, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { getValue, setValue } from "../../../src/utils/localStorage"

const PARTIAL = "Use SAMPLE BY to group by time."
const CANCELLED = "Operation has been cancelled"

// Streams part of the answer, then holds its end.
const startAnswer = async () => {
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
  const settings = settingsWithRead()
  settings.providers.openai!.grantSchemaAccess = true
  renderChat("openai", undefined, settings)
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
    const { hold, server } = await startAnswer()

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
    change: "Read to None",
    act: () => savePermissions({ grantSchemaAccess: false, read: false }),
    reason: "Schema access was turned off. Retry the request.",
  },
  {
    change: "Read to Schema access",
    act: () => savePermissions({ grantSchemaAccess: true, read: false }),
    reason: "Read permission was turned off. Retry the request.",
  },
  {
    change: "nothing, but presses Stop",
    act: () => userEvent.click(getByHook("chat-stop-button")),
    reason: CANCELLED,
  },
])(
  "says why an answer stopped, and offers Retry, when the user changes $change",
  async ({ act: change, reason }) => {
    // Given an answer that streams
    const { hold, server } = await startAnswer()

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
    vi.setSystemTime(Date.now() + 3000)
    await userEvent.click(getByHook("retry-button"))
    await waitFor(() =>
      expect(getByHook("chat-messages-container")).toHaveTextContent(
        "Second reply.",
      ),
    )
  },
)

it("disables Retry for schema-required requests while Schema access is off", async () => {
  // Given a failed Explain Schema turn with Schema access turned off
  await seedChat("Explain trades", {
    messages: [
      {
        id: "u-schema",
        role: "user",
        content: "Explain schema of trades",
        displayType: "schema_explain_request",
        displaySchemaData: {
          tableName: "trades",
          kind: "table",
        },
        timestamp: 1,
      },
      {
        id: "a-schema",
        role: "assistant",
        content: "",
        error: "Schema access was turned off. Enable schema access to retry.",
        timestamp: 2,
      },
    ],
  })
  const settings = settingsWithRead()
  settings.providers.openai!.grantSchemaAccess = false
  settings.providers.openai!.read = false
  renderChat("openai", undefined, settings)

  // When the user opens the chat
  await openChat()

  // Then Retry is disabled with schema-access guidance until Schema access is turned back on
  const retry = await waitFor(() => getByHook("retry-button"))
  expect(retry).toBeDisabled()
  expect(retry).toHaveAttribute(
    "title",
    "Enable schema access before retrying.",
  )

  await savePermissions({ grantSchemaAccess: true, read: false })
  await waitFor(() => expect(getByHook("retry-button")).toBeEnabled())
})
