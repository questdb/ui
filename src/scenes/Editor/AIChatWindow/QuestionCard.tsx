import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import styled from "styled-components"
import { CheckIcon, PencilSimpleIcon } from "@phosphor-icons/react"
import { Button, ButtonBase } from "../../../components"
import { AIStopButton } from "../../../components/AIStopButton"
import { TextArea } from "../../../components/TextArea"
import {
  answerValues,
  questionAnswerError,
  type AgentQuestionField,
  type AgentQuestionMessage,
} from "../../../utils/localAgent/protocol"
import {
  answerSummary,
  questionDisplay,
} from "../../../utils/localAgent/questionDisplay"
import { isImeKeyEvent } from "../../../utils/isImeKeyEvent"
import { focusWithinChat } from "./focusWithinChat"
import {
  escapeClaimOf,
  useDrawerEscape,
} from "../../../components/Drawer/escapeClaim"

// The bridge's inboundMessages.ts limits each array, not the number of
// offered options or a separate custom answer.
const MAX_ANSWER_CHOICES = 50

type Answers = Record<string, string | string[]>

type QuestionDraft = {
  tab: number
  answers: Answers
  editing: boolean
  customDrafts: Map<string, string>
  textDrafts: Map<string, string>
}

// Keep drafts only for the live request objects, never in saved chat history.
export type QuestionDrafts = WeakMap<AgentQuestionMessage, QuestionDraft>

export const Card = styled.section`
  display: flex;
  flex-direction: column;
  gap: 1.2rem;
  width: 100%;
  min-height: 0;
  overflow-y: auto;
  padding: 1.2rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.8rem;
  background: ${({ theme }) => theme.color.surfaceInset};
`

export const Header = styled.div`
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 0.8rem;
`

export const Heading = styled.h3`
  flex: 1;
  margin: 0;
  font-size: 1.2rem;
  font-weight: 500;
  color: ${({ theme }) => theme.color.contentSecondary};

  &:focus {
    outline: none;
  }
`

export const QuestionBody = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1.2rem;
  /* Keep a scrollable slice in the body even if the card itself must scroll. */
  min-height: 3.2rem;
  overflow-y: auto;

  > * {
    flex-shrink: 0;
  }
`

const Tabs = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
`

const Tab = styled(ButtonBase)`
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  height: 2.6rem;
  padding: 0 0.9rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.8rem;
  background: transparent;
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: 1.2rem;

  &:hover {
    color: ${({ theme }) => theme.color.contentPrimary};
  }

  &[aria-selected="true"] {
    border-color: ${({ theme }) => theme.color.borderAccentStrong};
    color: ${({ theme }) => theme.color.contentPrimary};
  }

  svg {
    color: ${({ theme }) => theme.color.contentAccent};
  }
`

const SendError = styled.p`
  margin: 0;
  font-size: 1.2rem;
  line-height: 1.5;
  color: ${({ theme }) => theme.color.statusDanger};
`

export const AnswerSendError = () => (
  <SendError role="alert">
    Could not send the answer. Check the connection to your agent and try again.
  </SendError>
)

export const QuestionText = styled.p`
  margin: 0;
  font-size: 1.4rem;
  font-weight: 500;
  line-height: 1.5;
  color: ${({ theme }) => theme.color.contentPrimary};
  overflow-wrap: anywhere;
  white-space: pre-wrap;
`

const Hint = styled.span`
  font-size: 1.2rem;
  font-weight: 400;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const Options = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
`

const Option = styled(ButtonBase)`
  display: grid;
  grid-template-columns: 1.8rem minmax(0, 1fr) 1.6rem;
  align-items: start;
  gap: 0.8rem;
  width: 100%;
  padding: 0.8rem 1rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.6rem;
  background: transparent;
  color: ${({ theme }) => theme.color.contentPrimary};
  text-align: left;

  &:hover:not(:disabled) {
    background: ${({ theme }) => theme.color.interactionHover};
  }

  &[aria-checked="true"] {
    border-color: ${({ theme }) => theme.color.borderAccentStrong};
  }
`

