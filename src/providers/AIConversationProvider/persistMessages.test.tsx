// @vitest-environment jsdom
import React, { act } from "react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { afterEach, describe, expect, it, vi } from "vitest"
import { screen } from "@testing-library/react"
import { renderComponent } from "../../test/component"
import { ToastContainer } from "../../components/Toast"
import rootReducer from "../../store/reducers"
import type { ConversationMeta } from "../../store/db"
import type { ConversationMessage } from "./types"
import { aiConversationStore } from "../../store/aiConversations"
import { createQueryKey } from "../../scenes/Editor/Monaco/utils"

const store = vi.hoisted(() => ({
  metas: [] as ConversationMeta[],
  messages: new Map<string, unknown[]>(),
  saveMessages: vi.fn<[string, unknown[], unknown?], Promise<unknown[]>>(
    (_id, messages) => Promise.resolve(messages),
  ),
  updateMeta: vi.fn(),
}))

vi.mock("../../store/aiConversations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../store/aiConversations")>()),
  aiConversationStore: {
    openMessages: (id: string) => Promise.resolve(store.messages.get(id) ?? []),
    openSnapshot: (id: string) =>
      Promise.resolve({ meta: { id }, messages: store.messages.get(id) ?? [] }),
    saveMessages: store.saveMessages,
    updateMeta: store.updateMeta,
    deleteConversation: vi.fn(),
  },
}))
vi.mock("dexie-react-hooks", () => ({ useLiveQuery: () => store.metas }))
vi.mock("../EditorProvider", () => ({
  useEditor: () => ({ buffers: [], activeBuffer: { id: 1 } }),
}))

import {
  AIConversationProvider,
  useActiveConversationMessages,
  useAIConversation,
  useAIConversationActions,
} from "."

const message = (id: string): ConversationMessage => ({
  id,
  role: "user",
  content: id,
  timestamp: 0,
})

let actions!: ReturnType<typeof useAIConversationActions>
let activeConversationId: string | null = null
let shownMessages: ConversationMessage[] = []
const Probe = () => {
  actions = useAIConversationActions()
  activeConversationId =
    useAIConversation().chatWindowState.activeConversationId
  shownMessages = useActiveConversationMessages()
  return null
}

afterEach(() => {
  store.metas = []
  store.messages.clear()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  store.saveMessages.mockImplementation((_id, messages) =>
    Promise.resolve(messages),
  )
})

