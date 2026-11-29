// @vitest-environment jsdom
import React from "react"
import { fireEvent, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { VirtuosoMockContext } from "react-virtuoso"
import { renderComponent } from "../../test/component"
import { SelectMenuControl } from "../SelectMenu"
import { SearchableSelect } from "."

const options = [
  { label: "price", value: "price" },
  { label: "amount", value: "amount" },
]

const open = () => {
  fireEvent.click(screen.getByRole("button", { name: /^Series(?::|$)/ }))
  return screen.getByRole("combobox", { name: "Series" })
}

describe("SearchableSelect without creating options", () => {
  it("never offers the typed name and only picks listed options", () => {
    // Given
    const onSelect = vi.fn()
    renderComponent(
      <SearchableSelect
        ariaLabel="Series"
        options={options}
        value="None selected"
        selectedValues={[]}
        allowCreate={false}
        onSelect={onSelect}
        onReset={vi.fn()}
      />,
    )
    const input = open()
    // When
    fireEvent.change(input, { target: { value: "volume" } })
    fireEvent.keyDown(input, { key: "Enter" })
    // Then
    expect(screen.queryByText(/Add “volume”/)).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent(
      "No options matched the filter",
    )
    expect(onSelect).not.toHaveBeenCalled()
    expect(input).not.toHaveAttribute(
      "placeholder",
      expect.stringContaining("Enter to add"),
    )
  })

  it("picks the matching option on Enter", () => {
    // Given
    const onSelect = vi.fn()
    renderComponent(
      <SearchableSelect
        ariaLabel="Series"
        options={options}
        value="None selected"
        selectedValues={[]}
        allowCreate={false}
        onSelect={onSelect}
        onReset={vi.fn()}
      />,
    )
    const input = open()
    // When
    fireEvent.change(input, { target: { value: "amo" } })
    fireEvent.keyDown(input, { key: "Enter" })
    // Then
    expect(onSelect).toHaveBeenCalledWith("amount", options[1])
  })
})

describe("SearchableSelect selection order", () => {
  const columns = [
    { label: "alpha", value: "alpha" },
    { label: "beta", value: "beta" },
    { label: "gamma", value: "gamma" },
    { label: "delta", value: "delta" },
  ]

  const optionLabels = () =>
    screen.getAllByRole("option").map((option) => option.textContent)

  const Multi = () => {
    const [selected, setSelected] = React.useState(["gamma"])
    return (
      <SearchableSelect
        ariaLabel="Series"
        options={columns}
        value={selected.join(", ")}
        selectedValues={selected}
        onSelect={(name) =>
          setSelected((current) =>
            current.includes(name)
              ? current.filter((v) => v !== name)
              : [...current, name],
          )
        }
        onReset={() => setSelected([])}
      />
    )
  }

  // jsdom has no layout; give Virtuoso a viewport so it renders every row.
  const renderList = () =>
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 1000, itemHeight: 32 }}
      >
        <Multi />
      </VirtuosoMockContext.Provider>,
    )

  it("lists the selection first and keeps the order while open", () => {
    // Given
    renderList()
    // When
    open()
    // Then
    expect(optionLabels()).toEqual(["gamma", "alpha", "beta", "delta"])

    // When
    fireEvent.click(screen.getByRole("option", { name: "beta" }))
    fireEvent.click(screen.getByRole("option", { name: "gamma" }))
    // Then
    expect(optionLabels()).toEqual(["gamma", "alpha", "beta", "delta"])
    expect(screen.getByRole("option", { name: "gamma" })).toHaveAttribute(
      "aria-selected",
      "false",
    )
  })

  it("continues to the next row after a keyboard toggle", () => {
    // Given: gamma is pinned at the top of the open list.
    renderList()
    const input = open()

    // When
    for (const key of ["ArrowDown", "Enter", "ArrowDown", "Enter"]) {
      fireEvent.keyDown(input, { key })
    }

    // Then: toggle gamma off and move on to alpha, rather than toggling gamma twice.
    expect(screen.getByRole("option", { name: "gamma" })).toHaveAttribute(
      "aria-selected",
      "false",
    )
    expect(screen.getByRole("option", { name: "alpha" })).toHaveAttribute(
      "aria-selected",
      "true",
    )
  })

  it.each([
    ["deselects", "gamma", "false"],
    ["selects", "beta", "true"],
  ])(
    "keeps the highlight under a still pointer after a click %s the row",
    async (_toggle, name, selected) => {
      // Given
      const user = userEvent.setup()
      renderList()
      const input = open()
      const row = () => screen.getByRole("option", { name })
      await user.pointer({ target: row() })
      // When: a still mouse presses and releases without moving.
      await user.pointer({ keys: "[MouseLeft]", target: row() })
      // Then: the row under the pointer stays highlighted, but Enter would
      // close rather than toggle it back.
      expect(row()).toHaveAttribute("aria-selected", selected)
      expect(row()).toHaveAttribute("data-highlighted")
      expect(input).not.toHaveAttribute("aria-activedescendant")
      await user.pointer({ target: input })
      expect(row()).not.toHaveAttribute("data-highlighted")
    },
  )

  const highlightedRows = () =>
    screen
      .getAllByRole("option")
      .filter((option) => option.hasAttribute("data-highlighted"))
      .map((option) => option.textContent)

  type User = ReturnType<typeof userEvent.setup>
  const clickWithoutMoving = (user: User, target: HTMLElement) =>
    user.pointer({ keys: "[MouseLeft]", target })

  // Every origin the active row can have while the pointer rests on beta.
  it.each<[string, (user: User, beta: HTMLElement) => Promise<void> | void]>([
    ["hovered", () => undefined],
    ["clicked", (user, beta) => clickWithoutMoving(user, beta)],
    ["arrowed past", (user) => user.keyboard("{ArrowDown}")],
    ["toggled with Enter", (user) => user.keyboard("{Enter}")],
    [
      "scrolled",
      () => {
        fireEvent.scroll(screen.getByTestId("virtuoso-scroller"))
      },
    ],
  ])(
    "keeps a row highlighted under a still pointer through repeated clicks once %s",
    async (_origin, settle) => {
      // Given: the pointer rests on beta.
      const user = userEvent.setup()
      renderList()
      const input = open()
      const beta = () => screen.getByRole("option", { name: "beta" })
      await user.pointer({ target: beta() })
      await settle(user, beta())
      for (let click = 1; click <= 3; click++) {
        const wasSelected = beta().getAttribute("aria-selected") === "true"
        // When: a still mouse presses and releases again.
        await clickWithoutMoving(user, beta())
        // Then: beta toggles and is the only highlighted row, which Enter
        // would not toggle back.
        expect(beta()).toHaveAttribute("aria-selected", String(!wasSelected))
        expect(highlightedRows()).toEqual(["beta"])
        expect(input).not.toHaveAttribute("aria-activedescendant")
      }
      await user.pointer({ target: input })
      expect(highlightedRows()).toEqual([])
    },
  )

  it.each([
    ["{ArrowDown}", "delta"],
    ["{ArrowUp}", "alpha"],
    ["a", null],
  ])(
    "after repeated still clicks on a row, %s moves the highlight to %s",
    async (keys, next) => {
      // Given: beta was selected and deselected under a still pointer.
      const user = userEvent.setup()
      renderList()
      const input = open()
      const beta = screen.getByRole("option", { name: "beta" })
      await user.pointer({ target: beta })
      await clickWithoutMoving(user, beta)
      await clickWithoutMoving(user, beta)
      // When
      await user.keyboard(keys)
      // Then: arrows resume from beta; typing a query drops the highlight.
      expect(highlightedRows()).toEqual(next ? [next] : [])
      if (next) {
        expect(input).toHaveAttribute(
          "aria-activedescendant",
          screen.getByRole("option", { name: next }).id,
        )
      } else {
        expect(input).not.toHaveAttribute("aria-activedescendant")
      }
      expect(screen.getByRole("option", { name: "beta" })).toHaveAttribute(
        "aria-selected",
        "false",
      )
    },
  )

  it("closes on Enter after repeated still clicks without toggling the row back", async () => {
    // Given: beta was selected and deselected under a still pointer.
    const user = userEvent.setup()
    renderList()
    open()
    const beta = screen.getByRole("option", { name: "beta" })
    await user.pointer({ target: beta })
    await clickWithoutMoving(user, beta)
    await clickWithoutMoving(user, beta)
    // When
    await user.keyboard("{Enter}")
    // Then: only gamma stays selected.
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(screen.getByRole("button", { name: "Series: gamma" })).toHaveFocus()
  })

  it("pins the new selection when reopened", () => {
    // Given
    renderList()
    const input = open()
    fireEvent.click(screen.getByRole("option", { name: "delta" }))
    // When
    fireEvent.keyDown(input, { key: "Escape" })
    open()
    // Then
    expect(optionLabels()).toEqual(["gamma", "delta", "alpha", "beta"])
  })

  it("lists matches in alphabetical order while searching", () => {
    // Given
    renderList()
    const input = open()
    // When
    fireEvent.change(input, { target: { value: "a" } })
    // Then
    expect(optionLabels()).toEqual([
      "Add “a”",
      "alpha",
      "beta",
      "delta",
      "gamma",
    ])
  })
})

