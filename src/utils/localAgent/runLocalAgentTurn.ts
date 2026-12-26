import type {
  AiAssistantAPIError,
  GeneratedSQL,
  StatusCallback,
  StreamingCallback,
} from "../ai/aiAssistant"
import type {
  AgentPromptImage,
  AgentToolCallStatus,
  AgentToolContent,
  AgentUpdate,
} from "./protocol"
import type { ContextUsage } from "../ai/aiAssistant"
import { stopReasonNotice } from "./noticeTranscript"
import { questionRecordText, type QuestionRecord } from "./questionTranscript"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import { classifyAgentToolCall, questdbToolName } from "./agentToolCalls"
import { toolStatusOf } from "../tools/toolStatus"
import { normalizeSql } from "../formatSql"
import type { StatusArgs } from "../../providers/AIStatusProvider"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import {
  connectCommandOf,
  restartCommandOf,
  consoleUrlOf,
} from "../../components/ConnectCodingAgent/connectCommand"
import { chatAgentNames, chatAgentOf } from "./chatAgents"
import type { AgentInfo } from "./protocol"
import { DEFAULT_AGENT_LABEL } from "../mcp/pairValidation"
import {
  getLocalAgentChannel,
  isCurrentLocalAgentChannel,
  type LocalAgentChannel,
  type LocalAgentPrompt,
  type LocalAgentUpdate,
  type NotebookRead,
} from "./localAgentChannel"

type LocalAgentTurnParams = {
  channel: LocalAgentChannel | null
  conversationId: string
  userMessage: string
  // The prompt leaves out messages that this session already received.
  continuesSession?: boolean
  restorePrompt?: () => { userMessage: string; images?: AgentPromptImage[] }
  onModelConfirmed?: (label: string) => void
  canRead?: boolean
  canAccessSchema?: boolean
  images?: AgentPromptImage[]
  notebookRead: NotebookRead | null
  setStatus: StatusCallback
  streaming: StreamingCallback
  onPromptAccepted?: () => void
  onSessionReplaced?: () => void
  abortSignal?: AbortSignal
}

export type LocalAgentTurnError = AiAssistantAPIError & {
  // Console-authored terminal command to show alongside a connection error.
  command?: string
}

// Names the agent and the exact command that starts it again, as the
// connect dialog does. The command is carried separately so untrusted
// error text is never parsed into a copyable command. A custom agent
// (--agent-command) has no command the console could write.
const notConnected = (info: AgentInfo | null): LocalAgentTurnError => {
  const names = chatAgentNames(info?.label ?? DEFAULT_AGENT_LABEL)
  const url =
    typeof window === "undefined" ? null : consoleUrlOf(window.location)
  const command = !url
    ? null
    : info
      ? restartCommandOf(url, chatAgentOf(info), info.cwd)
      : connectCommandOf(url, "npx")
  if (command) {
    return {
      type: "network",
      message: `${names.subject} is not connected. Start it${info ? " again" : ""}, then accept the connection:`,
      command,
    }
  }
  const message = info
    ? `${names.subject} is not connected. Run the connect command you started it with again, in your terminal.`
    : `${names.subject} is not connected. Run the connect command in your terminal, then accept the connection.`
  return { type: "network", message }
}

const ABORTED: AiAssistantAPIError = {
  type: "aborted",
  message: "Operation has been cancelled",
}

// A step with what its call reported: non-empty displayable content replaces
// what it showed, and null or empty content leaves it.
const withToolContent = (
  step: StatusArgs,
  content: AgentToolContent[] | null,
): StatusArgs => {
  if (!content || content.length === 0) return step
  const output = content
    .flatMap((item) =>
      item.type === "text" && item.text.trim() ? [item.text] : [],
    )
    .join("\n\n")
  const diffs = content.flatMap((item) =>
    item.type === "diff"
      ? [
          {
            path: item.path,
            oldText: item.oldText,
            newText: item.newText,
            ...(item.truncated && { truncated: true }),
          },
        ]
      : [],
  )
  if (!output && diffs.length === 0) return step
  const { output: _output, diffs: _diffs, ...rest } = step
  return {
    ...rest,
    ...(output && { output }),
    ...(diffs.length > 0 && { diffs }),
  }
}

