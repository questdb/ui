import { answerSummary, questionDisplay } from "./questionDisplay"
import type { AgentQuestionMessage } from "./protocol"

export type QuestionRecord = {
  instructions?: string
  questions: { question: string; answer: string | null }[]
  skipped: boolean
  // A page the agent asked the user to open, not a question.
  link?: boolean
  // When the agent asked. Chats saved by earlier builds lack it.
  askedAt?: number
}

// Just the host: a sign-in address carries state and codes that should not
// stay in the chat or go back to the agent.
const HTTP_URL_TOKEN = /https?:\/\/[^\s<>]+/gi
const TRAILING_PUNCTUATION = /[.,;:'"!?]$/
const CLOSING_TO_OPENING: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host || "the page"
  } catch {
    return "the page"
  }
}

const splitUrlToken = (token: string): [string, string] => {
  let end = token.length
  while (end > 0) {
    const char = token[end - 1]
    if (TRAILING_PUNCTUATION.test(char)) {
      end--
      continue
    }
    const opening = CLOSING_TO_OPENING[char]
    if (opening) {
      const prefix = token.slice(0, end)
      const opens = prefix.split(opening).length - 1
      const closes = prefix.split(char).length - 1
      if (closes > opens) {
        end--
        continue
      }
    }
    break
  }
  return [token.slice(0, end), token.slice(end)]
}

const redactLinkMessage = (
  message: string,
  targetUrl: string,
  targetHost: string,
): string => {
  const redacted = message.replace(HTTP_URL_TOKEN, (token) => {
    const [candidate, suffix] = splitUrlToken(token)
    try {
      const host = new URL(candidate).host
      if (host) return `${host}${suffix}`
    } catch {
      // Fail closed to the target host when a URL token is malformed.
    }
    return `${targetHost}${suffix}`
  })
  return redacted.replaceAll(targetUrl, () => targetHost)
}

// The questions and the user's answers, in the reply where they were asked,
// so the chat keeps both.
export const buildQuestionRecord = (
  question: AgentQuestionMessage,
  answers: Record<string, string | string[]> | null,
): QuestionRecord => {
  const { views, instructions } = questionDisplay(question)
  const host = question.url ? hostOf(question.url) : null
  return question.url && host
    ? {
        questions: [
          {
            question:
              redactLinkMessage(question.message, question.url, host) ||
              `Open ${host}`,
            answer: answers ? `Opened ${host}` : null,
          },
        ],
        skipped: answers === null,
        link: true,
      }
    : {
        ...(instructions && { instructions }),
        questions: question.fields.map((field, index) => ({
          question: views[index].text,
          answer: answers ? answerSummary(field, answers) : null,
        })),
        skipped: answers === null,
      }
}

// Plain text for copy and future turns. Card rendering uses the saved record,
// not this text.
export const questionRecordText = (record: QuestionRecord): string => {
  const questions = record.questions
    .map(({ question, answer }) => {
      if (record.link) return `${question}\n${answer ?? "Not opened"}`
      return `Question: ${question}\nAnswer: ${answer ?? (record.skipped ? "Skipped" : "No answer")}`
    })
    .join("\n\n")
  return record.instructions
    ? `${record.instructions}\n\n${questions}`
    : questions
}
