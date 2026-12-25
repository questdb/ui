// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { getHook, renderComponent } from "../../../test/component"
import {
  DRAWER_ESCAPE_CLAIM,
  DRAWER_ESCAPE_EVENT,
} from "../../../components/Drawer/escapeClaim"
import type {
  AgentQuestionField,
  AgentQuestionMessage,
} from "../../../utils/localAgent/protocol"
import { EXPECTED_MCP_VERSION } from "../../../utils/mcp/protocolVersion"
import { QuestionCard } from "./QuestionCard"

const database: AgentQuestionField = {
  id: "question_0",
  kind: "choice",
  title: "Database",
  prompt: "Which database should we use?",
  options: [
    { value: "QuestDB", label: "QuestDB", description: "Time series" },
    { value: "Postgres", label: "Postgres", description: null },
  ],
  multiple: false,
  required: false,
  otherFieldId: "question_0_custom",
}

const features: AgentQuestionField = {
  id: "question_1",
  kind: "choice",
  title: "Features",
  prompt: "Which features do you need?",
  options: [
    { value: "SQL", label: "SQL", description: null },
    { value: "ILP", label: "ILP", description: null },
  ],
  multiple: true,
  required: false,
  otherFieldId: null,
}

const question = (fields: AgentQuestionField[]): AgentQuestionMessage => ({
  v: EXPECTED_MCP_VERSION,
  type: "agent_question",
  requestId: "q1",
  conversationId: "c1",
  message: "Please answer the following questions.",
  fields,
})

const label: AgentQuestionField = {
  id: "label",
  kind: "text",
  title: null,
  prompt: "Label?",
  required: true,
}

const renderCard = (
  message: AgentQuestionMessage,
  interruptsTyping = false,
) => {
  const onAnswer = vi.fn(() => true)
  const onStop = vi.fn()
  renderComponent(
    <QuestionCard
      agentLabel="Claude Code"
      question={message}
      interruptsTyping={interruptsTyping}
      onAnswer={onAnswer}
      onStop={onStop}
    />,
  )
  return { onAnswer, onStop }
}

