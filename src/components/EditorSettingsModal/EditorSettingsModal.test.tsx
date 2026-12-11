// @vitest-environment jsdom
import React from "react"
import { act, fireEvent } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderComponent, getHook } from "../../test/component"
import { LocalStorageProvider } from "../../providers/LocalStorageProvider"
import { EditorSettingsModal } from "./"
import {
  getDefaultQueryTimeoutMs,
  setDefaultQueryTimeoutMs,
} from "../../utils/queryTimeout"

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

describe("default query timeout", () => {
  const renderSettings = () =>
    renderComponent(
      <LocalStorageProvider>
        <EditorSettingsModal open onOpenChange={vi.fn()} />
      </LocalStorageProvider>,
    )

  afterEach(() => {
    act(() => setDefaultQueryTimeoutMs(undefined))
  })

  it("saves a custom default timeout in milliseconds", () => {
    // Given a custom default of 90 seconds
    act(() => setDefaultQueryTimeoutMs(90_000))
    renderSettings()

    // When the user changes it to two hours and saves
    fireEvent.change(
      getHook("editor-settings-default-query-timeout-custom-input"),
      { target: { value: "7200000" } },
    )
    fireEvent.click(getHook("editor-settings-save"))

    // Then the editor uses the new default
    expect(getDefaultQueryTimeoutMs()).toBe(7_200_000)
  })

  it("keeps the previous default when the custom value is invalid", () => {
    // Given a custom default of 90 seconds
    act(() => setDefaultQueryTimeoutMs(90_000))
    renderSettings()

    // When the user enters 0 and saves
    fireEvent.change(
      getHook("editor-settings-default-query-timeout-custom-input"),
      { target: { value: "0" } },
    )
    fireEvent.click(getHook("editor-settings-save"))

    // Then the settings stay open with an error and the default is unchanged
    expect(getHook("editor-settings-default-query-timeout-error")).toBeVisible()
    expect(getDefaultQueryTimeoutMs()).toBe(90_000)
  })
})
