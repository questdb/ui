import { describe, expect, it } from "vitest"
import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { buildContinuationPrompt } from "../../providers/AIConversationProvider/utils"
import {
  leftOutNotice,
  projectApiHistory,
  SCHEMA_CONTEXT_WITHHELD,
} from "../ai/historyAccess"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import { READ_CONTEXT_WITHHELD } from "../tools/agentReadPolicy"
import {
  INCOMPLETE_REPLY_NOTE,
  MAX_HISTORY_CHARS,
  MAX_PROMPT_CHARS,
  priorConversationFor,
  titleFromMessage,
  withReceipt,
} from "./priorConversation"

const fullAccess = { canRead: true, canAccessSchema: true }
const schemaOnly = { canRead: false, canAccessSchema: true }

const message = (
  overrides: Partial<ConversationMessage> & Pick<ConversationMessage, "role">,
): ConversationMessage => ({
  id: crypto.randomUUID(),
  timestamp: 0,
  content: "",
  ...overrides,
})

const priorText = (...args: Parameters<typeof priorConversationFor>) =>
  priorConversationFor(...args).text

// Messages an agent session got in one prompt.
const receivedBy = (sessionId: string, messages: ConversationMessage[]) =>
  withReceipt(messages, {
    sessionId,
    messageIds: messages.map(({ id }) => id),
    replacesLostSession: false,
  })

const handOver = (...turns: string[]) =>
  [
    "<earlier_conversation>",
    "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:",
    ...turns,
    "</earlier_conversation>",
  ].join("\n")

// What a session that lost its context reads back of its own conversation.
const restoredHistory = (...turns: string[]) =>
  [
    "<earlier_conversation>",
    "Your earlier conversation in this chat, oldest first:",
    ...turns,
    "</earlier_conversation>",
  ].join("\n")

// Messages of the user that no agent received.
const undelivered = (...turns: string[]) =>
  [
    "<earlier_conversation>",
    "Earlier messages in this chat that did not reach you, oldest first:",
    ...turns,
    "</earlier_conversation>",
  ].join("\n")

