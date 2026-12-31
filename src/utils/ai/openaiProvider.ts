import OpenAI from "openai"
import type {
  AiAssistantAPIError,
  StatusCallback,
  StreamingCallback,
} from "./aiAssistant"
import { stripModelNamespace } from "./settings"
import type { ProviderId } from "./settings"
import { reportReasoningUnsupported } from "./reasoningFallback"
import { toast } from "../../components/Toast"
import {
  type AIProvider,
  type ExecuteFlowParams,
  type FlowResult,
  type ProviderModel,
  type ToolDefinition,
  type Message,
} from "./types"
import {
  StreamingError,
  safeJsonParse,
  CRITICAL_TOKEN_USAGE_MESSAGE,
  MAX_TOOL_CALL_ROUNDS,
  TOOL_CALL_LIMIT_MESSAGE,
  getMessageTextLength,
  type ToolExecutionContext,
} from "./shared"
import { dispatchTool } from "../tools/dispatch"
import { normalizeSql } from "../formatSql"
import {
  classifyOpenAIError,
  countTokensFromNativePayload,
  isOpenAINonRetryableError,
  isReasoningRejection,
} from "./openaiShared"
import {
  createHeaderFilteredFetch,
  OPENAI_ALLOWED_HEADERS,
} from "./fetchWithFilteredHeaders"

/**
 * Convert our flat Message[] to OpenAI Responses API ResponseInput.
 * - user messages → { role: "user", content: string }
 * - assistant text → { type: "message", role: "assistant", content: [{ type: "output_text", text }] }
 * - assistant tool_calls → { type: "function_call", call_id, name, arguments } per call
 * - tool messages → { type: "function_call_output", call_id, output }
 */
export function toNativeMessages(
  messages: Message[],
): OpenAI.Responses.ResponseInput {
  const input: OpenAI.Responses.ResponseInput = []
  // Buffer user messages that appear between function_call and function_call_output
  // so tool outputs stay adjacent to their parent function calls
  const deferredUserItems: OpenAI.Responses.ResponseInput = []

  for (const msg of messages) {
    if (msg.role === "user") {
      if (msg.content) {
        const userItem = { role: "user" as const, content: msg.content }
        const last = input[input.length - 1]
        if (last && "type" in last && last.type === "function_call") {
          deferredUserItems.push(userItem)
        } else {
          input.push(userItem)
        }
      }
      continue
    }

    if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id!,
        output: msg.content ?? "",
      } as OpenAI.Responses.ResponseInputItem.FunctionCallOutput)
      continue
    }

    // Flush deferred user items before adding new assistant content
    if (deferredUserItems.length > 0) {
      input.push(...deferredUserItems)
      deferredUserItems.length = 0
    }

    if (msg.content) {
      input.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: msg.content }],
      } as unknown as OpenAI.Responses.ResponseInputItem)
    }
    if (msg.tool_calls?.length) {
      for (const tc of msg.tool_calls) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        } as unknown as OpenAI.Responses.ResponseInputItem)
      }
    }
  }

  if (deferredUserItems.length > 0) {
    input.push(...deferredUserItems)
  }

  return input
}

function toOpenAIFunctions(tools: ToolDefinition[]): OpenAI.Responses.Tool[] {
  return tools.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: t.description,
    parameters: { ...t.inputSchema, additionalProperties: false },
    strict: true,
  })) as OpenAI.Responses.Tool[]
}

