// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { VirtuosoMockContext } from "react-virtuoso"
import { expect, it, vi } from "vitest"
import type { ListVariable } from "../../../../../store/notebook"
import { renderComponent } from "../../../../../test/component"
import { customListOptions } from "../listOptions"
import { ListPicker } from "./ListPicker"

const variable: ListVariable = {
  name: "instrument",
  kind: "list",
  source: { type: "custom", entries: "1,2,3,4,5,6,7,8,9,10" },
  sort: "none",
  multi: false,
  includeAll: true,
  all: { mode: "list" },
  selected: [{ value: "10", label: "10" }],
}

it("shows refreshed labels for current values and keeps missing selections visible", () => {
  // Given
  const selected = [
    { value: "1", label: "Old" },
    { value: "2", label: "Missing" },
  ]

  // When
  renderComponent(
    <ListPicker
      variable={{ ...variable, multi: true, selected }}
      options={[{ value: "1", label: "New" }]}
      onChange={vi.fn()}
    />,
  )

  // Then
  expect(screen.getByRole("button", { name: "@instrument" })).toHaveTextContent(
    "New, Missing",
  )
})

it.each([
  ["", "10", null],
  ["1", "1", [{ value: "1", label: "1" }]],
  ["{ArrowDown}", "All", "all"],
  ["hover", "2", [{ value: "2", label: "2" }]],
] as const)(
  "Enter confirms the highlighted option after %j",
  async (action, name, selection) => {
    // Given a previously selected value that is not the first option
    const user = userEvent.setup()
    const onChange = vi.fn()
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 352, itemHeight: 32 }}
      >
        <ListPicker
          variable={variable}
          options={customListOptions(variable)}
          onChange={onChange}
        />
      </VirtuosoMockContext.Provider>,
    )
    await user.click(screen.getByRole("button", { name: "@instrument" }))
    expect(screen.getByRole("textbox")).toHaveFocus()

    // When the user confirms the active row, with or without searching or navigating
    if (action === "hover")
      await user.hover(await screen.findByRole("option", { name }))
    else if (action) await user.keyboard(action)
    const active = await screen.findByRole("option", { name })
    const highlighted = screen
      .getAllByRole("option")
      .filter((row) => row.hasAttribute("data-highlighted"))
    expect(highlighted).toEqual([active])
    expect(screen.getByRole("listbox")).toHaveAttribute(
      "aria-activedescendant",
      active.id,
    )
    await user.keyboard("{Enter}")

    // Then confirming the existing selection closes without applying a change
    expect(screen.queryByRole("listbox")).toBeNull()
    if (selection === null) expect(onChange).not.toHaveBeenCalled()
    else {
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange).toHaveBeenCalledWith(selection)
    }
  },
)