describe("persistMessages", () => {
  // A stopped reply's flow can still be saving when the user opens another chat.
  it("does not save the next chat's messages under the chat a flow ran in", async () => {
    store.messages.set("A", [message("a1")])
    store.messages.set("B", [message("b1")])
    renderComponent(
      <Provider store={createStore(rootReducer, undefined)}>
        <AIConversationProvider>
          <Probe />
        </AIConversationProvider>
      </Provider>,
    )
    await act(() => actions.openChatWindow("A"))
    store.saveMessages.mockClear()

    await act(async () => {
      await actions.openChatWindow("B")
      // act holds the switch's render, as the browser may for a moment: the
      // flow of chat A finishes before it.
      await actions.persistMessages("A")
    })

    for (const [conversationId, messages] of store.saveMessages.mock.calls) {
      if (conversationId === "A") expect(messages).toEqual([message("a1")])
    }
  })

  it("keeps a reply that could not be saved in the open chat, and saves it next time", async () => {
    // Given an open chat whose finished reply browser storage has no room for
    store.messages.set("A", [message("a1")])
    renderComponent(
      <Provider store={createStore(rootReducer, undefined)}>
        <AIConversationProvider>
          <Probe />
          <ToastContainer />
        </AIConversationProvider>
      </Provider>,
    )
    await act(() => actions.openChatWindow("A"))
    act(() => actions.addMessage(message("a2")))
    store.saveMessages.mockRejectedValueOnce(
      new DOMException("Quota exceeded", "QuotaExceededError"),
    )
    vi.spyOn(console, "error").mockImplementation(() => {})

    // When its save fails
    await act(() => actions.persistMessages("A"))

    // Then the user is told, and can still read the reply
    expect(
      await screen.findByText(
        "Browser storage is full. The latest changes in this chat could not be saved.",
      ),
    ).toBeVisible()
    expect(shownMessages).toEqual([message("a1"), message("a2")])

    // And the next save stores it
    act(() => actions.addMessage(message("a3")))
    await act(() => actions.persistMessages("A"))
    expect(store.saveMessages.mock.lastCall?.[1]).toEqual([
      message("a1"),
      message("a2"),
      message("a3"),
    ])
  })

  // The user's decision: a chat that cannot be saved must not trap the user.
  it.each([
    {
      target: "another chat",
      open: () => actions.openChatWindow("B"),
      shown: [message("b1")],
    },
    {
      target: "a new chat",
      open: () => actions.openBlankChatWindow(),
      shown: [],
    },
  ])(
    "opens $target when browser storage is full and says the latest changes were not saved",
    async ({ open, shown }) => {
      // Given chat A with a reply that browser storage has no room for
      store.messages.set("A", [message("a1")])
      store.messages.set("B", [message("b1")])
      renderComponent(
        <Provider store={createStore(rootReducer, undefined)}>
          <AIConversationProvider>
            <Probe />
            <ToastContainer />
          </AIConversationProvider>
        </Provider>,
      )
      await act(() => actions.openChatWindow("A"))
      act(() => actions.addMessage(message("a2")))
      store.saveMessages.mockRejectedValue(
        new DOMException("Quota exceeded", "QuotaExceededError"),
      )
      vi.spyOn(console, "error").mockImplementation(() => {})

      // When the user leaves chat A
      await act(open)

      // Then the other chat opens and the user knows the reply was lost
      expect(activeConversationId).not.toBe("A")
      expect(shownMessages).toEqual(shown)
      expect(
        await screen.findByText(
          "Browser storage is full. The latest changes in this chat could not be saved.",
        ),
      ).toBeVisible()
    },
  )
})

describe("markHistorySeen", () => {
  const anchor: ConversationMessage = {
    id: "a2",
    role: "assistant",
    content: null,
    timestamp: 0,
  }
  const marked = { ...anchor, localAgentSessionId: "session-a" }

  const openChats = async (...ids: string[]) => {
    renderComponent(
      <Provider store={createStore(rootReducer, undefined)}>
        <AIConversationProvider>
          <Probe />
        </AIConversationProvider>
      </Provider>,
    )
    for (const id of ids) await act(() => actions.openChatWindow(id))
    store.saveMessages.mockClear()
  }

  // The bridge accepts a stopped turn when the agent ends it, maybe after
  // the user opened another chat.
  it("marks the turn in the saved transcript of a chat that is not open", async () => {
    // Given chat A's turn, saved when the user opened chat B
    store.messages.set("A", [message("a1"), anchor])
    store.messages.set("B", [message("b1")])
    await openChats("A", "B")

    // When the agent session accepts the turn
    await act(() => actions.markHistorySeen("A", "a2", "session-a"))

    // Then
    expect(store.saveMessages.mock.calls).toEqual([
      ["A", [message("a1"), marked], { basedOn: [message("a1"), anchor] }],
    ])
  })

  it.each(["saving A", "loading B"])(
    "saves a late history mark for A received while %s",
    async (stage) => {
      store.messages.set("A", [message("a1"), anchor])
      store.messages.set("B", [message("b1")])
      await openChats("A")

      // The outgoing save already has its snapshot when the bridge responds.
      const accept = () => actions.markHistorySeen("A", "a2", "session-a")
      if (stage === "saving A") {
        store.saveMessages.mockImplementationOnce(async (_id, messages) => {
          await accept()
          return messages
        })
      } else {
        vi.spyOn(aiConversationStore, "openMessages").mockImplementationOnce(
          async () => {
            await accept()
            return [message("b1")]
          },
        )
      }
      await act(() => actions.openChatWindow("B"))

      expect(store.saveMessages.mock.calls.at(-1)?.slice(0, 2)).toEqual([
        "A",
        [message("a1"), marked],
      ])
    },
  )

  it("marks the turn in the open chat, which saves it with the chat", async () => {
    // Given chat A open with its turn
    store.messages.set("A", [message("a1"), anchor])
    await openChats("A")

    // When the agent session accepts the turn
    await act(() => actions.markHistorySeen("A", "a2", "session-a"))

    // Then
    expect(store.saveMessages).not.toHaveBeenCalled()
    await act(() => actions.persistMessages("A"))
    expect(
      store.saveMessages.mock.calls.map((call) => call.slice(0, 2)),
    ).toEqual([["A", [message("a1"), marked]]])
  })

  it("leaves a chat alone whose saved transcript no longer has the turn", async () => {
    // Given chat A deleted while chat B is open
    store.messages.set("B", [message("b1")])
    await openChats("B")

    // When the agent session accepts chat A's turn
    await act(() => actions.markHistorySeen("A", "a2", "session-a"))

    // Then
    expect(store.saveMessages).not.toHaveBeenCalled()
  })

  // The flow that the bridge accepted does not wait for the mark.
  it("reports a mark it cannot save instead of rejecting", async () => {
    // Given chat A's turn, saved when the user opened chat B, and a database
    // that refuses the next write
    store.messages.set("A", [message("a1"), anchor])
    store.messages.set("B", [message("b1")])
    await openChats("A", "B")
    const failure = new Error("QuotaExceededError")
    store.saveMessages.mockRejectedValueOnce(failure)
    const logError = vi.spyOn(console, "error").mockImplementation(() => {})

    // When the agent session accepts the turn
    const marking = actions.markHistorySeen("A", "a2", "session-a")

    // Then
    await expect(marking).resolves.toBeUndefined()
    expect(logError).toHaveBeenCalledWith(
      "Failed to save the agent's history mark:",
      failure,
    )
    logError.mockRestore()
  })
})

