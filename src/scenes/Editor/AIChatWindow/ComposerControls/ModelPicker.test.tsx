// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { ModelPicker } from "./ModelPicker"
import type { ModelGroup } from "./modelOptions"

const providerGroup = (
  provider: string,
  label: string,
  models: string[],
): ModelGroup => ({
  key: provider,
  label,
  caption: null,
  provider,
  options: models.map((model) => ({
    key: `${provider}:${model}`,
    label: model,
    detail: null,
    selection: { kind: "api", model: `${provider}:${model}` },
  })),
})

const groups = [
  providerGroup("openai", "OpenAI", ["GPT 5", "GPT 5 Mini"]),
  providerGroup("anthropic", "Anthropic", ["Claude Haiku", "Claude Sonnet"]),
]

const renderPicker = (openSignal: number | null = null) => {
  const onSelect = vi.fn()
  const onDone = vi.fn(() =>
    screen.getByRole("textbox", { name: "Composer" }).focus(),
  )
  const picker = (disabled: boolean) => (
    <>
      <input aria-label="Composer" />
      <input aria-label="Outside control" />
      <ModelPicker
        groups={groups}
        selectedKey="anthropic:Claude Sonnet"
        triggerLabel="Claude Sonnet"
        triggerProvider="anthropic"
        agent={null}
        agentInvite={null}
        disabled={disabled}
        onSelect={onSelect}
        onRestartAgent={vi.fn()}
        openSignal={openSignal}
        onDone={onDone}
      />
    </>
  )
  const view = renderComponent(picker(false))
  return {
    onSelect,
    onDone,
    setDisabled: (disabled: boolean) => view.rerender(picker(disabled)),
  }
}

const group = (name: string) => screen.getByRole("button", { name })
const optionNames = () =>
  screen.queryAllByRole("option").map((option) => option.textContent)

