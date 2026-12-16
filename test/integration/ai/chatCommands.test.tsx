// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  getByHook,
  getAllByHook,
  queryByHook,
  settingsWithRead,
} from "./support/chatHarness"
import { describe, expect, it } from "vitest"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { AiAssistantSettings } from "../../../src/providers/LocalStorageProvider/types"
import { StoreKey } from "../../../src/utils/localStorage/types"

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
    expect(getByHook("chat-input-textarea")).toHaveAttribute(
      "aria-expanded",
      "true",
    )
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

  it("filters slash suggestions and opens the effort picker after a blank line", async () => {
    // Given a draft with a blank line and indentation
    renderChat()
    await openChat()
    await typeInChat("{Shift>}{Enter}{/Shift}  ")

    // When the user starts typing a command
    await userEvent.keyboard("/ef")

    // Then the draft keeps its whitespace and Enter chooses the matching command
    expect(getByHook("chat-input-textarea")).toHaveValue("\n  /ef")
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent(
      "/effort",
    )
    await userEvent.keyboard("{Enter}")
    expect(await findMenuItem("High")).toBeVisible()
    expect(queryByHook("chat-message-user")).toBeNull()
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

  it("reopens the full list when the draft returns to a slash after dismissal", async () => {
    renderChat()
    await openChat()
    await typeInChat("/{Escape}")
    expect(queryByHook("chat-command-menu")).not.toBeInTheDocument()

    await userEvent.keyboard("e{Backspace}")

    expect(getByHook("chat-input-textarea")).toHaveValue("/")
    expect(getAllByHook("chat-command-option")).toHaveLength(2)
  })

  it("says what Enter does for the highlighted command", async () => {
    // Given
    renderChat()
    await openChat()

    // When
    await typeInChat("/")

    // Then
    expect(getByHook("chat-command-menu")).toHaveTextContent(
      "Enter to pick from the list · Tab to type a name",
    )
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

  it.each(["command", "picker"])(
    "preserves another tab's model when changing effort via the %s",
    async (route) => {
      // Given the other tab has saved a model but its storage event is still pending
      const key = StoreKey.AI_ASSISTANT_SETTINGS
      const stored = () =>
        JSON.parse(localStorage.getItem(key)!) as AiAssistantSettings
      renderChat()
      await openChat()
      expect(getByHook("chat-model-picker")).toHaveTextContent("GPT 5 Mini")
      const otherTab = stored()
      otherTab.selectedModel = "openai:gpt-5"
      otherTab.localAgent = { preferences: { codex: { effort: "low" } } }
      localStorage.setItem(key, JSON.stringify(otherTab))

      // When the composer changes just the effort
      if (route === "command") await typeInChat("/effort high{Enter}")
      else {
        await userEvent.click(getByHook("chat-effort-picker"))
        await userEvent.click(await findMenuItem("High"))
      }

      // Then both changes survive, and a later storage notification updates the picker
      expect(stored()).toEqual({
        ...otherTab,
        providers: {
          ...otherTab.providers,
          openai: { ...otherTab.providers.openai, reasoningEffort: "high" },
        },
      })
      expect(getByHook("chat-model-picker")).toHaveTextContent(/^GPT 5$/)
      const newValue = JSON.stringify({
        ...stored(),
        selectedModel: "openai:gpt-5-mini",
      })
      localStorage.setItem(key, newValue)
      fireEvent(window, new StorageEvent("storage", { key, newValue }))
      expect(getByHook("chat-model-picker")).toHaveTextContent("GPT 5 Mini")
      expect(getByHook("chat-effort-picker")).toHaveTextContent("High")
    },
  )

  it("does not restore a provider removed by another tab on a stale effort change", async () => {
    // Given the other tab cleared settings before this one received the event
    renderChat()
    await openChat()
    localStorage.removeItem(StoreKey.AI_ASSISTANT_SETTINGS)

    // When
    await typeInChat("/effort high{Enter}")

    // Then
    expect(localStorage.getItem(StoreKey.AI_ASSISTANT_SETTINGS)).toBeNull()
  })

  it("sets the effort a /effort names, and lists the levels for a wrong one", async () => {
    // Given
    renderChat()
    await openChat()

    // When
    await typeInChat("/effort extreme{Enter}")

    // Then
    expect(getByHook("chat-command-error")).toHaveTextContent(
      "No effort level “extreme”. Choose Default or High.",
    )

    // When
    await userEvent.clear(getByHook("chat-input-textarea"))
    await typeInChat("/effort high{Enter}")

    // Then
    await waitFor(() =>
      expect(getByHook("chat-effort-picker")).toHaveTextContent("High"),
    )
  })
})

describe("/effort on a model without effort", () => {
  it("says the model has no effort setting instead of sending it as a message", async () => {
    // Given an Anthropic API model, which has no effort setting
    renderChat("anthropic")
    await openChat()

    // When
    await typeInChat("/effort{Enter}")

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

  it("leaves /effort out of the menu", async () => {
    // Given
    renderChat("anthropic")
    await openChat()

    // When
    await typeInChat("/")

    // Then
    const names = getAllByHook("chat-command-option").map(
      (option) => option.textContent ?? "",
    )
    expect(names.some((name) => name.startsWith("/model"))).toBe(true)
    expect(names.some((name) => name.startsWith("/effort"))).toBe(false)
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