describe("priorConversationFor", () => {
  it("carries the active compaction summary alongside the recent transcript", () => {
    const history = [
      message({
        role: "user",
        content: "old verbatim turn",
        isCompacted: true,
      }),
      message({
        role: "user",
        content:
          "## PREVIOUS CONVERSATION SUMMARY:\n\nUse UTC for daily totals.\n\n\n**Continue helping the user from where we left off.**",
        hideFromUI: true,
      }),
      ...Array.from({ length: 20 }, () =>
        message({ role: "user", content: "Recent question" }),
      ),
    ]
    const prior = priorText(history, "claude", fullAccess)
    expect(prior).toContain("Summary of older turns: Use UTC for daily totals.")
    expect(prior).toContain("User: Recent question")
    expect(prior).not.toContain("old verbatim turn")
  })

  it("hands over whole messages from the newest back until one does not fit, beside the summary and the current SQL", () => {
    // Given a summarized chat whose recent messages are too long together
    const summary = "s".repeat(10_000)
    const long = "x".repeat(MAX_HISTORY_CHARS - 20_000)
    const history = [
      message({
        role: "user",
        hideFromUI: true,
        content: buildContinuationPrompt(summary),
      }),
      message({ role: "user", content: "Use UTC." }),
      message({ role: "assistant", content: "z".repeat(20_000) }),
      message({ role: "user", content: long }),
      ...Array.from({ length: 30 }, () =>
        message({ role: "tool", content: "{}", hideFromUI: true }),
      ),
      message({ role: "assistant", content: "Final reply" }),
    ]

    // When the chat goes to an agent
    const prior = priorText(history, "claude", fullAccess, "SELECT 22;")

    // Then only the older messages are missing, also one that would fit
    expect(prior).toBe(
      handOver(
        `Summary of older turns: ${summary}`,
        "2 earlier messages are not included.",
        `User: ${long}`,
        "Assistant: Final reply",
        "Current canonical SQL (use this version, not historical SQL above):\nSELECT 22;",
      ),
    )
  })

  it("cuts the newest message rather than leaving it out, and keeps its cut-off note", () => {
    // Given a last reply that is too long by itself, and stopped early
    const history = [
      message({ role: "user", content: "List the logs" }),
      message({
        role: "assistant",
        content: "x".repeat(MAX_HISTORY_CHARS + 1),
        incomplete: true,
      }),
    ]

    // When the chat goes to an agent
    const lines = priorText(history, "claude", fullAccess)?.split("\n") ?? []

    // Then it gets the start of the reply
    expect(lines.slice(2, -1)).toEqual([
      "1 earlier message is not included.",
      expect.stringMatching(/^Assistant: x+…$/),
      INCOMPLETE_REPLY_NOTE,
    ])
    expect(lines[3].length).toBeGreaterThan(MAX_HISTORY_CHARS - 100)
  })

  it("clamps answered history and restore prompts within the 1M wire limit", () => {
    // Given unseen answered history and a large prompt near the 1M wire cap
    const history = Array.from({ length: 10 }, (_, i) =>
      message({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `turn-${i}-${"a".repeat(12_000)}`,
      }),
    )
    const promptChars = 950_000

    // When building handover and restored-session priors
    const handover = priorConversationFor(
      history,
      "session-a",
      fullAccess,
      "SELECT 1;",
      false,
      { promptChars },
    )
    const restored = priorConversationFor(
      receivedBy("session-a", history),
      "session-a",
      fullAccess,
      "SELECT 1;",
      true,
      { promptChars },
    )

    // Then the combined wire payload never exceeds MAX_PROMPT_CHARS
    expect(handover.text).toBeTruthy()
    expect(handover.text!.length + 2 + promptChars).toBeLessThanOrEqual(
      MAX_PROMPT_CHARS,
    )
    expect(handover.text).toContain("earlier messages are not included.")
    expect(restored.text).toBeTruthy()
    expect(restored.text!.length + 2 + promptChars).toBeLessThanOrEqual(
      MAX_PROMPT_CHARS,
    )
  })

  it("defers unseen history without marking it covered when a prompt leaves no wrapper room", () => {
    // Given unseen history and a prompt that consumes almost the entire 1M wire limit
    const history = [
      message({ role: "user", content: "Older question" }),
      message({ role: "assistant", content: "Older answer" }),
    ]
    const promptChars = MAX_PROMPT_CHARS - 10

    // When building prior context
    const prior = priorConversationFor(
      history,
      "session-a",
      fullAccess,
      undefined,
      false,
      { promptChars },
    )

    // Then no prefix overflows the wire limit and unseen messages remain uncovered
    expect(prior.text).toBeNull()
    expect(prior.messageIds).toEqual([])
    expect(prior.coverage.size).toBe(0)
  })

  it("keeps mixed summary, SQL, undelivered, answered, and withheld text under the 1M wire cap", () => {
    // Given every section present alongside a large prompt
    const summary = "s".repeat(20_000)
    const history = [
      message({
        role: "user",
        hideFromUI: true,
        content: buildContinuationPrompt(summary),
        readAccess: "restricted",
        schemaAccess: "restricted",
      }),
      message({
        role: "assistant",
        content: "r".repeat(40_000),
        readAccess: "restricted",
        schemaAccess: "restricted",
      }),
      message({
        role: "user",
        content: "u".repeat(30_000),
        addressedToLocalAgentSessionId: "session-a",
        receivedBy: [],
        readAccess: "restricted",
        schemaAccess: "restricted",
      }),
      message({
        role: "assistant",
        content: "secret",
        readAccess: "granted",
        schemaAccess: "granted",
      }),
    ]
    const promptChars = 945_000

    // When building prior context without Read permission
    const prior = priorConversationFor(
      history,
      "session-a",
      schemaOnly,
      {
        sql: "SELECT 1;",
        readAccess: "restricted",
        schemaAccess: "restricted",
      },
      false,
      { promptChars },
    )

    // Then total wire length stays within MAX_PROMPT_CHARS
    expect(prior.text).toBeTruthy()
    expect(prior.text!.length + 2 + promptChars).toBeLessThanOrEqual(
      MAX_PROMPT_CHARS,
    )
  })

  it("prioritizes live canonical SQL over stale history near the 1M wire limit and signals when SQL cannot fit", () => {
    // Given unseen history with stale SQL and a live canonical SQL query
    const history = [
      message({ role: "user", content: "Count?" }),
      message({
        role: "assistant",
        content: "Here is a query.",
        sql: "SELECT 1;",
        readAccess: "restricted",
        schemaAccess: "restricted",
      }),
    ]
    const canonicalSQL = `SELECT '${"x".repeat(190)}';`

    // When canonical SQL fits standalone but not inside the conversation wrapper
    const standalonePromptChars = 999_473
    const standalone = priorConversationFor(
      history,
      "session-a",
      schemaOnly,
      {
        sql: canonicalSQL,
        readAccess: "restricted",
        schemaAccess: "restricted",
      },
      false,
      { promptChars: standalonePromptChars },
    )

    // Then live canonical SQL is kept, stale history is omitted and left uncovered
    expect(standalone.text).toContain(canonicalSQL)
    expect(standalone.text).not.toContain("SELECT 1;")
    expect(standalone.currentSQLOmitted).toBe(false)
    expect(standalone.messageIds).toEqual([])
    expect(standalone.coverage.size).toBe(0)
    expect(
      standalone.text!.length + 2 + standalonePromptChars,
    ).toBeLessThanOrEqual(MAX_PROMPT_CHARS)

    // When canonical SQL is too large to fit in the remaining wire budget at all
    const hugeSQL = `SELECT '${"y".repeat(2_000)}';`
    const tightPromptChars = 999_000
    const omitted = priorConversationFor(
      history,
      "session-a",
      fullAccess,
      hugeSQL,
      false,
      { promptChars: tightPromptChars },
    )

    // Then stale history is not emitted, the agent receives an explicit omission note, and currentSQLOmitted is set
    expect(omitted.text).not.toContain("SELECT 1;")
    expect(omitted.text).toContain("Current canonical SQL was omitted")
    expect(omitted.currentSQLOmitted).toBe(true)
    expect(omitted.messageIds).toEqual([])
    expect(omitted.text!.length + 2 + tightPromptChars).toBeLessThanOrEqual(
      MAX_PROMPT_CHARS,
    )
  })

  it("still includes recent answered turns when an oversized compaction summary overflows", () => {
    // Given an oversized unseen compaction summary followed by short recent answered turns
    const summaryMsg = message({
      role: "user",
      hideFromUI: true,
      content: buildContinuationPrompt("s".repeat(20_000)),
    })
    const recentUser = message({ role: "user", content: "Recent question?" })
    const recentAssistant = message({
      role: "assistant",
      content: "Recent answer.",
    })
    const promptChars = 985_000

    // When building prior context with ~15k chars of room (too small for 20k summary, plenty for recent turns)
    const prior = priorConversationFor(
      [summaryMsg, recentUser, recentAssistant],
      "session-a",
      fullAccess,
      undefined,
      false,
      { promptChars },
    )

    // Then the summary is counted as omitted while recent answered turns remain intact and whole
    expect(prior.text).toBeTruthy()
    expect(prior.text!.length + 2 + promptChars).toBeLessThanOrEqual(
      MAX_PROMPT_CHARS,
    )
    expect(prior.text).toContain("1 earlier message is not included.")
    expect(prior.text).toContain("User: Recent question?")
    expect(prior.text).toContain("Assistant: Recent answer.")
    expect(prior.coverage.get(summaryMsg.id)).toBe("part")
    expect(prior.coverage.get(recentUser.id)).toBe("whole")
    expect(prior.coverage.get(recentAssistant.id)).toBe("whole")
  })

  it("makes the live query authoritative over accepted and rejected historical SQL", () => {
    const history = [
      message({ role: "assistant", sql: "SELECT 22;", isAccepted: true }),
      message({
        role: "assistant",
        sql: "SELECT 33;",
        previousSQL: "SELECT 22;",
        isRejected: true,
        content: "A very long rationale ".repeat(300),
      }),
    ]
    const prior = priorText(history, "session-a", fullAccess, "SELECT 44;")
    expect(prior).toContain("Suggested SQL (the user accepted it):\nSELECT 22;")
    expect(prior).toContain(
      "Suggested SQL (the user rejected it):\nSELECT 33;\nRestored SQL at that point:\nSELECT 22;",
    )
    expect(prior).toContain(
      "Current canonical SQL (use this version, not historical SQL above):\nSELECT 44;",
    )
  })

  it.each([
    {
      displayType: "ask_request",
      sql: "SELECT 1",
      shown: "Attached SQL:\nSELECT 1",
    },
    {
      displayType: "schema_explain_request",
      shown:
        "Explain the schema of a table: an overview, detailed column descriptions and storage details.",
    },
    {
      displayType: "health_issue_request",
      shown: "Analyze a table health issue and provide steps for resolution.",
    },
  ] as const)(
    "hands over a $displayType stored without its display data as the chat shows it, without its prompt",
    ({ displayType, shown, ...stored }) => {
      // Given a request stored with its prompt but without its display data
      const history = [
        message({
          role: "user",
          content: "Hidden prompt",
          displayType,
          ...stored,
        }),
      ]

      // When an agent takes the chat over
      const prior = priorText(history, "agent-session", fullAccess)

      // Then it reads only what the chat could show of the request
      expect(prior).toBe(handOver(`User: ${shown}`))
    },
  )

  it("withholds an undelivered message and its image while the agent lacks the access it was written with", () => {
    // Given a message written with Read that no agent got
    const history = [
      message({
        role: "user",
        content: "Explain this chart",
        images: [{ mimeType: "image/png", data: "chart" }],
        addressedToLocalAgentSessionId: "session-a",
        receivedBy: [],
        readAccess: "granted",
        schemaAccess: "granted",
      }),
    ]
    const next = (access: typeof fullAccess) =>
      priorConversationFor(history, "session-a", access, undefined, false, {
        maxImages: 4,
      })

    // When the next message goes out without Read, and with it
    const without = next(schemaOnly)
    const withRead = next(fullAccess)

    // Then only the latter takes both along
    expect(without.text).toBe(READ_CONTEXT_WITHHELD)
    expect(without.images).toEqual([])
    expect(withRead.text).toContain("Explain this chart")
    expect(withRead.images).toHaveLength(1)
  })

  it("carries the full canonical SQL even when same-channel history has nothing to replay", () => {
    const history = [
      message({
        role: "assistant",
        content: "Done.",
        receivedBy: ["session-a"],
      }),
      message({
        role: "user",
        content: "Applied a suggestion",
        hideFromUI: true,
      }),
    ]
    const sql = "SELECT " + "x".repeat(10_000)
    const handoff = priorText(history, "session-a", fullAccess, sql)
    expect(handoff).not.toContain("<earlier_conversation>")
    expect(handoff).not.toContain("Applied a suggestion")
    expect(handoff?.split("\n").at(-1)).toBe(sql)
    expect(priorText(history, "session-a", fullAccess, "")).toBe(
      "There is no current canonical SQL query.",
    )
  })

  const unsent = (
    content: string,
    overrides: Partial<ConversationMessage> = {},
  ) =>
    message({
      role: "user",
      content,
      addressedToLocalAgentSessionId: "session-a",
      receivedBy: [],
      ...overrides,
    })

  it.each<{
    label: string
    history: ConversationMessage[]
    currentPrompt: NonNullable<
      Parameters<typeof priorConversationFor>[5]
    >["currentPrompt"]
    access?: typeof fullAccess
    currentSQL?: Parameters<typeof priorConversationFor>[3]
    restoreSession?: boolean
    expectedText: string | null
    expectedImages?: number
    coversLast?: boolean
  }>([
    {
      label: "trailing undelivered prompt re-typed identically",
      history: [
        unsent("<workspace>tab</workspace>\n\nAnalyze trades", {
          displayUserMessage: "Analyze trades",
        }),
      ],
      currentPrompt: {
        content: "<workspace>other</workspace>\n\nAnalyze trades",
        displayUserMessage: "Analyze trades",
      },
      expectedText: null,
    },
    {
      label: "trailing undelivered prompt after earlier API turns",
      history: [
        message({ role: "user", content: "Which tables hold trades?" }),
        message({ role: "assistant", content: "The trades table." }),
        unsent("Analyze trades"),
      ],
      currentPrompt: "Analyze trades",
      expectedText: handOver(
        "User: Which tables hold trades?",
        "Assistant: The trades table.",
      ),
    },
    {
      label: "trailing undelivered prompt followed by an empty failed reply",
      history: [
        unsent("Analyze trades"),
        message({
          role: "assistant",
          content: null,
          error: "Agent could not start.",
          addressedToLocalAgentSessionId: "session-a",
          receivedBy: [],
        }),
      ],
      currentPrompt: "Analyze trades",
      expectedText: null,
    },
    {
      label: "consecutive trailing undelivered identical prompts",
      history: [unsent("Analyze trades"), unsent("Analyze trades ")],
      currentPrompt: "Analyze trades",
      expectedText: null,
    },
    {
      label: "trailing undelivered ask_request with matching currentSQL",
      history: [
        unsent("Analyze this", {
          displayType: "ask_request",
          displayUserMessage: "Analyze this",
          sql: "SELECT 1",
        }),
      ],
      currentPrompt: {
        content: "Analyze this",
        displayUserMessage: "Analyze this",
      },
      currentSQL: "SELECT 1",
      expectedText:
        "Current canonical SQL (use this version, not historical SQL above):\nSELECT 1",
    },
    {
      label: "trailing undelivered ask_request with different SQL is kept",
      history: [
        unsent("Analyze this", {
          displayType: "ask_request",
          displayUserMessage: "Analyze this",
          sql: "SELECT 1",
        }),
      ],
      currentPrompt: {
        content: "Analyze this",
        displayUserMessage: "Analyze this",
        displayType: "ask_request",
        sql: "SELECT 2",
      },
      expectedText: undelivered("User: Analyze this\nAttached SQL:\nSELECT 1"),
    },
    {
      label: "identical image prompt is deduplicated without duplicate images",
      history: [
        unsent("Explain this", {
          displayUserMessage: "Explain this",
          images: [{ mimeType: "image/png", data: "chart" }],
        }),
      ],
      currentPrompt: {
        content: "Explain this",
        displayUserMessage: "Explain this",
        images: [{ mimeType: "image/png", data: "chart" }],
      },
      expectedText: null,
    },
    {
      label: "image prompt re-typed without its image is kept",
      history: [
        unsent("Explain this", {
          displayUserMessage: "Explain this",
          images: [{ mimeType: "image/png", data: "chart" }],
        }),
      ],
      currentPrompt: {
        content: "Explain this",
        displayUserMessage: "Explain this",
        images: [],
      },
      expectedText: undelivered(
        "User: [The user attached an image here: image 1 of this prompt.]\nExplain this",
      ),
      expectedImages: 1,
    },
    {
      label: "withheld trailing undelivered prompt is not marked covered",
      history: [
        unsent("Analyze trades", {
          readAccess: "granted",
          schemaAccess: "granted",
        }),
      ],
      currentPrompt: "Analyze trades",
      access: schemaOnly,
      expectedText: READ_CONTEXT_WITHHELD,
      coversLast: false,
    },
    {
      label: "trailing delivered prompt without a reply on session restore",
      history: [
        message({ role: "user", content: "Hello", receivedBy: ["session-a"] }),
        message({
          role: "assistant",
          content: "Hi",
          receivedBy: ["session-a"],
        }),
        unsent("Analyze trades", { receivedBy: ["session-a"] }),
      ],
      currentPrompt: "Analyze trades",
      restoreSession: true,
      expectedText: restoredHistory("User: Hello", "Assistant: Hi"),
    },
    {
      label: "non-trailing identical prompt after an answered turn is kept",
      history: [
        message({ role: "user", content: "Continue" }),
        message({ role: "assistant", content: "Step 1 done." }),
      ],
      currentPrompt: "Continue",
      expectedText: handOver("User: Continue", "Assistant: Step 1 done."),
    },
  ])(
    "deduplicates only a matching trailing unanswered prompt: $label",
    ({
      history,
      currentPrompt,
      access = fullAccess,
      currentSQL,
      restoreSession = false,
      expectedText,
      expectedImages = 0,
      coversLast = true,
    }) => {
      // Given the chat history and the follow-up prompt being sent now
      const trailingUser = history.findLast((m) => m.role === "user")!

      // When building prior conversation context for the agent
      const prior = priorConversationFor(
        history,
        "session-a",
        access,
        currentSQL,
        restoreSession,
        { maxImages: 4, currentPrompt },
      )

      // Then duplicate trailing prompts are omitted while receipts and coverage stay intact
      expect(prior.text).toBe(expectedText)
      expect(prior.images).toHaveLength(expectedImages)
      expect(prior.messageIds.includes(trailingUser.id)).toBe(coversLast)
      expect(prior.coverage.get(trailingUser.id)).toBe(
        coversLast ? "whole" : undefined,
      )
    },
  )
})

