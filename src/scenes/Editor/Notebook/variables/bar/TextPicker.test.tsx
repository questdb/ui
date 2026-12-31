// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../../../test/component"
import type { TextVariable } from "../../../../../store/notebook"
import { TextPicker } from "./TextPicker"

const city: TextVariable = { name: "city", kind: "text", value: "'Paris'" }
const field = () => screen.getByLabelText("@city")
const enter = async (text: string) => {
  fireEvent.change(field(), { target: { value: text } })
  await act(async () => {
    fireEvent.keyDown(field(), { key: "Enter" })
    await Promise.resolve()
  })
}

it("marks text without quotes as refused and says how to write it", async () => {
  // Given a text field
  const onChange = vi.fn(() => Promise.resolve(true))
  renderComponent(<TextPicker variable={city} onChange={onChange} />)

  // When the user enters two words without quotes
  await enter("New York")

  // Then nothing is applied, and the field shows why for as long as it holds
  // that text
  expect(onChange).not.toHaveBeenCalled()
  expect(field()).toHaveValue("New York")
  expect(field()).toBeInvalid()
  expect(field()).toHaveAccessibleDescription(/put text in quotes/)

  // And the quoted text is applied and clears the mark
  await enter("'New York'")
  expect(onChange).toHaveBeenCalledWith("'New York'")
  expect(field()).toBeValid()
})

it("marks text that could not be applied", async () => {
  // Given an update that fails
  const onChange = () => Promise.resolve(false)
  renderComponent(<TextPicker variable={city} onChange={onChange} />)

  // When the user enters a value
  await enter("'Rome'")

  // Then the field does not pass it off as the value in use
  expect(field()).toHaveValue("'Rome'")
  expect(field()).toHaveAccessibleDescription("This value was not applied.")
})

it("drops the mark once the refused text is the value in use", async () => {
  // Given a refused value
  const onChange = () => Promise.resolve(false)
  const { rerender } = renderComponent(
    <TextPicker variable={city} onChange={onChange} />,
  )
  await enter("'Rome'")
  expect(field()).toBeInvalid()

  // When it is applied elsewhere, as in the Variables dialog
  rerender(
    <TextPicker variable={{ ...city, value: "'Rome'" }} onChange={onChange} />,
  )

  // Then the field shows it as any other value and the old refusal stays retired
  expect(field()).toHaveValue("'Rome'")
  expect(field()).toBeValid()
  rerender(<TextPicker variable={city} onChange={onChange} />)
  expect(field()).toHaveValue(city.value)
  expect(field()).toBeValid()
})

it("does not revive a saved edit when the dialog restores the original value", async () => {
  // Given a successful edit from Paris to Rome
  const onChange = vi.fn(() => Promise.resolve(true))
  const picker = (value: string) => (
    <TextPicker variable={{ ...city, value }} onChange={onChange} />
  )
  const { rerender } = renderComponent(picker(city.value))
  await enter("'Rome'")
  rerender(picker("'Rome'"))
  expect(field()).toHaveValue("'Rome'")

  // When another edit restores Paris without remounting the bar
  rerender(picker(city.value))

  // Then the bar reflects the committed value, even on blur
  expect(field()).toHaveValue(city.value)
  fireEvent.blur(field())
  expect(onChange).toHaveBeenCalledTimes(1)
})

it("retains typing during validation and applies it on blur", async () => {
  // Given an edit awaiting validation
  const pending = Promise.withResolvers<boolean>()
  const onChange = vi.fn(() => pending.promise)
  const { rerender } = renderComponent(
    <TextPicker variable={city} onChange={onChange} />,
  )
  await enter("'Rome'")

  // When the user keeps typing before Rome is applied
  fireEvent.change(field(), { target: { value: "'Oslo'" } })
  rerender(
    <TextPicker variable={{ ...city, value: "'Rome'" }} onChange={onChange} />,
  )
  await act(async () => {
    pending.resolve(true)
    await pending.promise
  })

  // Then Rome's acknowledgement cannot consume the newer draft
  expect(field()).toHaveValue("'Oslo'")
  await act(async () => {
    fireEvent.blur(field())
    await pending.promise
  })
  expect(onChange.mock.calls).toEqual([["'Rome'"], ["'Oslo'"]])
})

it("takes a typed text back on Escape, but not one that is being applied", async () => {
  // Given an edit awaiting validation, and another one typed after it
  const pending = Promise.withResolvers<boolean>()
  const onChange = vi.fn(() => pending.promise)
  renderComponent(<TextPicker variable={city} onChange={onChange} />)
  await enter("'Rome'")
  fireEvent.change(field(), { target: { value: "'Oslo'" } })

  // When the user presses Escape
  const wasUnclaimed = fireEvent.keyDown(field(), { key: "Escape" })

  // Then the key is the field's, which shows what is being applied and how that ends
  expect(wasUnclaimed).toBe(false)
  expect(field()).toHaveValue("'Rome'")
  await act(async () => {
    pending.resolve(false)
    await pending.promise
  })
  expect(field()).toHaveAccessibleDescription("This value was not applied.")

  // And with nothing being applied, Escape brings the value in use back, also
  // when the user then leaves the field
  fireEvent.change(field(), { target: { value: "" } })
  fireEvent.keyDown(field(), { key: "Escape" })
  fireEvent.blur(field())
  expect(field()).toHaveValue(city.value)
  expect(field()).toBeValid()
  expect(onChange).toHaveBeenCalledTimes(1)
})

it("associates labels and errors with their own same-name picker", () => {
  // Given a local textbox that shares a global name after import
  const shared = { ...city, value: "'Berlin'", label: "Shared city" }
  const local = { ...city, label: "Local city" }
  const onChange = () => Promise.resolve(true)

  // When both appear in the variables bar
  renderComponent(
    <>
      <TextPicker variable={shared} error="Shared error" onChange={onChange} />
      <TextPicker variable={local} error="Local error" onChange={onChange} />
    </>,
  )

  // Then neither label nor description points to the other input
  const field = screen.getByRole("textbox", { name: "Local city" })
  expect(field).toHaveValue("'Paris'")
  expect(field).toHaveAccessibleDescription("Local error")
  expect(screen.getByRole("textbox", { name: "Shared city" })).toHaveValue(
    "'Berlin'",
  )
})

it("shows the error of the value in use", () => {
  renderComponent(
    <TextPicker
      variable={city}
      error="Invalid column: Paris"
      onChange={() => Promise.resolve(true)}
    />,
  )
  expect(field()).toBeInvalid()
  expect(field()).toHaveAccessibleDescription("Invalid column: Paris")
})

it("applies a blank value as valid with no helper note, while still showing errors", async () => {
  // Given a text field that the user clears
  const onChange = vi.fn(() => Promise.resolve(true))
  const picker = (value: string, error?: string) => (
    <TextPicker
      variable={{ ...city, value }}
      error={error}
      onChange={onChange}
    />
  )
  const { rerender } = renderComponent(picker(city.value))
  fireEvent.change(field(), { target: { value: "" } })
  expect(field()).toHaveAccessibleDescription("")

  // When the blank value is applied
  await enter("")
  rerender(picker(""))

  // Then the field stays valid with no helper description
  expect(onChange).toHaveBeenCalledWith("")
  expect(field()).toBeValid()
  expect(field()).toHaveAccessibleDescription("")

  // And validation or server errors still appear on the field
  await enter("New York")
  expect(field()).toHaveAccessibleDescription(/put text in quotes/)
  rerender(picker(" ", "The time range uses this name."))
  await enter(" ")
  expect(field()).toHaveAccessibleDescription("The time range uses this name.")
})