describe("SearchableSelect trigger", () => {
  const labelSize = (name: string, text: string) =>
    getComputedStyle(
      within(screen.getByRole("button", { name })).getByText(text),
    ).fontSize

  it.each([undefined, "1.4rem"])(
    "sizes its label like SelectMenuControl given labelFontSize %s",
    (labelFontSize) => {
      // Given: both pickers share forms such as the chart settings.
      renderComponent(
        <>
          <SelectMenuControl
            name="type"
            ariaLabel="Type"
            value="line"
            options={[{ label: "Line", value: "line" }]}
            onValueChange={vi.fn()}
            labelFontSize={labelFontSize}
          />
          <SearchableSelect
            ariaLabel="Series"
            options={options}
            value="price"
            onSelect={vi.fn()}
            onReset={vi.fn()}
            labelFontSize={labelFontSize}
          />
        </>,
      )
      // When
      const sizes = [
        labelSize("Type: Line", "Line"),
        labelSize("Series: price", "price"),
      ]
      // Then: SelectMenuControl's default is 1.3rem.
      const expected = labelFontSize ?? "1.3rem"
      expect(sizes).toEqual([expected, expected])
    },
  )
})

describe("SearchableSelect keyboard and pointer interaction", () => {
  // jsdom needs a viewport to render all option rows.
  const picker = ({ multiple = true, allowCreate = true } = {}) => {
    const onSelect = vi.fn()
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 256, itemHeight: 32 }}
      >
        <SearchableSelect
          ariaLabel="Series"
          options={[
            { label: "disabled", value: "disabled", disabled: true },
            { label: "price", value: "price" },
            { label: "cost_actual", value: "cost_actual" },
            { label: "adjusted_price", value: "adjusted_price" },
          ]}
          value={multiple ? "disabled, price" : "price"}
          selectedValues={multiple ? ["disabled", "price"] : undefined}
          allowCreate={allowCreate}
          onSelect={onSelect}
          onReset={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    )
    const trigger = screen.getByRole("button", {
      name: /^Series(?::|$)/,
    })
    const input = () => screen.getByRole("combobox", { name: "Series" })
    const row = (name: string) => screen.getByRole("option", { name })
    const user = userEvent.setup()
    trigger.focus()
    return { user, trigger, input, row, onSelect }
  }

  it.each([
    ["{ArrowDown}", "{Enter}"],
    ["{Enter}", "{Enter}"],
    [" ", " "],
  ])(
    "opens with %s and toggles with %s from the first enabled pinned row",
    async (openKey, pickKey) => {
      // Given
      const { user, input, row, onSelect } = picker()
      // When / Then
      await user.keyboard(openKey)
      expect(input()).toHaveFocus()
      expect(input()).toHaveAttribute("aria-activedescendant", row("price").id)
      await user.keyboard(pickKey)
      expect(onSelect).toHaveBeenCalledOnce()
      expect(onSelect).toHaveBeenCalledWith(
        "price",
        expect.objectContaining({ value: "price" }),
      )
      expect(input()).not.toHaveAttribute("aria-activedescendant")
      await user.keyboard("{ArrowDown}")
      expect(input()).toHaveAttribute(
        "aria-activedescendant",
        row("adjusted_price").id,
      )
    },
  )

  it("closes a single-select on a still click of the hovered row", async () => {
    // Given
    const { user, trigger, row, onSelect } = picker({ multiple: false })
    await user.keyboard("{Enter}")
    await user.pointer({ target: row("cost_actual") })
    // When
    await user.pointer({ keys: "[MouseLeft]", target: row("cost_actual") })
    // Then
    expect(onSelect).toHaveBeenCalledOnce()
    expect(onSelect).toHaveBeenCalledWith(
      "cost_actual",
      expect.objectContaining({ value: "cost_actual" }),
    )
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it("navigates a single-select on opening but leaves Space available for typing", async () => {
    // Given
    const { user, trigger, input, row, onSelect } = picker({ multiple: false })
    // When / Then
    await user.keyboard("{ArrowDown}")
    expect(input()).toHaveFocus()
    expect(input()).toHaveAttribute(
      "aria-activedescendant",
      row("adjusted_price").id,
    )
    await user.keyboard(" ")
    expect(input()).toHaveValue(" ")
    expect(onSelect).not.toHaveBeenCalled()
    await user.keyboard("{Backspace}{ArrowDown}{Enter}")
    expect(trigger).toHaveFocus()
    expect(onSelect).toHaveBeenCalledWith(
      "adjusted_price",
      expect.objectContaining({ value: "adjusted_price" }),
    )
  })

  it("requires a decisive implicit match when creation is disabled and respects IME", async () => {
    // Given
    const { user, input, onSelect } = picker({ allowCreate: false })
    await user.keyboard("{Enter}")
    // When / Then
    await user.keyboard("pri{Enter}")
    expect(onSelect).not.toHaveBeenCalled()
    await user.keyboard(" ")
    expect(input()).toHaveValue("pri ")
    await user.keyboard("{Backspace>4/}PRICE")
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true })
    expect(onSelect).not.toHaveBeenCalled()
    await user.keyboard("{Enter}")
    expect(onSelect.mock.calls.map(([name]) => name)).toEqual(["price"])
    await user.keyboard("pri{ArrowDown}{Enter}cost{Enter}")
    expect(onSelect.mock.calls.map(([name]) => name)).toEqual([
      "price",
      "adjusted_price",
      "cost_actual",
    ])
  })

  it("lets actual pointer movement override a keyboard opening and clears it on leave or scroll", async () => {
    // Given
    const { user, trigger, input, row, onSelect } = picker()
    await user.keyboard("{Enter}")
    // When: an incidental boundary event isn't pointer intent.
    fireEvent.pointerOver(row("cost_actual"), { pointerType: "mouse" })
    expect(input()).toHaveAttribute("aria-activedescendant", row("price").id)
    await user.pointer({ target: row("cost_actual") })
    expect(input()).toHaveAttribute(
      "aria-activedescendant",
      row("cost_actual").id,
    )
    await user.keyboard("{Enter}")
    // Then
    expect(onSelect.mock.calls.map(([name]) => name)).toEqual(["cost_actual"])
    await user.pointer({ target: input() })
    expect(input()).not.toHaveAttribute("aria-activedescendant")
    await user.pointer({ target: row("price") })
    await user.keyboard("{ArrowDown}")
    await user.pointer({ target: input() })
    expect(input()).toHaveAttribute(
      "aria-activedescendant",
      row("adjusted_price").id,
    )
    await user.pointer({ target: row("price") })
    fireEvent.scroll(screen.getByTestId("virtuoso-scroller"))
    await user.keyboard("{Enter}")
    expect(trigger).toHaveFocus()
    expect(onSelect).toHaveBeenCalledOnce()
  })
})
