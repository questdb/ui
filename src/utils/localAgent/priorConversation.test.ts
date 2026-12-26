import { describe, expect, it } from "vitest"
import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { buildContinuationPrompt } from "../../providers/AIConversationProvider/utils"
import { toApiMessages } from "../ai/contextCompaction"
import {
  leftOutNotice,
  projectApiHistory,
  SCHEMA_CONTEXT_WITHHELD,
  withheldContextNotice,
} from "../ai/historyAccess"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import { READ_CONTEXT_WITHHELD } from "../tools/agentReadPolicy"
import {
  INCOMPLETE_REPLY_NOTE,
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

  it("hands over an earlier agent's command as history, not as a command", () => {
    // Given
    const history = [
      message({ role: "user", content: "/compact", agentCommand: true }),
      message({ role: "assistant", content: "Compacted the session." }),
    ]

    // When
    const prior = priorText(history, "claude", fullAccess)

    // Then
    expect(prior).toContain(
      "User: (sent the previous agent's command /compact)\nAssistant: Compacted the session.",
    )
  })

  it("hands the agent what the user saw of an earlier model's turns", () => {
    // Given
    const history = [
      message({
        role: "user",
        content: "<workspace>…</workspace>\nShow trades",
        displayUserMessage: "Show trades",
        sql: "select * from trades where symbol = 'BTC'",
      }),
      message({ role: "assistant", content: "Here is the query." }),
      message({ role: "tool", content: "{}", hideFromUI: true }),
    ]

    // When
    const prior = priorText(history, "claude", fullAccess)

    // Then
    expect(prior).toBe(
      [
        "<earlier_conversation>",
        "The user talked to another assistant in this chat before switching to you. Earlier messages, oldest first:",
        "User: Show trades",
        "Attached SQL:",
        "select * from trades where symbol = 'BTC'",
        "Assistant: Here is the query.",
        "</earlier_conversation>",
      ].join("\n"),
    )
  })

  it("caps the handoff at 20 visible entries, not 20 stored rows, and says how many it left out", () => {
    const history = [
      message({ role: "user", content: "Older visible turn" }),
      message({ role: "user", content: "Use UTC for dates." }),
      ...Array.from({ length: 18 }, (_, index) =>
        message({ role: "assistant", content: `Visible reply ${index}` }),
      ),
      ...Array.from({ length: 10 }, () => [
        message({ role: "tool", content: "{}", hideFromUI: true }),
        message({ role: "assistant", content: null }),
      ]).flat(),
      message({ role: "assistant", content: "Final reply" }),
    ]

    const prior = priorText(history, "claude", fullAccess)

    expect(prior?.split("\n").slice(2, -1)).toEqual([
      "1 earlier message is not included.",
      "User: Use UTC for dates.",
      ...Array.from(
        { length: 18 },
        (_, index) => `Assistant: Visible reply ${index}`,
      ),
      "Assistant: Final reply",
    ])
  })

  it("keeps the summary, per-message, and total content budgets", () => {
    const history = [
      message({
        role: "user",
        hideFromUI: true,
        content: `## PREVIOUS CONVERSATION SUMMARY:\n\n${"s".repeat(6_001)}\n\n\n**Continue helping the user from where we left off.**`,
      }),
      message({ role: "user", content: "x".repeat(2_001) }),
      message({ role: "user", content: "y".repeat(2_001) }),
      message({ role: "user", content: "z".repeat(2_001) }),
    ]

    const prior = priorText(history, "claude", fullAccess)

    expect(prior?.split("\n").slice(2, -1)).toEqual([
      `Summary of older turns: ${"s".repeat(6_000)}…`,
      "1 earlier message is not included.",
      `User: ${"y".repeat(2_000)}…`,
      `User: ${"z".repeat(2_000)}…`,
    ])
  })

  it("includes the SQL shown as a suggestion even when it is not in the assistant's text", () => {
    // Given
    const history = [
      message({ role: "user", content: "Show trades" }),
      message({
        role: "assistant",
        content: "This query filters by symbol.",
        sql: "select * from trades where symbol = 'BTC'",
      }),
    ]

    // When
    const prior = priorText(history, "claude", fullAccess)

    // Then
    expect(prior).toContain("Assistant: This query filters by symbol.")
    expect(prior).toContain("select * from trades where symbol = 'BTC'")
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
    expect(prior).toContain("SQL accepted at that point:\nSELECT 22;")
    expect(prior).toContain(
      "rejected this SQL suggestion and reverted to the previous version",
    )
    expect(prior).toContain("Restored SQL at that point:\nSELECT 22;")
    expect(prior).not.toContain("SELECT 33;")
    expect(prior).toContain(
      "Current canonical SQL (use this version, not historical SQL above):\nSELECT 44;",
    )
  })

  it("reserves current SQL space even when a summary crowds out old decisions", () => {
    const prior = priorText(
      [
        message({ role: "assistant", sql: "SELECT 33;", isRejected: true }),
        message({
          role: "user",
          hideFromUI: true,
          content: `## PREVIOUS CONVERSATION SUMMARY:\n\nPreviously discussed SELECT 33;. ${"s".repeat(6_001)}\n\n\n**Continue helping the user from where we left off.**`,
        }),
        ...Array.from({ length: 20 }, () =>
          message({ role: "user", content: "Recent request ".repeat(200) }),
        ),
      ],
      "session-a",
      fullAccess,
      "SELECT 22;",
    )
    expect(prior).toContain(
      "Summary of older turns: Previously discussed SELECT 33;",
    )
    expect(prior).toContain(
      "Current canonical SQL (use this version, not historical SQL above):\nSELECT 22;",
    )
  })

  it("leaves space for attached SQL in the per-message budget", () => {
    const sql = "select * from trades where symbol = 'BTC'"
    const history = [
      message({
        role: "user",
        displayUserMessage: "Show trades ".repeat(200),
        sql,
      }),
    ]
    const prior = priorText(history, "session-a", fullAccess)
    expect(prior).toContain("User: Show trades")
    expect(prior).toContain(`Attached SQL:\n${sql}`)
    expect(
      prior?.split("\n").slice(2, -1).join("\n").length,
    ).toBeLessThanOrEqual(2_006)
  })

  it("does not let legacy agent ID markers suppress unseen history", () => {
    const history = [
      message({ role: "user", content: "Show trades" }),
      message({ role: "assistant", content: "Done.", localAgentId: "claude" }),
    ]
    expect(priorText(history, "claude", fullAccess)).toContain(
      "User: Show trades",
    )
  })

  it("sends nothing once the same session has answered in this chat", () => {
    const history = receivedBy("session-a", [
      message({ role: "user", content: "Show trades" }),
      message({ role: "assistant", content: "Done." }),
    ])
    expect(priorText(history, "session-a", fullAccess)).toBeNull()
    expect(priorText(history, "session-b", fullAccess)).toContain(
      "User: Show trades",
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

  it.each(["replaced", "cancelled"] as const)(
    "appends the cut-off note to persisted %s replies even without incomplete set",
    (interrupted) => {
      // Given a persisted reply recorded only with interrupted from an earlier build
      const history = [
        message({ role: "user", content: "Explain partitioning" }),
        message({
          role: "assistant",
          content: "QuestDB partitions tables by",
          interrupted,
        }),
      ]

      // When replayed to another agent or an API model
      const prior = priorText(history, "session-a", fullAccess)
      const apiReply = toApiMessages(history).at(-1)?.content

      // Then both readers mark the partial reply as cut off
      expect(prior).toBe(
        handOver(
          "User: Explain partitioning",
          `Assistant: QuestDB partitions tables by\n${INCOMPLETE_REPLY_NOTE}`,
        ),
      )
      expect(apiReply).toBe(
        `QuestDB partitions tables by\n\n${INCOMPLETE_REPLY_NOTE}`,
      )
    },
  )
})

it("sends only the turns after the agent's last answer when the chat switched away and back", () => {
  // Given
  const history = [
    ...receivedBy("session-a", [
      message({ role: "user", content: "Show trades" }),
      message({ role: "assistant", content: "Done." }),
    ]),
    message({ role: "user", content: "Now chart it" }),
    message({ role: "assistant", content: "Here is a chart query." }),
  ]

  // When
  const prior = priorText(history, "session-a", fullAccess)

  // Then
  expect(prior).toContain(
    "User: Now chart it\nAssistant: Here is a chart query.",
  )
  expect(prior).not.toContain("Show trades")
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

// A turn that does not say whether its session received it.
const unrecordedTurnTo = (sessionId: string) =>
  turnTo(sessionId, "Count trades", true).map(
    ({ receivedBy: _, ...turn }) => turn,
  )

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
  {
    name: "a turn to it without a record of who received it",
    history: unrecordedTurnTo("session-a"),
    prior: handOver("User: Count trades", "Assistant: Answered Count trades"),
  },
  {
    name: "a turn to it without that record, which another session got since",
    history: receivedBy("session-b", unrecordedTurnTo("session-a")),
    prior: handOver("User: Count trades", "Assistant: Answered Count trades"),
  },
  {
    name: "a turn to it without that record, which it got since",
    history: receivedBy("session-a", unrecordedTurnTo("session-a")),
    prior: null,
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
        "The user rejected this SQL suggestion and reverted to the previous version.",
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

  it("mentions no withheld context when every earlier turn ran without Read", () => {
    // Given
    const history = [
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
      handOver(
        "User: How do I sample by hour?",
        "Assistant: Use SAMPLE BY 1h.",
      ),
    )
  })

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

  it("selects the schema-off notice over the read-off notice whenever schema access is off", () => {
    // Given access levels with and without schema access
    // When resolving the withheld context notice
    // Then schema-off selects SCHEMA_CONTEXT_WITHHELD and schema-on selects READ_CONTEXT_WITHHELD
    expect(
      withheldContextNotice({ canRead: false, canAccessSchema: false }),
    ).toBe(SCHEMA_CONTEXT_WITHHELD)
    expect(
      withheldContextNotice({ canRead: true, canAccessSchema: false }),
    ).toBe(SCHEMA_CONTEXT_WITHHELD)
    expect(
      withheldContextNotice({ canRead: false, canAccessSchema: true }),
    ).toBe(READ_CONTEXT_WITHHELD)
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
  const stopped: Turn = (history) => [
    ...history,
    message({
      role: "user",
      content: "Count trades",
      addressedToLocalAgentSessionId: SESSION,
      receivedBy: [],
      ...stamps(fullAccess),
    }),
  ]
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
      state: "after a message the agent never got",
      turns: [stopped],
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
      state: "after its own turns, once schema access is off",
      turns: [apiTurn(schemaOnly)],
      access: noAccess,
      says: { why: turnOn("Schema access") },
    },
    {
      state: "for a model with Read",
      turns: [agentTurn(fullAccess)],
      access: fullAccess,
    },
    {
      state: "after an agent with only schema access",
      turns: [agentTurn(schemaOnly)],
    },
    {
      state: "in a long chat, which it gets in full",
      turns: times(30, apiTurn(schemaOnly, "x".repeat(5_000))),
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
      state: "again after another model, which was told the same",
      turns: [
        agentTurn(fullAccess),
        apiTurn(schemaOnly),
        turn("Claude", schemaOnly),
      ],
    },
    {
      state: "when only another model was told",
      turns: [agentTurn(fullAccess), turn("Claude", schemaOnly)],
      says: { all: false, why: turnOn("Read") },
    },
    {
      state: "after Read was on for a while",
      turns: [agentTurn(fullAccess), apiTurn(schemaOnly), apiTurn(fullAccess)],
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
      state: "more messages than a hand-over takes",
      turns: times(11, apiTurn(schemaOnly)),
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "more text than a hand-over takes",
      turns: times(8, apiTurn(schemaOnly, "x".repeat(1_500))),
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a message that is cut",
      turns: [apiTurn(schemaOnly, "x".repeat(2_500))],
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
    { state: "a short chat", turns: times(3, apiTurn(schemaOnly)) },
    { state: "messages the user cannot see", turns: [hidden] },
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
      state: "messages it can lack or have",
      turns: [
        (history) =>
          [...agentTurn(fullAccess)(history)].map(
            ({ receivedBy: _, ...unknown }) => unknown,
          ),
      ],
      access: schemaOnly,
    },
    {
      state: "a long chat it was told about",
      turns: [...times(11, apiTurn(schemaOnly)), agentTurn(fullAccess)],
    },
    {
      state: "a long chat, after the answer that said so is gone",
      turns: [
        ...times(11, apiTurn(schemaOnly)),
        agentTurn(fullAccess),
        withoutAnswer,
      ],
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a message that was cut, after the answer that said so is gone",
      turns: [
        apiTurn(schemaOnly, "x".repeat(2_500)),
        agentTurn(fullAccess),
        withoutAnswer,
      ],
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a cut summary, after the answer that said so is gone",
      turns: [
        apiTurn(schemaOnly),
        summarized(schemaOnly, "x".repeat(6_500)),
        agentTurn(fullAccess),
        withoutAnswer,
      ],
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a long chat it was told about, once Read is off",
      turns: [...times(11, apiTurn(fullAccess)), agentTurn(fullAccess)],
      access: schemaOnly,
    },
    {
      state: "a long chat it was told about, and later turns without Read",
      turns: [
        ...times(11, apiTurn(schemaOnly)),
        agentTurn(fullAccess),
        apiTurn(fullAccess),
      ],
      access: schemaOnly,
      says: { all: false, why: turnOn("Read") },
    },
    {
      state: "a long chat it was told about, after another model",
      turns: [
        ...times(11, apiTurn(schemaOnly)),
        agentTurn(fullAccess),
        apiTurn(schemaOnly),
      ],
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
      turns: [apiTurn(fullAccess), ...times(11, apiTurn(schemaOnly))],
      access: schemaOnly,
      says: { all: false, why: `${turnOn("Read")} ${TOO_LONG}` },
    },
    {
      state: "a long chat it was only told is withheld, once Read is on",
      turns: [...times(11, apiTurn(fullAccess)), agentTurn(schemaOnly)],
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
      state: "its own turns, restored in full",
      turns: times(3, agentTurn(fullAccess)),
      sessionLost: true,
    },
    {
      state: "its own turns, restored in part",
      turns: times(11, agentTurn(fullAccess)),
      sessionLost: true,
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a chat with its summary",
      turns: [...times(11, apiTurn(schemaOnly)), summarized(schemaOnly)],
    },
    {
      state: "a chat with a summary that is cut",
      turns: [apiTurn(schemaOnly), summarized(schemaOnly, "x".repeat(6_500))],
      says: { all: false, why: TOO_LONG },
    },
    {
      state: "a chat with a summary that needs Read",
      turns: [apiTurn(schemaOnly), summarized(fullAccess)],
      access: schemaOnly,
      says: { why: turnOn("Read") },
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