describe("QuestionCard", () => {
  it("leaves an unsafe integer editable and sends the corrected value", async () => {
    // Given an optional integer still needs to be exact when supplied
    const { onAnswer } = renderCard(
      question([{ ...label, required: false, numericType: "integer" }]),
    )
    const input = screen.getByRole("textbox")

    // When the value would be rounded by JavaScript
    await userEvent.type(input, "9007199254740993{Enter}")

    // Then neither Enter nor Send can submit it
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent("9007199254740991")
    await userEvent.clear(input)
    await userEvent.type(input, "9007199254740991{Enter}")
    expect(onAnswer).toHaveBeenCalledWith({ label: "9007199254740991" })
  })

  it("answers a single question with one click", async () => {
    // Given
    const { onAnswer } = renderCard(question([database]))
    expect(screen.getByText("Which database should we use?")).toBeVisible()

    // When
    await userEvent.click(screen.getByRole("radio", { name: /QuestDB/ }))

    // Then
    expect(onAnswer).toHaveBeenCalledWith({ question_0: "QuestDB" })
  })

  it.each([
    ["choice", database],
    ["text", label],
  ])(
    "does not take focus or keystrokes from an editor outside the chat for a %s question",
    async (_, field) => {
      // Given the user is typing SQL outside the chat
      renderComponent(<textarea aria-label="SQL editor" />)
      const editor = screen.getByRole("textbox", { name: "SQL editor" })
      editor.focus()
      await userEvent.keyboard("LIMIT ")

      // When a question arrives
      const { onAnswer } = renderCard(question([field]))
      await userEvent.keyboard("1")

      // Then
      expect(editor).toHaveFocus()
      expect(editor).toHaveValue("LIMIT 1")
      expect(onAnswer).not.toHaveBeenCalled()
    },
  )

  it("does not answer with a number typed into the message box it replaced", async () => {
    // Given a question replaces the message box while the user types in it
    const { onAnswer } = renderCard(question([database]), true)
    expect(screen.getByRole("heading", { name: /Claude Code/ })).toHaveFocus()
    expect(screen.getByText("Tab, then 1–3 to pick")).toBeVisible()

    // When the user types on
    await userEvent.keyboard("top 2")

    // Then no option is picked until the user moves into the card
    expect(onAnswer).not.toHaveBeenCalled()
    await userEvent.tab()
    expect(screen.getByText("1–3 to pick")).toBeVisible()
    await userEvent.keyboard("2")
    expect(onAnswer).toHaveBeenCalledWith({ question_0: "Postgres" })
  })

  it("focuses its heading when nothing else holds focus", () => {
    renderCard(question([database]))
    expect(screen.getByRole("heading", { name: /Claude Code/ })).toHaveFocus()
  })

  it("lets the user send a choice again after a failed delivery", async () => {
    // Given
    const { onAnswer } = renderCard(question([database]))
    onAnswer.mockReturnValueOnce(false)
    const choice = screen.getByRole("radio", { name: /QuestDB/ })

    // When
    await userEvent.click(choice)

    // Then
    expect(screen.getByRole("alert")).toHaveTextContent("Could not send")
    expect(choice).toBeEnabled()
    await userEvent.click(choice)
    expect(onAnswer).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("moves to the next question after a pick, lets the user go back, and sends from the review", async () => {
    // Given
    const { onAnswer } = renderCard(question([database, features]))

    // When
    await userEvent.click(screen.getByRole("radio", { name: /Postgres/ }))

    // Then
    expect(screen.getByText("Which features do you need?")).toBeVisible()

    // When
    await userEvent.click(screen.getByRole("checkbox", { name: /ILP/ }))
    await userEvent.click(screen.getByRole("tab", { name: /Database/ }))
    await userEvent.click(screen.getByRole("radio", { name: /QuestDB/ }))
    await userEvent.click(screen.getByRole("button", { name: "Review" }))

    // Then
    expect(
      screen.getByRole("button", {
        name: /Which database should we use\?\s*QuestDB/,
      }),
    ).toBeVisible()
    expect(onAnswer).not.toHaveBeenCalled()

    // When
    await userEvent.click(screen.getByRole("button", { name: "Send" }))

    // Then
    expect(onAnswer).toHaveBeenCalledWith({
      question_0: "QuestDB",
      question_1: ["ILP"],
    })
  })

  it("clears an optional single choice without discarding the other answers", async () => {
    // Given an optional selection and a second answer
    const { onAnswer } = renderCard(
      question([{ ...database, otherFieldId: null }, features]),
    )
    await userEvent.click(screen.getByRole("radio", { name: /Postgres/ }))
    await userEvent.click(screen.getByRole("checkbox", { name: /ILP/ }))

    // When the user changes their mind and leaves it unanswered
    await userEvent.click(screen.getByRole("tab", { name: /Database/ }))
    await userEvent.click(screen.getByRole("button", { name: "Clear answer" }))
    await userEvent.click(screen.getByRole("tab", { name: "Review" }))

    // Then Send omits only that answer, unlike Skip
    expect(screen.getByText("Not answered")).toBeVisible()
    await userEvent.click(screen.getByRole("button", { name: "Send" }))
    expect(onAnswer).toHaveBeenCalledWith({ question_1: ["ILP"] })
  })

  it("takes the user's own answer in place of the options", async () => {
    // Given
    const { onAnswer } = renderCard(question([database]))

    // When
    await userEvent.click(
      screen.getByRole("radio", { name: /Type your own answer/ }),
    )
    await userEvent.type(
      screen.getByRole("textbox", { name: "Your own answer" }),
      "SQLite{Enter}",
    )

    // Then
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith({ question_0_custom: "SQLite" })
  })

  it("chooses the listed answer instead of submitting a focused custom draft", async () => {
    const { onAnswer } = renderCard(question([database]))
    await userEvent.click(
      screen.getByRole("radio", { name: /Type your own answer/ }),
    )
    await userEvent.type(
      screen.getByRole("textbox", { name: "Your own answer" }),
      "SQLite",
    )
    await userEvent.click(screen.getByText("Which database should we use?"))
    expect(onAnswer).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("radio", { name: /Postgres/ }))
    expect(onAnswer.mock.calls).toEqual([[{ question_0: "Postgres" }]])
  })

  it("keeps each custom draft across tabs without adding it to the submitted answers", async () => {
    const { onAnswer } = renderCard(
      question([database, { ...features, otherFieldId: "custom_feature" }]),
    )
    const openDraft = async (role: "radio" | "checkbox") => {
      await userEvent.click(
        screen.getByRole(role, { name: /Type your own answer/ }),
      )
      return screen.getByRole("textbox", { name: "Your own answer" })
    }
    const databaseTab = screen.getByRole("tab", { name: "Database" })
    const featuresTab = screen.getByRole("tab", { name: "Features" })
    const reviewTab = screen.getByRole("tab", { name: "Review" })
    await userEvent.type(await openDraft("radio"), "SQLite")
    await userEvent.click(featuresTab)
    await userEvent.type(await openDraft("checkbox"), "Charts")
    await userEvent.click(databaseTab)
    expect(await openDraft("radio")).toHaveValue("SQLite")
    await userEvent.click(featuresTab)
    expect(await openDraft("checkbox")).toHaveValue("Charts")
    await userEvent.click(screen.getByRole("button", { name: "Review" }))
    expect(onAnswer).not.toHaveBeenCalled()
    expect(reviewTab).toHaveAttribute("aria-selected", "true")
    expect(
      screen.getByRole("button", { name: /Which database should we use/ }),
    ).toHaveTextContent("Not answeredNot entered yet: SQLite")
    expect(
      screen.getByRole("button", { name: /Which features do you need/ }),
    ).not.toHaveTextContent("Not entered yet")
    await userEvent.click(screen.getByRole("button", { name: "Send" }))
    expect(onAnswer.mock.calls).toEqual([[{ custom_feature: "Charts" }]])
  })

  it("confirms a custom answer on a multiple-choice step before review", async () => {
    const { onAnswer } = renderCard(
      question([database, { ...features, otherFieldId: "custom_feature" }]),
    )
    await userEvent.click(screen.getByRole("radio", { name: /Postgres/ }))
    await userEvent.click(screen.getByRole("checkbox", { name: /SQL/ }))
    await userEvent.click(
      screen.getByRole("checkbox", { name: /Type your own answer/ }),
    )
    await userEvent.type(
      screen.getByRole("textbox", { name: "Your own answer" }),
      "Charts",
    )
    await userEvent.click(screen.getByRole("button", { name: "Review" }))
    expect(onAnswer).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "Send" }))
    expect(onAnswer).toHaveBeenCalledWith({
      question_0: "Postgres",
      question_1: ["SQL"],
      custom_feature: "Charts",
    })
  })

  it("skips without submitting a focused custom draft", async () => {
    const { onAnswer } = renderCard(question([database]))
    await userEvent.click(
      screen.getByRole("radio", { name: /Type your own answer/ }),
    )
    await userEvent.type(
      screen.getByRole("textbox", { name: "Your own answer" }),
      "SQLite",
    )
    await userEvent.click(screen.getByRole("button", { name: "Skip" }))
    expect(onAnswer.mock.calls).toEqual([[null]])
  })

  it("keeps focus in the question form across keyboard navigation", async () => {
    const { onAnswer } = renderCard(question([database, features]))
    const option = screen.getByRole("radio", { name: /Postgres/ })
    act(() => option.focus())
    await userEvent.keyboard("{ArrowRight}")
    expect(option).not.toBeInTheDocument()
    expect(screen.getByText(/Which features do you need/)).toHaveFocus()
    await userEvent.keyboard("{ArrowRight}")
    expect(screen.getByRole("tab", { name: "Review" })).toHaveFocus()
    await userEvent.keyboard("{ArrowLeft}1")
    expect(screen.getByRole("checkbox", { name: /SQL/ })).toHaveAttribute(
      "aria-checked",
      "true",
    )
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it("wires tablist to tabpanel, renders Review as a list, and does not trap Arrow navigation in text tabs", async () => {
    // Given a multi-question card with a text question between two choice questions
    renderCard(question([database, { ...label, title: "Label" }, features]))
    const databaseTab = screen.getByRole("tab", { name: "Database" })
    const labelTab = screen.getByRole("tab", { name: "Label" })
    const featuresTab = screen.getByRole("tab", { name: "Features" })
    const reviewTab = screen.getByRole("tab", { name: "Review" })

    // Then the active tab controls a role="tabpanel" labelled by that tab
    const panel = screen.getByRole("tabpanel", { name: "Database" })
    expect(databaseTab).toHaveAttribute("aria-controls", panel.id)

    // When navigating across the text tab with ArrowRight and ArrowLeft from the tablist
    act(() => databaseTab.focus())
    await userEvent.keyboard("{ArrowRight}")
    expect(labelTab).toHaveAttribute("aria-selected", "true")
    expect(labelTab).toHaveFocus()
    expect(screen.getByRole("textbox", { name: "Label?" })).not.toHaveFocus()

    await userEvent.keyboard("{ArrowRight}")
    expect(featuresTab).toHaveAttribute("aria-selected", "true")
    expect(featuresTab).toHaveFocus()

    await userEvent.keyboard("{ArrowRight}")
    expect(reviewTab).toHaveAttribute("aria-selected", "true")
    expect(reviewTab).toHaveFocus()

    // Then Review renders inside a <ul> list, not a <dl>
    const reviewList = screen.getByRole("list")
    expect(reviewList.tagName).toBe("UL")
    expect(panel.querySelector("dl")).toBeNull()

    // And ArrowLeft back across the text tab stays on tabs without trapping focus
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}")
    expect(labelTab).toHaveAttribute("aria-selected", "true")
    expect(labelTab).toHaveFocus()
    await userEvent.keyboard("{ArrowLeft}")
    expect(databaseTab).toHaveAttribute("aria-selected", "true")
    expect(databaseTab).toHaveFocus()

    // ArrowRight from an option inside the panel also passes across the text tab without trapping focus
    act(() => screen.getByRole("radio", { name: /QuestDB/ }).focus())
    await userEvent.keyboard("{ArrowRight}")
    expect(labelTab).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("textbox", { name: "Label?" })).not.toHaveFocus()
    await userEvent.keyboard("{ArrowRight}")
    expect(featuresTab).toHaveAttribute("aria-selected", "true")
  })

  it.each(["text", "custom"])(
    "inserts a newline on Shift+Enter in a %s answer and submits on Enter",
    async (kind) => {
      // Given a single question that normally sends on Enter
      const { onAnswer } = renderCard(
        question(kind === "custom" ? [database] : [label]),
      )
      if (kind === "custom")
        await userEvent.click(
          screen.getByRole("radio", { name: /Type your own answer/ }),
        )
      const input = screen.getByRole("textbox")

      // When composing two lines
      await userEvent.type(input, "First{Shift>}{Enter}{/Shift}Second")

      // Then only a plain Enter commits the complete response
      expect(onAnswer).not.toHaveBeenCalled()
      expect(input).toHaveValue("First\nSecond")
      await userEvent.keyboard("{Enter}")
      expect(onAnswer).toHaveBeenCalledWith({
        [kind === "custom" ? "question_0_custom" : "label"]: "First\nSecond",
      })
    },
  )

  it.each(["text", "custom"])(
    "preserves pasted SQL in a %s answer",
    async (kind) => {
      // Given a free-form answer in a form with a review step
      const user = userEvent.setup()
      const { onAnswer } = renderCard(
        question([kind === "custom" ? database : label, features]),
      )
      if (kind === "custom")
        await user.click(
          screen.getByRole("radio", { name: /Type your own answer/ }),
        )
      const input = screen.getByRole("textbox")
      const sql = "  SELECT symbol\nFROM trades"

      // When pasting indentation and a line break between tokens
      await user.click(input)
      await user.paste(sql)
      await user.keyboard("{Enter}")

      // Then Review shows the same lines and Send submits the original text
      await user.click(screen.getByRole("button", { name: "Review" }))
      expect(
        screen.getByText(sql, { normalizer: (value) => value }),
      ).toBeVisible()
      await user.click(screen.getByRole("button", { name: "Send" }))
      expect(onAnswer).toHaveBeenCalledWith({
        [kind === "custom" ? "question_0_custom" : "label"]: sql,
      })
    },
  )

  it("keeps leading spaces, Shift+Enter, and backspaced whitespace visible in a text answer without enabling submit", async () => {
    // Given a required text question
    const { onAnswer } = renderCard(question([label]))
    const input = screen.getByRole("textbox", { name: "Label?" })
    const send = screen.getByRole("button", { name: "Send" })

    // When typing leading spaces, backspacing to whitespace, or starting with Shift+Enter
    await userEvent.type(input, "  ")
    expect(input).toHaveValue("  ")
    expect(send).toBeDisabled()
    await userEvent.keyboard("{Enter}")
    expect(onAnswer).not.toHaveBeenCalled()

    await userEvent.type(input, "foo{Backspace}{Backspace}{Backspace}")
    expect(input).toHaveValue("  ")
    expect(send).toBeDisabled()
    await userEvent.keyboard("{Enter}")
    expect(onAnswer).not.toHaveBeenCalled()

    await userEvent.clear(input)
    await userEvent.type(input, "{Shift>}{Enter}{/Shift}")
    expect(input).toHaveValue("\n")
    expect(send).toBeDisabled()

    // Then typing non-whitespace text submits the complete draft including leading newline
    await userEvent.type(input, "Second{Enter}")
    expect(onAnswer).toHaveBeenCalledWith({ label: "\nSecond" })
  })

  it("omits a whitespace-only optional text answer on submission", async () => {
    // Given an optional text question
    const { onAnswer } = renderCard(question([{ ...label, required: false }]))
    const input = screen.getByRole("textbox", { name: "Label?" })

    // When typing text with leading spaces and backspacing down to whitespace
    await userEvent.type(input, "  foo{Backspace}{Backspace}{Backspace}")
    expect(input).toHaveValue("  ")
    await userEvent.keyboard("{Enter}")

    // Then the whitespace-only draft is normalized to an omitted answer
    expect(onAnswer).toHaveBeenCalledWith({})
  })

  it.each(["text", "custom"])(
    "ignores WebKit's IME Enter in a %s answer",
    async (kind) => {
      const { onAnswer } = renderCard(
        question(kind === "custom" ? [database] : [label]),
      )
      if (kind === "custom")
        await userEvent.click(
          screen.getByRole("radio", { name: /Type your own answer/ }),
        )
      const input = screen.getByRole("textbox")
      await userEvent.type(input, "Sample label")
      fireEvent.keyDown(input, {
        key: "Enter",
        isComposing: false,
        keyCode: 229,
      })
      expect(input).toHaveFocus()
      expect(onAnswer).not.toHaveBeenCalled()
      await userEvent.keyboard("{Enter}")
      expect(onAnswer.mock.calls).toEqual([
        [
          {
            [kind === "custom" ? "question_0_custom" : "label"]: "Sample label",
          },
        ],
      ])
    },
  )

  it("picks an option with its number key", async () => {
    // Given
    const { onAnswer } = renderCard(question([database]))

    // When
    await userEvent.keyboard("2")

    // Then
    expect(onAnswer).toHaveBeenCalledWith({ question_0: "Postgres" })
  })

  it.each(["1", "{Enter}"])(
    "moves focus to the next question when a focused option is picked with %s",
    async (key) => {
      const { onAnswer } = renderCard(
        question([database, { ...features, multiple: false }]),
      )
      const firstOption = screen.getByRole("radio", { name: /QuestDB/ })
      act(() => firstOption.focus())
      expect(firstOption).toHaveFocus()

      await userEvent.keyboard(key)
      expect(screen.getByText("Which features do you need?")).toHaveFocus()

      await userEvent.keyboard("2")
      expect(screen.getByRole("tab", { name: "Review" })).toHaveFocus()
      await userEvent.click(screen.getByRole("button", { name: "Send" }))
      expect(onAnswer).toHaveBeenCalledWith({
        question_0: "QuestDB",
        question_1: "ILP",
      })
    },
  )

  it("skips the question when the chat hands it Escape, and stops claiming Escape once answered", () => {
    // Given
    const { onAnswer } = renderCard(question([database, features]))
    const card = getHook("chat-question-card")
    expect(card).toHaveAttribute(DRAWER_ESCAPE_CLAIM)

    // When the drawer it sits in passes it Escape
    act(() => {
      card.dispatchEvent(new CustomEvent(DRAWER_ESCAPE_EVENT))
    })

    // Then the question is skipped, as Skip does
    expect(onAnswer).toHaveBeenCalledWith(null)
    expect(card).not.toHaveAttribute(DRAWER_ESCAPE_CLAIM)
  })

  it.each<[string, AgentQuestionField[], () => Promise<unknown>]>([
    [
      "a pick",
      [database, label],
      () => userEvent.click(screen.getByRole("radio", { name: /QuestDB/ })),
    ],
    [
      "an own answer",
      [database, label],
      async () => {
        await userEvent.click(
          screen.getByRole("radio", { name: /Type your own answer/ }),
        )
        await userEvent.keyboard("SQLite{Enter}")
      },
    ],
    [
      "an own answer left unfinished",
      [database, label],
      async () => {
        await userEvent.click(
          screen.getByRole("radio", { name: /Type your own answer/ }),
        )
        await userEvent.keyboard("SQLite")
        await userEvent.click(screen.getByRole("tab", { name: "Label?" }))
      },
    ],
    [
      "typed text",
      [label, database],
      () => userEvent.type(screen.getByRole("textbox"), "Trades{Enter}"),
    ],
    [
      "picks for its only question",
      [features],
      () => userEvent.click(screen.getByRole("checkbox", { name: /SQL/ })),
    ],
  ])(
    "keeps %s on Escape, and lets the keyboard reach the skip button",
    async (_, fields, answer) => {
      // Given an answer to one question of the form
      const { onAnswer } = renderCard(question(fields))
      const card = getHook("chat-question-card")
      await answer()

      // When Escape is pressed in the card's text field, if it shows one, and
      // then reaches the card from the drawer
      const field = screen.queryByRole("textbox")
      if (field) await userEvent.type(field, "{Escape}")
      act(() => {
        card.dispatchEvent(new CustomEvent(DRAWER_ESCAPE_EVENT))
      })

      // Then the form stays, and still keeps Escape from closing the drawer
      expect(onAnswer).not.toHaveBeenCalled()
      expect(card).toHaveAttribute(DRAWER_ESCAPE_CLAIM)

      // And Tab leads to the button that skips it
      const skip = screen.getByRole("button", { name: /^Skip/ })
      for (let i = 0; i < 12 && document.activeElement !== skip; i++)
        await userEvent.tab()
      expect(skip).toHaveFocus()
      await userEvent.keyboard("{Enter}")
      expect(onAnswer).toHaveBeenCalledWith(null)
    },
  )

  it("keeps an own answer being typed on Escape, for when its box opens again", async () => {
    // Given an own answer that is not entered yet
    const { onAnswer } = renderCard(question([database]))
    const open = () =>
      userEvent.click(
        screen.getByRole("radio", { name: /Type your own answer/ }),
      )
    await open()
    await userEvent.keyboard("SQLite")

    // When Escape closes the box, and is pressed again
    await userEvent.keyboard("{Escape}")
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.getByText("Which database should we use?")).toHaveFocus()
    act(() => {
      getHook("chat-question-card").dispatchEvent(
        new CustomEvent(DRAWER_ESCAPE_EVENT),
      )
    })

    // Then the form stays and shows the text, and the box opens with it
    expect(onAnswer).not.toHaveBeenCalled()
    expect(
      screen.getByRole("radio", { name: /Type your own answer/ }),
    ).toHaveTextContent("Not entered yet: SQLite")
    await open()
    expect(screen.getByRole("textbox")).toHaveValue("SQLite")

    // And once the text is gone, Escape closes the box and then skips
    await userEvent.clear(screen.getByRole("textbox"))
    await userEvent.keyboard("{Escape}")
    expect(screen.queryByText(/Not entered yet/)).toBeNull()
    act(() => {
      getHook("chat-question-card").dispatchEvent(
        new CustomEvent(DRAWER_ESCAPE_EVENT),
      )
    })
    expect(onAnswer).toHaveBeenCalledWith(null)
  })

  it("shows an unfinished change beside the own answer it would replace", async () => {
    // Given an entered own answer, on a question that does not move on
    const { onAnswer } = renderCard(
      question([{ ...features, otherFieldId: "custom_feature" }]),
    )
    const row = () => getHook("chat-question-own-answer-option")
    await userEvent.click(
      screen.getByRole("checkbox", { name: /Type your own answer/ }),
    )
    await userEvent.keyboard("Charts{Enter}")

    // When the box opens and closes without a change
    await userEvent.click(row())
    await userEvent.keyboard("{Escape}")

    // Then the row shows only the answer
    expect(row()).toHaveTextContent("ChartsYour own answer")

    // When the user changes it and presses Escape
    await userEvent.click(row())
    await userEvent.clear(screen.getByRole("textbox"))
    await userEvent.keyboard("Maps{Escape}")

    // Then the row shows both, and Send sends the entered one
    expect(row()).toHaveTextContent("ChartsNot entered yet: Maps")
    await userEvent.click(screen.getByRole("button", { name: "Send" }))
    expect(onAnswer).toHaveBeenCalledWith({ custom_feature: "Charts" })
  })

  it("skips on Escape again once the user cleared every answer", async () => {
    // Given an answer the user took back
    const { onAnswer } = renderCard(question([features, database]))
    const option = screen.getByRole("checkbox", { name: /SQL/ })
    await userEvent.click(option)
    await userEvent.click(option)

    // When
    act(() => {
      getHook("chat-question-card").dispatchEvent(
        new CustomEvent(DRAWER_ESCAPE_EVENT),
      )
    })

    // Then
    expect(onAnswer).toHaveBeenCalledWith(null)
  })

  it("skips all questions on Skip all, and Escape does not answer them", async () => {
    // Given
    const { onAnswer, onStop } = renderCard(question([database, features]))

    // When
    await userEvent.keyboard("{Escape}")

    // Then
    expect(onAnswer).not.toHaveBeenCalled()

    // When
    await userEvent.click(screen.getByRole("button", { name: "Skip all" }))
    await userEvent.click(
      screen.getByRole("button", { name: "Stop the agent" }),
    )

    // Then
    expect(onAnswer).toHaveBeenCalledWith(null)
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it("renders a zero-field question as a confirmation card instead of a blank review", async () => {
    // Given a form elicitation with a prompt but no fields
    const prompt = "Proceed with the schema migration?"
    const { onAnswer } = renderCard({ ...question([]), message: prompt })

    // Then the prompt is visible without a blank Review tab
    expect(screen.getByText(prompt)).toBeVisible()
    expect(
      screen.queryByRole("tab", { name: "Review" }),
    ).not.toBeInTheDocument()

    // When the user confirms
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }))

    // Then an empty answer object is sent
    expect(onAnswer).toHaveBeenCalledWith({})
  })

  it("lets the user advance past an optional single-choice tab without discarding earlier answers", async () => {
    // Given a multi-question card whose second tab is an optional single choice
    const second: AgentQuestionField = {
      ...features,
      multiple: false,
      required: false,
    }
    const { onAnswer } = renderCard(question([database, second]))

    // When the user answers tab 1 and moves past tab 2 without picking
    await userEvent.click(screen.getByRole("radio", { name: /QuestDB/ }))
    expect(screen.getByText("Which features do you need?")).toBeVisible()
    expect(
      screen.queryByRole("button", { name: "Skip" }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Skip all" })).toBeVisible()
    await userEvent.click(screen.getByRole("button", { name: "Review" }))

    // Then Review keeps tab 1's answer and Send omits only tab 2
    expect(screen.getByText("Not answered")).toBeVisible()
    await userEvent.click(screen.getByRole("button", { name: "Send" }))
    expect(onAnswer).toHaveBeenCalledWith({ question_0: "QuestDB" })
  })

  it.each([
    [
      "multi-select",
      [{ ...features, otherFieldId: "custom_feature" }, database],
      "checkbox" as const,
      "Charts",
      /Which features do you need/,
    ],
    [
      "blank single-choice",
      [database, features],
      "radio" as const,
      "",
      /Which database should we use/,
    ],
  ])(
    "keeps focus and shortcuts inside the card when Enter commits a %s custom answer without advancing",
    async (_, fields, role, text, heading) => {
      // Given the user opens the custom answer box on a multi-question card
      renderCard(question(fields))
      await userEvent.click(
        screen.getByRole(role, { name: /Type your own answer/ }),
      )
      const input = screen.getByRole("textbox", { name: "Your own answer" })

      // When Enter closes the custom input without advancing tabs
      await userEvent.type(input, `${text}{Enter}`)

      // Then focus remains in the card so card shortcuts keep working
      expect(input).not.toBeInTheDocument()
      expect(screen.getByText(heading)).toHaveFocus()
      await userEvent.keyboard("{ArrowRight}")
      expect(
        screen.getByRole("tab", { name: fields[1].title! }),
      ).toHaveAttribute("aria-selected", "true")
    },
  )

  // Field ids are the agent's own, so a form may name one after a member
  // every plain object has.
  describe.each(Object.getOwnPropertyNames(Object.prototype))(
    "a field the agent names %s",
    (name) => {
      it("takes a typed answer", async () => {
        // Given
        const { onAnswer } = renderCard(question([{ ...label, id: name }]))

        // When
        await userEvent.type(
          screen.getByRole("textbox", { name: "Label?" }),
          "Trades{Enter}",
        )

        // Then
        expect(onAnswer).toHaveBeenCalledWith({ [name]: "Trades" })
      })

      it("drops a typed answer the user clears", async () => {
        // Given
        const { onAnswer } = renderCard(
          question([{ ...label, id: name, required: false }]),
        )
        const answer = screen.getByRole("textbox", { name: "Label?" })
        await userEvent.type(answer, "Trades")

        // When
        await userEvent.clear(answer)
        await userEvent.type(answer, "{Enter}")

        // Then
        expect(onAnswer).toHaveBeenCalledWith({})
      })

      it("takes the options picked in a multiple choice", async () => {
        // Given
        const { onAnswer } = renderCard(question([{ ...features, id: name }]))

        // When
        await userEvent.click(screen.getByRole("checkbox", { name: /SQL/ }))
        await userEvent.click(screen.getByRole("checkbox", { name: /ILP/ }))
        await userEvent.click(screen.getByRole("checkbox", { name: /SQL/ }))
        await userEvent.click(screen.getByRole("button", { name: "Send" }))

        // Then
        expect(onAnswer).toHaveBeenCalledWith({ [name]: ["ILP"] })
      })

      it("takes the user's own answer to a choice under it", async () => {
        // Given
        const { onAnswer } = renderCard(
          question([{ ...database, otherFieldId: name }]),
        )

        // When
        await userEvent.click(
          screen.getByRole("radio", { name: /Type your own answer/ }),
        )
        await userEvent.type(
          screen.getByRole("textbox", { name: "Your own answer" }),
          "SQLite{Enter}",
        )

        // Then
        expect(onAnswer).toHaveBeenCalledWith({ [name]: "SQLite" })
      })

      it("drops the user's own answer they clear", async () => {
        // Given
        const { onAnswer } = renderCard(
          question([{ ...features, otherFieldId: name }]),
        )
        await userEvent.click(screen.getByRole("checkbox", { name: /SQL/ }))
        await userEvent.click(
          screen.getByRole("checkbox", { name: /Type your own answer/ }),
        )
        const own = screen.getByRole("textbox", { name: "Your own answer" })
        await userEvent.type(own, "Charts")

        // When
        await userEvent.clear(own)
        await userEvent.click(screen.getByRole("button", { name: "Send" }))

        // Then
        expect(onAnswer).toHaveBeenCalledWith({ question_1: ["SQL"] })
      })
    },
  )
})
