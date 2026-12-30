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
    // Given the current custom timeout is checked alongside the presets
    localStorage.setItem("editor.queryTimeoutMs", "90000")
    renderSettings()
    await openMenu()
    expect(
      screen.getByRole("menuitemradio", { name: "1m 30s", checked: true }),
    ).toBeVisible()

    // When Enter selects a different duration
    await userEvent.type(customInput(), "7200000{Enter}")

    // Then only the menu closes, and the new value is selected but not saved
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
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
      screen.getByRole("menuitemradio", { name: "Server default" }),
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
      screen.getByRole("menuitemradio", {
        name: "Server default",
        checked: true,
      }),
    ).toBeVisible()

    // When a custom value is invalid
    await userEvent.type(customInput(), "0")
    await userEvent.click(screen.getByRole("button", { name: "Set" }))

    // Then the error stays inside the menu and the default is unchanged
    expect(screen.getByRole("alert")).toHaveTextContent("1 to 2147483647")
    expect(getDefaultQueryTimeoutMs()).toBeUndefined()

    // When the correction is a preset
    await userEvent.clear(customInput())
    await userEvent.type(customInput(), "300000")
    await userEvent.click(screen.getByRole("button", { name: "Set" }))
    await openMenu()

    // Then that preset is checked once, and Cancel discards the change
    expect(screen.getByRole("menuitemradio", { name: "5m" })).toBeChecked()
    await userEvent.keyboard("{Escape}")
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(getDefaultQueryTimeoutMs()).toBeUndefined()
    expect(localStorage.getItem("editor.queryTimeoutMs")).toBe("2147483648")
  })
})
