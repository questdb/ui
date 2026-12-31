// Agent mode wire protocol between the Web Console and the bridge. These frames
// travel on the same WebSocket as the MCP tool frames and carry the bridge
// semver in `v`. The Web Console owns this file
// (src/utils/localAgent/protocol.ts); the bridge keeps a byte-identical copy
// in src/agentProtocol.ts, refreshed by its `yarn sync-tools`.

export type AgentInfo = {
  id: string
  label: string
  cwd: string
  // True when connect chose the default workspace because --workspace was omitted.
  isDefaultWorkspace?: boolean
}

export type AgentConfigChoice = {
  value: string
  name: string
  description: string | null
  group: string | null
}

export type AgentConfigSetting = {
  id: string
  // Null when the value in use is not known.
  current: string | null
  choices: AgentConfigChoice[]
}

export type AgentConfig = {
  model: AgentConfigSetting | null
  effort: AgentConfigSetting | null
}

// A command the agent takes in a message, like /review or /compact.
export type AgentCommand = {
  name: string
  description: string
  // What to write after it, like "[instructions]"; null when it takes none.
  hint: string | null
}

export type AgentState = "starting" | "ready" | "error"

// ---- Console → bridge -------------------------------------------------------

export type AgentPromptMessage = {
  v: string
  type: "agent_prompt"
  conversationId: string
  // Chosen by the console; every update and the end of the turn carry it, so
  // a late message of a cancelled turn never lands in the next one.
  turnId: string
  // This prompt omits history already delivered to the agent session.
  continuesSession?: true
  prompt: AgentPromptBlock[]
}

// An image the user attached, as base64; only for agents that read images.
export type AgentPromptImage = { mimeType: string; data: string }

export type AgentPromptBlock =
  | { type: "text"; text: string }
  | ({ type: "image" } & AgentPromptImage)

export type AgentCancelMessage = {
  v: string
  type: "agent_cancel"
  conversationId: string
  // The turn being cancelled, so the bridge can acknowledge Stop even if the
  // turn was never received or already ended.
  turnId?: string
}

// The user's answers to an agent's question, by field id: a string for a
// single choice or text, a list for a multiple choice. Null skips the question.
export type AgentQuestionAnswerMessage = {
  v: string
  type: "agent_question_answer"
  requestId: string
  answers: Record<string, string | string[]> | null
}

// The console's current agent preferences. Sent after every hello_ack and
// whenever the user changes one. Null keeps the agent's own default.
export type AgentSettingsMessage = {
  v: string
  type: "agent_settings"
  model: string | null
  effort: string | null
}

export type AgentRestartMessage = {
  v: string
  type: "agent_restart"
}

export type AgentInboundMessage =
  | AgentPromptMessage
  | AgentCancelMessage
  | AgentQuestionAnswerMessage
  | AgentSettingsMessage
  | AgentRestartMessage

// What a console that comes back has, in its `hello`. The bridge sends it what
// it missed. Without this, the bridge cannot tell which replies are complete.
export type AgentResume = {
  // The `seq` of the last frame the console handled, 0 before the first.
  lastSeq: number
  // The turns whose end the console has not got. The bridge stops a cancelled
  // one, and ends one it does not know as not received.
  turns: { conversationId: string; turnId: string; cancelled?: true }[]
}

// ---- Bridge → console -------------------------------------------------------

// The status and open questions are sent again on every reconnect. All other
// frames carry a number that grows with each one, see AgentResume.
type AgentFrameNumber = { seq?: number }

export type AgentToolCallStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"

// What a tool call produced, as far as the chat shows it: its text output,
// or a file it changed. Long ones are cut.
export type AgentToolContent =
  | { type: "text"; text: string }
  | {
      type: "diff"
      path: string
      // Null for a new file.
      oldText: string | null
      newText: string
      // Too large to show; the texts are empty.
      truncated?: boolean
    }

export type AgentUpdate =
  // The agent has the turn's message now. Sent once, before any other update of
  // the turn. A turn that ends without it did not reach the agent.
  | { kind: "dispatched" }
  | { kind: "message_chunk"; messageId: string | null; text: string }
  | { kind: "thought_chunk"; text: string }
  | {
      kind: "tool_call"
      toolCallId: string
      title: string
      name: string | null
      toolKind: string | null
      status: AgentToolCallStatus | null
      content: AgentToolContent[] | null
    }
  | {
      kind: "tool_call_update"
      toolCallId: string
      title: string | null
      status: AgentToolCallStatus | null
      // What the tool reported, for a failed call.
      error: string | null
      // Replaces what the call showed before; null leaves it.
      content: AgentToolContent[] | null
    }
  // How full the agent's context is, in tokens.
  | { kind: "usage"; used: number; size: number }
  | { kind: "plan"; entries: { content: string; status: string }[] }
  // Something the agent wants the user to know during its turn: a warning
  // about its configuration, a rerouted model, a compacted context.
  | {
      kind: "notice"
      severity: AgentNoticeSeverity
      title: string
      description: string | null
    }

export type AgentNoticeSeverity = "info" | "warning" | "error"

export type AgentUpdateMessage = AgentFrameNumber & {
  v: string
  type: "agent_update"
  conversationId: string
  turnId: string
  update: AgentUpdate
}

export type AgentTokenUsage = {
  inputTokens: number
  outputTokens: number
}

