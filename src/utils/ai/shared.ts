import { jsonrepair } from "jsonrepair"
import type { NotebookFreshness } from "../notebooks/notebookFreshness"

export class RefusalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RefusalError"
  }
}

export class MaxTokensError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MaxTokensError"
  }
}

export class StreamingError extends Error {
  constructor(
    message: string,
    public readonly errorType: "failed" | "network" | "interrupted" | "unknown",
    public readonly originalError?: unknown,
  ) {
    super(message)
    this.name = "StreamingError"
  }
}

export const CRITICAL_TOKEN_USAGE_MESSAGE =
  "**CRITICAL TOKEN USAGE: The conversation is getting too long to fit the context window. If you are planning to use more tools, summarize your findings to the user first, and wait for user confirmation to continue working on the task.**"

export const MAX_TOOL_CALL_ROUNDS = 50

export const TOOL_CALL_LIMIT_MESSAGE =
  "Tool call limit exceeded for this turn. You may not use any tools. Provide a response summarizing your findings."

export const safeJsonParse = <T>(text: string): T | object => {
  try {
    return JSON.parse(text) as T
  } catch {
    try {
      return JSON.parse(jsonrepair(text)) as T
    } catch {
      return {}
    }
  }
}

// For custom providers naive token estimation
export function getMessageTextLength(m: {
  content?: string | null
  reasoning?: { content: string } | null
  tool_calls?: { name: string; arguments: string }[]
}): number {
  let len = m.content?.length ?? 0
  if (m.reasoning?.content) len += m.reasoning.content.length
  if (m.tool_calls) {
    for (const tc of m.tool_calls) {
      len += tc.name.length + tc.arguments.length
    }
  }
  return len
}

export type ToolExecutionContext = {
  suggestedSQL?: string
  notebookMutated?: boolean
  sqlWriteExecuted?: boolean
  notebookFreshness?: NotebookFreshness
}