// Turns another model answered: the agent has not read them.
const apiTurns = [
  message({ role: "user", content: "Which tables hold trades?" }),
  message({ role: "assistant", content: "The trades table." }),
]

// A turn addressed to an agent session, and whether the bridge accepted it.
const turnTo = (sessionId: string, request: string, accepted: boolean) => {
  const turn = [
    message({
      role: "user",
      content: request,
      addressedToLocalAgentSessionId: sessionId,
      receivedBy: [],
    }),
    message({
      role: "assistant",
      content: accepted ? `Answered ${request}` : null,
      addressedToLocalAgentSessionId: sessionId,
      receivedBy: [],
    }),
  ]
  return accepted ? receivedBy(sessionId, turn) : turn
}

// A retried turn, whose question some sessions received before the retry.
const retryTo = (sessionId: string, before: string[], accepted: boolean) => {
  const [question, answer] = turnTo(sessionId, "Count trades", accepted)
  const sessions = [...before, ...(question.receivedBy ?? [])]
  return [{ ...question, receivedBy: sessions }, answer]
}

it.each([
  {
    name: "an accepted turn",
    history: [
      ...receivedBy("session-a", apiTurns),
      ...turnTo("session-a", "Count trades", true),
    ],
    prior: null,
  },
  {
    name: "an accepted turn whose prompt left the earlier ones out",
    history: [...apiTurns, ...turnTo("session-a", "Count trades", true)],
    prior: handOver(
      "User: Which tables hold trades?",
      "Assistant: The trades table.",
    ),
  },
  {
    name: "a turn the bridge refused or has not accepted",
    history: [...apiTurns, ...turnTo("session-a", "Count trades", false)],
    prior: handOver(
      "User: Which tables hold trades?",
      "Assistant: The trades table.",
      "User: Count trades",
    ),
  },
  {
    name: "an accepted turn, then one not accepted",
    history: [
      ...turnTo("session-a", "Count trades", true),
      ...turnTo("session-a", "Chart trades", false),
    ],
    prior: undelivered("User: Chart trades"),
  },
  {
    name: "an accepted turn, another model's turns, then a turn not accepted",
    history: [
      ...turnTo("session-a", "Count trades", true),
      ...apiTurns,
      ...turnTo("session-a", "Chart trades", false),
    ],
    prior: handOver(
      "User: Which tables hold trades?",
      "Assistant: The trades table.",
      "User: Chart trades",
    ),
  },
  {
    name: "a retry that did not arrive of a question it has",
    history: retryTo("session-a", ["session-a"], false),
    prior: null,
  },
  {
    name: "another session's retry that did not arrive of a question it has",
    history: retryTo("session-b", ["session-a"], false),
    prior: null,
  },
  {
    name: "a retry that did not arrive of a question another session has",
    history: retryTo("session-a", ["session-b"], false),
    prior: undelivered("User: Count trades"),
  },
  {
    name: "another session's answer to a retry of a question it has",
    history: retryTo("session-b", ["session-a"], true),
    prior: handOver("Assistant: Answered Count trades"),
  },
  {
    name: "another model's answer to a retry of a question it has",
    history: [
      message({
        role: "user",
        content: "Count trades",
        receivedBy: ["session-a"],
      }),
      message({ role: "assistant", content: "Answered Count trades" }),
    ],
    prior: handOver("Assistant: Answered Count trades"),
  },
  {
    name: "another session's accepted turn",
    history: [...apiTurns, ...turnTo("session-b", "Count trades", true)],
    prior: handOver(
      "User: Which tables hold trades?",
      "Assistant: The trades table.",
      "User: Count trades",
      "Assistant: Answered Count trades",
    ),
  },
])(
  "hands a session only what it has not received, after $name",
  ({ history, prior }) => {
    // Given the chat's history
    // When the session's next prompt is built
    const handoff = priorText(history, "session-a", fullAccess)

    // Then
    expect(handoff).toBe(prior)
  },
)