const OwnAnswerRow = styled.div`
  display: grid;
  grid-template-columns: 1.8rem minmax(0, 1fr);
  align-items: center;
  gap: 0.8rem;
  padding: 0.4rem 0.4rem 0.4rem 1rem;
  border: 1px solid ${({ theme }) => theme.color.borderAccentStrong};
  border-radius: 0.6rem;
`

const OptionNumber = styled.span`
  font-size: 1.2rem;
  line-height: 1.8rem;
  color: ${({ theme }) => theme.color.contentMuted};
  font-variant-numeric: tabular-nums;
`

const OptionCopy = styled.span`
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  min-width: 0;
`

const OptionLabel = styled.span`
  font-size: 1.3rem;
  line-height: 1.8rem;
  overflow-wrap: anywhere;
`

const OptionDescription = styled.span`
  overflow-wrap: anywhere;
  font-size: 1.2rem;
  line-height: 1.4;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const Mark = styled.span`
  display: inline-flex;
  align-items: center;
  height: 1.8rem;
  color: ${({ theme }) => theme.color.contentAccent};
`

const Panel = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1.2rem;
`

const Review = styled.ul`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin: 0;
  padding: 0;
  list-style: none;
`

const ReviewItem = styled(ButtonBase)`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.2rem;
  width: 100%;
  padding: 0.8rem 1rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.6rem;
  background: transparent;
  text-align: left;

  &:hover {
    background: ${({ theme }) => theme.color.interactionHover};
  }
`

const ReviewQuestion = styled.span`
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const ReviewAnswer = styled.span<{ $missing: boolean }>`
  white-space: pre-wrap;
  font-size: 1.3rem;
  color: ${({ theme, $missing }) =>
    $missing ? theme.color.contentMuted : theme.color.contentPrimary};
  overflow-wrap: anywhere;
`

export const Footer = styled.div`
  display: flex;
  flex-shrink: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.8rem;
`

const KeyHint = styled.span`
  margin-left: auto;
  font-size: 1.1rem;
  color: ${({ theme }) => theme.color.contentMuted};
