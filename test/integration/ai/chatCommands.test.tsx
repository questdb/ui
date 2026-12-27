// @vitest-environment jsdom
import React from "react"
import {
  renderChat,
  openChat,
  chatServer,
  fixtures,
  getByHook,
  getAllByHook,
  queryByHook,
  settingsWithRead,
} from "./support/chatHarness"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const findMenuItem = (name: string) =>
  screen.findByRole("menuitemradio", { name })

const typeInChat = async (text: string) => {
  await userEvent.click(getByHook("chat-input-textarea"))
  await userEvent.keyboard(text)
}

describe("slash commands", () => {
  it("lists the commands as the user types a slash, and narrows them down", async () => {
    // Given
    renderChat()
    await openChat()

    // When
    await typeInChat("/")

    // Then
    const textarea = getByHook("chat-input-textarea")
    const listbox = screen.getByRole("listbox")
    expect(listbox).toBeVisible()
    expect(textarea).toHaveAttribute("aria-controls", listbox.id)
    expect(textarea).toHaveAttribute(
      "aria-activedescendant",
      getAllByHook("chat-command-option")[0].id,
    )
    expect(textarea).not.toHaveAttribute("aria-expanded")
    expect(
      getAllByHook("chat-command-option").map((option) => option.textContent),
    ).toEqual([
      expect.stringMatching(/^\/model/),
      expect.stringMatching(/^\/effort/),
    ])

    // When
    await userEvent.keyboard("ef")

    // Then
    expect(getAllByHook("chat-command-option")).toHaveLength(1)

    // When the user closes it
    await userEvent.keyboard("{Escape}")

    // Then
    expect(queryByHook("chat-command-menu")).not.toBeInTheDocument()
    expect(textarea).not.toHaveAttribute("aria-controls")
    expect(textarea).not.toHaveAttribute("aria-activedescendant")
  })

  it("highlights a command under the pointer only once the pointer moves", async () => {
    // Given a pointer that rests where the second command appears
    renderChat()
    await openChat()
    await typeInChat("/")
    const rest = { clientX: 40, clientY: 60 }
    fireEvent.mouseMove(document.body, rest)
    const highlighted = () =>
      screen.getByRole("option", { selected: true }).textContent
    const effort = getAllByHook("chat-command-option")[1]
    fireEvent.mouseEnter(effort, rest)
    fireEvent.mouseMove(effort, rest)
    expect(highlighted()).toMatch(/^\/model/)

    // When the user moves the pointer, and then the list scrolls under it
    const next = { clientX: 40, clientY: 61 }
    fireEvent.mouseMove(effort, next)
    expect(highlighted()).toMatch(/^\/effort/)
    await userEvent.keyboard("{ArrowUp}")
    fireEvent.mouseEnter(effort, next)
    fireEvent.mouseMove(effort, next)

    // Then Enter runs the command the arrow key went to
    await userEvent.keyboard("{Enter}")
    expect(
      await screen.findByRole("combobox", { name: "Search models" }),
    ).toBeVisible()
  })

  it("opens the model picker for /model, and picks the model it names", async () => {
    // Given
    renderChat()
    await openChat()

    // When
    await typeInChat("/model{Enter}")

    // Then
    await waitFor(() =>
      expect(getAllByHook("chat-model-picker-option").length).toBeGreaterThan(
        0,
      ),
    )
    expect(getByHook("chat-input-textarea")).toHaveValue("")

    // When
    await userEvent.keyboard("{Escape}")
    await typeInChat("/model gpt 5 mini{Enter}")

    // Then
    await waitFor(() =>
      expect(getByHook("chat-model-picker")).toHaveTextContent("GPT 5 Mini"),
    )
    expect(getByHook("chat-input-textarea")).toHaveValue("")
    expect(getByHook("chat-messages-container")).toContainElement(
      getByHook("chat-command-done"),
    )
    expect(getByHook("chat-command-done")).toHaveTextContent(
      "Model set to GPT 5 Mini",
    )

    // When the user enters the raw ID from Settings, also a prefix of Mini's ID
    await typeInChat("/model gpt-5{Enter}")

    // Then the exact match wins
    expect(getByHook("chat-model-picker")).toHaveTextContent(/^GPT 5$/)
    expect(getByHook("chat-input-textarea")).toHaveValue("")
  })

  it("does not replay a dismissed /effort when the picker returns", async () => {
    // Given two models, only one of which offers effort
    const settings = settingsWithRead()
    settings.providers.anthropic =
      settingsWithRead("anthropic").providers.anthropic
    renderChat("openai", undefined, settings)
    await openChat()
    await typeInChat("/effort{Enter}")
    expect(await findMenuItem("High")).toBeVisible()
    await userEvent.keyboard("{Escape}")
    const input = screen.getByRole("textbox", {
      name: "Chat with AI assistant",
    })
    await waitFor(() => expect(input).toHaveFocus())

    // When the user switches away and back by name
    await typeInChat("/model claude-sonnet-4-5{Enter}")
    expect(screen.queryByRole("button", { name: /^Effort:/ })).toBeNull()
    await typeInChat("/model gpt-5-mini{Enter}")

    // Then only a fresh request opens the menu
    expect(
      screen.getByRole("button", { name: "Effort: Default" }),
    ).toHaveAttribute("aria-expanded", "false")
    expect(input).toHaveFocus()
    await typeInChat("/effort{Enter}")
    expect(await findMenuItem("High")).toBeVisible()
  })

  it("says in the chat, in red, why it cannot pick a model, and keeps what the user wrote", async () => {
    // Given
    renderChat()
    await openChat()

    // When
    await typeInChat("/model llama{Enter}")

    // Then
    const note = getByHook("chat-command-error")
    expect(getByHook("chat-messages-container")).toContainElement(note)
    expect(note).toHaveTextContent("/model llama")
    expect(note).toHaveTextContent(
      "No model matches “llama”. Type /model to pick one from the list.",
    )
    expect(getByHook("chat-input-textarea")).toHaveValue("/model llama")
  })

  it("keeps effort changes in order when retrying a failed later turn", async () => {
    // Given a failed question after an answered one
    const server = chatServer("openai", [
      fixtures.createFinalResponse("openai", "Earlier answer."),
      { statusCode: 400, body: { error: { message: "Model unavailable" } } },
      fixtures.createFinalResponse("openai", "Recovered answer."),
    ])
    renderChat()
    await openChat()
    await typeInChat("/effort default{Enter}")
    await typeInChat("Earlier question{Enter}")
    await screen.findByText("Earlier answer.")
    vi.setSystemTime(Date.now() + 3000)
    await typeInChat("List tables{Enter}")
    const retry = await screen.findByRole("button", { name: "Retry" })

    // When the user retries with High and then restores Default
    await typeInChat("/effort high{Enter}")
    expect(screen.getByText("Effort set to High")).toAppearAfter(retry)
    vi.setSystemTime(Date.now() + 3000)
    await userEvent.click(retry)
    await screen.findByText("Recovered answer.")
    await typeInChat("/effort default{Enter}")

    // Then the note precedes the replacement, not an earlier turn or the new answer
    const request = server.requests.at(-1)!.body
    expect(request.reasoning).toMatchObject({ effort: "high" })
    const input = JSON.stringify(request.input)
    expect(input).toContain("List tables")
    expect(input).not.toContain("/effort")
    expect(getAllByHook("chat-command-done")).toHaveLength(3)
    const high = screen.getByText("Effort set to High")
    const defaults = screen.getAllByText("Effort set to Default")
    expect(defaults[0]).toAppearBefore(screen.getByText("Earlier question"))
    expect(screen.getByText("Earlier answer.")).toAppearBefore(high)
    expect(high).toAppearBefore(screen.getByText("List tables"))
    expect(screen.getByText("Recovered answer.")).toAppearBefore(defaults[1])
  })
})