it("restores delivered turns and a refused prompt within current access", () => {
  const history = [
    ...turnTo("session-a", "Count trades", true),
    ...turnTo("session-a", "Unsent request", false),
  ]
  const restored = (access: typeof fullAccess) =>
    priorText(history, "session-a", access, undefined, true)

  expect(restored(fullAccess)).toBe(
    restoredHistory(
      "User: Count trades",
      "Assistant: Answered Count trades",
      "User: Unsent request",
    ),
  )
  expect(restored(schemaOnly)).toBe(
    "Earlier conversation context was withheld because Read permission is off.",
  )
})

describe("priorConversationFor for an agent without Read", () => {
  const WITHHELD =
    "Earlier conversation context was withheld because Read permission is off."

  it("withholds schema summaries and legacy turns but keeps text written without database access", () => {
    // Given a chat saved across the introduction of schema markers
    const history = [
      message({
        role: "user",
        readAccess: "restricted",
        content: "legacy schema request",
      }),
      message({
        role: "user",
        readAccess: "restricted",
        schemaAccess: "granted",
        hideFromUI: true,
        content:
          "## PREVIOUS CONVERSATION SUMMARY:\n\nThe schema has a price column.\n\n\n**Continue helping the user from where we left off.**",
      }),
      message({
        role: "user",
        readAccess: "restricted",
        schemaAccess: "restricted",
        content: "Use short answers.",
      }),
    ]

    // When switching to an agent without database access
    const prior = priorText(history, "agent-session", {
      canRead: false,
      canAccessSchema: false,
    })

    // Then only the last request is safe to share
    expect(prior).toContain("User: Use short answers.")
    expect(prior).not.toContain("legacy schema request")
    expect(prior).not.toContain("price column")
  })

  it("hands over only the turns that ran without Read, and says the rest was withheld", () => {
    // Given
    const history = [
      message({
        role: "user",
        content: "What is the top price?",
        readAccess: "granted",
      }),
      message({
        role: "assistant",
        content: "The top price is 42.",
        readAccess: "granted",
      }),
      message({
        role: "user",
        content: "How do I sample by hour?",
        readAccess: "restricted",
      }),
      message({
        role: "assistant",
        content: "Use SAMPLE BY 1h.",
        readAccess: "restricted",
      }),
    ]

    // When
    const prior = priorText(history, "agent-session", schemaOnly)

    // Then
    expect(prior).toBe(
      `${WITHHELD}\n\n${handOver("User: How do I sample by hour?", "Assistant: Use SAMPLE BY 1h.")}`,
    )
  })

  it("withholds turns saved before turns were marked, unstamped SQL, and summaries that ran with Read", () => {
    // Given
    const history = [
      message({
        role: "user",
        content:
          "## PREVIOUS CONVERSATION SUMMARY:\n\nThe top price was 42.\n\n\n**Continue helping the user from where we left off.**",
        hideFromUI: true,
        readAccess: "granted",
      }),
      message({ role: "user", content: "Show the latest trades" }),
      message({ role: "assistant", content: "BTC traded at 42." }),
    ]

    // When
    const unstamped = priorText(
      history,
      "agent-session",
      schemaOnly,
      "SELECT 1",
    )
    const userAuthored = priorText(history, "agent-session", schemaOnly, {
      sql: "SELECT 1",
      readAccess: "restricted",
      schemaAccess: "restricted",
    })

    // Then unstamped legacy SQL is withheld, while restricted-origin SQL stays available
    expect(unstamped).toBe(WITHHELD)
    expect(userAuthored).toBe(
      `${WITHHELD}\n\nCurrent canonical SQL (use this version, not historical SQL above):\nSELECT 1`,
    )
  })

  it.each([
    {
      label: "withholds Read-granted canonical SQL when Read is off",
      sql: {
        sql: "SELECT secret FROM vault",
        readAccess: "granted" as const,
        schemaAccess: "granted" as const,
      },
      access: schemaOnly,
      included: false,
    },
    {
      label: "withholds schema-granted canonical SQL when schema access is off",
      sql: {
        sql: "SELECT secret FROM vault",
        readAccess: "restricted" as const,
        schemaAccess: "granted" as const,
      },
      access: { canRead: false, canAccessSchema: false },
      included: false,
    },
    {
      label: "keeps schema-granted canonical SQL for a schema-only agent",
      sql: {
        sql: "SELECT col FROM trades",
        readAccess: "restricted" as const,
        schemaAccess: "granted" as const,
      },
      access: schemaOnly,
      included: true,
    },
  ])("$label", ({ sql, access, included }) => {
    // Given an empty unseen history and a stamped canonical SQL
    // When building the handover prompt for the agent's current permissions
    const prior = priorText([], "agent-session", access, sql)

    // Then the SQL is included only when its provenance fits the agent's access
    if (included) {
      expect(prior).toBe(
        `Current canonical SQL (use this version, not historical SQL above):\n${sql.sql}`,
      )
    } else {
      expect(prior).not.toContain(sql.sql)
      expect(prior).not.toContain("Current canonical SQL")
    }
  })

  it.each([
    {
      label: "withholds Read-granted previousSQL when Read is off",
      previousSQL: "SELECT symbol FROM trades LIMIT 10",
      previousSQLReadAccess: "granted" as const,
      previousSQLSchemaAccess: "granted" as const,
      access: schemaOnly,
      included: false,
      withheldNotice: WITHHELD,
    },
    {
      label: "withholds schema-granted previousSQL when schema access is off",
      previousSQL: "SELECT symbol FROM trades LIMIT 10",
      previousSQLReadAccess: "restricted" as const,
      previousSQLSchemaAccess: "granted" as const,
      access: { canRead: false, canAccessSchema: false },
      included: false,
      withheldNotice: SCHEMA_CONTEXT_WITHHELD,
    },
    {
      label: "withholds legacy unstamped previousSQL when Read is off",
      previousSQL: "SELECT symbol FROM trades LIMIT 10",
      previousSQLReadAccess: undefined,
      previousSQLSchemaAccess: undefined,
      access: schemaOnly,
      included: false,
      withheldNotice: WITHHELD,
    },
    {
      label: "keeps schema-granted previousSQL for a schema-only agent",
      previousSQL: "SELECT symbol FROM trades LIMIT 10",
      previousSQLReadAccess: "restricted" as const,
      previousSQLSchemaAccess: "granted" as const,
      access: schemaOnly,
      included: true,
      withheldNotice: null,
    },
    {
      label: "keeps restricted previousSQL when Read and schema access are off",
      previousSQL: "SELECT 1",
      previousSQLReadAccess: "restricted" as const,
      previousSQLSchemaAccess: "restricted" as const,
      access: { canRead: false, canAccessSchema: false },
      included: true,
      withheldNotice: null,
    },
    {
      label: "does not mark empty unstamped previousSQL as withheld",
      previousSQL: "",
      previousSQLReadAccess: undefined,
      previousSQLSchemaAccess: undefined,
      access: schemaOnly,
      included: false,
      withheldNotice: null,
    },
  ])(
    "$label on a rejected restricted turn",
    ({
      previousSQL,
      previousSQLReadAccess,
      previousSQLSchemaAccess,
      access,
      included,
      withheldNotice,
    }) => {
      // Given a rejected restricted assistant turn carrying previousSQL from an earlier query
      const history = [
        message({
          role: "assistant",
          content: "Suggested a simpler query.",
          sql: "SELECT 2",
          previousSQL,
          previousSQLReadAccess,
          previousSQLSchemaAccess,
          isRejected: true,
          readAccess: "restricted",
          schemaAccess: "restricted",
        }),
      ]

      // When building the handover prompt for the agent's current permissions
      const prior = priorText(history, "agent-session", access)

      // Then previousSQL is serialized only when its provenance fits the agent's access
      expect(prior).toContain(
        "Suggested SQL (the user rejected it):\nSELECT 2\n",
      )
      expect(prior).toContain(
        "Historical reply (not an accepted draft):\nSuggested a simpler query.",
      )
      if (included) {
        expect(prior).toContain(`Restored SQL at that point:\n${previousSQL}`)
      } else {
        expect(prior).not.toContain("Restored SQL at that point:")
        if (previousSQL) expect(prior).not.toContain(previousSQL)
      }
      if (withheldNotice) {
        expect(prior).toContain(withheldNotice)
      } else {
        expect(prior).not.toContain(WITHHELD)
        expect(prior).not.toContain(SCHEMA_CONTEXT_WITHHELD)
      }
    },
  )

  it("does not count the agent session's own turns as withheld", () => {
    // Given
    const history = [
      message({
        role: "user",
        content: "Show trades",
        readAccess: "granted",
        addressedToLocalAgentSessionId: "agent-session",
        receivedBy: ["agent-session"],
      }),
      message({
        role: "assistant",
        content: "Done.",
        readAccess: "granted",
        addressedToLocalAgentSessionId: "agent-session",
        receivedBy: ["agent-session"],
      }),
    ]

    // When
    const prior = priorText(history, "agent-session", schemaOnly)

    // Then
    expect(prior).toBeNull()
  })
})