`

// The answers with one set, or removed for null. The computed key keeps an id
// like "__proto__" an own property; assigning it would set the prototype.
const withAnswer = (
  answers: Answers,
  id: string,
  value: string | string[] | null,
): Answers => {
  if (value !== null) return { ...answers, [id]: value }
  const next = { ...answers }
  delete next[id]
  return next
}

const isAnswered = (field: AgentQuestionField, answers: Answers): boolean =>
  answerSummary(field, answers) !== null && !questionAnswerError(field, answers)

type QuestionCardProps = {
  agentLabel: string
  question: AgentQuestionMessage
  drafts?: QuestionDrafts
  // The card replaced the message box while the user typed in it.
  interruptsTyping: boolean
  onAnswer: (answers: Answers | null) => boolean
  onStop: () => void
}

// Shown in place of the message box while a question is pending, like
// the question prompts of Codex, Claude Code and OpenCode: one
// question at a time with tabs between them, a pick moves on by itself, the
// user's own answer is the last option, and several questions end in a
// review. Escape in the chat skips the form while it holds no answer; inside
// the user's own answer it closes that answer first.
export const QuestionCard = (props: QuestionCardProps) => {
  // The channel keeps the same object for replays. A replacement under the
  // same request ID must start a fresh form even while the drawer stays open.
  const [form, setForm] = useState({ question: props.question, revision: 0 })
  if (form.question !== props.question) {
    setForm({ question: props.question, revision: form.revision + 1 })
  }
  return <QuestionForm key={form.revision} {...props} />
}

const QuestionForm = ({
  agentLabel,
  question,
  drafts,
  interruptsTyping,
  onAnswer,
  onStop,
}: QuestionCardProps) => {
  const fields = question.fields
  const { views, instructions } = useMemo(
    () => questionDisplay(question),
    [question],
  )
  const instructionsId = instructions
    ? `instructions-${question.requestId}`
    : undefined
  const empty = fields.length === 0
  const single = fields.length === 1
  const multi = fields.length > 1
  const reviewTab = fields.length
  const [tab, setTab] = useState(() => drafts?.get(question)?.tab ?? 0)
  const [answers, setAnswers] = useState<Answers>(
    () => drafts?.get(question)?.answers ?? {},
  )
  const [editing, setEditing] = useState(
    () => drafts?.get(question)?.editing ?? false,
  )
  const [customDrafts, setCustomDrafts] = useState(
    () => drafts?.get(question)?.customDrafts ?? new Map<string, string>(),
  )
  const [textDrafts, setTextDrafts] = useState(
    () => drafts?.get(question)?.textDrafts ?? new Map<string, string>(),
  )
  useLayoutEffect(() => {
    drafts?.set(question, { tab, answers, editing, customDrafts, textDrafts })
  }, [drafts, question, tab, answers, editing, customDrafts, textDrafts])
  const [answered, setAnswered] = useState(false)
  const [sendFailed, setSendFailed] = useState(false)
  const [ignoresDigitsOnHeading] = useState(interruptsTyping)
  const [digitHint, setDigitHint] = useState<"tab" | "pick" | null>(null)
  const tabBaseId = useId()
  const tabId = (index: number) => `${tabBaseId}-tab-${index}`
  const panelId = `${tabBaseId}-panel`
  const headingRef = useRef<HTMLHeadingElement>(null)
  const questionTextRef = useRef<HTMLParagraphElement>(null)
  const textAnswerRef = useRef<HTMLTextAreaElement>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const reviewTabRef = useRef<HTMLButtonElement | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const focusAfterAdvance = useRef<"none" | "tab" | "navigate" | "answer">(
    "none",
  )
  const field = fields[tab] as AgentQuestionField | undefined
  const draft =
    field?.kind === "choice" && field.otherFieldId
      ? (customDrafts.get(field.id) ??
        answerValues(answers, field.otherFieldId)[0] ??
        "")
      : ""
  // Text of an own answer that was left without entering it, so that it is
  // not part of the answers.
  const unenteredText = (target: AgentQuestionField): string | null => {
    if (target.kind !== "choice") return null
    const text = customDrafts.get(target.id)
    return text?.trim() &&
      text !== answerValues(answers, target.otherFieldId)[0]
      ? text
      : null
  }
  const textDraft =
    field?.kind === "text"
      ? (textDrafts.get(field.id) ?? answerValues(answers, field.id)[0] ?? "")
      : ""
  const canSend = (values: Answers) =>
    fields.every((candidate) => !questionAnswerError(candidate, values))
  const inputError =
    field?.kind === "text" && answerSummary(field, answers)
      ? questionAnswerError(field, answers)
      : null

  useEffect(() => {
    focusWithinChat(headingRef.current)
  }, [question.requestId])

  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    const mode = focusAfterAdvance.current
    if (mode === "none") return
    focusAfterAdvance.current = "none"
    const target =
      mode === "tab"
        ? tabRefs.current[tab]
        : tab === reviewTab
          ? reviewTabRef.current
          : mode === "answer"
            ? (textAnswerRef.current ?? questionTextRef.current)
            : questionTextRef.current
    if (cardRef.current?.contains(document.activeElement)) {
      target?.focus()
    } else {
      focusWithinChat(target)
    }
  }, [tab, reviewTab])

  const finish = (result: Answers | null): boolean => {
    if (answered) return false
    const sent = onAnswer(result)
    setAnswered(sent)
    setSendFailed(!sent)
    return sent
  }

  const cardRef = useRef<HTMLElement>(null)
  const skip = () => {
    finish(null)
  }
  // The chat stays open on Escape. Only the button skips a form with answers,
  // which would be lost, like the text of an own answer left unfinished.
  const skipOnEscape = () => {
    const hasAnswer = fields.some(
      (candidate) =>
        answerSummary(candidate, answers) !== null ||
        unenteredText(candidate) !== null,
    )
    if (!hasAnswer) skip()
  }
  useDrawerEscape(cardRef, skipOnEscape)

  const goTo = (
    next: number,
    focus: "none" | "tab" | "navigate" | "answer" = "none",
  ) => {
    const destination = Math.max(0, Math.min(multi ? reviewTab : 0, next))
    if (destination === tab) return
    focusAfterAdvance.current = focus
    setEditing(false)
    setTab(destination)
  }

  // After a pick: the next question, or the review after the last one. A
  // single question is sent right away.
  const moveOn = (next: Answers): boolean => {
    if (single) return canSend(next) && finish(next)
    if (!multi) return false
    goTo(tab + 1, "answer")
    return true
  }

  const setAnswer = (id: string, value: string | string[] | null) =>
    setAnswers((current) => withAnswer(current, id, value))

  const clearCustomDraft = (id: string) =>
    setCustomDrafts((current) => {
      if (!current.has(id)) return current
      const next = new Map(current)
      next.delete(id)
      return next
    })

  const pick = (target: AgentQuestionField, value: string) => {
    if (target.kind !== "choice") return
    if (target.multiple) {
      const picked = answerValues(answers, target.id, true)
      const checked = picked.includes(value)
      if (!checked && picked.length >= MAX_ANSWER_CHOICES) return
      const nextPicked = checked
        ? picked.filter((item) => item !== value)
        : [...picked, value]
      setAnswer(target.id, nextPicked.length > 0 ? nextPicked : null)
      return
    }
    const next = { ...answers, [target.id]: value }
    if (target.otherFieldId) {
      delete next[target.otherFieldId]
      clearCustomDraft(target.id)
    }
    setAnswers(next)
    setEditing(false)
    moveOn(next)
  }

  const openOwnAnswer = (target: AgentQuestionField) => {
    if (target.kind !== "choice" || !target.otherFieldId) return
    setEditing(true)
  }

  const commitOwnAnswer = (target: AgentQuestionField): Answers => {
    if (target.kind !== "choice" || !target.otherFieldId) return answers
    const text = draft.trim() ? draft : null
    const next = withAnswer(answers, target.otherFieldId, text)
    // A single choice has one answer: the user's own replaces the pick.
    if (text && !target.multiple) delete next[target.id]
    setAnswers(next)
    clearCustomDraft(target.id)
    setEditing(false)
    return next
  }

  const next = () => {
    if (inputError) return
    const wasEditing = editing && !!field
    const advanced = moveOn(
      wasEditing && field ? commitOwnAnswer(field) : answers,
    )
    if (
      !advanced &&
      wasEditing &&
      cardRef.current?.contains(document.activeElement)
    ) {
      questionTextRef.current?.focus()
    }
  }

  const handleAnswerKeyDown = (event: React.KeyboardEvent) => {
    if (!field) return
    if (event.key === "Escape") {
      // Populated inputs own Escape. Keep even an empty input's IME Escape
      // from reaching the drawer, without cancelling the IME's own action.
      event.stopPropagation()
      if (isImeKeyEvent(event)) return
      event.preventDefault()
      if (field.kind === "text") {
        skipOnEscape()
        return
      }
      // The box opens again with the text. Without any, it changed nothing.
      if (!draft.trim()) clearCustomDraft(field.id)
      setEditing(false)
      questionTextRef.current?.focus()
    } else if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !isImeKeyEvent(event)
    ) {
      event.preventDefault()
      if (field.kind === "text") return next()
      const committed = commitOwnAnswer(field)
      const advanced =
        draft.trim() !== "" && !field.multiple && moveOn(committed)
      if (!advanced) questionTextRef.current?.focus()
    }
  }

  const digitShortcutAt = (target: EventTarget) => {
    if (target instanceof HTMLTextAreaElement) return null
    return ignoresDigitsOnHeading && target === headingRef.current
      ? "tab"
      : "pick"
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const shortcut = digitShortcutAt(event.target)
    if (answered || isImeKeyEvent(event) || !shortcut) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const fromTab =
      event.target instanceof HTMLElement &&
      event.target.getAttribute("role") === "tab"
    if (event.key === "ArrowLeft" && multi) {
      event.preventDefault()
      goTo(tab - 1, fromTab ? "tab" : "navigate")
      return
    }
    if (event.key === "ArrowRight" && multi) {
      event.preventDefault()
      goTo(tab + 1, fromTab ? "tab" : "navigate")
      return
    }
    if (shortcut === "tab") return
    if (!field || field.kind !== "choice" || !/^[1-9]$/.test(event.key)) return
    const index = Number.parseInt(event.key, 10) - 1
    if (index < field.options.length) {
      event.preventDefault()
      pick(field, field.options[index].value)
    } else if (index === field.options.length && field.otherFieldId) {
      event.preventDefault()
      openOwnAnswer(field)
    }
  }

  const renderChoice = (
    target: Extract<AgentQuestionField, { kind: "choice" }>,
  ) => {
    const picked = answerValues(answers, target.id, true)
    const own = answerValues(answers, target.otherFieldId)[0] ?? ""
    const unentered = unenteredText(target)
    return (
      <Options
        role={target.multiple ? "group" : "radiogroup"}
        aria-label={views[tab].text}
      >
        {target.options.map((option, index) => {
          const checked = picked.includes(option.value)
          return (
            <Option
              key={option.value}
              type="button"
              role={target.multiple ? "checkbox" : "radio"}
              aria-checked={checked}
              disabled={
                answered || (!checked && picked.length >= MAX_ANSWER_CHOICES)
              }
              onClick={() => pick(target, option.value)}
              data-hook="chat-question-option"
            >
              <OptionNumber aria-hidden="true">{index + 1}</OptionNumber>
              <OptionCopy>
                <OptionLabel>{option.label}</OptionLabel>
                {option.description && (
                  <OptionDescription>{option.description}</OptionDescription>
                )}
              </OptionCopy>
              <Mark>{checked && <CheckIcon size={14} weight="bold" />}</Mark>
            </Option>
          )
        })}
        {target.otherFieldId &&
          (editing ? (
            <OwnAnswerRow>
              <OptionNumber aria-hidden="true">
                {target.options.length + 1}
              </OptionNumber>
              <TextArea
                rows={2}
                resize="vertical"
                autoFocus
                value={draft}
                onChange={(event) => {
                  const value = event.target.value
                  setCustomDrafts((current) =>
                    new Map(current).set(target.id, value),
                  )
                }}
                onKeyDown={handleAnswerKeyDown}
                disabled={answered}
                data-drawer-owns-escape=""
                placeholder="Type your own answer"
                aria-label="Your own answer"
                data-hook="chat-question-own-answer"
              />
            </OwnAnswerRow>
          ) : (
            <Option
              type="button"
              role={target.multiple ? "checkbox" : "radio"}
              aria-checked={own !== ""}
              disabled={answered}
              onClick={() => openOwnAnswer(target)}
              data-hook="chat-question-own-answer-option"
            >
              <OptionNumber aria-hidden="true">
                {target.options.length + 1}
              </OptionNumber>
              <OptionCopy>
                <OptionLabel>{own || "Type your own answer"}</OptionLabel>
                {(own || unentered) && (
                  <OptionDescription>
                    {unentered
                      ? `Not entered yet: ${unentered}`
                      : "Your own answer"}
                  </OptionDescription>
                )}
              </OptionCopy>
              <Mark>
                {own ? (
                  <CheckIcon size={14} weight="bold" />
                ) : (
                  <PencilSimpleIcon size={14} aria-hidden="true" />
                )}
              </Mark>
            </Option>
          ))}
      </Options>
    )
  }

  const onReview = multi && tab === reviewTab
  const primaryLabel = single
    ? "Send"
    : tab + 1 >= reviewTab
      ? "Review"
      : "Next"
  const hasCustomDraft = editing && draft.trim() !== ""
  const choiceDigitCount =
    field?.kind === "choice"
      ? Math.min(9, field.options.length + (field.otherFieldId ? 1 : 0))
      : 0
  const showPrimary =
    // A listed single choice moves on by itself; optional or already-answered
    // multi-question tabs and custom drafts still offer an explicit button.
    !onReview &&
    !!field &&
    (editing ||
      field.kind === "text" ||
      field.multiple ||
      (multi && (!field.required || isAnswered(field, answers))))

  return (
    <Card
      ref={cardRef}
      {...escapeClaimOf(!answered)}
      role="alertdialog"
      aria-labelledby={`question-${question.requestId}`}
      aria-describedby={instructionsId}
      onFocus={(event) => setDigitHint(digitShortcutAt(event.target))}
      onBlur={() => setDigitHint(null)}
      onKeyDown={handleKeyDown}
      data-hook="chat-question-card"
    >
      <Header>
        <Heading
          id={`question-${question.requestId}`}
          ref={headingRef}
          tabIndex={-1}
        >
          {agentLabel} asks
        </Heading>
        <AIStopButton
          size="sm"
          onClick={onStop}
          title="Stop the agent"
          ariaLabel="Stop the agent"
          dataHook="chat-question-stop"
        />
      </Header>

      <QuestionBody ref={bodyRef}>
        {instructions && (
          <QuestionText id={instructionsId}>{instructions}</QuestionText>
        )}
        {multi && (
          <Tabs role="tablist" aria-label="Questions">
            {fields.map((candidate, index) => (
              <Tab
                key={candidate.id}
                id={tabId(index)}
                type="button"
                role="tab"
                tabIndex={tab === index ? 0 : -1}
                aria-selected={tab === index}
                aria-controls={panelId}
                ref={(element) => {
                  tabRefs.current[index] = element
                }}
                onClick={() => goTo(index)}
                data-hook="chat-question-tab"
              >
                {isAnswered(candidate, answers) && (
                  <CheckIcon size={12} weight="bold" aria-hidden="true" />
                )}
                {views[index].label}
              </Tab>
            ))}
            <Tab
              id={tabId(reviewTab)}
              type="button"
              role="tab"
              tabIndex={onReview ? 0 : -1}
              aria-selected={onReview}
              aria-controls={panelId}
              ref={(element) => {
                tabRefs.current[reviewTab] = element
                reviewTabRef.current = element
              }}
              onClick={() => goTo(reviewTab)}
              data-hook="chat-question-review-tab"
            >
              Review
            </Tab>
          </Tabs>
        )}

        <Panel
          id={multi ? panelId : undefined}
          role={multi ? "tabpanel" : undefined}
          aria-labelledby={multi ? tabId(tab) : undefined}
        >
          {onReview ? (
            <Review>
              {fields.map((candidate, index) => {
                const summary = answerSummary(candidate, answers)
                const error = questionAnswerError(candidate, answers)
                const unentered = unenteredText(candidate)
                return (
                  <li key={candidate.id}>
                    <ReviewItem
                      type="button"
                      onClick={() => goTo(index, "answer")}
                      data-hook="chat-question-review-item"
                    >
                      <ReviewQuestion>{views[index].text}</ReviewQuestion>
                      <ReviewAnswer $missing={summary === null || !!error}>
                        {error ?? summary ?? "Not answered"}
                      </ReviewAnswer>
                      {unentered && (
                        <ReviewAnswer $missing>
                          Not entered yet: {unentered}
                        </ReviewAnswer>
                      )}
                    </ReviewItem>
                  </li>
                )
              })}
            </Review>
          ) : (
            field && (
              <>
                <QuestionText
                  ref={questionTextRef}
                  tabIndex={-1}
                  data-hook="chat-question-text"
                >
                  {views[tab].text}
                  {field.kind === "choice" && field.multiple && (
                    <Hint>
                      {field.options.length > MAX_ANSWER_CHOICES
                        ? ` Select up to ${MAX_ANSWER_CHOICES}`
                        : " Select all that apply"}
                    </Hint>
                  )}
                </QuestionText>
                {field.kind === "choice" ? (
                  renderChoice(field)
                ) : (
                  <TextArea
                    rows={2}
                    resize="vertical"
                    ref={textAnswerRef}
                    value={textDraft}
                    onChange={(event) => {
                      const value = event.target.value
                      setTextDrafts((current) => {
                        const next = new Map(current)
                        if (value === "") next.delete(field.id)
                        else next.set(field.id, value)
                        return next
                      })
                      setAnswer(field.id, value.trim() ? value : null)
                    }}
                    onKeyDown={handleAnswerKeyDown}
                    data-drawer-owns-escape=""
                    placeholder="Type your answer"
                    aria-invalid={!!inputError}
                    aria-label={views[tab].text}
                    disabled={answered}
                    data-hook="chat-question-text-answer"
                  />
                )}
              </>
            )
          )}
        </Panel>

        {inputError && <SendError role="alert">{inputError}</SendError>}
        {sendFailed && <AnswerSendError />}
      </QuestionBody>
      <Footer>
        {empty && instructions && (
          <Button
            size="sm"
            variant="primary"
            disabled={answered}
            onClick={() => finish({})}
            data-hook="chat-question-send"
          >
            Confirm
          </Button>
        )}
        {onReview && (
          <Button
            size="sm"
            variant="primary"
            disabled={answered || !canSend(answers)}
            onClick={() => finish(answers)}
            data-hook="chat-question-send"
          >
            Send
          </Button>
        )}
        {showPrimary && (
          <Button
            size="sm"
            variant="primary"
            disabled={
              answered ||
              (editing &&
                field?.kind === "choice" &&
                !field.multiple &&
                !hasCustomDraft) ||
              !!inputError ||
              (single && !canSend(answers) && !hasCustomDraft)
            }
            onClick={next}
            data-hook="chat-question-next"
          >
            {primaryLabel}
          </Button>
        )}
        {multi &&
          field?.kind === "choice" &&
          !field.required &&
          !field.multiple &&
          !editing &&
          isAnswered(field, answers) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={answered}
              onClick={() => {
                const next = withAnswer(answers, field.id, null)
                if (field.otherFieldId) delete next[field.otherFieldId]
                clearCustomDraft(field.id)
                setAnswers(next)
                questionTextRef.current?.focus()
              }}
            >
              Clear answer
            </Button>
          )}
        <Button
          size="sm"
          variant="ghost"
          disabled={answered}
          onClick={skip}
          data-hook="chat-question-skip"
        >
          {multi ? "Skip all" : empty ? "Cancel" : "Skip"}
        </Button>
        {field?.kind === "choice" &&
          !onReview &&
          !answered &&
          digitHint &&
          choiceDigitCount > 0 && (
            <KeyHint aria-hidden="true">
              {digitHint === "tab" && "Tab, then "}
              {choiceDigitCount === 1 ? "1" : `1–${choiceDigitCount}`} to pick
              {multi ? " · ←/→ questions" : ""}
            </KeyHint>
          )}
      </Footer>
    </Card>
  )
}
