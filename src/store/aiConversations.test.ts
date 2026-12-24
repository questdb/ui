import "../test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decompressSync, strFromU8 } from "fflate"
import { db, type PersistedMessages } from "./db"
import { aiConversationStore } from "./aiConversations"
import { compressMessages } from "./compression"
import type { MessagePayloads } from "./messagePayloads"
import type {
  AIConversation,
  ConversationMessage,
} from "../providers/AIConversationProvider/types"
import { AIOperationStatus } from "../providers/AIStatusProvider"
import { ConversationSession } from "../providers/AIConversationProvider/conversationSession"
import { toast } from "../components/Toast"

// A distinct base64 payload per image, so a transcript that holds one shows it.
const image = (seed: string) => ({
  mimeType: "image/png",
  data: `iVBORw0KGgo${seed.repeat(32)}`,
})

const userMessage = (
  id: string,
  images?: ConversationMessage["images"],
): ConversationMessage => ({
  id,
  role: "user",
  content: `Question ${id}`,
  timestamp: 1,
  ...(images && { images }),
})

const assistantMessage = (id: string): ConversationMessage => ({
  id,
  role: "assistant",
  content: `Answer ${id}`,
  timestamp: 2,
})

const conversation = (
  id: string,
  messages: ConversationMessage[],
): AIConversation => ({
  id,
  conversationName: id,
  updatedAt: 1,
  messages,
})

// Text no other part of a test's chat holds, and that JSON does not escape.
const payloadText = (seed: string) =>
  Array.from({ length: 16 }, (_, line) => `${seed} line ${line}`).join("; ")
const base64 = (seed: string) => `iVBORw0KGgo${seed.repeat(48)}`

const agentToolSteps = (
  output: string,
  diff: { oldText: string; newText: string },
): ConversationMessage["operationHistory"] => [
  { type: AIOperationStatus.Processing, timestamp: 3 },
  {
    type: AIOperationStatus.UsingAgentTools,
    timestamp: 4,
    endedAt: 5,
    args: { name: "cat app.log", toolKind: "execute", callId: "run", output },
  },
  {
    type: AIOperationStatus.UsingAgentTools,
    timestamp: 6,
    endedAt: 7,
    args: {
      name: "Edit src/app.ts",
      toolKind: "edit",
      callId: "edit",
      diffs: [{ path: "src/app.ts", ...diff }],
    },
  },
]

// A message for each kind of payload the store keeps out of the transcript,
// with the payloads it carries. A new kind fails to compile until it has one.
const payloadSamples: {
  [Kind in keyof Required<MessagePayloads>]: {
    message: ConversationMessage
    edit: Partial<ConversationMessage>
    payloads: string[]
  }
} = {
  images: {
    message: userMessage("attached", [image("a"), image("b")]),
    edit: { images: [image("e")] },
    payloads: [image("a").data, image("b").data],
  },
  contentImages: {
    message: {
      id: "agent-images",
      role: "assistant",
      content: `Here: ![chart](data:image/png;base64,${base64("c")}) and ![](data:image/jpeg;base64,${base64("d")}).`,
      timestamp: 2,
    },
    edit: { content: `New ![chart](data:image/png;base64,${base64("e")})` },
    payloads: [base64("c"), base64("d")],
  },
  toolContent: {
    message: {
      id: "agent-tools",
      role: "assistant",
      content: "Changed it.",
      timestamp: 2,
      operationHistory: agentToolSteps(payloadText("output"), {
        oldText: payloadText("old"),
        newText: payloadText("new"),
      }),
    },
    edit: {
      operationHistory: agentToolSteps("changed", {
        oldText: "old",
        newText: "changed",
      }),
    },
    payloads: [payloadText("output"), payloadText("old"), payloadText("new")],
  },
  stepContentImages: {
    // A reply the agent retried keeps its first attempt in a step.
    message: {
      id: "agent-retry",
      role: "assistant",
      content: "Second attempt.",
      timestamp: 2,
      operationHistory: [
        {
          type: AIOperationStatus.Processing,
          timestamp: 3,
          content: `First: ![chart](data:image/png;base64,${base64("f")})`,
        },
      ],
    },
    edit: {
      operationHistory: [
        {
          type: AIOperationStatus.Processing,
          timestamp: 3,
          content: `Changed: ![chart](data:image/png;base64,${base64("g")})`,
        },
      ],
    },
    payloads: [base64("f")],
  },
}

const imageData = (messages: ConversationMessage[]) =>
  messages.flatMap((message) => message.images ?? []).map(({ data }) => data)

// What IndexedDB is asked to store, per object store.
let writes: { store: string; value: unknown }[] = []
const writesTo = (store: string) =>
  writes.filter((write) => write.store === store).map(({ value }) => value)