const isTerminalToolCallStatus = (
  status: AgentToolCallStatus | null,
): status is "completed" | "failed" =>
  status === "completed" || status === "failed"

type ToolCallStep = { status: AIOperationStatus; args: StatusArgs }

const toolCallStep = (
  toolCall: Extract<AgentUpdate, { kind: "tool_call" }>,
): ToolCallStep | null => {
  const callId = toolCall.toolCallId
  const kind = classifyAgentToolCall(toolCall)
  if (kind === "own") {
    return {
      status: AIOperationStatus.UsingAgentTools,
      args: withToolContent(
        {
          name: toolCall.title,
          ...(toolCall.toolKind && { toolKind: toolCall.toolKind }),
          callId,
        },
        toolCall.content,
      ),
    }
  }
  // Transient preparation/housekeeping statuses apply only while the call is
  // still running; skipping them when already terminal avoids overwriting an
  // active sibling tool's status.
  if (isTerminalToolCallStatus(toolCall.status)) return null
  const args: StatusArgs = { callId, transient: true }
  switch (kind) {
    case "questdb": {
      // Shown while the agent prepares the call; the console's own status
      // for it replaces this once the call arrives.
      const status = toolStatusOf(questdbToolName(toolCall) ?? "")
      return status && { status, args }
    }
    case "review":
      return { status: AIOperationStatus.ReviewingToolCall, args }
    case "lookup":
      return { status: AIOperationStatus.LoadingTools, args }
  }
}

const SECTION_BREAK = "\n\n"