async function createOpenAIResponseStreaming(
  openai: OpenAI,
  params: OpenAI.Responses.ResponseCreateParamsNonStreaming,
  streamCallback: StreamingCallback,
  abortSignal?: AbortSignal,
): Promise<{
  response: OpenAI.Responses.Response
}> {
  let finalResponse: OpenAI.Responses.Response | null = null

  try {
    const stream = await openai.responses.create(
      {
        ...params,
        stream: true,
        store: false,
      } as OpenAI.Responses.ResponseCreateParamsStreaming,
      { signal: abortSignal },
    )

    for await (const event of stream) {
      if (abortSignal?.aborted) {
        throw new StreamingError("Operation aborted", "interrupted")
      }

      if (event.type === "error") {
        const errorEvent = event as { error?: { message?: string } }
        throw new StreamingError(
          errorEvent.error?.message || "Stream error occurred",
          "failed",
          event,
        )
      }

      if (event.type === "response.failed") {
        const failedEvent = event as {
          response?: { error?: { message?: string } }
        }
        throw new StreamingError(
          failedEvent.response?.error?.message ||
            "Provider failed to return a response",
          "failed",
          event,
        )
      }

      if (
        (event as { type: string }).type ===
          "response.reasoning_summary_text.delta" ||
        (event as { type: string }).type ===
          "response.reasoning_summary_part.delta"
      ) {
        const delta = (event as { delta?: string }).delta
        if (delta) {
          streamCallback.onThinkingChunk?.(delta)
        }
      }

      if (event.type === "response.output_text.delta") {
        streamCallback.onTextChunk(event.delta)
      }

      if (
        event.type === "response.output_item.added" &&
        event.item.type === "function_call"
      ) {
        streamCallback.onToolCallStart?.(event.item.name)
      }

      if (event.type === "response.completed") {
        finalResponse = event.response
      }
    }
  } catch (error) {
    if (error instanceof StreamingError) {
      throw error
    }
    if (abortSignal?.aborted || error instanceof OpenAI.APIUserAbortError) {
      throw new StreamingError("Operation aborted", "interrupted")
    }
    if (error instanceof OpenAI.APIError) {
      throw error
    }
    throw new StreamingError(
      error instanceof Error ? error.message : "Stream interrupted",
      "network",
      error,
    )
  }

  // The SDK ends an aborted stream without an error.
  if (abortSignal?.aborted) {
    throw new StreamingError("Operation aborted", "interrupted")
  }
  if (!finalResponse) {
    throw new StreamingError("Provider failed to return a response", "failed")
  }

  return { response: finalResponse }
}

function extractOpenAIToolCalls(
  response: OpenAI.Responses.Response,
): { name: string; arguments: string; call_id: string }[] {
  const calls = []
  for (const item of response.output) {
    if (item?.type === "function_call") {
      calls.push({
        name: item.name,
        arguments:
          typeof item.arguments === "string"
            ? item.arguments
            : JSON.stringify(item.arguments),
        call_id: item.call_id,
      })
    }
  }
  return calls
}

function getOpenAIText(response: OpenAI.Responses.Response): {
  type: "refusal" | "text"
  message: string
} {
  // History slices use offsets into the concatenated text deltas.
  let message = ""
  for (const item of response.output ?? []) {
    if (item.type !== "message") continue
    for (const part of item.content) {
      if (part.type === "refusal") {
        return {
          type: "refusal",
          message: "The model refused to generate a response for this request.",
        }
      }
      if (part.type === "output_text") message += part.text
    }
  }
  return { type: "text", message }
}

function stripReasoning(
  params: OpenAI.Responses.ResponseCreateParamsNonStreaming,
): OpenAI.Responses.ResponseCreateParamsNonStreaming {
  const {
    reasoning: _reasoning,
    include: _include,
    ...withoutReasoning
  } = params
  return withoutReasoning
}

