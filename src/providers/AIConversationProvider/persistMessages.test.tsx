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
  useEditor: () => ({
    buffers: [],
    activeBuffer: { id: 1 },
    closePreviewBuffer: vi.fn(),
  }),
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
let conversationMetas = new Map<string, ConversationMeta>()
let shownMessages: ConversationMessage[] = []
const Probe = () => {
  actions = useAIConversationActions()
  const chat = useAIConversation()
  activeConversationId = chat.chatWindowState.activeConversationId
  conversationMetas = chat.conversationMetas
  shownMessages = useActiveConversationMessages()
  return null
}

const renderProvider = () =>
  renderComponent(
    <Provider store={createStore(rootReducer, undefined)}>
      <AIConversationProvider>
        <Probe />
        <ToastContainer />
      </AIConversationProvider>
    </Provider>,
  )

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
    renderProvider()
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
    renderProvider()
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
      renderProvider()
      await act(() => actions.openChatWindow("A"))
      act(() => actions.addMessage(message("a2")))
      store.saveMessages.mockRejectedValue(
        new DOMException("Quota exceeded", "QuotaExceededError"),
      )
      vi.spyOn(console, "error").mockImplementation(() => {})

      // When the user leaves chat A
      await act(async () => {
        await open()
      })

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

describe("markReceived", () => {
  const anchor: ConversationMessage = {
    id: "a2",
    role: "assistant",
    content: null,
    timestamp: 0,
  }
  const marked = { ...anchor, receivedBy: ["session-a"] }
  const receipt = {
    sessionId: "session-a",
    messageIds: ["a2"],
    replacesLostSession: false,
  }

  const openChats = async (...ids: string[]) => {
    renderProvider()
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
    await act(() => actions.markReceived("A", receipt))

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
      const accept = () => actions.markReceived("A", receipt)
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

  it("saves the mark in the open chat at once, and the next turn only when it ends", async () => {
    // Given chat A open with its turn, and the next one running
    store.messages.set("A", [message("a1"), anchor])
    await openChats("A")
    act(() => actions.addMessage(message("a3")))

    // When the agent session accepts the first turn, and the next one ends
    await act(() => actions.markReceived("A", receipt))
    const saves = () =>
      store.saveMessages.mock.calls.map((call) => call.slice(0, 2))
    const atOnce = saves()
    await act(() => actions.persistMessages("A"))

    // Then
    const withMark = ["A", [message("a1"), marked]]
    expect(atOnce).toEqual([withMark])
    expect(saves()).toEqual([
      withMark,
      ["A", [message("a1"), marked, message("a3")]],
    ])
  })

  it("leaves a chat alone whose saved transcript no longer has the turn", async () => {
    // Given chat A deleted while chat B is open
    store.messages.set("B", [message("b1")])
    await openChats("B")

    // When the agent session accepts chat A's turn
    await act(() => actions.markReceived("A", receipt))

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
    const marking = actions.markReceived("A", receipt)

    // Then
    await expect(marking).resolves.toBeUndefined()
    expect(logError).toHaveBeenCalledWith(
      "Failed to save what the agent received:",
      failure,
    )
    logError.mockRestore()
  })

  it("keeps contentRevision unchanged for delivery marks while advancing it on content edits", async () => {
    // Given an open chat with a stopped assistant anchor
    store.messages.set("A", [message("a1"), anchor])
    await openChats("A")
    const before = actions.getChatDispatchState("A")!

    // When internal delivery metadata annotations update the anchor
    await act(() => actions.markReceived("A", receipt))

    // Then the transcript holds the mark without bumping contentRevision
    const afterMark = actions.getChatDispatchState("A")!
    expect(afterMark.contentRevision).toBe(before.contentRevision)
    expect(afterMark.messages[1]).toEqual(marked)

    // And persisting stores it while a real content edit bumps contentRevision
    await act(() => actions.persistMessages("A"))
    expect(store.saveMessages.mock.lastCall?.[1]).toEqual([
      message("a1"),
      marked,
    ])
    act(() => actions.addMessage(message("a3")))
    expect(actions.getChatDispatchState("A")?.contentRevision).toBe(
      before.contentRevision + 1,
    )
  })
})

describe("updateMessage previousSQL provenance", () => {
  it("makes the accepted query current again when it is suggested after another one", async () => {
    // Given an accepted query, and a later suggestion left undecided
    store.metas = [
      {
        id: "A",
        conversationName: "Trades",
        updatedAt: 1,
        hasMessages: true,
        queryKey: createQueryKey("SELECT 11", 0),
        queryKeyReadAccess: "restricted",
        queryKeySchemaAccess: "restricted",
        currentSQL: "SELECT 22;",
        currentSQLReadAccess: "granted",
        currentSQLSchemaAccess: "granted",
      },
    ]
    store.messages.set("A", [message("u1"), message("a1")])
    renderProvider()
    await act(() => actions.openChatWindow("A"))

    // When the accepted query is suggested again
    act(() => actions.updateMessage("A", "a1", { sql: "SELECT 11;" }))
    await act(() => actions.persistMessages("A"))

    // Then it is saved as the current query, with its own access
    expect(store.saveMessages.mock.lastCall?.[2]).toMatchObject({
      pendingSQL: {
        messageId: "a1",
        currentSQL: "SELECT 11",
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    })
  })

  it("defers currentSQL persistence to saveMessages and rolls back live metadata on QuotaExceededError", async () => {
    // Given an open chat bound to a restricted accepted query and a privileged Turn 2 reply
    const acceptedSQL = "SELECT 1"
    const turn1: ConversationMessage[] = [
      message("u1"),
      {
        id: "a1",
        role: "assistant",
        content: "Accepted.",
        sql: acceptedSQL,
        isAccepted: true,
        readAccess: "restricted",
        schemaAccess: "restricted",
        timestamp: 1,
      },
    ]
    const turn2Answer: ConversationMessage = {
      id: "a2",
      role: "assistant",
      content: "Proposed.",
      readAccess: "granted",
      schemaAccess: "granted",
      timestamp: 2,
    }
    store.metas = [
      {
        id: "A",
        conversationName: "Restricted chat",
        updatedAt: 1,
        hasMessages: true,
        queryKey: createQueryKey(acceptedSQL, 0),
        queryKeyReadAccess: "restricted",
        queryKeySchemaAccess: "restricted",
        currentSQL: acceptedSQL,
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    ]
    store.messages.set("A", turn1)
    renderProvider()
    await act(() => actions.openChatWindow("A"))
    store.saveMessages.mockClear()
    store.updateMeta.mockClear()

    // When updateMessage adds a privileged SQL suggestion
    act(() => {
      actions.addMessage(message("u2"))
      actions.addMessage(turn2Answer)
      actions.updateMessage("A", "a2", { sql: "SELECT 99;" })
    })

    // Then updateMeta is never called out of band while live metadata previews the new SQL
    expect(store.updateMeta).not.toHaveBeenCalled()
    expect(conversationMetas.get("A")).toMatchObject({
      currentSQL: "SELECT 99;",
      currentSQLReadAccess: "granted",
      currentSQLSchemaAccess: "granted",
    })

    // When saveMessages fails with QuotaExceededError
    store.saveMessages.mockRejectedValueOnce(
      new DOMException("Quota exceeded", "QuotaExceededError"),
    )
    vi.spyOn(console, "error").mockImplementation(() => {})
    await act(() => actions.persistMessages("A"))

    // Then saveMessages received the pending SQL atomically, updateMeta was still never called,
    // and live metadata rolled back to the persisted restricted query
    expect(store.updateMeta).not.toHaveBeenCalled()
    expect(store.saveMessages.mock.lastCall?.[2]).toMatchObject({
      pendingSQL: {
        messageId: "a2",
        currentSQL: "SELECT 99;",
        currentSQLReadAccess: "granted",
        currentSQLSchemaAccess: "granted",
      },
    })
    expect(conversationMetas.get("A")).toMatchObject({
      currentSQL: acceptedSQL,
      currentSQLReadAccess: "restricted",
      currentSQLSchemaAccess: "restricted",
    })

    // When a later save stores it, the chat has the new query at once: the
    // live query, here still the old one, reports it only later
    const committed = {
      currentSQL: "SELECT 99;",
      currentSQLReadAccess: "granted" as const,
      currentSQLSchemaAccess: "granted" as const,
      messagesRevision: "rev-2",
    }
    store.saveMessages.mockImplementationOnce((_id, messages, options) => {
      const { onMetaCommitted } = options as {
        onMetaCommitted: (meta: ConversationMeta) => void
      }
      onMetaCommitted({ ...store.metas[0], ...committed })
      return Promise.resolve(messages)
    })
    await act(() => actions.persistMessages("A"))
    expect(conversationMetas.get("A")).toMatchObject(committed)
  })
})

describe("openChatWindow draft cleanup", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  it.each([
    {
      name: "handleGlyphClick",
      trigger: () =>
        actions.handleGlyphClick({
          bufferId: 1,
          queryKey: createQueryKey("SELECT 1", 0),
        }),
    },
    {
      name: "createConversation and openChatWindow",
      trigger: async () => {
        const draft = actions.createConversation({ tableId: 7 })
        const opened = await actions.openChatWindow(draft.id)
        expect(opened).toBe(false)
      },
    },
  ])(
    "does not strand an empty draft when $name runs while the active session is busy",
    async ({ trigger }) => {
      // Given an open chat whose turn is awaiting its storage snapshot
      store.messages.set("A", [message("a1")])
      const snapshotGate = deferred<{
        meta: { id: string }
        messages: unknown[]
      }>()
      vi.spyOn(aiConversationStore, "openSnapshot").mockReturnValueOnce(
        snapshotGate.promise as ReturnType<
          typeof aiConversationStore.openSnapshot
        >,
      )
      renderProvider()
      await act(() => actions.openChatWindow("A"))
      const session = actions.getChatDispatchState("A")!.session
      const turnPromise = session.beginTurn(() => {})
      expect(session.busy).toBe(true)

      // When a caller tries to create and open another chat while A is busy
      await act(async () => {
        await trigger()
      })

      // Then chat A stays active and no zero-message draft is stranded
      expect(activeConversationId).toBe("A")
      expect(conversationMetas.size).toBe(0)

      snapshotGate.resolve({ meta: { id: "A" }, messages: [message("a1")] })
      const turn = await turnPromise
      turn?.release()
      expect(conversationMetas.size).toBe(0)
    },
  )
})