// After the user stops a turn the agent may still report work for a moment;
// none of it may reopen the status the stop just closed.
const createUpdateHandler = (
  setStatus: StatusCallback,
  streaming: StreamingCallback,
  abortSignal: AbortSignal | undefined,
  { info, sessionId }: LocalAgentChannel,
) => {
  // Keep answers separate even after another message starts. The bridge
  // can still repeat a pending question, including after a reconnect.
  let markdown = { text: "" }
  let parts: { text: string; record?: QuestionRecord }[] = [markdown]
  const transcript = (end = parts.length) =>
    parts
      .slice(0, end)
      .map((part) => part.text)
      .filter(Boolean)
      .join(SECTION_BREAK)
  let lastMessageId: string | null = null
  // Whether a step came after the last text.
  let stepAfterText = false
  // What separates the next thought from the one before it, or null while a
  // thought streams.
  let thoughtBreak: string | null = ""
  // The calls in flight, each with the step it shows, if any.
  const openToolCalls = new Map<string, ToolCallStep | null>()
  let contextUsage: ContextUsage | null = null
  // The agent's plan, as one step updated in place.
  let planStep: StatusArgs | null = null

  // What follows a new step is a new section. A step's updates and its end can
  // arrive in the middle of a sentence, so they start none.
  const startStep = () => {
    stepAfterText = true
    thoughtBreak ??= SECTION_BREAK
  }

  const handlePlan = (entries: { content: string; status: string }[]) => {
    if (abortSignal?.aborted) return
    const step: StatusArgs = { plan: entries, callId: "plan" }
    if (planStep) {
      setStatus(AIOperationStatus.Planning, { ...step, replaces: planStep })
    } else {
      startStep()
      handleStatus(AIOperationStatus.Planning, step)
      setStatus(AIOperationStatus.Planning, { ...step, ended: true })
    }
    planStep = step
  }

  const handleStatus: StatusCallback = (status, args) => {
    if (abortSignal?.aborted) return
    setStatus(status, args)
  }

  const handleMessageChunk = (messageId: string | null, text: string) => {
    // Gemini sends no IDs: the bridge assigns one per reset.
    const isRetry =
      info.id === "gemini" && /^gemini-retry-\d+$/.test(messageId ?? "")
    const newMessage = messageId !== lastMessageId
    // Only the agent's own ID says that its message goes on after a step. A
    // notice is no step: the same message may still finish an open fence.
    const newSection =
      newMessage || (stepAfterText && (messageId === null || isRetry))
    const reset = newMessage && isRetry
    stepAfterText = false
    thoughtBreak = ""
    lastMessageId = messageId
    if (reset || (newSection && parts.at(-1)?.record)) {
      const interrupted = reset ? transcript() : undefined
      // A retry replaces the agent's prose, not the user's answers.
      if (reset) parts = parts.filter((part) => part.record)
      const before = transcript().length
      markdown = { text }
      parts.push(markdown)
      streaming.onTextChunk(text, {
        startSection: true,
        interrupted,
        at: before ? before + SECTION_BREAK.length : 0,
      })
      return
    }
    const chunk = newSection && markdown.text ? SECTION_BREAK + text : text
    markdown.text += chunk
    streaming.onTextChunk(chunk)
  }

  const handleThoughtChunk = (text: string) => {
    const chunk = thoughtBreak === null ? text : text.trimStart()
    if (!chunk) return
    streaming.onThinkingChunk?.((thoughtBreak ?? "") + chunk)
    stepAfterText = true
    thoughtBreak = null
  }

  // A finished tool ends its step, whatever else still runs. Once no other
  // tool calls remain in flight, "Working" shows until the agent's next step.
  // QuestDB tools fail through the console's dispatch, which marks them; the
  // agent's own tools are marked here.
  const handleToolCallUpdate = (
    update: Extract<AgentUpdate, { kind: "tool_call_update" }>,
  ) => {
    // Agents stream a call's input after announcing it: a shell call starts
    // as "bash" and its title grows into the command. Its output and the
    // files it changes come the same way. The step follows them.
    const step = openToolCalls.get(update.toolCallId)
    if (step === undefined) return
    const isOwn = step?.status === AIOperationStatus.UsingAgentTools
    if (isOwn) {
      const announced = step.args
      const args = withToolContent(
        update.title ? { ...announced, name: update.title } : announced,
        update.content,
      )
      if (JSON.stringify(args) !== JSON.stringify(announced)) {
        step.args = args
        setStatus(step.status, { ...args, replaces: announced })
      }
    }
    if (!isTerminalToolCallStatus(update.status)) return
    openToolCalls.delete(update.toolCallId)
    if (step) {
      setStatus(step.status, {
        ...step.args,
        ...(isOwn && update.status === "failed"
          ? { failed: update.error ?? "" }
          : { ended: true }),
      })
    }
    if (openToolCalls.size === 0) {
      handleStatus(AIOperationStatus.GeneratingResponse, { transient: true })
    }
  }

  const handleToolCall = (
    toolCall: Extract<AgentUpdate, { kind: "tool_call" }>,
  ) => {
    const { toolCallId, status } = toolCall
    if (openToolCalls.has(toolCallId)) return
    const step = toolCallStep(toolCall)
    openToolCalls.set(toolCallId, step)
    startStep()
    if (step) handleStatus(step.status, step.args)
    // Some calls are reported once, when they are over, like Codex's views
    // of an image: no update follows to end their step.
    if (isTerminalToolCallStatus(status)) {
      handleToolCallUpdate({
        kind: "tool_call_update",
        toolCallId,
        title: null,
        status,
        error: null,
        content: null,
      })
    }
  }

  const handleUpdate = (update: LocalAgentUpdate): void => {
    if (abortSignal?.aborted) return
    switch (update.kind) {
      case "message_chunk":
        handleMessageChunk(update.messageId, update.text)
        return
      case "question_record":
        startStep()
        parts.push({
          record: update.record,
          text: questionRecordText(update.record),
        })
        streaming.onQuestionRecord?.(update.record, transcript)
        return
      case "question_retracted": {
        const index = parts.findIndex((part) => part.record === update.record)
        if (index < 0) return
        // Only later Markdown moves: one answer and its blank line disappear.
        const removed =
          parts[index].text && index < parts.indexOf(markdown)
            ? {
                start: transcript(index).length,
                length: parts[index].text.length + SECTION_BREAK.length,
              }
            : undefined
        parts.splice(index, 1)
        streaming.onQuestionRetracted?.(update.record, removed)
        return
      }
      case "thought_chunk":
        handleThoughtChunk(update.text)
        return
      case "tool_call":
        handleToolCall(update)
        return
      case "tool_call_update":
        handleToolCallUpdate(update)
        return
      case "plan":
        handlePlan(update.entries)
        return
      case "usage":
        contextUsage = { used: update.used, size: update.size, sessionId }
        streaming.onContextUsage?.(contextUsage)
        return
      case "notice": {
        // This is a structured bridge event, but its wire fields still need
        // to be safe to pass directly to the transcript renderer.
        const { severity, title, description } = update
        if (
          (severity === "info" ||
            severity === "warning" ||
            severity === "error") &&
          typeof title === "string"
        ) {
          thoughtBreak ??= SECTION_BREAK
          streaming.onNotice?.({
            severity,
            title,
            description: typeof description === "string" ? description : null,
          })
        }
        return
      }
      default:
        return
    }
  }

  return {
    handleUpdate,
    handleStatus,
    reply: transcript,
    contextUsage: () => contextUsage,
  }
}

