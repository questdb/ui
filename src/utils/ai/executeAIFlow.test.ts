import { describe, expect, it } from "vitest"
import { createEmptyDigest } from "../../providers/AIConversationProvider/userActionDigest"
import { buildUserMessage } from "./executeAIFlow"
import type { NotebookContextSnapshot } from "./notebookSnapshot"

const baseChatConfig = {
  conversationId: "conv-1",
  settings: { model: "m", apiKey: "k" },
  questClient: {} as never,
  hasSchemaAccess: false,
} as const

const okSnapshot: NotebookContextSnapshot = {
  status: "ok",
  buffer_id: 42,
  label: "Trades",
  layout_mode: "list",
  auto_refresh_default: true,
  maximized_cell_id: null,
  notebook_mode: "edit",
  fullscreen: false,
  cells: [],
}

describe("buildUserMessage — notebook prefix injection", () => {
  it("omits the prefix entirely when notebookContext is absent", () => {
    const out = buildUserMessage({
      ...baseChatConfig,
      type: "chat",
      userMessage: "hi",
      conversationHistory: [],
      isFirstMessage: false,
    })
    expect(out.content).toBe("hi")
    expect(out.content).not.toContain("<notebook_context>")
  })

  it("prepends snapshot block when notebookContext.snapshot is ok", () => {
    const out = buildUserMessage(
      {
        ...baseChatConfig,
        type: "chat",
        userMessage: "add a cell",
        conversationHistory: [],
        isFirstMessage: false,
        notebookContext: { snapshot: okSnapshot },
      },
      true,
    )
    expect(out.content.startsWith("<notebook_context>")).toBe(true)
    expect(out.content).toContain("buffer_id: 42")
    expect(out.content).toContain("add a cell")
  })

  it("prepends warning block for archived snapshot", () => {
    const out = buildUserMessage({
      ...baseChatConfig,
      type: "chat",
      userMessage: "please continue",
      conversationHistory: [],
      isFirstMessage: false,
      notebookContext: {
        snapshot: { status: "archived", buffer_id: 7, label: "Old" },
      },
    })
    expect(out.content).toContain("status: archived")
    expect(out.content).toContain("create_notebook")
  })

  it("combines snapshot + user-events digest with a single blank line gap", () => {
    const digest = createEmptyDigest()
    digest.added.add("a1")
    digest.ran.set("a1", "error")
    const out = buildUserMessage(
      {
        ...baseChatConfig,
        type: "chat",
        userMessage: "fix it",
        conversationHistory: [],
        isFirstMessage: false,
        notebookContext: { snapshot: okSnapshot, digest },
      },
      true,
    )
    expect(out.content).toContain("<notebook_context>")
    expect(out.content).toContain("<user_events")
    expect(out.content).toContain("added: [a1]")
    expect(out.content).toContain("ran: { a1: error }")
    expect(out.content.trimEnd().endsWith("fix it")).toBe(true)
  })

  it("applies the prefix to explain/fix/schema_explain/health_issue flows too", () => {
    const explain = buildUserMessage(
      {
        ...baseChatConfig,
        type: "explain",
        queryText: "SELECT 1",
        notebookContext: { snapshot: okSnapshot },
      },
      true,
    )
    expect(explain.content).toContain("<notebook_context>")
    expect(explain.content).toContain("SELECT 1")

    const fix = buildUserMessage(
      {
        ...baseChatConfig,
        type: "fix",
        queryText: "SELECT broken",
        errorMessage: "syntax",
        notebookContext: { snapshot: okSnapshot },
      },
      true,
    )
    expect(fix.content).toContain("<notebook_context>")
    expect(fix.content).toContain("SELECT broken")
  })

  it("empty digest + null snapshot + no workspace → no prefix", () => {
    const out = buildUserMessage({
      ...baseChatConfig,
      type: "chat",
      userMessage: "hey",
      conversationHistory: [],
      isFirstMessage: false,
      notebookContext: { snapshot: null, digest: createEmptyDigest() },
    })
    expect(out.content).toBe("hey")
  })

  it("injects <workspace> alone for unbound chats with notebook tabs", () => {
    const out = buildUserMessage({
      ...baseChatConfig,
      type: "chat",
      userMessage: "go to Notebook 1 and add a cell",
      conversationHistory: [],
      isFirstMessage: false,
      notebookContext: {
        snapshot: null,
        workspace: {
          tabs: [
            {
              buffer_id: 2,
              label: "Notebook 1",
              kind: "notebook",
              archived: false,
            },
            {
              buffer_id: 7,
              label: "Archived one",
              kind: "notebook",
              archived: true,
            },
          ],
          active: { buffer_id: 3, label: "Query 1", kind: "sql" },
        },
      },
    })
    expect(out.content).toContain("<workspace>")
    // Unbound chats learn notebook labels via <workspace> without <notebook_context>.
    expect(out.content).not.toContain("<notebook_context>")
    expect(out.content).toContain('label: "Notebook 1"')
    expect(out.content).toContain("go to Notebook 1")
  })
})

it("builds Fix Query prompts from SQL alone without Read permission", () => {
  const config = {
    ...baseChatConfig,
    type: "fix" as const,
    queryText: "SELECT measurement FROM readings",
    errorMessage: "Example runtime diagnostic",
    errorWord: "Example error location",
  }
  const restricted = buildUserMessage(config, false)
  expect(restricted.content).toContain(config.queryText)
  expect(restricted.content).toContain("Read permission is required")
  expect(restricted.content).not.toContain(config.errorMessage)
  expect(restricted.content).not.toContain(config.errorWord)
  expect(buildUserMessage(config, true).content).toContain(config.errorMessage)
})
