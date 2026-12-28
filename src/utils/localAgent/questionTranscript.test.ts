import { describe, expect, it } from "vitest"
import type { AgentQuestionMessage } from "./protocol"
import { buildQuestionRecord, questionRecordText } from "./questionTranscript"

const question: AgentQuestionMessage = {
  v: "0.6.0",
  type: "agent_question",
  requestId: "q1",
  conversationId: "c1",
  message: "Which database should we use?",
  fields: [
    {
      id: "database",
      kind: "choice",
      title: "Database",
      prompt: null,
      options: [
        { value: "questdb", label: "QuestDB", description: null },
        { value: "postgres", label: "Postgres", description: null },
      ],
      multiple: false,
      required: true,
      otherFieldId: "database_custom",
    },
    {
      id: "features",
      kind: "choice",
      title: "Features",
      prompt: null,
      options: [
        { value: "sql", label: "SQL", description: null },
        { value: "ilp", label: "ILP", description: null },
      ],
      multiple: true,
      required: false,
      otherFieldId: null,
    },
    {
      id: "notes",
      kind: "text",
      title: "Other",
      prompt: null,
      required: false,
    },
  ],
}

describe("buildQuestionRecord", () => {
  it("keeps each question with its answer by label, the user's own answer included", () => {
    // When
    const record = buildQuestionRecord(question, {
      database_custom: "SQLite",
      features: ["sql", "ilp"],
    })

    // Then
    expect(record).toEqual({
      instructions: "Which database should we use?",
      questions: [
        { question: "Database", answer: "SQLite" },
        { question: "Features", answer: "SQL, ILP" },
        { question: "Other", answer: null },
      ],
      skipped: false,
    })
  })

  it("preserves a literal answer and records skipped questions", () => {
    // When
    const withBackticks = buildQuestionRecord(question, {
      database_custom: "use ```sqlite```",
    })
    const skipped = buildQuestionRecord(question, null)

    // Then
    expect(withBackticks.questions[0].answer).toBe("use ```sqlite```")
    expect(skipped).toMatchObject({ skipped: true })
    expect(questionRecordText(skipped)).toContain("Answer: Skipped")
  })

  it("keeps only where a link led, not its address", () => {
    // Given
    const link = {
      v: "0.6.0",
      type: "agent_question" as const,
      requestId: "r1",
      conversationId: "c1",
      message: "Sign in to Example.",
      fields: [],
      url: "https://auth.example.com/authorize?state=abc&code=secret",
    }

    // When
    const opened = buildQuestionRecord(link, {})
    // Then
    expect(questionRecordText(opened)).not.toContain("secret")
    expect(opened).toEqual({
      questions: [
        { question: "Sign in to Example.", answer: "Opened auth.example.com" },
      ],
      skipped: false,
      link: true,
    })
  })

  it.each([
    [
      "missing root slash before query",
      "Open https://auth.example.com?state=abc&code=secret to sign in.",
      "https://auth.example.com/?state=abc&code=secret",
      "Open auth.example.com to sign in.",
    ],
    [
      "explicit default port and uppercase host",
      "Visit HTTPS://Auth.Example.COM:443/authorize?code=secret.",
      "https://auth.example.com/authorize?code=secret",
      "Visit auth.example.com.",
    ],
    [
      "characters percent-encoded by WHATWG URL",
      "Open (https://auth.example.com/auth?scope=read|write&code=secret).",
      "https://auth.example.com/auth?scope=read%7Cwrite&code=secret",
      "Open (auth.example.com).",
    ],
    [
      "markdown link syntax and secondary URL with token",
      "[Sign in](https://auth.example.com/login?token=secret) or https://backup.example.org/device/secret-code!",
      "https://auth.example.com/login?token=secret",
      "[Sign in](auth.example.com) or backup.example.org!",
    ],
    [
      "balanced parentheses inside URL path",
      "See https://auth.example.com/oauth_(v2)?code=secret, then confirm.",
      "https://auth.example.com/oauth_(v2)?code=secret",
      "See auth.example.com, then confirm.",
    ],
    [
      "malformed https URL fails closed without leaking query",
      "Fallback https://user:secret@auth.example.com:badport/path?code=secret",
      "https://auth.example.com/authorize",
      "Fallback auth.example.com",
    ],
  ])(
    "redacts sign-in URLs from link prompt text (%s)",
    (_label, message, url, expectedQuestion) => {
      // Given
      const link: AgentQuestionMessage = {
        v: "0.7.0",
        type: "agent_question",
        requestId: "r1",
        conversationId: "c1",
        message,
        fields: [],
        url,
      }

      // When
      const record = buildQuestionRecord(link, {})

      // Then
      expect(record.questions[0].question).toBe(expectedQuestion)
      expect(questionRecordText(record)).not.toContain("secret")
    },
  )
})
