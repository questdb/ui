import "../test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decompressSync, strFromU8 } from "fflate"
import { db, type PersistedMessages } from "./db"
import {
  aiConversationStore,
  resolveCurrentSQLAfterRejection,
} from "./aiConversations"
import { compressMessages } from "./compression"
import type { MessagePayloads } from "./messagePayloads"
import type {
  AIConversation,
  ConversationMessage,
} from "../providers/AIConversationProvider/types"
import { AIOperationStatus } from "../providers/AIStatusProvider"
import { REJECTION_NOTE } from "../providers/AIConversationProvider/utils"
import { ConversationSession } from "../providers/AIConversationProvider/conversationSession"
import { createQueryKey } from "../scenes/Editor/Monaco/utils"
import { toast } from "../components/Toast"
import { withReceipt } from "../utils/localAgent/priorConversation"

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
    ["retry", { receivedBy: ["session"] }],
    ["delivery", { receivedBy: ["session"] }],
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
      const replacement = [
        { ...userMessage("retry"), receivedBy: [] },
        assistantMessage("answer"),
      ]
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

  const receipt = (
    sessionId: string,
    messageIds: string[],
    replacesLostSession = false,
  ) => ({ sessionId, messageIds, replacesLostSession })

  it.each([
    {
      name: "what another agent received",
      other: (messages: ConversationMessage[]) =>
        withReceipt(messages, receipt("b", ["question", "answer"])),
      expected: [
        ["a", "b", "c"],
        ["a", "b"],
      ],
    },
    {
      name: "that an agent lost its session",
      other: (messages: ConversationMessage[]) =>
        withReceipt(messages, receipt("a", ["question"], true)),
      expected: [["a", "a:lost", "c"], ["a:lost"]],
    },
    {
      name: "a decision on the answer",
      other: ([question, answer]: ConversationMessage[]) => [
        question,
        { ...answer, isAccepted: true },
      ],
      accepted: true,
      expected: [["a", "c"], ["a"]],
    },
  ])(
    "keeps what an agent received and $name when two tabs save them, in either order",
    async ({ other, accepted, expected }) => {
      for (const markFirst of [true, false]) {
        // Given two tabs with a chat that agent a has
        const id = `chat-${markFirst}`
        await aiConversationStore.saveConversation(
          conversation(
            id,
            withReceipt(
              [userMessage("question"), assistantMessage("answer")],
              receipt("a", ["question", "answer"]),
            ),
          ),
        )
        const mark = (messages: ConversationMessage[]) =>
          withReceipt(messages, receipt("c", ["question"]))
        const tabs = [
          await aiConversationStore.openMessages(id),
          await aiConversationStore.openMessages(id),
        ]

        // When both save their change
        for (const [i, change] of (markFirst
          ? [mark, other]
          : [other, mark]
        ).entries())
          await aiConversationStore.saveMessages(id, change(tabs[i]), {
            basedOn: tabs[i],
          })

        // Then the chat has both
        const saved = await aiConversationStore.getMessages(id)
        expect(saved.map((m) => [...(m.receivedBy ?? [])].sort())).toEqual(
          expected,
        )
        expect(saved[1].isAccepted).toBe(accepted)
      }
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

  it.each([
    { decision: { isAccepted: true }, note: "User accepted.", isKept: true },
    { decision: { isRejected: true }, note: REJECTION_NOTE, isKept: false },
  ])(
    "keeps the answer of a Retry when another tab decided on the replaced reply: $decision",
    async ({ decision, note, isKept }) => {
      // Given a failed suggestion after a rejected one, and a second tab
      const note1 = {
        ...userMessage("note1"),
        content: REJECTION_NOTE,
        hideFromUI: true,
      }
      const earlier = [
        { ...assistantMessage("a1"), sql: "SELECT 1", isRejected: true },
        note1,
      ]
      const failed = {
        ...assistantMessage("a2"),
        sql: "SELECT 2",
        error: "Rate limit.",
      }
      await aiConversationStore.saveConversation(
        conversation("chat", [...earlier, userMessage("q2"), failed]),
      )
      const basedOn = await aiConversationStore.openMessages("chat")
      const note2 = { ...note1, id: "note2", content: note }
      const decided = [
        ...basedOn.slice(0, 3),
        { ...basedOn[3], ...decision },
        note2,
      ]
      await aiConversationStore.saveMessages("chat", decided, { basedOn })

      // When the first tab saves the answer that replaces it
      const answer = [userMessage("retry"), assistantMessage("answer")]
      await aiConversationStore.saveMessages(
        "chat",
        [...basedOn.slice(0, 2), ...answer],
        { basedOn },
      )

      // Then only the note that is still true stays with it
      const saved = await aiConversationStore.getMessages("chat")
      expect(saved.map(({ id }) => id)).toEqual([
        "a1",
        "note1",
        ...(isKept ? ["note2"] : []),
        "retry",
        "answer",
      ])

      // And a decision that comes later still does not bring the reply back
      await expect(
        aiConversationStore.saveMessages("chat", [...decided], { basedOn }),
      ).rejects.toThrow("also changed in another tab")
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

  it("leaves persisted currentSQL and provenance unchanged when saveMessages aborts with QuotaExceededError", async () => {
    // Given a persisted chat bound to restricted SELECT 1
    const baseMessages: ConversationMessage[] = [
      userMessage("u1"),
      {
        ...assistantMessage("a1"),
        sql: "SELECT 1",
        isAccepted: true,
        readAccess: "restricted",
        schemaAccess: "restricted",
      },
    ]
    await aiConversationStore.saveConversation({
      ...conversation("chat", baseMessages),
      queryKey: createQueryKey("SELECT 1", 0),
      queryKeyReadAccess: "restricted",
      queryKeySchemaAccess: "restricted",
      currentSQL: "SELECT 1",
      currentSQLReadAccess: "restricted",
      currentSQLSchemaAccess: "restricted",
    })
    const opened = await aiConversationStore.openMessages("chat")
    const session = new ConversationSession("chat", opened, () => {})
    const pendingAnswer: ConversationMessage = {
      ...assistantMessage("a2"),
      sql: "SELECT 'UNCOMMITTED' FROM vault;",
      previousSQL: "SELECT 1",
      readAccess: "granted",
      schemaAccess: "granted",
    }
    session.edit((prev) => [...prev, userMessage("u2"), pendingAnswer])
    session.setPendingCurrentSQL({
      messageId: "a2",
      currentSQL: pendingAnswer.sql!,
      currentSQLReadAccess: "granted",
      currentSQLSchemaAccess: "granted",
    })

    // When the transcript write fails with QuotaExceededError inside the transaction
    const originalPut = Object.getOwnPropertyDescriptor(
      IDBObjectStore.prototype,
      "put",
    )?.value as IDBObjectStore["put"]
    let failTranscriptWrite = true
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (failTranscriptWrite && this.name === "ai_conversation_messages") {
        throw new DOMException("Quota exceeded", "QuotaExceededError")
      }
      return originalPut.call(this, value, key)
    })
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(toast, "error").mockImplementation(() => "")

    const failed = await session.commit(true)

    // Then the transaction aborted atomically, leaving metadata and transcript untouched
    expect(failed).toBe("storageError")
    expect(session.dirty).toBe(true)
    expect(await aiConversationStore.getMessages("chat")).toEqual(baseMessages)
    expect(await aiConversationStore.getMeta("chat")).toMatchObject({
      currentSQL: "SELECT 1",
      currentSQLReadAccess: "restricted",
      currentSQLSchemaAccess: "restricted",
    })

    // When storage succeeds on a retry in the same session
    failTranscriptWrite = false
    const retried = await session.commit(true)

    // Then both the transcript and new canonical SQL provenance commit atomically
    expect(retried).toBe("saved")
    expect(session.dirty).toBe(false)
    expect(await aiConversationStore.getMessages("chat")).toEqual([
      ...baseMessages,
      userMessage("u2"),
      pendingAnswer,
    ])
    expect(await aiConversationStore.getMeta("chat")).toMatchObject({
      currentSQL: pendingAnswer.sql,
      currentSQLReadAccess: "granted",
      currentSQLSchemaAccess: "granted",
    })
  })

  it.each([
    {
      label: "applying a suggestion the other tab rejected, then Retry",
      localReply: {},
      discard: async (
        session: ConversationSession,
        suggestion: ConversationMessage,
      ) => {
        const applied = await session.commit(true, {
          suggestion,
          field: "isAccepted",
          note: "User accepted your latest change.",
          sql: { resolveCurrentSQL: () => ({ currentSQL: "SELECT 42" }) },
        })
        expect(applied).toBe("conflict")
        session.edit((current) =>
          current.filter(({ id }) => id !== "u2" && id !== "a2"),
        )
        expect(await session.commit(true)).toBe("saved")
      },
    },
    {
      label: "starting a turn on a reply the other tab also changed",
      localReply: { content: "Changed here." },
      discard: async (session: ConversationSession) => {
        const turn = await session.beginTurn(() => {})
        turn?.release()
      },
    },
  ])(
    "keeps the record of a local agent's access when its unsaved turn is discarded by $label",
    async ({ localReply, discard }) => {
      // Given an agent turn that browser storage had no room for
      const suggestion = { ...assistantMessage("a1"), sql: "SELECT 42" }
      await aiConversationStore.saveConversation(
        conversation("chat", [userMessage("u1"), suggestion]),
      )
      const opened = await aiConversationStore.openMessages("chat")
      const session = new ConversationSession("chat", opened, () => {})
      const agentTurn = {
        addressedToLocalAgentSessionId: "agent",
        readAccess: "granted" as const,
        schemaAccess: "granted" as const,
      }
      session.edit(([question, reply]) => [
        question,
        { ...reply, ...localReply },
        { ...userMessage("u2"), ...agentTurn },
        { ...assistantMessage("a2"), ...agentTurn },
      ])
      vi.spyOn(console, "error").mockImplementation(() => {})
      vi.spyOn(toast, "error").mockImplementation(() => "")
      const storage = vi.spyOn(IDBObjectStore.prototype, "put")
      const put = storage.getMockImplementation()!
      storage.mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError")
      })
      expect(await session.commit(true)).toBe("storageError")
      storage.mockImplementation(put)

      // When space frees up and another tab's decision discards the turn
      const rejected = [opened[0], { ...opened[1], isRejected: true }]
      await aiConversationStore.saveMessages("chat", rejected, {
        basedOn: opened,
      })
      await discard(session, opened[1])

      // Then the turn is gone, but not the access it had
      expect(await aiConversationStore.getMessages("chat")).toEqual(rejected)
      expect(await aiConversationStore.getMeta("chat")).toMatchObject({
        localAgentHadReadAccess: true,
        localAgentHadSchemaAccess: true,
      })

      // And recording it again writes nothing
      writes = []
      expect(await session.commit(true)).toBe("unchanged")
      expect(writes).toEqual([])
    },
  )

  it("keeps currentSQL consistent with the merged transcript across interleaved cross-tab rejectSuggestion and saveMessages", async () => {
    // Given a chat with a pending suggestion a1 over baseline SELECT 10 open in two tabs
    const baselineKey = createQueryKey("SELECT 10", 0)
    const a1: ConversationMessage = {
      ...assistantMessage("a1"),
      sql: "SELECT 42",
      previousSQL: "SELECT 10",
      readAccess: "restricted",
      schemaAccess: "restricted",
    }
    await aiConversationStore.saveConversation({
      ...conversation("chat", [userMessage("u1"), a1]),
      queryKey: baselineKey,
      queryKeyReadAccess: "restricted",
      queryKeySchemaAccess: "restricted",
      currentSQL: "SELECT 42",
      currentSQLReadAccess: "restricted",
      currentSQLSchemaAccess: "restricted",
    })
    const tab1Base = await aiConversationStore.openMessages("chat")
    const tab2Base = await aiConversationStore.openMessages("chat")
    const tab1Session = new ConversationSession("chat", tab1Base, () => {})
    const tab2Session = new ConversationSession("chat", tab2Base, () => {})

    // When Tab 1 proposes a2 locally, Tab 2 inspects the snapshot and rejects a1, then Tab 1 commits
    const a2: ConversationMessage = {
      ...assistantMessage("a2"),
      sql: "SELECT 99;",
      previousSQL: "SELECT 10",
      readAccess: "granted",
      schemaAccess: "granted",
    }
    tab1Session.edit((prev) => [...prev, userMessage("u2"), a2])
    tab1Session.setPendingCurrentSQL({
      messageId: "a2",
      currentSQL: "SELECT 99;",
      currentSQLReadAccess: "granted",
      currentSQLSchemaAccess: "granted",
    })

    const snapshotBeforeCommit = await aiConversationStore.openSnapshot("chat")
    expect(snapshotBeforeCommit?.meta.currentSQL).toBe("SELECT 42")
    expect(snapshotBeforeCommit?.messages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
    ])

    const rejected = await tab2Session.commit(true, {
      suggestion: tab2Base[1],
      field: "isRejected",
      note: "User rejected your latest change.",
      sql: {
        resolveCurrentSQL: (meta, next) =>
          resolveCurrentSQLAfterRejection(meta, next, tab2Base[1]),
      },
    })
    expect(rejected).toBe("saved")
    expect(await aiConversationStore.getMeta("chat")).toMatchObject({
      currentSQL: "SELECT 10",
      currentSQLReadAccess: "restricted",
      currentSQLSchemaAccess: "restricted",
    })

    const saved = await tab1Session.commit(true)

    // Then the merged transcript ends with unactioned a2 and metadata matches a2 atomically
    expect(saved).toBe("saved")
    const merged = await aiConversationStore.getMessages("chat")
    expect(merged.map((m) => m.id)).toContain("a2")
    expect(merged.find((m) => m.id === "a1")?.isRejected).toBe(true)
    expect(await aiConversationStore.getMeta("chat")).toMatchObject({
      currentSQL: "SELECT 99;",
      currentSQLReadAccess: "granted",
      currentSQLSchemaAccess: "granted",
    })
  })

  it.each([
    {
      label: "queryKey-bound chat with restricted baseline and granted a2",
      initialMeta: {
        queryKey: createQueryKey("SELECT 10", 0),
        queryKeyReadAccess: "restricted" as const,
        queryKeySchemaAccess: "restricted" as const,
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "restricted" as const,
        currentSQLSchemaAccess: "restricted" as const,
      },
      a1: {
        ...assistantMessage("a1"),
        sql: "SELECT 42",
        previousSQL: "SELECT 10",
        readAccess: "restricted" as const,
        schemaAccess: "restricted" as const,
      },
      a2: {
        ...assistantMessage("a2"),
        sql: "SELECT 99;",
        previousSQL: "SELECT 10",
        readAccess: "granted" as const,
        schemaAccess: "granted" as const,
      },
      acceptA2: false,
      expectedMeta: {
        currentSQL: "SELECT 99;",
        currentSQLReadAccess: "granted",
        currentSQLSchemaAccess: "granted",
      },
    },
    {
      label:
        "queryKey-bound chat with granted baseline and restricted a2 (provenance inversion)",
      initialMeta: {
        queryKey: createQueryKey("SELECT 10", 0),
        queryKeyReadAccess: "granted" as const,
        queryKeySchemaAccess: "granted" as const,
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "granted" as const,
        currentSQLSchemaAccess: "granted" as const,
      },
      a1: {
        ...assistantMessage("a1"),
        sql: "SELECT 42",
        previousSQL: "SELECT 10",
        readAccess: "granted" as const,
        schemaAccess: "granted" as const,
      },
      a2: {
        ...assistantMessage("a2"),
        sql: "SELECT 99;",
        previousSQL: "SELECT 10",
        readAccess: "restricted" as const,
        schemaAccess: "restricted" as const,
      },
      acceptA2: false,
      expectedMeta: {
        currentSQL: "SELECT 99;",
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    },
    {
      label: "blank chat without queryKey",
      initialMeta: {
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "restricted" as const,
        currentSQLSchemaAccess: "restricted" as const,
      },
      a1: {
        ...assistantMessage("a1"),
        sql: "SELECT 42",
        previousSQL: "",
        readAccess: "restricted" as const,
        schemaAccess: "restricted" as const,
      },
      a2: {
        ...assistantMessage("a2"),
        sql: "SELECT 99;",
        previousSQL: "",
        readAccess: "granted" as const,
        schemaAccess: "granted" as const,
      },
      acceptA2: false,
      expectedMeta: {
        currentSQL: "SELECT 99;",
        currentSQLReadAccess: "granted",
        currentSQLSchemaAccess: "granted",
      },
    },
    {
      label: "Tab 1 accepts a2 with normalized SQL before Tab 2 rejects a1",
      initialMeta: {
        queryKey: createQueryKey("SELECT 10", 0),
        queryKeyReadAccess: "restricted" as const,
        queryKeySchemaAccess: "restricted" as const,
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "restricted" as const,
        currentSQLSchemaAccess: "restricted" as const,
      },
      a1: {
        ...assistantMessage("a1"),
        sql: "SELECT 42",
        previousSQL: "SELECT 10",
        readAccess: "restricted" as const,
        schemaAccess: "restricted" as const,
      },
      a2: {
        ...assistantMessage("a2"),
        sql: "SELECT 99;",
        previousSQL: "SELECT 10",
        readAccess: "granted" as const,
        schemaAccess: "granted" as const,
      },
      acceptA2: true,
      expectedMeta: {
        currentSQL: "SELECT 99",
        currentSQLReadAccess: "granted",
        currentSQLSchemaAccess: "granted",
      },
    },
  ])(
    "preserves newer suggestion currentSQL and provenance when stale Tab 2 rejects a1 after Tab 1 commits ($label)",
    async ({ initialMeta, a1, a2, acceptA2, expectedMeta }) => {
      // Given two tabs open at Turn 1 [u1, a1]
      await aiConversationStore.saveConversation({
        ...conversation("chat", [userMessage("u1"), a1]),
        ...initialMeta,
      })
      const tab1Base = await aiConversationStore.openMessages("chat")
      const tab2Base = await aiConversationStore.openMessages("chat")
      const tab1Session = new ConversationSession("chat", tab1Base, () => {})
      let committedMeta: Awaited<ReturnType<typeof aiConversationStore.getMeta>>
      const tab2Session = new ConversationSession(
        "chat",
        tab2Base,
        () => {},
        undefined,
        {
          onMetaCommitted: (meta) => {
            committedMeta = meta
          },
        },
      )

      // When Tab 1 commits newer suggestion a2 first (and optionally accepts it)
      tab1Session.edit((prev) => [...prev, userMessage("u2"), a2])
      tab1Session.setPendingCurrentSQL({
        messageId: "a2",
        currentSQL: a2.sql,
        currentSQLReadAccess: a2.readAccess,
        currentSQLSchemaAccess: a2.schemaAccess,
      })
      expect(await tab1Session.commit(true)).toBe("saved")
      if (acceptA2) {
        expect(
          await tab1Session.commit(true, {
            suggestion: a2,
            field: "isAccepted",
            note: "User accepted your SQL change.",
            sql: {
              apply: () =>
                Promise.resolve({ queryKey: createQueryKey("SELECT 99", 0) }),
              resolveCurrentSQL: () => ({
                currentSQL: "SELECT 99",
                currentSQLReadAccess: a2.readAccess,
                currentSQLSchemaAccess: a2.schemaAccess,
                queryKeyReadAccess: a2.readAccess,
                queryKeySchemaAccess: a2.schemaAccess,
              }),
            },
          }),
        ).toBe("saved")
      }

      // And stale Tab 2 rejects superseded a1 second
      expect(
        await tab2Session.commit(true, {
          suggestion: tab2Base[1],
          field: "isRejected",
          note: "User rejected your latest change.",
          sql: {
            resolveCurrentSQL: (meta, next) =>
              resolveCurrentSQLAfterRejection(meta, next, tab2Base[1]),
          },
        }),
      ).toBe("saved")

      // Then the merged transcript keeps both a1(isRejected) and a2, and persisted metadata keeps a2's canonical SQL and provenance
      const merged = await aiConversationStore.getMessages("chat")
      expect(merged.find((m) => m.id === "a1")?.isRejected).toBe(true)
      expect(merged.find((m) => m.id === "a2")?.sql).toBe("SELECT 99;")
      const stored = await aiConversationStore.getMeta("chat")
      expect(stored).toMatchObject(expectedMeta)
      expect(committedMeta).toEqual(stored)
    },
  )

  it.each([
    {
      label: "single-tab queryKey-bound chat",
      initialMeta: {
        queryKey: createQueryKey("SELECT 10", 0),
        queryKeyReadAccess: "restricted" as const,
        queryKeySchemaAccess: "restricted" as const,
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "granted" as const,
        currentSQLSchemaAccess: "granted" as const,
      },
      initialMessages: [
        userMessage("u1"),
        {
          ...assistantMessage("a1"),
          sql: "SELECT 42",
          previousSQL: "SELECT 10",
          readAccess: "granted" as const,
          schemaAccess: "granted" as const,
        },
      ],
      tab1FollowUp: undefined as ConversationMessage[] | undefined,
      rejectId: "a1",
      expectedMeta: {
        currentSQL: "SELECT 10",
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    },
    {
      label: "single-tab blank chat with empty previousSQL",
      initialMeta: {
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "granted" as const,
        currentSQLSchemaAccess: "granted" as const,
      },
      initialMessages: [
        userMessage("u1"),
        {
          ...assistantMessage("a1"),
          sql: "SELECT 42",
          previousSQL: "",
          readAccess: "granted" as const,
          schemaAccess: "granted" as const,
        },
      ],
      tab1FollowUp: undefined,
      rejectId: "a1",
      expectedMeta: {
        currentSQL: "",
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    },
    {
      label: "single-tab blank chat with non-empty previousSQL",
      initialMeta: {
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "restricted" as const,
        currentSQLSchemaAccess: "restricted" as const,
      },
      initialMessages: [
        userMessage("u1"),
        {
          ...assistantMessage("a1"),
          sql: "SELECT 42",
          previousSQL: "SELECT 7",
          previousSQLReadAccess: "granted" as const,
          previousSQLSchemaAccess: "granted" as const,
          readAccess: "restricted" as const,
          schemaAccess: "restricted" as const,
        },
      ],
      tab1FollowUp: undefined,
      rejectId: "a1",
      expectedMeta: {
        currentSQL: "SELECT 7",
        currentSQLReadAccess: "granted",
        currentSQLSchemaAccess: "granted",
      },
    },
    {
      label: "single-tab rejecting newest a2 after an earlier unactioned a1",
      initialMeta: {
        queryKey: createQueryKey("SELECT 10", 0),
        queryKeyReadAccess: "restricted" as const,
        queryKeySchemaAccess: "restricted" as const,
        currentSQL: "SELECT 99;",
        currentSQLReadAccess: "granted" as const,
        currentSQLSchemaAccess: "granted" as const,
      },
      initialMessages: [
        userMessage("u1"),
        {
          ...assistantMessage("a1"),
          sql: "SELECT 42",
          previousSQL: "SELECT 10",
          readAccess: "granted" as const,
          schemaAccess: "granted" as const,
        },
        userMessage("u2"),
        {
          ...assistantMessage("a2"),
          sql: "SELECT 99;",
          previousSQL: "SELECT 10",
          readAccess: "granted" as const,
          schemaAccess: "granted" as const,
        },
      ],
      tab1FollowUp: undefined,
      rejectId: "a2",
      expectedMeta: {
        currentSQL: "SELECT 10",
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    },
    {
      label: "cross-tab follow-up without SQL after a1",
      initialMeta: {
        queryKey: createQueryKey("SELECT 10", 0),
        queryKeyReadAccess: "restricted" as const,
        queryKeySchemaAccess: "restricted" as const,
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "granted" as const,
        currentSQLSchemaAccess: "granted" as const,
      },
      initialMessages: [
        userMessage("u1"),
        {
          ...assistantMessage("a1"),
          sql: "SELECT 42",
          previousSQL: "SELECT 10",
          readAccess: "granted" as const,
          schemaAccess: "granted" as const,
        },
      ],
      tab1FollowUp: [userMessage("u2"), assistantMessage("a2")],
      rejectId: "a1",
      expectedMeta: {
        currentSQL: "SELECT 10",
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    },
    {
      label: "cross-tab follow-up with unchanged SQL equal to previousSQL",
      initialMeta: {
        queryKey: createQueryKey("SELECT 10", 0),
        queryKeyReadAccess: "restricted" as const,
        queryKeySchemaAccess: "restricted" as const,
        currentSQL: "SELECT 42",
        currentSQLReadAccess: "granted" as const,
        currentSQLSchemaAccess: "granted" as const,
      },
      initialMessages: [
        userMessage("u1"),
        {
          ...assistantMessage("a1"),
          sql: "SELECT 42",
          previousSQL: "SELECT 10",
          readAccess: "granted" as const,
          schemaAccess: "granted" as const,
        },
      ],
      tab1FollowUp: [
        userMessage("u2"),
        {
          ...assistantMessage("a2"),
          sql: "SELECT 10;",
          previousSQL: "SELECT 10",
          readAccess: "granted" as const,
          schemaAccess: "granted" as const,
        },
      ],
      rejectId: "a1",
      expectedMeta: {
        currentSQL: "SELECT 10",
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
      },
    },
  ])(
    "reverts currentSQL and provenance when rejecting the newest effective suggestion ($label)",
    async ({
      initialMeta,
      initialMessages,
      tab1FollowUp,
      rejectId,
      expectedMeta,
    }) => {
      // Given a persisted chat with pending suggestion(s)
      await aiConversationStore.saveConversation({
        ...conversation("chat", initialMessages),
        ...initialMeta,
      })
      const base = await aiConversationStore.openMessages("chat")
      if (tab1FollowUp) {
        const otherBase = await aiConversationStore.openMessages("chat")
        await aiConversationStore.saveMessages(
          "chat",
          [...otherBase, ...tab1FollowUp],
          { basedOn: otherBase },
        )
      }
      const session = new ConversationSession("chat", base, () => {})
      const suggestion = base.find((m) => m.id === rejectId)!

      // When rejecting the suggestion
      expect(
        await session.commit(true, {
          suggestion,
          field: "isRejected",
          note: "User rejected your latest change.",
          sql: {
            resolveCurrentSQL: (meta, next) =>
              resolveCurrentSQLAfterRejection(meta, next, suggestion),
          },
        }),
      ).toBe("saved")

      // Then metadata reverts cleanly to queryKey / previousSQL / empty
      expect(await aiConversationStore.getMeta("chat")).toMatchObject(
        expectedMeta,
      )
    },
  )

  it.each([
    {
      label: "a newer non-rejected suggestion already committed in another tab",
      setup: async () => {
        const a1: ConversationMessage = {
          ...assistantMessage("a1"),
          sql: "SELECT 1",
        }
        const a2: ConversationMessage = {
          ...assistantMessage("a2"),
          sql: "SELECT 2",
          readAccess: "restricted",
          schemaAccess: "restricted",
        }
        await aiConversationStore.saveConversation({
          ...conversation("chat", [userMessage("u1"), a1]),
          currentSQL: "SELECT 1",
          currentSQLReadAccess: "restricted",
          currentSQLSchemaAccess: "restricted",
        })
        const tab1Base = await aiConversationStore.openMessages("chat")
        const tab2Base = await aiConversationStore.openMessages("chat")
        await aiConversationStore.saveMessages(
          "chat",
          [...tab2Base, userMessage("u2"), a2],
          {
            basedOn: tab2Base,
            pendingSQL: {
              messageId: "a2",
              currentSQL: "SELECT 2",
              currentSQLReadAccess: "restricted",
              currentSQLSchemaAccess: "restricted",
            },
          },
        )
        return {
          tab1Base,
          tab1Messages: [
            tab1Base[0],
            { ...tab1Base[1], receivedBy: ["agent"] },
          ],
          pendingSQL: {
            messageId: "a1",
            currentSQL: "SELECT 1",
            currentSQLReadAccess: "granted" as const,
            currentSQLSchemaAccess: "granted" as const,
          },
          expectedMeta: {
            currentSQL: "SELECT 2",
            currentSQLReadAccess: "restricted",
            currentSQLSchemaAccess: "restricted",
          },
        }
      },
    },
    {
      label: "the referenced suggestion was already accepted in another tab",
      setup: async () => {
        const a1: ConversationMessage = {
          ...assistantMessage("a1"),
          sql: "SELECT 42;",
        }
        await aiConversationStore.saveConversation({
          ...conversation("chat", [userMessage("u1"), a1]),
          currentSQL: "SELECT 10",
          currentSQLReadAccess: "restricted",
          currentSQLSchemaAccess: "restricted",
        })
        const tab1Base = await aiConversationStore.openMessages("chat")
        const tab2Base = await aiConversationStore.openMessages("chat")
        await aiConversationStore.saveMessages(
          "chat",
          [tab2Base[0], { ...tab2Base[1], isAccepted: true }],
          {
            basedOn: tab2Base,
            suggestionSQL: {
              messageId: "a1",
              resolveCurrentSQL: () => ({
                currentSQL: "SELECT 42",
                currentSQLReadAccess: "restricted",
                currentSQLSchemaAccess: "restricted",
              }),
            },
          },
        )
        return {
          tab1Base,
          tab1Messages: [
            ...tab1Base,
            userMessage("u2"),
            assistantMessage("a2"),
          ],
          pendingSQL: {
            messageId: "a1",
            currentSQL: "SELECT 42;",
            currentSQLReadAccess: "granted" as const,
            currentSQLSchemaAccess: "granted" as const,
          },
          expectedMeta: {
            currentSQL: "SELECT 42",
            currentSQLReadAccess: "restricted",
            currentSQLSchemaAccess: "restricted",
          },
        }
      },
    },
    {
      label: "the referenced suggestion was already rejected in another tab",
      setup: async () => {
        const a1: ConversationMessage = {
          ...assistantMessage("a1"),
          sql: "SELECT 42;",
        }
        await aiConversationStore.saveConversation({
          ...conversation("chat", [userMessage("u1"), a1]),
          currentSQL: "SELECT 42;",
          currentSQLReadAccess: "granted",
          currentSQLSchemaAccess: "granted",
        })
        const tab1Base = await aiConversationStore.openMessages("chat")
        const tab2Base = await aiConversationStore.openMessages("chat")
        await aiConversationStore.saveMessages(
          "chat",
          [tab2Base[0], { ...tab2Base[1], isRejected: true }],
          {
            basedOn: tab2Base,
            suggestionSQL: {
              messageId: "a1",
              resolveCurrentSQL: () => ({
                currentSQL: "SELECT 10",
                currentSQLReadAccess: "restricted",
                currentSQLSchemaAccess: "restricted",
              }),
            },
          },
        )
        return {
          tab1Base,
          tab1Messages: [
            ...tab1Base,
            userMessage("u2"),
            assistantMessage("a2"),
          ],
          pendingSQL: {
            messageId: "a1",
            currentSQL: "SELECT 42;",
            currentSQLReadAccess: "granted" as const,
            currentSQLSchemaAccess: "granted" as const,
          },
          expectedMeta: {
            currentSQL: "SELECT 10",
            currentSQLReadAccess: "restricted",
            currentSQLSchemaAccess: "restricted",
          },
        }
      },
    },
  ])("does not apply stale pendingSQL when $label", async ({ setup }) => {
    // Given
    const { tab1Base, tab1Messages, pendingSQL, expectedMeta } = await setup()

    // When
    await aiConversationStore.saveMessages("chat", tab1Messages, {
      basedOn: tab1Base,
      pendingSQL,
    })

    // Then
    expect(await aiConversationStore.getMeta("chat")).toMatchObject(
      expectedMeta,
    )
  })

  it.each([
    {
      state: "an undecided one gives way to the query before it",
      removed: {},
      restored: { currentSQL: "SELECT 2", currentSQLReadAccess: "restricted" },
    },
    {
      state: "so does a rejected one",
      removed: { isRejected: true },
      currentSQL: "SELECT 1",
      restored: { currentSQL: "SELECT 2", currentSQLReadAccess: "restricted" },
    },
    {
      state: "an accepted one stays",
      removed: { isAccepted: true },
      restored: { currentSQL: "SELECT 42;", currentSQLReadAccess: "granted" },
    },
    {
      state: "a query accepted after an undecided one stays",
      removed: {},
      accepted: "SELECT 3",
      currentSQL: "SELECT 3",
      restored: { currentSQL: "SELECT 3", currentSQLReadAccess: "granted" },
    },
    {
      state: "one that another tab accepted, not seen here, stays",
      removed: {},
      accepted: "SELECT 42",
      restored: { currentSQL: "SELECT 42;", currentSQLReadAccess: "granted" },
    },
    {
      state: "a query accepted after a rejected one stays",
      removed: { isRejected: true },
      accepted: "SELECT 3",
      currentSQL: "SELECT 3",
      restored: { currentSQL: "SELECT 3", currentSQLReadAccess: "granted" },
    },
  ])(
    "restores the chat's query when Retry removes a suggestion: $state",
    async ({
      removed,
      restored,
      accepted = "SELECT 1",
      currentSQL = "SELECT 42;",
    }) => {
      // Given a chat whose last reply suggested a query in place of another
      await aiConversationStore.saveConversation({
        ...conversation("chat", [
          userMessage("u"),
          {
            ...assistantMessage("removed"),
            sql: "SELECT 42;",
            previousSQL: "SELECT 1",
            replacedCurrentSQL: {
              currentSQL: "SELECT 2",
              currentSQLReadAccess: "restricted",
            },
            ...removed,
          },
        ]),
        queryKey: createQueryKey(accepted, 0),
        currentSQL,
        currentSQLReadAccess: "granted",
      })
      const basedOn = await aiConversationStore.openMessages("chat")

      // When a retry replaces that reply with one that suggests nothing
      await aiConversationStore.saveMessages(
        "chat",
        [userMessage("retry"), assistantMessage("new")],
        { basedOn },
      )

      // Then
      expect(await aiConversationStore.getMeta("chat")).toMatchObject(restored)
    },
  )

  it("clears previous currentSQL access markers when a winning unstamped pendingSQL has undefined provenance", async () => {
    // Given a persisted chat whose currentSQL previously had restricted provenance
    await aiConversationStore.saveConversation({
      ...conversation("chat", [userMessage("u1"), assistantMessage("a1")]),
      currentSQL: "SELECT 1",
      currentSQLReadAccess: "restricted",
      currentSQLSchemaAccess: "restricted",
    })
    const opened = await aiConversationStore.openMessages("chat")
    const unstamped: ConversationMessage = {
      ...assistantMessage("a2"),
      sql: "SELECT 2;",
    }

    // When a newer unstamped suggestion commits via saveMessages
    let committedMeta: Awaited<ReturnType<typeof aiConversationStore.getMeta>>
    await aiConversationStore.saveMessages(
      "chat",
      [...opened, userMessage("u2"), unstamped],
      {
        basedOn: opened,
        pendingSQL: {
          messageId: "a2",
          currentSQL: "SELECT 2;",
          currentSQLReadAccess: undefined,
          currentSQLSchemaAccess: undefined,
        },
        onMetaCommitted: (meta) => {
          committedMeta = meta
        },
      },
    )

    // Then Dexie and the committed metadata snapshot both clear the stale provenance markers
    const stored = await aiConversationStore.getMeta("chat")
    expect(stored?.currentSQL).toBe("SELECT 2;")
    expect(stored?.currentSQLReadAccess).toBeUndefined()
    expect(stored?.currentSQLSchemaAccess).toBeUndefined()
    expect(committedMeta).toEqual(stored)
  })
})
