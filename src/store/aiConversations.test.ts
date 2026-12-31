import "../test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decompressSync, strFromU8 } from "fflate"
import { db, type PersistedMessages } from "./db"
import {
  aiConversationStore,
  resolveCurrentSQLAfterRejection,
  shouldApplyPendingCurrentSQL,
  withReplacedQueries,
} from "./aiConversations"
import type { MessagePayloads } from "./messagePayloads"
import type {
  AIConversation,
  ConversationMessage,
} from "../providers/AIConversationProvider/types"
import { AIOperationStatus } from "../providers/AIStatusProvider"
import {
  buildContinuationPrompt,
  REJECTION_NOTE,
} from "../providers/AIConversationProvider/utils"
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

const suggestion = (
  id: string,
  sql: string,
  overrides?: Partial<ConversationMessage>,
): ConversationMessage => ({ ...assistantMessage(id), sql, ...overrides })

const access = (
  key: "currentSQL" | "previousSQL" | "queryKey",
  value: "granted" | "restricted",
) => ({ [`${key}ReadAccess`]: value, [`${key}SchemaAccess`]: value })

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

  it("merges Retry after another tab accepts a suggestion, with the failed turn's image and the messages a summary stood for", async () => {
    // Given a failed turn still open in its original tab, in a chat whose
    // start is summarized
    const start = userMessage("start")
    const summary = {
      ...userMessage("summary"),
      content: buildContinuationPrompt("The start."),
      hideFromUI: true,
    }
    const summarized = [{ ...start, isCompacted: true }, summary]
    const pending = suggestion("suggestion", "SELECT 1")
    const question = userMessage("question", [image("a")])
    const failed = {
      ...assistantMessage("failure"),
      error: "Stopped",
      reasoning: undefined,
    }
    const base = [...summarized, pending, question, failed]
    await aiConversationStore.saveConversation(conversation("chat", []))
    await aiConversationStore.saveMessages("chat", base)
    const other = await aiConversationStore.openMessages("chat")
    const accepted = { ...pending, isAccepted: true }
    await aiConversationStore.saveMessages(
      "chat",
      other.map((m) => (m.id === pending.id ? accepted : m)),
      { basedOn: other },
    )

    // When Retry replaces both the question and its failed answer
    const retry = { ...question, id: "retry" }
    const answer = assistantMessage("recovered")
    await aiConversationStore.saveMessages(
      "chat",
      [...summarized, pending, retry, answer],
      { basedOn: base },
    )

    // Then the start is back in place of its summary, which is outdated
    expect(await aiConversationStore.getMessages("chat")).toEqual([
      start,
      accepted,
      retry,
      answer,
    ])
    expect(await storedImageKeys("chat")).toEqual([["chat", "retry"]])
  })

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

describe("resolveCurrentSQLAfterRejection", () => {
  const KEY = {
    queryKey: createQueryKey("SELECT 10", 0),
    ...access("queryKey", "restricted"),
  }
  const BACK_TO_KEY = {
    currentSQL: "SELECT 10",
    ...access("currentSQL", "restricted"),
  }
  const COMMITTED = {
    currentSQL: "SELECT 99;",
    ...access("currentSQL", "granted"),
  }
  const FROM_KEY = { previousSQL: "SELECT 10" }

  it.each<{
    state: string
    meta?: object
    rejected?: Partial<ConversationMessage>
    before?: ConversationMessage[]
    after?: ConversationMessage[]
    expected: object
  }>([
    { state: "goes back to the accepted query", expected: BACK_TO_KEY },
    {
      state: "goes back to an empty chat's empty query",
      meta: {},
      rejected: { previousSQL: "" },
      expected: { currentSQL: "", ...access("currentSQL", "restricted") },
    },
    {
      state: "goes back to the query it replaced, with that query's access",
      meta: {},
      rejected: {
        previousSQL: "SELECT 7",
        ...access("previousSQL", "granted"),
      },
      expected: {
        currentSQL: "SELECT 7",
        ...access("currentSQL", "granted"),
      },
    },
    {
      state: "skips an earlier undecided suggestion",
      before: [suggestion("a0", "SELECT 42", FROM_KEY)],
      expected: BACK_TO_KEY,
    },
    {
      state: "ignores a later reply without a query",
      after: [assistantMessage("a2")],
      expected: BACK_TO_KEY,
    },
    {
      state: "ignores a later reply that repeats the accepted query",
      after: [suggestion("a2", "SELECT 10;", FROM_KEY)],
      expected: BACK_TO_KEY,
    },
    {
      state: "keeps a later suggestion of another tab",
      after: [suggestion("a2", "SELECT 99;", FROM_KEY)],
      expected: COMMITTED,
    },
    {
      state: "keeps the query another tab accepted later",
      after: [
        suggestion("a2", "SELECT 10;", { ...FROM_KEY, isAccepted: true }),
      ],
      expected: COMMITTED,
    },
  ])(
    "$state",
    ({
      meta = KEY,
      rejected = FROM_KEY,
      before = [],
      after = [],
      expected,
    }) => {
      // Given a saved chat whose suggestion a1 the user just rejected
      const a1 = suggestion("a1", "SELECT 42", rejected)
      const saved = {
        ...conversation("chat", []),
        hasMessages: true,
        ...COMMITTED,
        ...meta,
      }

      // When
      const resolved = resolveCurrentSQLAfterRejection(
        saved,
        [...before, { ...a1, isRejected: true }, ...after],
        a1,
      )

      // Then
      expect(resolved).toMatchObject(expected)
    },
  )
})