describe("ModelPicker", () => {
  let originalScrollIntoView: PropertyDescriptor | undefined

  beforeEach(() => {
    // jsdom has no layout; the picker scrolls the highlighted row into view.
    originalScrollIntoView = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollIntoView",
    )
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    if (originalScrollIntoView) {
      Object.defineProperty(
        Element.prototype,
        "scrollIntoView",
        originalScrollIntoView,
      )
    } else {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView")
    }
  })

  it("opens with only the selected model's provider expanded", async () => {
    // Given
    renderPicker()

    // When
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))

    // Then
    expect(group("Anthropic")).toHaveAttribute("aria-expanded", "true")
    expect(group("OpenAI")).toHaveAttribute("aria-expanded", "false")
    expect(optionNames()).toEqual(["Claude Haiku", "Claude Sonnet"])
  })

  it("shows the agent logo on its selected model and group header", async () => {
    // Given
    const agentGroup: ModelGroup = {
      key: "agent:antigravity",
      label: "Antigravity",
      caption: "Agent",
      provider: null,
      options: [
        {
          key: "agent:antigravity:flash",
          label: "Flash",
          detail: null,
          selection: { kind: "agent", agentId: "antigravity", model: "flash" },
        },
      ],
    }
    renderComponent(
      <ModelPicker
        groups={[...groups, agentGroup]}
        selectedKey="agent:antigravity:flash"
        triggerLabel="Flash · Antigravity"
        triggerProvider={null}
        agent={{
          info: { id: "antigravity", label: "Antigravity", cwd: "/work" },
          state: "ready",
          error: null,
          config: null,
          questions: [],
          commands: [],
          acceptsImages: false,
        }}
        agentInvite={null}
        disabled={false}
        onSelect={vi.fn()}
        onRestartAgent={vi.fn()}
      />,
    )
    const trigger = group("Model: Flash · Antigravity")
    const logo = 'img[src*="antigravity-color"]'

    // When
    await userEvent.click(trigger)

    // Then
    expect(trigger.querySelector(logo)).toBeVisible()
    expect(group("Antigravity Agent").querySelector(logo)).toBeVisible()
    expect(group("OpenAI").querySelector(logo)).toBeNull()
  })

  it("expands and collapses a provider from its header", async () => {
    // Given
    renderPicker()
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))

    // When
    await userEvent.click(group("OpenAI"))
    await userEvent.click(group("Anthropic"))

    // Then
    expect(optionNames()).toEqual(["GPT 5", "GPT 5 Mini"])
  })

  it("shows every provider with a match while searching", async () => {
    // Given
    renderPicker()
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))

    // When
    await userEvent.type(screen.getByRole("combobox"), "5")

    // Then
    expect(optionNames()).toEqual(["GPT 5", "GPT 5 Mini"])
    expect(group("OpenAI")).toHaveAttribute("aria-expanded", "true")
  })

  it("shows no models available when opened with no models and an empty search", async () => {
    // Given an empty picker with no configured models or online agent
    renderComponent(
      <ModelPicker
        groups={[]}
        selectedKey={null}
        triggerLabel="Select model"
        triggerProvider={null}
        agent={null}
        agentInvite={null}
        disabled={false}
        onSelect={vi.fn()}
        onRestartAgent={vi.fn()}
      />,
    )

    // When opened with an empty or whitespace-only search
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))

    // Then it distinguishes an empty list from a filtered search
    expect(screen.getByRole("status")).toHaveTextContent("No models available")
    await userEvent.type(screen.getByRole("combobox"), "   ")
    expect(screen.getByRole("status")).toHaveTextContent("No models available")
  })

  it("shows no matching models when search matches nothing", async () => {
    // Given a picker with models
    renderPicker()
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))

    // When searching for a model that does not exist
    await userEvent.type(screen.getByRole("combobox"), "nonexistent")

    // Then it shows the no-match notice
    expect(screen.getByRole("status")).toHaveTextContent("No matching models")
  })

  it("closes an open picker when disabled and does not reopen or accept Enter", async () => {
    const { onSelect, setDisabled } = renderPicker()
    const user = userEvent.setup()
    const trigger = screen.getByRole("button", { name: /Model:/ })
    await user.click(trigger)
    expect(screen.getByRole("combobox")).toHaveFocus()
    expect(screen.getByRole("option", { name: "Claude Haiku" })).toBeVisible()

    setDisabled(true)
    expect(trigger).toBeDisabled()
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
    expect(optionNames()).toEqual([])
    await user.click(trigger)
    await user.keyboard("{Enter}")
    expect(onSelect).not.toHaveBeenCalled()

    setDisabled(false)
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
    await user.click(trigger)
    expect(screen.getByRole("combobox")).toHaveFocus()
  })

  it("leaves focus on the clicked field when a slash-opened picker closes outside", async () => {
    const { onDone, onSelect } = renderPicker(1)
    const user = userEvent.setup()
    expect(await screen.findByRole("combobox")).toHaveFocus()
    const other = screen.getByRole("textbox", { name: "Outside control" })
    await user.click(other)
    await waitFor(() =>
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument(),
    )
    await user.keyboard("sample")
    expect(other).toHaveFocus()
    expect(other).toHaveValue("sample")
    expect(onDone).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("opens a collapsed provider and picks its model from the keyboard", async () => {
    // Given
    const { onSelect } = renderPicker()
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))

    // When the highlight moves from the selected model up to the OpenAI header
    await userEvent.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}{Enter}")
    await userEvent.keyboard("{ArrowDown}{Enter}")

    // Then
    expect(onSelect).toHaveBeenCalledWith({
      kind: "api",
      model: "openai:GPT 5",
    })
  })

  it("moves from a search to its first model, not to the provider's name", async () => {
    // Given
    const { onSelect } = renderPicker()
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))

    // When
    await userEvent.keyboard("gpt{ArrowDown}")

    // Then
    expect(screen.getByRole("combobox")).toHaveAttribute(
      "aria-activedescendant",
      screen.getAllByRole("option")[0].id,
    )
    await userEvent.keyboard("{Enter}")
    expect(onSelect).toHaveBeenCalledWith({
      kind: "api",
      model: "openai:GPT 5",
    })
  })

  it("highlights a row under the pointer only once the pointer moves", async () => {
    // Given a pointer that rests where the first model appears
    renderPicker()
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))
    const rest = { clientX: 40, clientY: 60 }
    fireEvent.mouseMove(document.body, rest)
    const haiku = screen.getByRole("option", { name: "Claude Haiku" })
    const header = group("Anthropic")

    // When the list scrolls under it, which WebKit reports as a move
    fireEvent.mouseMove(haiku, rest)
    fireEvent.mouseMove(header, rest)

    // Then the selected model stays highlighted
    const highlighted = () =>
      document.querySelector("[data-highlighted]")?.textContent
    expect(highlighted()).toBe("Claude Sonnet")

    // And a pointer that moves highlights the row it is on
    fireEvent.mouseMove(haiku, { clientX: 40, clientY: 61 })
    expect(highlighted()).toBe("Claude Haiku")
    fireEvent.mouseMove(header, { clientX: 40, clientY: 30 })
    expect(highlighted()).toBe("Anthropic")
  })

  it("does not pick a model on the Enter that confirms an IME candidate", async () => {
    // Given
    const { onSelect } = renderPicker()
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))
    const search = screen.getByRole("combobox")
    await userEvent.type(search, "gpt")

    // When WebKit confirms the candidate after compositionend
    fireEvent.keyDown(search, {
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    })

    // Then
    expect(onSelect).not.toHaveBeenCalled()
    expect(search).toBeInTheDocument()
    await userEvent.keyboard("{Enter}")
    expect(onSelect).toHaveBeenCalledWith({
      kind: "api",
      model: "openai:GPT 5",
    })
  })

  it("keeps AgentNotice outside the listbox and only targets option elements with aria-activedescendant", async () => {
    // Given a picker with an unavailable agent and API groups
    const onRestartAgent = vi.fn()
    renderComponent(
      <ModelPicker
        groups={groups}
        selectedKey="anthropic:Claude Sonnet"
        triggerLabel="Claude Sonnet"
        triggerProvider="anthropic"
        agent={{
          info: { id: "claude", label: "Claude Code", cwd: "/work" },
          state: "error",
          error: "Sign in to Claude Code",
          config: null,
          questions: [],
          commands: [],
          acceptsImages: false,
        }}
        agentInvite={null}
        disabled={false}
        onSelect={vi.fn()}
        onRestartAgent={onRestartAgent}
      />,
    )

    // When opened
    await userEvent.click(screen.getByRole("button", { name: /Model:/ }))
    const listbox = screen.getByRole("listbox", { name: "Models" })
    const search = screen.getByRole("combobox", { name: "Search models" })
    const restart = screen.getByRole("button", { name: "Start again" })

    // Then the agent notice sits outside the listbox and restarts on click
    expect(listbox.contains(restart)).toBe(false)
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Sign in to Claude Code",
    )
    await userEvent.click(restart)
    expect(onRestartAgent).toHaveBeenCalledOnce()

    // And aria-activedescendant points to an option, never a group header button
    const activeOptionId = search.getAttribute("aria-activedescendant")
    expect(activeOptionId).toBeTruthy()
    expect(document.getElementById(activeOptionId!)).toHaveAttribute(
      "role",
      "option",
    )

    await userEvent.click(search)
    await userEvent.keyboard("{ArrowUp}{ArrowUp}")
    expect(group("Anthropic")).toHaveAttribute("data-highlighted")
    expect(search).not.toHaveAttribute("aria-activedescendant")
  })
})