describe("leftOutNotice", () => {
  const noAccess = { canRead: false, canAccessSchema: false }
  const stamps = ({ canRead, canAccessSchema }: typeof fullAccess) =>
    ({
      readAccess: canRead ? "granted" : "restricted",
      schemaAccess: canAccessSchema ? "granted" : "restricted",
    }) as const
  const turnOn = (permission: string) =>
    `Its ${permission} permission is off. You can turn it on in Assistant settings.`
  const TOO_LONG =
    "It is too long to hand over in full. Repeat what matters in your next message."
  const AGENT = "Claude Code"
  const SESSION = "session-a"

  // Two of them do not fit in one hand-over.
  const HALF = "x".repeat(MAX_HISTORY_CHARS / 2)

  const noticeFor = (
    reader: string,
    history: ConversationMessage[],
    access: typeof fullAccess,
    restoreSession = false,
  ) => {
    if (reader !== AGENT) {
      const { messages } = projectApiHistory(history, access)
      const coverage = new Map(messages.map(({ id }) => [id, "whole"] as const))
      return leftOutNotice(history, coverage, access, { name: reader })
    }
    const { coverage } = priorConversationFor(
      history,
      SESSION,
      access,
      undefined,
      restoreSession,
    )
    return leftOutNotice(history, coverage, access, {
      name: AGENT,
      agentSessionId: SESSION,
    })
  }

  type Turn = (history: ConversationMessage[]) => ConversationMessage[]
  // A turn, with the notice its answer starts with.
  const turn =
    (
      reader: string,
      access: typeof fullAccess,
      text = "The top price is 42.",
    ): Turn =>
    (history) => {
      const notice = noticeFor(reader, history, access)
      const { messageIds, partialIds } = priorConversationFor(
        history,
        SESSION,
        access,
      )
      const added = (["user", "assistant"] as const).map((role) =>
        message({
          role,
          content: text,
          ...stamps(access),
          ...(reader === AGENT && { addressedToLocalAgentSessionId: SESSION }),
          ...(role === "assistant" && {
            model: reader,
            operationHistory: notice
              ? [
                  {
                    type: AIOperationStatus.GeneratingResponse,
                    timestamp: 0,
                    transcriptBlock: { kind: "notice", notice },
                  },
                ]
              : [],
          }),
        }),
      )
      const next = [...history, ...added]
      return reader === AGENT
        ? withReceipt(next, {
            sessionId: SESSION,
            messageIds: [...messageIds, ...added.map(({ id }) => id)],
            partialIds,
            replacesLostSession: false,
          })
        : next
    }
  const agentTurn = (access: typeof fullAccess, text?: string) =>
    turn(AGENT, access, text)
  const apiTurn = (access: typeof fullAccess, text?: string) =>
    turn("GPT 5", access, text)
  const times = (count: number, next: Turn): Turn[] =>
    Array.from({ length: count }, () => next)
  // A turn of a console that did not save what an answer could have seen.
  const unstamped: Turn = (history) => [
    ...history,
    message({ role: "user", content: "Which tables are there?" }),
    message({ role: "assistant", content: "Only trades.", model: "GPT 5" }),
  ]
  // A model with this access shortened the chat.
  const summarized =
    (access: typeof fullAccess, summary = "The top price is 42."): Turn =>
    (history) => [
      ...history.map((m) => ({ ...m, isCompacted: true })),
      message({
        role: "user",
        content: buildContinuationPrompt(summary),
        hideFromUI: true,
        ...stamps(access),
      }),
    ]
  // What Retry or a reload leaves of a turn the agent got.
  const withoutAnswer: Turn = (history) => history.slice(0, -1)
  const chatAfter = (turns: Turn[]) =>
    turns.reduce((chat, next) => next(chat), [] as ConversationMessage[])
  const hidden: Turn = (history) => [
    ...history,
    message({
      role: "user",
      content: "User accepted the change",
      hideFromUI: true,
      ...stamps(fullAccess),
    }),
    message({ role: "tool", content: "42", ...stamps(fullAccess) }),
    message({ role: "assistant", content: null, ...stamps(fullAccess) }),
  ]

  it.each<{
    state: string
    turns: Turn[]
    access?: typeof fullAccess
    // Null for a chat the model has in full.
    says?: { all?: false; why: string } | null
  }>([
    {
      state: "after an agent with Read",
      turns: [agentTurn(fullAccess)],
      says: { why: turnOn("Read") },
    },
    {
      state: "after an agent with only schema access, for a model without it",
      turns: [agentTurn(schemaOnly)],
      access: noAccess,
      says: { why: turnOn("Schema access") },
    },
    {
      state: "for a model without schema access, when the chat needs Read",
      turns: [agentTurn(schemaOnly), agentTurn(fullAccess)],
      access: noAccess,
      says: { why: turnOn("Read") },
    },
    {
      state: "when the agent got Read midway",
      turns: [agentTurn(schemaOnly), agentTurn(fullAccess)],
      says: { all: false, why: turnOn("Read") },
    },
    {
      state: "in a summary another model made with Read",
      turns: [agentTurn(schemaOnly), summarized(fullAccess)],
      says: { why: turnOn("Read") },
    },
    {
      state: "in a chat of an older console, without schema access",
      turns: [unstamped],
      access: noAccess,
      says: { why: turnOn("Read") },
    },
    {
      state: "for a model with Read",
      turns: [agentTurn(fullAccess)],
      access: fullAccess,
    },
    { state: "when the user cannot see what it lacks", turns: [hidden] },
    {
      state: "again with its next answers",
      turns: [agentTurn(fullAccess), ...times(2, apiTurn(schemaOnly))],
    },
    {
      state: "when schema access goes too, and with it its own turn",
      turns: [agentTurn(fullAccess), apiTurn(schemaOnly)],
      access: noAccess,
      says: { why: turnOn("Read") },
    },
    {
      state: "after another agent turn",
      turns: [
        agentTurn(fullAccess),
        apiTurn(schemaOnly),
        agentTurn(fullAccess),
      ],
      says: { all: false, why: turnOn("Read") },
    },
    {
      state: "when only another model was told",
      turns: [agentTurn(fullAccess), turn("Claude", schemaOnly)],
      says: { all: false, why: turnOn("Read") },
    },
  ])(
    "says once what an API model cannot see: $state",
    ({ turns, access = schemaOnly, says }) => {
      // Given the chat before the model's next answer
      const history = chatAfter(turns)

      // When the console decides what to tell the user
      const notice = noticeFor("GPT 5", history, access)

      // Then it names the model and the permission to turn on
      expect(notice && [notice.title, notice.description]).toEqual(
        says
          ? [
              `GPT 5 can't see ${says.all === false ? "all of " : ""}your earlier conversation`,
              says.why,
            ]
          : null,
      )
    },
  )

  it.each<{
    state: string
    turns: Turn[]
    access?: typeof fullAccess
    sessionLost?: boolean
    says?: { all?: false; why: string } | null
  }>([
    {
      state: "a message that is cut",
      turns: [
        (history) => [
          ...history,
          message({ role: "user", content: `${HALF}${HALF}` }),
        ],
      ],
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a message that lost only the data of an image",
      turns: [
        apiTurn(
          schemaOnly,
          `![chart](data:image/png;base64,${"A".repeat(5_000)})`,
        ),
      ],
    },
    {
      state: "a command to another agent",
      turns: [
        (history) => [
          ...history,
          message({ role: "user", content: "/review", agentCommand: true }),
        ],
      ],
    },
    {
      state: "a long chat it was told about",
      turns: [apiTurn(schemaOnly, HALF), agentTurn(fullAccess)],
    },
    {
      state: "a long chat, after the answer that said so is gone",
      turns: [apiTurn(schemaOnly, HALF), agentTurn(fullAccess), withoutAnswer],
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a long chat it was told about, and later turns without Read",
      turns: [
        apiTurn(schemaOnly, HALF),
        agentTurn(fullAccess),
        apiTurn(fullAccess),
      ],
      access: schemaOnly,
      says: { all: false, why: turnOn("Read") },
    },
    {
      state: "a chat of a model with Read",
      turns: [apiTurn(fullAccess)],
      access: schemaOnly,
      says: { why: turnOn("Read") },
    },
    {
      state: "a chat of a model with Read, with its next answers",
      turns: [apiTurn(fullAccess), ...times(2, agentTurn(schemaOnly))],
      access: schemaOnly,
    },
    {
      state: "a long chat, partly withheld",
      turns: [apiTurn(fullAccess), apiTurn(schemaOnly, HALF)],
      access: schemaOnly,
      says: { all: false, why: `${turnOn("Read")} ${TOO_LONG}` },
    },
    {
      state: "a long chat it was only told is withheld, once Read is on",
      turns: [apiTurn(fullAccess, HALF), agentTurn(schemaOnly)],
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "its own turns, once Read is off",
      turns: [agentTurn(fullAccess)],
      access: schemaOnly,
    },
    {
      state: "its own turns, once Read is off and the session is lost",
      turns: [agentTurn(fullAccess)],
      access: schemaOnly,
      sessionLost: true,
      says: { why: turnOn("Read") },
    },
    {
      state: "its own turns, restored in part",
      turns: [agentTurn(fullAccess, HALF)],
      sessionLost: true,
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a chat with its summary",
      turns: [...times(11, apiTurn(schemaOnly)), summarized(schemaOnly)],
    },
  ])(
    "says once what an agent lacks of the chat: $state",
    ({ turns, access = fullAccess, sessionLost, says }) => {
      // Given the chat before the agent's next answer
      const history = chatAfter(turns)

      // When the console decides what to tell the user
      const notice = noticeFor(AGENT, history, access, sessionLost)

      // Then it names the agent, the reason and what helps
      expect(notice && [notice.title, notice.description]).toEqual(
        says
          ? [
              `Claude Code can't see ${says.all === false ? "all of " : ""}your earlier conversation`,
              says.why,
            ]
          : null,
      )
    },
  )
})

describe("titleFromMessage", () => {
  it("keeps short messages and cuts long ones at a word", () => {
    expect(titleFromMessage("  Chart   trades\nby hour ")).toBe(
      "Chart trades by hour",
    )
    expect(
      titleFromMessage(
        "Create a notebook that compares the hourly volume of BTC and ETH trades",
      ),
    ).toBe("Create a notebook that compares the hourly…")
  })
})