describe("withReplacedQueries", () => {
  it.each([
    { given: "granted" as const },
    { given: "restricted" as const },
    // A chat that an earlier version saved has no such record.
    { given: undefined },
  ])(
    "keeps the accepted query's access with it for the diff: $given",
    ({ given }) => {
      // When a suggestion takes the place of an accepted query
      const { previousSQL, previousSQLReadAccess, previousSQLSchemaAccess } =
        withReplacedQueries(suggestion("a1", "SELECT 1"), {
          ...conversation("chat", []),
          hasMessages: true,
          queryKey: createQueryKey("SELECT 10", 0),
          queryKeyReadAccess: given,
          queryKeySchemaAccess: given,
        })

      // Then
      expect({
        previousSQL,
        previousSQLReadAccess,
        previousSQLSchemaAccess,
      }).toEqual({
        previousSQL: "SELECT 10",
        previousSQLReadAccess: given,
        previousSQLSchemaAccess: given,
      })
    },
  )

  it("clears stale previousSQL access markers when the replaced queryKey has no access record", () => {
    // Given a suggestion carrying restricted markers from an earlier turn
    const existing = {
      ...suggestion("a1", "SELECT 1"),
      previousSQLReadAccess: "restricted" as const,
      previousSQLSchemaAccess: "restricted" as const,
    }

    // When another tab accepted a legacy query with no access record
    const updated = withReplacedQueries(existing, {
      ...conversation("chat", []),
      hasMessages: true,
      queryKey: createQueryKey("SELECT 10", 0),
      queryKeyReadAccess: undefined,
      queryKeySchemaAccess: undefined,
    })

    // Then the stale restricted markers are removed
    expect(updated.previousSQL).toBe("SELECT 10")
    expect(updated.previousSQLReadAccess).toBeUndefined()
    expect(updated.previousSQLSchemaAccess).toBeUndefined()
    expect("previousSQLReadAccess" in updated).toBe(false)
    expect("previousSQLSchemaAccess" in updated).toBe(false)
  })
})

describe("shouldApplyPendingCurrentSQL", () => {
  it.each([
    { state: "still undecided", decision: {}, applies: true },
    { state: "accepted", decision: { isAccepted: true }, applies: false },
    { state: "rejected", decision: { isRejected: true }, applies: false },
  ])(
    "for a suggestion that is $state in the saved chat: $applies",
    ({ decision, applies }) => {
      // Given the chat as merged with another tab's, and a later reply
      const merged = [
        suggestion("a1", "SELECT 42;", decision),
        userMessage("u2"),
        assistantMessage("a2"),
      ]

      // Then
      expect(
        shouldApplyPendingCurrentSQL(merged, {
          messageId: "a1",
          currentSQL: "SELECT 42;",
        }),
      ).toBe(applies)
    },
  )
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

  it("does not apply stale pendingSQL when a newer non-rejected suggestion already committed in another tab", async () => {
    // Given two tabs with suggestion a1, of which one saves a newer a2
    await aiConversationStore.saveConversation({
      ...conversation("chat", [
        userMessage("u1"),
        suggestion("a1", "SELECT 1"),
      ]),
      currentSQL: "SELECT 1",
      ...access("currentSQL", "restricted"),
    })
    const tab1Base = await aiConversationStore.openMessages("chat")
    const tab2Base = await aiConversationStore.openMessages("chat")
    await aiConversationStore.saveMessages(
      "chat",
      [...tab2Base, userMessage("u2"), suggestion("a2", "SELECT 2")],
      {
        basedOn: tab2Base,
        pendingSQL: {
          messageId: "a2",
          currentSQL: "SELECT 2",
          ...access("currentSQL", "restricted"),
        },
      },
    )

    // When the other tab saves with a1 as its pending query
    await aiConversationStore.saveMessages(
      "chat",
      [tab1Base[0], { ...tab1Base[1], receivedBy: ["agent"] }],
      {
        basedOn: tab1Base,
        pendingSQL: {
          messageId: "a1",
          currentSQL: "SELECT 1",
          ...access("currentSQL", "granted"),
        },
      },
    )

    // Then
    expect(await aiConversationStore.getMeta("chat")).toMatchObject({
      currentSQL: "SELECT 2",
      ...access("currentSQL", "restricted"),
    })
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
