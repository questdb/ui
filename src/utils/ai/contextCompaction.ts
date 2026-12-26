import type { ConversationMessage } from "../../providers/AIConversationProvider/types"
import { buildContinuationPrompt } from "../../providers/AIConversationProvider/utils"
import { withoutInlineImages } from "./inlineImages"
import {
  attachedImagesNote,
  INCOMPLETE_REPLY_NOTE,
  isIncompleteReply,
  suggestionText,
} from "../localAgent/priorConversation"
import { getSelectedModel } from "./index"
import type { AIProvider, Message } from "./index"
import { getMessageTextLength } from "./shared"
import type { AiAssistantSettings } from "../../providers/LocalStorageProvider/types"

type CompactionResultSuccess = {
  compactedMessage: string
  wasCompacted: true
}

type CompactionResultTerminationError = {
  wasCompacted: false
  error: string
}

type CompactionResultContinuationError = {
  wasCompacted: false
}

export type CompactionResult =
  | CompactionResultSuccess
  | CompactionResultTerminationError
  | CompactionResultContinuationError

const SUMMARIZATION_PROMPT = `Summarize this SQL assistant conversation in a structured format.
Be extremely concise - use bullet points, not paragraphs.

Required sections:
1. INITIAL REQUEST OF THE USER: What the user initially asked for (1-2 lines max)
2. CURRENT SQL: The final SQL query/queries produced (include actual SQL code) if any
3. KEY DECISIONS: Important choices made during the conversation (bullet points)
4. CURRENT STATE: Where we left off - what was the last thing discussed

Format your response as:
---
## INITIAL REQUEST OF THE USER: [brief description]


## CURRENT SQL:
\`\`\`sql
[final SQL here, or "None yet" if no SQL was generated]
\`\`\`


## KEY DECISIONS:
- [decision 1]
- [decision 2]


## CURRENT STATE:
[what user was working on last]
---

Keep total summary under 1000 words. Focus on SQL code (if any generated) and outcomes, not process details.`

// A local agent's suggestion lives on the reply, separate from its prose.
// API turns already replay the query in their tool calls, and the note about
// an accepted one quotes it.
const replyContent = (message: ConversationMessage): string | null => {
  // The model sees placeholders; the summary's source is the actual reply.
  const content = message.content && withoutInlineImages(message.content)
  if (message.isAccepted || message.tool_calls?.length) return content
  const sql = message.sql?.trim()
  // A rejected query needs its label, also when the prose quotes it.
  if (sql && !message.isRejected && content?.includes(sql.replace(/;$/, ""))) {
    return content
  }
  return [content, suggestionText(message)].filter(Boolean).join("\n\n")
}

const apiContent = (message: ConversationMessage): string | null => {
  if (message.role !== "assistant") {
    const note = attachedImagesNote(message)
    return note
      ? [message.content, note].filter(Boolean).join("\n\n")
      : message.content
  }
  const reply = replyContent(message)
  return reply && isIncompleteReply(message)
    ? `${reply}\n\n${INCOMPLETE_REPLY_NOTE}`
    : reply
}

/** Convert eligible history to provider messages without changing the saved transcript. */
export function toApiMessages(messages: ConversationMessage[]): Message[] {
  return messages
    .map((m): Message => {
      const msg: Message = { role: m.role, content: apiContent(m) }
      if (m.tool_calls) msg.tool_calls = m.tool_calls
      if (m.reasoning?.content) msg.reasoning = m.reasoning
      if (m.tool_call_id) msg.tool_call_id = m.tool_call_id
      if (m.name) msg.name = m.name
      return msg
    })
    .filter((m) => {
      if (m.role === "tool") return true
      if (m.role === "assistant") {
        return m.content || m.tool_calls?.length || m.reasoning?.content
      }
      return typeof m.content === "string" && m.content.trim().length > 0
    })
}