export const runLocalAgentTurn = async ({
  channel,
  conversationId,
  userMessage,
  continuesSession,
  restorePrompt,
  onModelConfirmed,
  canRead,
  canAccessSchema,
  images,
  notebookRead,
  setStatus,
  streaming,
  onPromptAccepted,
  onSessionReplaced,
  abortSignal,
}: LocalAgentTurnParams): Promise<GeneratedSQL | LocalAgentTurnError> => {
  // A stale channel still names the agent to start again.
  const staleInfo = channel?.info ?? null
  if (!isCurrentLocalAgentChannel(channel)) return notConnected(staleInfo)

  let promptSentAt: number | null = null
  const { handleUpdate, handleStatus, reply, contextUsage } =
    createUpdateHandler(setStatus, streaming, abortSignal, channel)
  // The answer shows the agent's last suggest_query as its suggested change.
  let suggestedSql = ""
  const prompt: LocalAgentPrompt = {
    conversationId,
    text: userMessage,
    canRead,
    canAccessSchema,
    images,
    notebookRead,
    signal: abortSignal,
    onSent: () => {
      promptSentAt ??= Date.now()
    },
    onAccepted: onPromptAccepted,
    onSessionReplaced,
    onUpdate: handleUpdate,
    onToolStatus: handleStatus,
    onSuggestedQuery: (sql) => {
      suggestedSql = sql
    },
  }
  let result = await channel.prompt({
    ...prompt,
    continuesSession,
  })
  // Only the bridge knows whether reopening succeeded. A fresh session
  // refuses the abbreviated prompt before dispatch, so retry it once using
  // the same turn's access limits and the channel's live permission checks.
  if (
    result.outcome === "failed" &&
    result.needsHistory &&
    restorePrompt &&
    !abortSignal?.aborted &&
    isCurrentLocalAgentChannel(channel)
  ) {
    const restored = restorePrompt()
    result = await channel.prompt({
      ...prompt,
      text: restored.userMessage,
      images: restored.images,
    })
  }

  if (promptSentAt !== null) {
    void trackEvent(ConsoleEvent.LOCAL_AGENT_TURN, {
      agent: channel.info.id,
      outcome: result.outcome === "failed" ? "failed" : result.stopReason,
      durationMs: Date.now() - promptSentAt,
    })
  }

  if (result.outcome === "completed") {
    if (result.modelName !== undefined && !abortSignal?.aborted) {
      const label = channel.info.label
      onModelConfirmed?.(
        result.modelName ? `${result.modelName} · ${label}` : label,
      )
    }
    const notice = stopReasonNotice(result.stopReason)
    if (notice) streaming.onNotice?.(notice)
  }
  if (
    abortSignal?.aborted ||
    (result.outcome === "completed" && result.stopReason === "cancelled")
  ) {
    return ABORTED
  }
  if (result.outcome === "failed") {
    setStatus(null)
    // Once no agent is connected, a turn the connection loss ended says how
    // to start the agent again. A channel that replaced it is connected.
    if ("connectionLost" in result && getLocalAgentChannel() === null) {
      return notConnected(channel.info)
    }
    return { type: "unknown", message: result.error }
  }
  setStatus(null)
  // An agent's answer shows how full its context is. Agents count tokens
  // each their own way, so those are not shown.
  const usage = contextUsage()
  return {
    // Formatted, as an API model's suggestion is and as Accept writes it: the
    // chat then recognizes a query the user already accepted.
    sql: suggestedSql.trim() ? normalizeSql(suggestedSql) : null,
    explanation: reply(),
    ...(result.stopReason !== "end_turn" && { incomplete: true }),
    ...(usage && { contextUsage: usage }),
  }
}
