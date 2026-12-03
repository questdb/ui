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
      // Then: the row under the pointer stays highlighted and active.
      expect(row()).toHaveAttribute("aria-selected", selected)
      expect(row()).toHaveAttribute("data-highlighted")
      expect(input).toHaveAttribute("aria-activedescendant", row().id)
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
        // Then: beta toggles and is the only highlighted row.
        expect(beta()).toHaveAttribute("aria-selected", String(!wasSelected))
        expect(highlightedRows()).toEqual(["beta"])
        expect(input).toHaveAttribute("aria-activedescendant", beta().id)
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

  it("toggles the clicked row with Enter, and closes once the pointer leaves", async () => {
    // Given: beta was selected and deselected under a still pointer.
    const user = userEvent.setup()
    renderList()
    const input = open()
    const beta = screen.getByRole("option", { name: "beta" })
    await user.pointer({ target: beta })
    await clickWithoutMoving(user, beta)
    await clickWithoutMoving(user, beta)
    // When
    await user.keyboard("{Enter}")
    // Then
    expect(beta).toHaveAttribute("aria-selected", "true")
    // When: with no row active, Enter closes.
    await user.pointer({ target: input })
    await user.keyboard("{Enter}")
    // Then
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(
      screen.getByRole("button", { name: "Series: gamma, beta" }),
    ).toHaveFocus()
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
  const pickerOptions = [
    { label: "disabled", value: "disabled", disabled: true },
    { label: "price", value: "price" },
    { label: "cost_actual", value: "cost_actual" },
    { label: "adjusted_price", value: "adjusted_price" },
  ]

  // A controlled multi-select, so toggles show up as aria-selected.
  const MultiPicker = ({
    onSelect,
    allowCreate,
    initial,
  }: {
    onSelect: (name: string, option: unknown) => void
    allowCreate: boolean
    initial: string[]
  }) => {
    const [selected, setSelected] = React.useState(initial)
    return (
      <SearchableSelect
        ariaLabel="Series"
        options={pickerOptions}
        value={selected.join(", ")}
        selectedValues={selected}
        allowCreate={allowCreate}
        onSelect={(name, option) => {
          onSelect(name, option)
          setSelected((current) =>
            current.includes(name)
              ? current.filter((v) => v !== name)
              : [...current, name],
          )
        }}
        onReset={() => setSelected([])}
      />
    )
  }

  // jsdom needs a viewport to render all option rows. It has no layout, so
  // the mock renders from the row a list opens on: a single-select's value
  // is the first row by default to keep every row rendered.
  const picker = ({
    multiple = true,
    allowCreate = true,
    value = "adjusted_price",
    selected = ["disabled", "price"],
  } = {}) => {
    const onSelect = vi.fn<[string, unknown], void>()
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 256, itemHeight: 32 }}
      >
        {multiple ? (
          <MultiPicker
            onSelect={onSelect}
            allowCreate={allowCreate}
            initial={selected}
          />
        ) : (
          <SearchableSelect
            ariaLabel="Series"
            options={pickerOptions}
            value={value}
            allowCreate={allowCreate}
            onSelect={onSelect}
            onReset={vi.fn()}
          />
        )}
      </VirtuosoMockContext.Provider>,
    )
    const trigger = screen.getByRole("button", {
      name: /^Series(?::|$)/,
    })
    const input = () => screen.getByRole("combobox", { name: "Series" })
    const row = (name: string) => screen.getByRole("option", { name })
    const picked = () => onSelect.mock.calls.map(([name]) => name)
    const user = userEvent.setup()
    trigger.focus()
    return { user, trigger, input, row, onSelect, picked }
  }

  it.each(["{ArrowDown}", "{ArrowUp}", "{Enter}", " "])(
    "opens with %s on the first enabled selected row, which Enter toggles",
    async (openKey) => {
      // Given
      const { user, trigger, input, row, picked } = picker()
      // When
      await user.keyboard(openKey)
      // Then
      expect(input()).toHaveFocus()
      expect(input()).toHaveAttribute("aria-activedescendant", row("price").id)
      expect(row("price")).toHaveAttribute("data-highlighted")
      // When
      await user.keyboard("{Enter}")
      // Then: the row toggles, stays active, and the list stays open.
      expect(picked()).toEqual(["price"])
      expect(row("price")).toHaveAttribute("aria-selected", "false")
      expect(input()).toHaveAttribute("aria-activedescendant", row("price").id)
      // When
      await user.keyboard("{Escape}")
      // Then
      expect(screen.queryByRole("listbox")).toBeNull()
      expect(trigger).toHaveFocus()
    },
  )

  it("toggles with Space from a keyboard open and keeps the row active", async () => {
    // Given
    const { user, input, row, picked } = picker()
    await user.keyboard("{Enter}")
    // When
    await user.keyboard(" ")
    // Then
    expect(picked()).toEqual(["price"])
    expect(row("price")).toHaveAttribute("aria-selected", "false")
    expect(row("price")).toHaveAttribute("data-highlighted")
    expect(input()).toHaveAttribute("aria-activedescendant", row("price").id)
    // When
    await user.keyboard("{ArrowDown}")
    // Then
    expect(input()).toHaveAttribute(
      "aria-activedescendant",
      row("adjusted_price").id,
    )
  })

  it("toggles an arrowed row on every Enter, as Space does", async () => {
    // Given
    const { user, row, picked } = picker()
    await user.keyboard("{Enter}{ArrowDown}")
    // When
    await user.keyboard("{Enter}")
    // Then
    expect(row("adjusted_price")).toHaveAttribute("aria-selected", "true")
    // When
    await user.keyboard("{Enter} {Enter}")
    // Then: off, on, off, and the list is still open.
    expect(picked()).toEqual([
      "adjusted_price",
      "adjusted_price",
      "adjusted_price",
      "adjusted_price",
    ])
    expect(row("adjusted_price")).toHaveAttribute("aria-selected", "false")
    expect(row("adjusted_price")).toHaveAttribute("data-highlighted")
  })

  it("toggles the active row on every Space and never types it", async () => {
    // Given
    const { user, input, row, picked } = picker()
    await user.keyboard(" ")
    // When
    await user.keyboard("   ")
    // Then: off, on, off; the row stays active and the search stays empty.
    expect(picked()).toEqual(["price", "price", "price"])
    expect(row("price")).toHaveAttribute("aria-selected", "false")
    expect(input()).toHaveAttribute("aria-activedescendant", row("price").id)
    expect(input()).toHaveValue("")
  })

  it("keeps a row picked from a search active, so Enter toggles it back", async () => {
    // Given
    const { user, input, row, picked } = picker({ allowCreate: false })
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    // When: "cost" matches one row; the search clears after the pick.
    await user.keyboard("cost{Enter}")
    // Then
    expect(input()).toHaveValue("")
    expect(row("cost_actual")).toHaveAttribute("aria-selected", "true")
    expect(input()).toHaveAttribute(
      "aria-activedescendant",
      row("cost_actual").id,
    )
    // When
    await user.keyboard("{Enter}")
    // Then
    expect(picked()).toEqual(["cost_actual", "cost_actual"])
    expect(row("cost_actual")).toHaveAttribute("aria-selected", "false")
  })

  it("toggles with Space after a still click on the clicked row", async () => {
    // Given
    const { user, input, row, picked } = picker()
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    await user.pointer({ target: row("cost_actual") })
    await user.pointer({ keys: "[MouseLeft]", target: row("cost_actual") })
    // When
    await user.keyboard(" ")
    // Then
    expect(picked()).toEqual(["cost_actual", "cost_actual"])
    expect(row("cost_actual")).toHaveAttribute("aria-selected", "false")
    expect(input()).toHaveValue("")
  })

  it("does not let a typed leading space stop Space from toggling", async () => {
    // Given: a pointer open has no active row, so Space is typed.
    const { user, input, row, picked } = picker()
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    await user.keyboard(" ")
    expect(input()).toHaveValue(" ")
    // When
    await user.keyboard("{ArrowDown} ")
    // Then: blank text is no search; Space toggles and clears it.
    expect(picked()).toEqual(["price"])
    expect(row("price")).toHaveAttribute("aria-selected", "false")
    expect(input()).toHaveValue("")
  })

  it("leaves modified Enter and Space to the shortcuts around it", async () => {
    // Given
    const { user, trigger, input, picked } = picker()
    // When: Ctrl+Shift+Enter runs a notebook, not the picker.
    await user.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}")
    // Then
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(trigger).not.toHaveAttribute("aria-expanded", "true")
    // When
    await user.keyboard("{Enter}")
    await user.keyboard("{Control>}{Enter}{/Control}{Meta>} {/Meta}")
    // Then
    expect(picked()).toEqual([])
    expect(input()).toHaveFocus()
  })

  it("ignores Enter while an IME composes", async () => {
    // Given
    const { user, input, picked } = picker()
    await user.keyboard("{Enter}")
    // When
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true })
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 })
    // Then
    expect(picked()).toEqual([])
    await user.keyboard("{Enter}")
    expect(picked()).toEqual(["price"])
  })

  it("opens a single-select on its value, and Enter keeps it", async () => {
    // Given
    const { user, trigger, input, onSelect } = picker({
      multiple: false,
      value: "cost_actual",
    })
    // When
    await user.keyboard("{ArrowDown}")
    // Then
    // The mock renders no rows around a centered row, which a browser does,
    // so check the id: cost_actual is the second row, after adjusted_price.
    expect(input()).toHaveAttribute(
      "aria-activedescendant",
      `${screen.getByRole("listbox").id}-1`,
    )
    // When
    await user.keyboard("{Enter}")
    // Then: the value is unchanged and nothing is reported.
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(trigger).toHaveFocus()
  })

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
    await user.keyboard("{Backspace}{ArrowDown}{ArrowDown}{Enter}")
    expect(trigger).toHaveFocus()
    expect(onSelect).toHaveBeenCalledWith(
      "cost_actual",
      expect.objectContaining({ value: "cost_actual" }),
    )
  })

  it("requires a decisive implicit match when creation is disabled", async () => {
    // Given
    const { user, input, row, picked } = picker({ allowCreate: false })
    await user.keyboard("{Enter}")
    // When: "pri" matches adjusted_price and price.
    await user.keyboard("pri{Enter}")
    // Then: nothing is picked; the first match is shown for a second Enter.
    expect(picked()).toEqual([])
    expect(input()).toHaveAttribute(
      "aria-activedescendant",
      row("adjusted_price").id,
    )
    // When / Then: Space inside a search is text.
    await user.keyboard(" ")
    expect(input()).toHaveValue("pri ")
    await user.keyboard("{Backspace>4/}PRICE{Enter}")
    expect(picked()).toEqual(["price"])
    await user.keyboard("pri{Enter}{Enter}cost{Enter}")
    expect(picked()).toEqual(["price", "adjusted_price", "cost_actual"])
  })

  it("lets actual pointer movement override a keyboard opening and clears it on leave or scroll", async () => {
    // Given
    const { user, trigger, input, row, picked } = picker()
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
    expect(picked()).toEqual(["cost_actual"])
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
    expect(input()).not.toHaveAttribute("aria-activedescendant")
    await user.keyboard("{Enter}")
    expect(trigger).toHaveFocus()
    expect(picked()).toEqual(["cost_actual"])
  })

  it("keeps a deselected custom name listed while open, so Space restores it", async () => {
    // Given: "typed" has no option behind it.
    const { user, input, row, picked } = picker({
      selected: ["typed", "price"],
    })
    await user.keyboard("{Enter}")
    expect(input()).toHaveAttribute("aria-activedescendant", row("typed").id)
    // When
    await user.keyboard(" ")
    // Then: the row stays, unchecked and active.
    expect(row("typed")).toHaveAttribute("aria-selected", "false")
    expect(input()).toHaveAttribute("aria-activedescendant", row("typed").id)
    // When
    await user.keyboard(" ")
    // Then
    expect(picked()).toEqual(["typed", "typed"])
    expect(row("typed")).toHaveAttribute("aria-selected", "true")
    expect(input()).toHaveValue("")
  })

  it("never moves rows under a still pointer when a custom name is clicked off", async () => {
    // Given
    const { user, row, picked } = picker({ selected: ["first", "second"] })
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    const optionNames = () =>
      screen.getAllByRole("option").map((option) => option.textContent)
    const before = optionNames()
    await user.pointer({ target: row("first") })
    // When: two still clicks on the same spot.
    await user.pointer({ keys: "[MouseLeft]", target: row("first") })
    await user.pointer({ keys: "[MouseLeft]", target: row("first") })
    // Then: both clicks hit "first", which is selected again.
    expect(optionNames()).toEqual(before)
    expect(picked()).toEqual(["first", "first"])
    expect(row("first")).toHaveAttribute("aria-selected", "true")
  })

  it("drops a deselected custom name once the picker reopens", async () => {
    // Given
    const { user, trigger, row } = picker({ selected: ["typed", "price"] })
    await user.keyboard("{Enter} {Escape}")
    expect(trigger).toHaveFocus()
    // When
    await user.keyboard("{Enter}")
    // Then
    expect(screen.queryByRole("option", { name: "typed" })).toBeNull()
    expect(row("price")).toHaveAttribute("aria-selected", "true")
  })

  it("starts arrows from a single-select's value after a pointer open", async () => {
    // Given: the list opens centered on cost_actual, the second row.
    const { user, input } = picker({ multiple: false, value: "cost_actual" })
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    expect(input()).not.toHaveAttribute("aria-activedescendant")
    const rowId = (index: number) =>
      `${screen.getByRole("listbox").id}-${index}`
    // When / Then: the first arrow lands on the value, the next moves on.
    await user.keyboard("{ArrowDown}")
    expect(input()).toHaveAttribute("aria-activedescendant", rowId(1))
    await user.keyboard("{ArrowUp}")
    expect(input()).toHaveAttribute("aria-activedescendant", rowId(0))
  })

  it("moves to the ends and by pages with Home, End, PageUp and PageDown", async () => {
    // Given: twenty rows, after the selected price.
    const many = Array.from({ length: 20 }, (_, index) => {
      const name = `c${String(index).padStart(2, "0")}`
      return { label: name, value: name }
    })
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 1000, itemHeight: 32 }}
      >
        <SearchableSelect
          ariaLabel="Series"
          options={many}
          value=""
          selectedValues={[]}
          onSelect={vi.fn()}
          onReset={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Series" }))
    const input = screen.getByRole("combobox", { name: "Series" })
    const active = () =>
      document.getElementById(input.getAttribute("aria-activedescendant") ?? "")
        ?.textContent
    // When / Then
    await user.keyboard("{End}")
    expect(active()).toBe("c19")
    await user.keyboard("{PageUp}")
    expect(active()).toBe("c11")
    await user.keyboard("{Home}")
    expect(active()).toBe("c00")
    await user.keyboard("{PageDown}")
    expect(active()).toBe("c08")
    // When: with a search, Home and End belong to the text.
    await user.keyboard("c1{Home}")
    // Then
    expect(input).not.toHaveAttribute("aria-activedescendant")
  })

  it("keeps keys working after a click on the popover's empty space", async () => {
    // Given
    const { user, input, row } = picker()
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    // When: a click on the popover padding, then on the list scroller.
    await user.click(screen.getByRole("dialog"))
    expect(input()).toHaveFocus()
    await user.click(screen.getByTestId("virtuoso-scroller"))
    // Then
    expect(input()).toHaveFocus()
    await user.keyboard("{ArrowDown}")
    expect(input()).toHaveAttribute("aria-activedescendant", row("price").id)
  })

  it("picks a name typed in another case, even when names can be added", async () => {
    // Given
    const { user, picked } = picker({ selected: [] })
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    // When: PRICE also matches adjusted_price, the first match.
    await user.keyboard("PRICE{Enter}")
    // Then
    expect(picked()).toEqual(["price"])
  })

  it("lets Escape end an IME composition without clearing or closing", async () => {
    // Given
    const { user, input } = picker()
    await user.keyboard("{Enter}")
    await user.keyboard("pr")
    // When
    fireEvent.keyDown(input(), { key: "Escape", isComposing: true })
    // Then
    expect(input()).toHaveValue("pr")
    expect(screen.getByRole("listbox")).toBeInTheDocument()
  })

  it("shows the full name of a row as its title", async () => {
    // Given
    const { user, row } = picker()
    // When
    await user.keyboard("{Enter}")
    // Then
    expect(
      within(row("adjusted_price")).getByText("adjusted_price"),
    ).toHaveAttribute("title", "adjusted_price")
  })

  it.each([
    ["multi-select", { selected: [] }, "adjusted_price"],
    ["single-select", { multiple: false, value: "" }, "adjusted_price"],
  ])(
    "starts a %s without a selection on its first row, which Enter picks",
    async (_mode, props, first) => {
      // Given
      const { user, input, row, picked } = picker(props)
      // When
      await user.keyboard("{Enter}")
      // Then
      expect(input()).toHaveAttribute("aria-activedescendant", row(first).id)
      // When
      await user.keyboard("{Enter}")
      // Then
      expect(picked()).toEqual([first])
    },
  )

  it("keeps a name added while open listed when it is deselected", async () => {
    // Given: "typed" is added from the search.
    const { user, input, row, picked } = picker({ selected: [] })
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    await user.keyboard("typed{Enter}")
    expect(row("typed")).toHaveAttribute("aria-selected", "true")
    const optionNames = () =>
      screen.getAllByRole("option").map((option) => option.textContent)
    const before = optionNames()
    await user.pointer({ target: row("typed") })
    // When: two still clicks, then Space.
    await user.pointer({ keys: "[MouseLeft]", target: row("typed") })
    await user.pointer({ keys: "[MouseLeft]", target: row("typed") })
    await user.keyboard(" ")
    // Then: every action hits "typed", which never moves.
    expect(optionNames()).toEqual(before)
    expect(picked()).toEqual(["typed", "typed", "typed", "typed"])
    expect(row("typed")).toHaveAttribute("aria-selected", "false")
    expect(input()).toHaveValue("")
  })

  it("adds the typed text on Enter when it names no row in full", async () => {
    // Given
    const { user, input, picked } = picker({ selected: [] })
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    // When: "pri" matches adjusted_price and price, and is listed to add.
    await user.keyboard("pri")
    expect(screen.getAllByRole("option")[0]).toHaveTextContent("Add “pri”")
    await user.keyboard("{Enter}")
    // Then: the listed "Add" row is what Enter does.
    expect(picked()).toEqual(["pri"])
    expect(input()).toHaveValue("")
  })

  it("never offers to add a name listed in another case", async () => {
    // Given
    const { user } = picker({ selected: [] })
    await user.click(screen.getByRole("button", { name: /^Series/ }))
    // When
    await user.keyboard("PRICE")
    // Then
    expect(screen.queryByText(/^Add /)).toBeNull()
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["adjusted_price", "price"])
  })
})