export function createOpenAIProvider(
  apiKey: string,
  providerId: ProviderId = "openai",
  options?: {
    baseURL?: string
    contextWindow?: number
    isCustom?: boolean
    reasoning?: { effort: "high" }
  },
): AIProvider {
  const isCustom = options?.isCustom ?? false
  const openai = new OpenAI({
    apiKey,
    dangerouslyAllowBrowser: true,
    ...(options?.baseURL ? { baseURL: options.baseURL } : {}),
    ...(isCustom
      ? {
          fetch: createHeaderFilteredFetch(OPENAI_ALLOWED_HEADERS),
        }
      : {}),
  })

  const contextWindow = options?.contextWindow ?? 400_000

  let reasoningUnsupported = false

  const markReasoningUnsupported = () => {
    if (reasoningUnsupported) return
    reasoningUnsupported = true
    toast.info("Reasoning preference changed to Default")
    reportReasoningUnsupported(providerId)
  }

  const toRequestProps = (
    model: string,
  ): { model: string; reasoning?: OpenAI.Reasoning } => {
    return {
      model: stripModelNamespace(model, providerId),
      ...(options?.reasoning && !reasoningUnsupported
        ? {
            reasoning: {
              effort: options.reasoning.effort,
              summary: "auto" as const,
            },
          }
        : {}),
    }
  }

  const createResponseWithReasoningFallback = async (
    params: OpenAI.Responses.ResponseCreateParamsNonStreaming,
    streaming?: StreamingCallback,
    abortSignal?: AbortSignal,
  ): Promise<OpenAI.Responses.Response> => {
    const run = async (p: OpenAI.Responses.ResponseCreateParamsNonStreaming) =>
      streaming
        ? (
            await createOpenAIResponseStreaming(
              openai,
              p,
              streaming,
              abortSignal,
            )
          ).response
        : openai.responses.create(p)
    const effectiveParams = reasoningUnsupported
      ? stripReasoning(params)
      : params
    try {
      return await run(effectiveParams)
    } catch (error) {
      if (effectiveParams.reasoning && isReasoningRejection(error)) {
        markReasoningUnsupported()
        return run(stripReasoning(params))
      }
      throw error
    }
  }

  return {
    id: providerId,
    contextWindow,

    toNativeMessages(messages: Message[]): OpenAI.Responses.ResponseInput {
      return toNativeMessages(messages)
    },

    async executeFlow({
      model,
      config,
      modelToolsClient,
      tools,
      setStatus,
      abortSignal,
      streaming,
      perms,
      validateSql,
      toolContext: incomingToolContext,
    }: ExecuteFlowParams): Promise<FlowResult | AiAssistantAPIError> {
      let input: OpenAI.Responses.ResponseInput = []
      if (config.conversationHistory && config.conversationHistory.length > 0) {
        input.push(...toNativeMessages(config.conversationHistory))
      }

      input.push({
        role: "user",
        content: config.initialUserContent,
      })

      const openaiTools = toOpenAIFunctions(tools)

      let totalInputTokens = 0
      let totalOutputTokens = 0
      const toolContext: ToolExecutionContext = incomingToolContext ?? {}

      const requestParams = {
        ...toRequestProps(model),
        instructions: config.systemInstructions,
        input,
        tools: openaiTools,
        store: false,
        include: ["reasoning.encrypted_content"],
      } as OpenAI.Responses.ResponseCreateParamsNonStreaming

      let lastResponse = await createResponseWithReasoningFallback(
        requestParams,
        streaming,
        abortSignal,
      )
      input = [...input, ...lastResponse.output]

      totalInputTokens += lastResponse.usage?.input_tokens ?? 0
      totalOutputTokens += lastResponse.usage?.output_tokens ?? 0

      // Emit tool calls from initial response
      const initialToolCalls = extractOpenAIToolCalls(lastResponse)
      for (const tc of initialToolCalls) {
        streaming?.onToolCall?.({
          id: tc.call_id,
          name: tc.name,
          arguments: tc.arguments,
        })
      }

      let toolCallRound = 0
      while (true) {
        if (abortSignal?.aborted) {
          return {
            type: "aborted",
            message: "Operation was cancelled",
          } as AiAssistantAPIError
        }

        const toolCalls = extractOpenAIToolCalls(lastResponse)
        if (!toolCalls.length) break
        toolCallRound++
        const tool_outputs: OpenAI.Responses.ResponseFunctionToolCallOutputItem[] =
          []
        for (const tc of toolCalls) {
          const exec = await dispatchTool(
            tc.name,
            safeJsonParse(tc.arguments),
            modelToolsClient,
            setStatus,
            perms,
            validateSql,
            abortSignal,
            toolContext,
          )

          if (abortSignal?.aborted) {
            return {
              type: "aborted",
              message: "Operation was cancelled",
            } as AiAssistantAPIError
          }
          if (
            tc.name === "suggest_query" &&
            !exec.is_error &&
            toolContext.suggestedSQL
          ) {
            const normalized = normalizeSql(toolContext.suggestedSQL)
            if (normalized) streaming?.onSuggestedQuery?.(normalized)
          }
          streaming?.onToolResult?.({
            tool_call_id: tc.call_id,
            name: tc.name,
            content: exec.content,
          })

          tool_outputs.push({
            type: "function_call_output",
            call_id: tc.call_id,
            output: exec.content,
          } as OpenAI.Responses.ResponseFunctionToolCallOutputItem)
        }
        input = [...input, ...tool_outputs]

        if (
          (lastResponse.usage?.input_tokens ?? 0) >= contextWindow - 50_000 &&
          tool_outputs.length > 0
        ) {
          input.push({
            role: "user" as const,
            content: CRITICAL_TOKEN_USAGE_MESSAGE,
          })
        }

        const isLastRound = toolCallRound >= MAX_TOOL_CALL_ROUNDS
        if (isLastRound) {
          input.push({
            role: "user" as const,
            content: TOOL_CALL_LIMIT_MESSAGE as string,
          })
        }

        if (abortSignal?.aborted) {
          return {
            type: "aborted",
            message: "Operation was cancelled",
          } as AiAssistantAPIError
        }
        // Signal start of follow-up response
        streaming?.onResponseStart?.()

        const loopRequestParams = {
          ...toRequestProps(model),
          instructions: config.systemInstructions,
          input,
          ...(!isLastRound && { tools: openaiTools }),
          store: false,
          include: ["reasoning.encrypted_content"],
        } as OpenAI.Responses.ResponseCreateParamsNonStreaming

        lastResponse = await createResponseWithReasoningFallback(
          loopRequestParams,
          streaming,
          abortSignal,
        )
        input = [...input, ...lastResponse.output]

        totalInputTokens += lastResponse.usage?.input_tokens ?? 0
        totalOutputTokens += lastResponse.usage?.output_tokens ?? 0

        const loopToolCalls = extractOpenAIToolCalls(lastResponse)
        for (const tc of loopToolCalls) {
          streaming?.onToolCall?.({
            id: tc.call_id,
            name: tc.name,
            arguments: tc.arguments,
          })
        }
      }

      if (abortSignal?.aborted) {
        return {
          type: "aborted",
          message: "Operation was cancelled",
        } as AiAssistantAPIError
      }

      const tokenUsage = {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
      }

      const text = getOpenAIText(lastResponse)
      if (text.type === "refusal") {
        return {
          type: "unknown",
          message: text.message,
        } as AiAssistantAPIError
      }

      setStatus(null)
      return {
        explanation: text.message,
        sql: toolContext.suggestedSQL ?? null,
        tokenUsage,
      }
    },

    async generateTitle({ model, prompt }) {
      try {
        const response = await openai.responses.create({
          model: stripModelNamespace(model, providerId),
          input: [{ role: "user", content: prompt }],
          max_output_tokens: 100,
        })
        return response.output_text || null
      } catch {
        return null
      }
    },

    async generateSummary({
      model,
      systemPrompt,
      userMessage,
      abortSignal,
    }: {
      model: string
      systemPrompt: string
      userMessage: string
      abortSignal?: AbortSignal
    }) {
      let text = ""
      const summaryParams = {
        ...toRequestProps(model),
        instructions: systemPrompt,
        input: userMessage,
        stream: true as const,
      }
      const requestOptions = abortSignal
        ? ([{ signal: abortSignal }] as const)
        : ([] as const)
      let stream
      try {
        stream = await openai.responses.create(summaryParams, ...requestOptions)
      } catch (error) {
        if (!summaryParams.reasoning || !isReasoningRejection(error)) {
          throw error
        }
        markReasoningUnsupported()
        const { reasoning: _reasoning, ...withoutReasoning } = summaryParams
        stream = await openai.responses.create(
          withoutReasoning,
          ...requestOptions,
        )
      }
      for await (const event of stream) {
        if (event.type === "response.output_text.delta" && "delta" in event) {
          text += event.delta
        }
      }
      return text
    },

    async countTokens({ messages, systemPrompt }) {
      // Custom providers (non-default baseURL) use chars/3.5 estimation
      if (options?.baseURL) {
        const totalChars =
          systemPrompt.length +
          messages.reduce((sum, m) => sum + getMessageTextLength(m), 0)
        return Math.ceil(totalChars / 3.5)
      }

      const nativeInput = toNativeMessages(messages)
      return countTokensFromNativePayload(systemPrompt, nativeInput)
    },

    async listModels(): Promise<ProviderModel[]> {
      const models: ProviderModel[] = []
      for await (const model of openai.models.list()) {
        const name = (model as { name?: unknown }).name
        models.push({
          id: model.id,
          created: model.created,
          ...(typeof name === "string" ? { label: name } : {}),
        })
      }
      return models.sort((a, b) => a.id.localeCompare(b.id))
    },

    classifyError(
      error: unknown,
      setStatus: StatusCallback,
    ): AiAssistantAPIError {
      return classifyOpenAIError(error, setStatus)
    },

    isNonRetryableError(error: unknown): boolean {
      return isOpenAINonRetryableError(error)
    },
  }
}