describe("updateMessage previousSQL provenance", () => {
  it.each([
    {
      label: "preserves granted queryKey access on previousSQL",
      queryKeyReadAccess: "granted" as const,
      queryKeySchemaAccess: "granted" as const,
    },
    {
      label: "preserves restricted queryKey access on previousSQL",
      queryKeyReadAccess: "restricted" as const,
      queryKeySchemaAccess: "restricted" as const,
    },
    {
      label: "leaves legacy unstamped queryKey access undefined on previousSQL",
      queryKeyReadAccess: undefined,
      queryKeySchemaAccess: undefined,
    },
  ])("$label", async ({ queryKeyReadAccess, queryKeySchemaAccess }) => {
    // Given an open conversation whose queryKey holds an earlier accepted query
    const priorSQL = "SELECT symbol FROM trades LIMIT 10"
    const suggestion: ConversationMessage = {
      id: "a1",
      role: "assistant",
      content: "Suggested a simpler query.",
      timestamp: 1,
      readAccess: "restricted",
      schemaAccess: "restricted",
    }
    store.metas = [
      {
        id: "A",
        conversationName: "Trades",
        updatedAt: 1,
        hasMessages: true,
        queryKey: createQueryKey(priorSQL, 0),
        ...(queryKeyReadAccess !== undefined && { queryKeyReadAccess }),
        ...(queryKeySchemaAccess !== undefined && { queryKeySchemaAccess }),
      },
    ]
    store.messages.set("A", [message("u1"), suggestion])
    renderComponent(
      <Provider store={createStore(rootReducer, undefined)}>
        <AIConversationProvider>
          <Probe />
        </AIConversationProvider>
      </Provider>,
    )
    await act(() => actions.openChatWindow("A"))
    store.saveMessages.mockClear()

    // When a restricted suggestion updates the assistant message with new SQL
    act(() => actions.updateMessage("A", "a1", { sql: "SELECT 1" }))
    await act(() => actions.persistMessages("A"))

    // Then the persisted message keeps previousSQL alongside the queryKey's access markers
    const persisted = (
      store.saveMessages.mock.lastCall?.[1] as ConversationMessage[]
    ).find((m) => m.id === "a1")
    expect(persisted?.previousSQL).toBe(priorSQL)
    expect(persisted?.previousSQLReadAccess).toBe(queryKeyReadAccess)
    expect(persisted?.previousSQLSchemaAccess).toBe(queryKeySchemaAccess)
  })
})