const deflatedTranscripts = () =>
  (writesTo("ai_conversation_messages") as PersistedMessages[]).map(
    ({ data }) => strFromU8(decompressSync(data)),
  )

const storedImageKeys = (conversationId: string) =>
  db.ai_message_images
    .where("conversationId")
    .equals(conversationId)
    .primaryKeys()

beforeEach(async () => {
  await Promise.all(db.tables.map((table) => table.clear()))
  writes = []
  const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")
    ?.value as IDBObjectStore["put"]
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    writes.push({ store: this.name, value })
    return put.call(this, value, key)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("aiConversationStore", () => {
  // Every path that writes a transcript keeps the images out of the deflate pass.
  it.each([
    {
      path: "saveMessages",
      save: async (chat: AIConversation) => {
        const { messages, ...meta } = chat
        await aiConversationStore.saveMeta({ ...meta, hasMessages: false })
        await aiConversationStore.saveMessages(chat.id, messages)
      },
    },
    {
      path: "saveConversation",
      save: (chat: AIConversation) =>
        aiConversationStore.saveConversation(chat),
    },
  ])(
    "$path stores attached images outside the compressed transcript and loads them back with their messages",
    async ({ save }) => {
      // Given
      const chat = conversation("chat", [
        userMessage("ask", [image("a"), image("b")]),
        assistantMessage("answer"),
        userMessage("follow-up"),
      ])

      // When
      await save(chat)

      // Then
      const [transcript] = deflatedTranscripts()
      expect(transcript).toContain("Question ask")
      for (const data of imageData(chat.messages))
        expect(transcript).not.toContain(data)
      expect(await aiConversationStore.getMessages(chat.id)).toEqual(
        chat.messages,
      )
    },
  )

  it("writes a message's images once, however many times the chat is saved", async () => {
    // Given
    const first = userMessage("first", [image("a")])
    await aiConversationStore.saveConversation(conversation("chat", [first]))
    writes = []
    const second = userMessage("second", [image("b"), image("c")])
    const messages = [
      first,
      assistantMessage("first-answer"),
      second,
      assistantMessage("second-answer"),
    ]

    // When
    await aiConversationStore.saveMessages("chat", messages.slice(0, 3))
    await aiConversationStore.saveMessages("chat", messages)

    // Then
    const transcripts = deflatedTranscripts()
    expect(transcripts).toHaveLength(2)
    for (const transcript of transcripts)
      for (const data of imageData(messages))
        expect(transcript).not.toContain(data)
    expect(writesTo("ai_message_images")).toEqual([
      {
        conversationId: "chat",
        messageId: "second",
        images: second.images,
      },
    ])
    expect(await aiConversationStore.getMessages("chat")).toEqual(messages)
  })

  it.each(
    Object.entries(payloadSamples).map(([kind, sample]) => ({
      kind,
      ...sample,
    })),
  )(
    "keeps $kind out of the compressed transcript, writes it once and loads it back",
    async ({ message, edit, payloads }) => {
      // Given
      const question = userMessage("question")
      await aiConversationStore.saveConversation(
        conversation("chat", [question, message]),
      )
      const messages = [question, message, userMessage("follow-up")]

      // When
      await aiConversationStore.saveMessages("chat", messages)

      // Then
      const transcripts = deflatedTranscripts()
      expect(transcripts).toHaveLength(2)
      for (const transcript of transcripts) {
        expect(transcript).toContain(`"id":"${message.id}"`)
        for (const payload of payloads)
          expect(transcript).not.toContain(payload)
      }
      expect(writesTo("ai_message_images")).toHaveLength(1)
      expect(await aiConversationStore.getMessages("chat")).toEqual(messages)

      // When compaction only marks a saved message, its side row stays put.
      const opened = await aiConversationStore.openMessages("chat")
      const compacted = opened.map((m) => ({ ...m, isCompacted: true }))
      await aiConversationStore.saveMessages("chat", compacted, {
        basedOn: opened,
      })
      expect(writesTo("ai_message_images")).toHaveLength(1)
      expect(await aiConversationStore.getMessages("chat")).toEqual(compacted)

      // A replaced payload must be written even if its message is marked too.
      const changed = compacted.map((m) =>
        m.id === message.id ? { ...m, ...edit } : m,
      )
      await aiConversationStore.saveMessages("chat", changed, {
        basedOn: compacted,
      })
      expect(writesTo("ai_message_images")).toHaveLength(2)
      expect(await aiConversationStore.getMessages("chat")).toEqual(changed)

      // And a missing row must be restored even for a metadata-only clone.
      await db.ai_message_images.delete(["chat", message.id])
      const restored = changed.map((m) => ({ ...m, isCompacted: false }))
      await aiConversationStore.saveMessages("chat", restored, {
        basedOn: changed,
      })
      expect(writesTo("ai_message_images")).toHaveLength(3)
      expect(await aiConversationStore.getMessages("chat")).toEqual(restored)
    },
  )

  it("stores a message's payloads again when the message changes", async () => {
    // Given
    const running: ConversationMessage = {
      id: "answer",
      role: "assistant",
      content: `Partial ![a](data:image/png;base64,${base64("a")})`,
      timestamp: 2,
      operationHistory: agentToolSteps(payloadText("partial output"), {
        oldText: payloadText("old"),
        newText: payloadText("partial"),
      }),
    }
    await aiConversationStore.saveConversation(
      conversation("chat", [userMessage("question"), running]),
    )
    const finished: ConversationMessage = {
      ...running,
      content: `${running.content as string} ![b](data:image/png;base64,${base64("b")})`,
      operationHistory: agentToolSteps(payloadText("full output"), {
        oldText: payloadText("old"),
        newText: payloadText("final"),
      }),
    }
    const messages = [userMessage("question"), finished]

    // When
    await aiConversationStore.saveMessages("chat", messages)

    // Then
    expect(await aiConversationStore.getMessages("chat")).toEqual(messages)
  })

  it("opens a chat an earlier build saved with its payloads in the transcript, and moves them out on the next save", async () => {
    // Given
    const reply = `Here: ![chart](data:image/png;base64,${base64("c")})`
    const saved: ConversationMessage[] = [
      userMessage("question", [image("a")]),
      {
        id: "answer",
        role: "assistant",
        content: reply,
        timestamp: 2,
        operationHistory: [
          ...(agentToolSteps(payloadText("output"), {
            oldText: payloadText("old"),
            newText: payloadText("new"),
          }) ?? []),
          // Earlier builds kept a copy of the reply in its step.
          {
            type: AIOperationStatus.GeneratingResponse,
            timestamp: 8,
            content: reply,
          },
        ],
      },
    ]
    const { images, ...questionTranscript } = saved[0]
    await db.ai_conversations.put({
      id: "chat",
      conversationName: "chat",
      updatedAt: 1,
      hasMessages: true,
    })
    await db.ai_conversation_messages.put({
      conversationId: "chat",
      data: compressMessages([questionTranscript, saved[1]]),
    })
    await db.ai_message_images.put({
      conversationId: "chat",
      messageId: "question",
      images: images!,
    })

    // When
    const opened = await aiConversationStore.getMessages("chat")

    // Then
    expect(opened).toEqual(saved)

    // When
    writes = []
    await aiConversationStore.saveMessages("chat", opened)

    // Then
    const [transcript] = deflatedTranscripts()
    const [question, answer] = JSON.parse(transcript) as ConversationMessage[]
    expect(question.images).toBeUndefined()
    expect(answer.content).toBe("Here: ![chart]()")
    for (const payload of [
      payloadText("output"),
      payloadText("old"),
      payloadText("new"),
    ])
      expect(transcript).not.toContain(payload)
    expect(await aiConversationStore.getMessages("chat")).toEqual(saved)
  })

  it("saves the first message of a notebook chat with its attached image", async () => {
    // Given
    const notebookBufferId = await db.buffers.add({
      label: "Notebook",
      value: "",
      position: 0,
    })
    await aiConversationStore.saveMeta({
      id: "chat",
      conversationName: "chat",
      updatedAt: 1,
      notebookBufferId,
      hasMessages: false,
    })
    const first = userMessage("first", [image("a")])

    // When
    const saved = await aiConversationStore.saveFirstMessage("chat", [first])

    // Then
    expect(saved).toBe(true)
    expect(await aiConversationStore.getMessages("chat")).toEqual([first])
  })

  it.each([
    ["retry", { localAgentSessionId: "session" }],
    ["delivery", { localAgentSessionId: "session" }],
    ["retry", { localAgentDelivered: true }],
    ["delivery", { localAgentDelivered: true }],
  ])(
    "keeps a replacement answer when %s saves before the other tab, marked %o",
    async (first, mark) => {
      // Given two drawers with the same stopped turn
      const stopped = {
        ...assistantMessage("stopped"),
        interrupted: "cancelled" as const,
      }
      const base = [userMessage("question"), stopped]
      await aiConversationStore.saveConversation(conversation("chat", base))
      const local = await aiConversationStore.openMessages("chat")
      const other = await aiConversationStore.openMessages("chat")
      const replacement = [userMessage("retry"), assistantMessage("answer")]
      const retry = () =>
        aiConversationStore.saveMessages("chat", replacement, {
          basedOn: other,
        })
      const delivery = () =>
        aiConversationStore.saveMessages(
          "chat",
          [local[0], { ...local[1], ...mark }],
          { basedOn: local },
        )

      // When the late history mark races Retry
      if (first === "retry") {
        await retry()
        const saved = await aiConversationStore.getMeta("chat")
        const merged = await delivery()
        expect(merged).toEqual(replacement)
        expect(await aiConversationStore.getMeta("chat")).toEqual(saved)
        // Retry checks the opened array's identity after refreshing the chat.
        expect(
          await aiConversationStore.openMessages("chat", replacement),
        ).toBe(replacement)
      } else {
        await delivery()
        const marked = await aiConversationStore.getMeta("chat")
        await retry()
        expect(
          (await aiConversationStore.getMeta("chat"))?.messagesRevision,
        ).not.toBe(marked?.messagesRevision)
      }

      // Then neither drawer conflicts or restores the removed turn
      expect(await aiConversationStore.getMessages("chat")).toEqual(replacement)
    },
  )

  it.each(["unchanged", "edited"])(
    "merges Retry after another tab accepts a suggestion with the failed turn's image %s",
    async (imageState) => {
      // Given a failed turn still open in its original tab
      const suggestion = { ...assistantMessage("suggestion"), sql: "SELECT 1" }
      const question = userMessage("question", [image("a")])
      const failed = {
        ...assistantMessage("failure"),
        error: "Stopped",
        reasoning: undefined,
      }
      const base = [suggestion, question, failed]
      await aiConversationStore.saveConversation(conversation("chat", []))
      await aiConversationStore.saveMessages("chat", base)
      const other = await aiConversationStore.openMessages("chat")
      const accepted = { ...other[0], isAccepted: true }
      const edited = { ...other[1], images: [image("b")] }
      const remote = [
        accepted,
        imageState === "edited" ? edited : other[1],
        other[2],
      ]
      await aiConversationStore.saveMessages("chat", remote, { basedOn: other })

      // When Retry replaces both the question and its failed answer
      const retry = { ...question, id: "retry" }
      const answer = assistantMessage("recovered")
      const save = aiConversationStore.saveMessages(
        "chat",
        [suggestion, retry, answer],
        { basedOn: base },
      )

      // Then a payload-only edit conflicts with deletion in either direction
      if (imageState === "edited") {
        await expect(save).rejects.toThrow("also changed in another tab")
        expect(await aiConversationStore.getMessages("chat")).toEqual(remote)
        expect(await storedImageKeys("chat")).toEqual([["chat", "question"]])
        return
      }
      await save
      expect(await aiConversationStore.getMessages("chat")).toEqual([
        accepted,
        retry,
        answer,
      ])
      await expect(
        aiConversationStore.saveMessages("chat", [accepted, edited, other[2]], {
          basedOn: remote,
        }),
      ).rejects.toThrow("also changed in another tab")
      expect(await storedImageKeys("chat")).toEqual([["chat", "retry"]])
    },
  )

  it("drops the images of a removed message, and all of a deleted chat's images", async () => {
    // Given
    const kept = userMessage("kept", [image("a")])
    await aiConversationStore.saveConversation(
      conversation("chat", [userMessage("removed", [image("b")]), kept]),
    )
    const other = conversation("other", [userMessage("other", [image("c")])])
    await aiConversationStore.saveConversation(other)

    // When
    await aiConversationStore.saveMessages("chat", [kept])

    // Then
    expect(await storedImageKeys("chat")).toEqual([["chat", "kept"]])
    expect(await aiConversationStore.getMessages("chat")).toEqual([kept])

    // When
    await aiConversationStore.deleteConversation("chat")
    await aiConversationStore.saveMessages("chat", [kept])

    // Then
    expect(await storedImageKeys("chat")).toEqual([])
    expect(await aiConversationStore.getMessages("chat")).toEqual([])
    expect(await aiConversationStore.getMessages("other")).toEqual(
      other.messages,
    )
  })
})

describe("ConversationSession", () => {
  // The user's decision: the other tab wins, and the chat can be sent to again.
  it("starts the next turn on the other tab's version of a message both tabs changed", async () => {
    // Given an unsaved edit of a reply that another tab saved differently
    await aiConversationStore.saveConversation(
      conversation("chat", [
        userMessage("question"),
        assistantMessage("reply"),
      ]),
    )
    const opened = await aiConversationStore.openMessages("chat")
    const session = new ConversationSession("chat", opened, () => {})
    session.edit(([question, reply]) => [
      question,
      { ...reply, content: "EST." },
    ])
    const remote = [opened[0], { ...opened[1], content: "GMT." }]
    await aiConversationStore.saveMessages("chat", remote, { basedOn: opened })
    const notify = vi.spyOn(toast, "error").mockImplementation(() => "")

    // When the user sends the next question
    const turn = await session.beginTurn(() => {})

    // Then
    expect(turn?.messages).toEqual(remote)
    expect(session.dirty).toBe(false)
    expect(notify).toHaveBeenCalledWith(
      "This chat was changed in another tab. Showing its latest saved version.",
    )
  })
})