export type AgentTurnResult =
  | {
      outcome: "completed"
      stopReason: string
      usage: AgentTokenUsage | null
      // A Stop during setup ends the turn without delivering the prompt.
      dispatched?: false
      // The session's reported model, not the requested preference.
      modelName?: string | null
    }
  | {
      outcome: "failed"
      error: string
      // The old session could not be resumed. No prompt was dispatched;
      // the console can submit it once with the eligible transcript.
      needsHistory?: true
    }

export type AgentTurnEndMessage = AgentFrameNumber & {
  v: string
  type: "agent_turn_end"
  conversationId: string
  turnId: string
  result: AgentTurnResult
}

export type AgentQuestionOption = {
  value: string
  label: string
  description: string | null
}

// One field of an agent's question: a single or multiple choice, or text.
// A required field must be answered before the user can send the answers.
export type AgentQuestionField =
  | {
      id: string
      kind: "choice"
      title: string | null
      prompt: string | null
      options: AgentQuestionOption[]
      multiple: boolean
      required: boolean
      // The answer field for the user's own answer instead of, or for a
      // multiple choice besides, the options; null when the agent offers none.
      otherFieldId: string | null
    }
  | {
      id: string
      kind: "text"
      numericType?: "integer" | "number"
      title: string | null
      prompt: string | null
      required: boolean
    }

// Compare the input and JSON decimals without rounding either one. Keep the
// significant digits and the power of ten of the last digit: 1.20 and 12e-1
// are the same answer.
const decimalKey = (text: string): string | null => {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text)
  if (!match) return null
  const [, sign, whole, fraction = "", exponent = "0"] = match
  const digits = whole + fraction
  const first = digits.search(/[1-9]/)
  if (first === -1) return "0"
  let end = digits.length
  while (digits[end - 1] === "0") end--
  const power = Number(exponent) + whole.length - end
  return `${sign === "-" ? "-" : ""}${digits.slice(first, end)}e${power}`
}

// The console and bridge must agree on what can be sent as a JSON number.
export const numericAnswer = (
  type: "integer" | "number",
  text: string,
): number | null => {
  const value = text.trim()
  if (!value) return null
  const number = Number(value)
  if (type === "integer") {
    return /^[+-]?\d+$/.test(value) && Number.isSafeInteger(number)
      ? number
      : null
  }
  if (!Number.isFinite(number)) return null
  return decimalKey(value) === decimalKey(JSON.stringify(number))
    ? number
    : null
}

// Field IDs come from the agent and may be names like "constructor".
export const answerValues = (
  answers: Record<string, string | string[]>,
  id: string | null,
  allowBlank = false,
): string[] => {
  if (id === null || !Object.prototype.hasOwnProperty.call(answers, id))
    return []
  const answer = answers[id]
  const list = Array.isArray(answer) ? answer : [answer]
  return allowBlank ? list : list.filter((value) => value.trim() !== "")
}

export const questionAnswerError = (
  field: AgentQuestionField,
  answers: Record<string, string | string[]>,
): string | null => {
  const supplied = answerValues(answers, field.id, field.kind === "choice")
  if (!supplied.length) {
    const own =
      field.kind === "choice" &&
      answerValues(answers, field.otherFieldId).length > 0
    return field.required && !own ? "This question requires an answer." : null
  }
  if (
    field.kind === "text" &&
    field.numericType &&
    (supplied.length !== 1 ||
      numericAnswer(field.numericType, supplied[0]) === null)
  ) {
    return field.numericType === "integer"
      ? "Enter a whole number between -9007199254740991 and 9007199254740991."
      : "Enter a decimal number that can be sent without rounding, or skip and ask the agent to accept text."
  }
  return null
}

// A question the agent asks the user in the middle of a turn, like which of a
// few options to take. The agent's tools are approved without asking.
export type AgentQuestionMessage = {
  v: string
  type: "agent_question"
  requestId: string
  conversationId: string
  message: string
  fields: AgentQuestionField[]
  // A page the agent asks the user to open, like a sign-in for a service it
  // connects to; the question then has no fields. Answering it, with no
  // answers, means the user opened it.
  url?: string | null
}

// The agent no longer waits for the answer, e.g. because the turn ended.
export type AgentQuestionClosedMessage = AgentFrameNumber & {
  v: string
  type: "agent_question_closed"
  requestId: string
}

export type AgentStatusMessage = {
  v: string
  type: "agent_status"
  state: AgentState
  // What a new conversation starts with: the configuration of the session that
  // no conversation uses yet, or what a new session last started with.
  config: AgentConfig | null
  // The configuration of each conversation whose session is open, for those
  // used most recently. Each status replaces the last one's: the configuration
  // of a conversation left out is not known.
  conversationConfigs?: Record<string, AgentConfig>
  error: string | null
  // True when an in-process agent restart cannot recover the error and the
  // user must restart the connect command instead.
  needsConnectRestart?: boolean
  // The commands the agent takes; absent from bridges that do not report them.
  commands?: AgentCommand[]
  // Whether the agent reads images the user attaches.
  acceptsImages?: boolean
}

export type AgentOutboundMessage =
  | AgentUpdateMessage
  | AgentTurnEndMessage
  | AgentQuestionMessage
  | AgentQuestionClosedMessage
  | AgentStatusMessage