async function generateSummary(
  middleMessages: ConversationMessage[],
  aiProvider: AIProvider,
  settings?: AiAssistantSettings,
  abortSignal?: AbortSignal,
): Promise<string> {
  const summaryModel = settings ? getSelectedModel(settings) : null
  if (!summaryModel) {
    throw new Error("No model selected for summarization")
  }

  const conversationText = toApiMessages(middleMessages)
    .map((m) => {
      if (m.role === "user") {
        return `USER: ${m.content ?? ""}`
      }
      if (m.role === "tool") {
        return `TOOL RESULT (${m.name ?? "unknown"}): ${m.content ?? ""}`
      }
      // assistant
      const parts: string[] = []
      if (m.reasoning?.content) {
        parts.push(`THINKING: ${m.reasoning.content}`)
      }
      if (m.tool_calls?.length) {
        for (const tc of m.tool_calls) {
          parts.push(`TOOL CALL: ${tc.name}(${tc.arguments})`)
        }
      }
      if (m.content) {
        parts.push(`ASSISTANT: ${m.content}`)
      }
      return parts.join("\n")
    })
    .filter(Boolean)
    .join("\n\n")

  const userMessage = `Please summarize the following conversation:\n\n${conversationText}`

  return aiProvider.generateSummary({
    model: summaryModel,
    systemPrompt: SUMMARIZATION_PROMPT,
    userMessage,
    abortSignal,
  })
}

export async function compactConversationIfNeeded(
  conversationHistory: ConversationMessage[],
  aiProvider: AIProvider,
  systemPrompt: string,
  userMessage: string,
  setStatusCompacting: () => void,
  options: { model?: string; aiAssistantSettings?: AiAssistantSettings } = {},
  abortSignal?: AbortSignal,
): Promise<CompactionResult> {
  if (abortSignal?.aborted) return { wasCompacted: false }
  const compactionThreshold = aiProvider.contextWindow - 50_000
  const allMessages: ConversationMessage[] = [
    ...conversationHistory,
    {
      id: "",
      role: "user" as const,
      content: userMessage,
      timestamp: Date.now(),
    },
  ]

  const apiMessages = toApiMessages(allMessages)

  const totalChars =
    systemPrompt.length +
    apiMessages.reduce((sum, m) => sum + getMessageTextLength(m), 0)

  if (totalChars < compactionThreshold) {
    return { wasCompacted: false }
  }

  let estimatedTokens: number
  try {
    estimatedTokens = await aiProvider.countTokens({
      messages: apiMessages,
      systemPrompt,
      model: options.model ?? "",
      abortSignal,
    })
  } catch {
    console.error(
      "Failed to estimate tokens for conversation, using full messages list.",
    )
    return { wasCompacted: false }
  }

  if (abortSignal?.aborted || estimatedTokens <= compactionThreshold) {
    return { wasCompacted: false }
  }

  if (allMessages.length < 3) {
    return {
      wasCompacted: false,
      error:
        "Messages in this conversation are too long to fit the context limit. Please try using shorter messages in a new chat.",
    }
  }

  const result = await compactConversationInternal(
    conversationHistory,
    aiProvider,
    setStatusCompacting,
    options.aiAssistantSettings,
    abortSignal,
  )

  if (!result.wasCompacted) {
    return {
      ...result,
      error:
        "Messages in this conversation are too long to fit the context limit. Please try using shorter messages in a new chat.",
    }
  }

  return result
}

async function compactConversationInternal(
  messages: ConversationMessage[],
  aiProvider: AIProvider,
  setStatusCompacting: () => void,
  settings?: AiAssistantSettings,
  abortSignal?: AbortSignal,
): Promise<CompactionResult> {
  if (messages.length === 0 || abortSignal?.aborted) {
    return { wasCompacted: false }
  }

  setStatusCompacting()

  try {
    const summary = await generateSummary(
      messages,
      aiProvider,
      settings,
      abortSignal,
    )

    return {
      compactedMessage: buildContinuationPrompt(summary),
      wasCompacted: true,
    }
  } catch (error) {
    if (abortSignal?.aborted) {
      return { wasCompacted: false }
    }
    console.error("Failed to compact conversation:", error)
    return {
      wasCompacted: false,
      error: "Failed to generate summary for compaction.",
    }
  }
}
