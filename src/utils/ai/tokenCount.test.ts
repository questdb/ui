import { describe, expect, it } from "vitest"
import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import {
  formatTokenCount,
  latestContextUsage,
  latestTokenUsage,
  totalTokenUsage,
} from "./tokenCount"

const message = (
  overrides: Partial<ConversationMessage>,
): ConversationMessage => ({
  id: crypto.randomUUID(),
  role: "assistant",
  content: "",
  timestamp: 0,
  ...overrides,
})

describe("latestTokenUsage", () => {
  it("takes the usage of the latest answer that reported one", () => {
    // Given
    const messages = [
      message({ tokenUsage: { inputTokens: 100, outputTokens: 10 } }),
      message({ tokenUsage: { inputTokens: 2400, outputTokens: 180 } }),
      message({ role: "user", content: "And now?" }),
      message({ content: "Still answering" }),
    ]

    // When
    const usage = latestTokenUsage(messages)

    // Then
    expect(usage).toEqual({ inputTokens: 2400, outputTokens: 180 })
    expect(formatTokenCount(usage!.inputTokens)).toBe("2.4K")
    expect(formatTokenCount(usage!.outputTokens)).toBe("180")
  })

  it("has nothing to show before any answer reported its usage", () => {
    // Then
    expect(latestTokenUsage([message({ role: "user" })])).toBeNull()
  })
})

describe("latestContextUsage", () => {
  const answer = (
    id: string,
    used: number,
    sessionId: string,
    receivedBy = [sessionId],
  ) =>
    ({
      id,
      role: "assistant",
      content: id,
      timestamp: 1,
      contextUsage: { used, size: 100, sessionId },
      receivedBy,
    }) as ConversationMessage

  it("takes the latest answer that reported how full the context was", () => {
    // Given
    const messages = [
      answer("1", 10, "session"),
      answer("2", 30, "session"),
      { id: "3", role: "user", content: "c", timestamp: 3 },
    ] as ConversationMessage[]

    // Then
    expect(latestContextUsage(messages, "session")).toMatchObject({ used: 30 })
    expect(latestContextUsage([], "session")).toBeNull()
  })

  it("shows nothing until a new agent session reports its own usage", () => {
    // Given the chat's latest usage came from an earlier session
    const messages = [answer("1", 90, "earlier")]

    // Then
    expect(latestContextUsage(messages, "current")).toBeNull()
    expect(latestContextUsage(messages, undefined)).toBeNull()

    // And the same for a session that replaced a lost one under the same name
    const replaced = [
      answer("1", 80, "session"),
      answer("2", 90, "session", ["session:lost", "session"]),
    ]
    expect(latestContextUsage(replaced, "session")).toBeNull()
    expect(
      latestContextUsage([...replaced, answer("3", 5, "session")], "session"),
    ).toMatchObject({ used: 5 })
  })
})

describe("totalTokenUsage", () => {
  it("adds up the tokens every answer in the chat read and wrote", () => {
    // Given
    const messages = [
      message({
        role: "assistant",
        tokenUsage: { inputTokens: 1_000, outputTokens: 50 },
      }),
      message({ role: "user" }),
      message({
        role: "assistant",
        tokenUsage: { inputTokens: 2_500, outputTokens: 70 },
      }),
    ]

    // Then
    expect(totalTokenUsage(messages)).toEqual({
      inputTokens: 3_500,
      outputTokens: 120,
    })
    expect(totalTokenUsage([message({ role: "user" })])).toBeNull()
  })
})

describe("formatTokenCount", () => {
  it("keeps one decimal only while it says something", () => {
    expect(formatTokenCount(180)).toBe("180")
    expect(formatTokenCount(2_400)).toBe("2.4K")
    expect(formatTokenCount(42_000)).toBe("42K")
    expect(formatTokenCount(475_000)).toBe("475K")
    expect(formatTokenCount(1_200_000)).toBe("1.2M")
  })
})
