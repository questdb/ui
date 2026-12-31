// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { renderComponent, getHook } from "../../test/component"
import { LocalStorageProvider } from "../../providers/LocalStorageProvider"
import { EditorSettingsModal } from "./"
import { authSessionState } from "../../modules/OAuth2/authSessionState"
import { getDefaultQueryTimeoutMs } from "../../utils/queryTimeout"

describe("legacy editor settings", () => {
  it("shows Off when the previous version stored a false selection setting", () => {
    // Given
    localStorage.setItem("editor.runWithSelection", "false")
    // When
    renderComponent(
      <LocalStorageProvider>
        <EditorSettingsModal open onOpenChange={vi.fn()} />
      </LocalStorageProvider>,
    )
    // Then
    expect(getHook("editor-settings-run-with-selection")).toHaveTextContent(
      "Off",
    )
  })
})

describe("query timeout", () => {
  const renderSettings = () =>
    renderComponent(
      <LocalStorageProvider>
        <EditorSettingsModal open onOpenChange={vi.fn()} />
      </LocalStorageProvider>,
    )

  const openMenu = () =>
    userEvent.click(screen.getByRole("button", { name: /^Query timeout/ }))
  const customInput = () =>
    screen.getByRole("textbox", { name: /timeout in milliseconds/i })

  it("adds a custom timeout in the menu and applies it only after Save", async () => {
    // Given the current custom timeout is selected alongside the presets
    localStorage.setItem("editor.queryTimeoutMs", "90000")
    renderSettings()
    await openMenu()
    expect(
      screen.getByRole("option", { name: "1m 30s", selected: true }),
    ).toBeVisible()

    // When Enter selects a different duration
    await userEvent.type(customInput(), "7200000{Enter}")

    // Then only the popover closes, and the new value is selected but not saved
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Query timeout: 2h" }),
    ).toBeVisible()
    expect(getDefaultQueryTimeoutMs()).toBe(90_000)
    expect(localStorage.getItem("editor.queryTimeoutMs")).toBe("90000")
    await userEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(localStorage.getItem("editor.queryTimeoutMs")).toBe("7200000")
    authSessionState.endSession()
    expect(getDefaultQueryTimeoutMs()).toBe(7_200_000)
  })

  it("removes the saved timeout when switching back to the server default", async () => {
    // Given a preset saved in a previous session
    localStorage.setItem("editor.queryTimeoutMs", "300000")
    renderSettings()
    expect(
      screen.getByRole("button", { name: "Query timeout: 5m" }),
    ).toBeVisible()

    // When the user saves Server default
    await openMenu()
    await userEvent.click(
      screen.getByRole("option", { name: "Server default" }),
    )
    await userEvent.click(screen.getByRole("button", { name: "Save" }))

    // Then subsequent runs and reloads use the server default
    expect(getDefaultQueryTimeoutMs()).toBeUndefined()
    expect(localStorage.getItem("editor.queryTimeoutMs")).toBeNull()
  })

  it("keeps invalid custom values in the menu and reuses a matching preset", async () => {
    // Given a malformed stored value, fall back to the server default
    localStorage.setItem("editor.queryTimeoutMs", "2147483648")
    renderSettings()
    await openMenu()
    expect(
      screen.getByRole("option", {
        name: "Server default",
        selected: true,
      }),
    ).toBeVisible()

    // When a custom value is invalid
    await userEvent.type(customInput(), "0")
    await userEvent.click(screen.getByRole("button", { name: "Set" }))

    // Then the error stays inside the popover, focus returns to input, and default is unchanged
    expect(screen.getByRole("alert")).toHaveTextContent("1 to 2147483647")
    expect(customInput()).toHaveFocus()
    expect(getDefaultQueryTimeoutMs()).toBeUndefined()

    // When the correction is a preset
    await userEvent.clear(customInput())
    await userEvent.type(customInput(), "300000")
    await userEvent.click(screen.getByRole("button", { name: "Set" }))
    await openMenu()

    // Then that preset is selected once, and Cancel discards the change
    expect(
      screen.getByRole("option", { name: "5m", selected: true }),
    ).toBeVisible()
    await userEvent.keyboard("{Escape}")
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(getDefaultQueryTimeoutMs()).toBeUndefined()
    expect(localStorage.getItem("editor.queryTimeoutMs")).toBe("2147483648")
  })

  it("keeps custom controls outside menu roles and supports keyboard editing and navigation", async () => {
    // Given the Query timeout popover is open
    const user = userEvent.setup()
    renderSettings()
    await openMenu()
    const input = customInput()
    const setButton = screen.getByRole("button", { name: "Set" })

    // Then custom controls live inside the dialog, never inside a menu or listbox
    expect(input.closest('[role="menu"], [role="listbox"]')).toBeNull()
    expect(setButton.closest('[role="menu"], [role="listbox"]')).toBeNull()

    // When typing and pressing Home, End, and Space in the custom input
    await user.click(input)
    await user.type(input, "12345")
    await user.keyboard("{Home}{End} ")

    // Then focus stays in the input and Space reaches the field value
    expect(input).toHaveFocus()
    expect(input).toHaveValue("12345 ")

    // When moving between input, Set button, and preset options by keyboard
    await user.keyboard("{Tab}")
    expect(setButton).toHaveFocus()
    await user.keyboard("{Shift>}{Tab}{/Shift}")
    expect(input).toHaveFocus()
    await user.keyboard("{Tab}{ArrowUp}")
    expect(screen.getByRole("option", { name: "1h" })).toHaveFocus()
    await user.keyboard("{ArrowDown}")
    expect(input).toHaveFocus()
    await user.keyboard("{Tab}{Home}")
    expect(screen.getByRole("option", { name: "Server default" })).toHaveFocus()
  })

  it("keeps one active highlight synced between hover and keyboard selection", async () => {
    // Given the Query timeout popover opened by mouse click
    const user = userEvent.setup()
    renderSettings()
    await user.click(screen.getByRole("button", { name: /^Query timeout/ }))
    const options = screen.getAllByRole("option")

    // Then no option is pre-highlighted until hover or keyboard movement
    expect(options.filter((o) => o.hasAttribute("data-highlighted"))).toEqual(
      [],
    )

    // When hovering 15m, pressing ArrowDown, and pressing Enter
    const option15m = screen.getByRole("option", { name: "15m" })
    const option30m = screen.getByRole("option", { name: "30m" })
    await user.hover(option15m)
    expect(
      screen
        .getAllByRole("option")
        .filter((o) => o.hasAttribute("data-highlighted")),
    ).toEqual([option15m])
    expect(option15m).toHaveFocus()

    await user.keyboard("{ArrowDown}")
    expect(
      screen
        .getAllByRole("option")
        .filter((o) => o.hasAttribute("data-highlighted")),
    ).toEqual([option30m])
    expect(option30m).toHaveFocus()

    await user.keyboard("{Enter}")

    // Then the popover closes and selects 30m
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    const trigger = screen.getByRole("button", { name: "Query timeout: 30m" })
    expect(trigger).toBeVisible()

    // When reopening via keyboard ArrowDown, only the selected 30m is highlighted
    trigger.focus()
    await user.keyboard("{ArrowDown}")
    const reopened30m = screen.getByRole("option", { name: "30m" })
    expect(reopened30m).toHaveFocus()
    expect(
      screen
        .getAllByRole("option")
        .filter((o) => o.hasAttribute("data-highlighted")),
    ).toEqual([reopened30m])
  })
})