describe("/effort on a model without effort", () => {
  it("is not in the menu, and says the model has no effort setting instead of going as a message", async () => {
    // Given an Anthropic API model, which has no effort setting
    renderChat("anthropic")
    await openChat()

    // When
    await typeInChat("/")

    // Then
    expect(
      getAllByHook("chat-command-option").map((option) => option.textContent),
    ).toEqual([expect.stringMatching(/^\/model/)])

    // When
    await userEvent.keyboard("effort{Enter}")

    // Then
    expect(getByHook("chat-command-error")).toHaveTextContent(
      "This model has no effort setting.",
    )
    expect(queryByHook("chat-message-user")).toBeNull()

    // When
    await userEvent.clear(getByHook("chat-input-textarea"))
    await typeInChat("/effort high{Enter}")

    // Then
    expect(getAllByHook("chat-command-error")).toHaveLength(2)
    expect(queryByHook("chat-message-user")).toBeNull()
  })
})

describe("composer pickers", () => {
  it("puts focus back in the input once a model or effort is chosen", async () => {
    // Given
    renderChat()
    await openChat()

    // When the user picks a model from the menu
    await userEvent.click(getByHook("chat-model-picker"))
    await waitFor(() =>
      expect(getAllByHook("chat-model-picker-option").length).toBeGreaterThan(
        0,
      ),
    )
    const model = getAllByHook("chat-model-picker-option").find(
      (option) => option.getAttribute("aria-selected") !== "true",
    )
    await userEvent.click(model!)

    // Then
    await waitFor(() => expect(getByHook("chat-input-textarea")).toHaveFocus())

    // When the user picks an effort level
    await userEvent.click(getByHook("chat-effort-picker"))
    await userEvent.click(await findMenuItem("High"))

    // Then
    await waitFor(() =>
      expect(getByHook("chat-effort-picker")).toHaveTextContent("High"),
    )
    expect(getByHook("chat-input-textarea")).toHaveFocus()
  })

  it("leaves focus on the picker when its menu closes without a choice", async () => {
    // Given
    renderChat()
    await openChat()
    await userEvent.click(getByHook("chat-effort-picker"))
    await findMenuItem("High")

    // When
    await userEvent.keyboard("{Escape}")

    // Then
    await waitFor(() => expect(getByHook("chat-effort-picker")).toHaveFocus())
  })

  it("leaves focus on a field clicked outside the picker /effort opened", async () => {
    // Given
    renderChat("openai", <input aria-label="Outside control" />)
    await openChat()
    await typeInChat("/effort{Enter}")
    await findMenuItem("High")

    // When
    const outside = screen.getByLabelText("Outside control")
    await userEvent.click(outside)
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    await userEvent.keyboard("sample")

    // Then
    expect(outside).toHaveValue("sample")
    expect(getByHook("chat-input-textarea")).toHaveValue("")
  })

  it("puts focus back in the input when the picker /model opened closes", async () => {
    // Given
    renderChat()
    await openChat()
    await typeInChat("/model{Enter}")
    await waitFor(() =>
      expect(getAllByHook("chat-model-picker-option").length).toBeGreaterThan(
        0,
      ),
    )

    // When
    await userEvent.keyboard("{Escape}")

    // Then
    await waitFor(() => expect(getByHook("chat-input-textarea")).toHaveFocus())
  })
})
