// @vitest-environment jsdom
import React from "react"
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import { EffortPicker } from "./EffortPicker"
import type { EffortControl } from "./modelOptions"

const control: EffortControl = {
  current: "medium",
  choices: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
  ],
}

const renderPicker = (openSignal: number | null = null) => {
  const onChange = vi.fn()
  const onDone = vi.fn(() =>
    screen.getByRole("textbox", { name: "Composer" }).focus(),
  )
  renderComponent(
    <>
      <input aria-label="Composer" />
      <input aria-label="Outside control" />
      <EffortPicker
        control={control}
        disabled={false}
        onChange={onChange}
        openSignal={openSignal}
        onDone={onDone}
      />
    </>,
  )
  return { onChange, onDone }
}

describe("EffortPicker", () => {
  it("leaves focus on the clicked field when a slash-opened picker closes outside", async () => {
    // Given
    const { onChange, onDone } = renderPicker(1)
    const user = userEvent.setup()
    expect(await screen.findByRole("menu")).toBeVisible()
    const composer = screen.getByRole("textbox", { name: "Composer" })
    const other = screen.getByRole("textbox", { name: "Outside control" })

    // When
    await user.click(other)
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    )
    await user.keyboard("sample")

    // Then
    expect(other).toHaveFocus()
    expect(other).toHaveValue("sample")
    expect(composer).toHaveValue("")
    expect(onDone).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it("returns focus to the composer when a slash-opened picker closes with Escape", async () => {
    // Given
    const { onChange, onDone } = renderPicker(1)
    const user = userEvent.setup()
    expect(await screen.findByRole("menu")).toBeVisible()
    const composer = screen.getByRole("textbox", { name: "Composer" })

    // When
    await user.keyboard("{Escape}")
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    )

    // Then
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(composer).toHaveFocus()
    expect(onChange).not.toHaveBeenCalled()
  })

  it("returns focus to the composer after choosing an effort level", async () => {
    // Given
    const { onChange, onDone } = renderPicker(1)
    const user = userEvent.setup()
    expect(await screen.findByRole("menu")).toBeVisible()
    const composer = screen.getByRole("textbox", { name: "Composer" })

    // When
    await user.click(screen.getByRole("menuitemradio", { name: "High" }))
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    )

    // Then
    expect(onChange).toHaveBeenCalledWith("high")
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(composer).toHaveFocus()
  })
})
