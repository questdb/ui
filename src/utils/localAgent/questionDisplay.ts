import {
  answerValues,
  type AgentQuestionField,
  type AgentQuestionMessage,
} from "./protocol"

export type QuestionView = {
  // The question to show.
  text: string
  // A short name for its tab.
  label: string
}

const MAX_LABEL_LENGTH = 24

const present = (value: string | null | undefined): value is string =>
  !!value?.trim()

// For multiple fields the message describes the form, not any one answer.
export const questionInstructions = (question: AgentQuestionMessage) =>
  question.fields.length > 1 ? question.message.trim() || undefined : undefined

// Agents put a question's text in different places: Claude Code in the form's
// message for a single question and in the field's description otherwise,
// with a short header as its title; Codex in the field's title, with a
// generic message. The text is the one that reads as a question, else the
// longest; the label is the shorter one.
export const questionViews = (
  question: AgentQuestionMessage,
): QuestionView[] => {
  const instructions = questionInstructions(question)
  const message = question.fields.length === 1 ? question.message.trim() : ""
  return question.fields.map((field, index) => {
    const own = [field.title, field.prompt]
      .filter(present)
      .map((s) => s.trim())
      .filter((s) => s !== instructions)
    const candidates = message ? [...own, message] : own
    const numbered = `Question ${index + 1}`
    const id = field.id.trim()
    const fallback =
      id && id !== instructions && id.length <= MAX_LABEL_LENGTH ? id : numbered
    const text =
      candidates.find((candidate) => candidate.endsWith("?")) ??
      [...own].sort((a, b) => b.length - a.length)[0] ??
      (message || fallback)
    const label =
      own
        .filter((candidate) => candidate !== text)
        .sort((a, b) => a.length - b.length)
        .find((candidate) => candidate.length <= MAX_LABEL_LENGTH) ??
      (text.length <= MAX_LABEL_LENGTH ? text : numbered)
    return { text, label }
  })
}

// A field's answer as the user would read it: option labels, and the user's
// own answer.
export const answerSummary = (
  field: AgentQuestionField,
  answers: Record<string, string | string[]>,
): string | null => {
  const values = answerValues(answers, field.id)
  if (field.kind === "text") return values.join(", ") || null
  // In the options' order, whatever order they were picked in.
  const picked = [
    ...field.options
      .filter((option) => values.includes(option.value))
      .map((option) => option.label),
    ...values.filter(
      (value) => !field.options.some((option) => option.value === value),
    ),
  ]
  const parts = [
    ...picked,
    ...answerValues(answers, field.otherFieldId).map((s) => s.trim()),
  ]
  return parts.length > 0 ? parts.join(", ") : null
}
