// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { VirtuosoMockContext } from "react-virtuoso"
import { expect, it, vi } from "vitest"
import type { ListVariable } from "../../../../../store/notebook"
import { renderComponent } from "../../../../../test/component"
import { customListOptions } from "../listOptions"
import type { NotebookVariablesState } from "../../NotebookProvider"
import type { GlobalVariablesState } from "../globals/GlobalVariablesProvider"
import { ListPicker } from "./ListPicker"
import { VariablesBar } from "./VariablesBar"

const barState = vi.hoisted(() => ({
  notebook: {} as NotebookVariablesState,
  shared: {} as GlobalVariablesState,
}))
vi.mock("../../NotebookProvider", () => ({
  useNotebookVariablesState: () => barState.notebook,
  useNotebookActions: () => ({}),
}))
vi.mock("../globals/GlobalVariablesProvider", () => ({
  useGlobalVariablesState: () => barState.shared,
  useGlobalVariablesActions: () => ({}),
}))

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

it.each(["{Enter}", "{ArrowDown}{Enter}", "click"])(
  "keeps the search usable after %j deselects a removed value and shortens the list",
  async (action) => {
    // Given eight values, plus a selected one that is no longer among them
    const user = userEvent.setup()
    const values = ["1", "2", "3", "4", "5", "6", "7", "8"]
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 352, itemHeight: 32 }}
      >
        <ListPicker
          variable={{
            ...variable,
            multi: true,
            includeAll: false,
            selected: [{ value: "9", label: "9" }],
          }}
          options={values.map((value) => ({ value, label: value }))}
          onChange={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    )
    const trigger = screen.getByRole("button", { name: "@instrument" })
    await user.click(trigger)
    await user.keyboard("9")
    const removed = await screen.findByRole("option", { selected: true })

    // When the user finds that value and deselects it
    if (action === "click") await user.click(removed)
    else await user.keyboard(action)
    expect(trigger).toHaveTextContent("None selected")

    // Then clearing the search and picking another value works from the keyboard
    expect(screen.getByRole("textbox")).toHaveFocus()
    await user.keyboard("{Backspace}")
    expect(
      (await screen.findAllByRole("option")).map((row) => row.textContent),
    ).toEqual(values)
    expect(screen.getByRole("textbox")).toHaveFocus()
    await user.keyboard("{ArrowDown}{Enter}")
    expect(trigger).toHaveTextContent(/^1$/)
  },
)

it.each([
  {
    truncated: false,
    label: "All (without NULL)",
    footer: "2 values, NULL not listed",
  },
  {
    truncated: true,
    label: "All (first 2, without NULL)",
    footer: "First 2 values, NULL not listed",
  },
])(
  "says that All leaves out the NULL of its query (cut: $truncated)",
  async ({ truncated, label, footer }) => {
    // Given a list whose query returned a NULL
    const user = userEvent.setup()
    const options = customListOptions(variable).slice(0, 2)
    renderComponent(
      <ListPicker
        variable={{ ...variable, selected: "all" }}
        options={options}
        status={{
          status: "ready",
          options,
          columns: ["n"],
          truncated,
          warnings: [],
          skippedNulls: 1,
        }}
        onChange={vi.fn()}
      />,
    )

    // When the user opens it
    const trigger = screen.getByRole("button", { name: "@instrument" })
    await user.click(trigger)

    // Then both the choice and the number of values say so
    expect(trigger.textContent).toBe(label)
    expect(screen.getByText(/values/).textContent).toBe(footer)
  },
)

it("says that a new shared list is loading until its read ends", async () => {
  // Given a shared list that another tab added, which has no state yet, while
  // the notebook waits for its values
  const user = userEvent.setup()
  const added: ListVariable = {
    ...variable,
    source: { type: "query", query: "SELECT 1" },
    includeAll: false,
    selected: [],
  }
  barState.shared = {
    variables: [added],
    listOptions: {},
    errors: {},
    waiting: [],
  }
  barState.notebook = {
    settings: {},
    listOptions: {},
    variableErrors: {},
    variablesPending: true,
  }
  const { rerender } = renderComponent(<VariablesBar />)

  // When the user opens its picker
  await user.click(screen.getByRole("button", { name: "@instrument" }))

  // Then it says so, instead of calling the list empty
  const picker = screen.getByRole("dialog", { name: "@instrument" })
  expect(picker).toHaveTextContent(/^Loading values\.\.\.$/)

  // And no longer once the read has ended without a state for the list
  barState.notebook = { ...barState.notebook, variablesPending: false }
  rerender(<VariablesBar />)
  expect(picker).toHaveTextContent(/^No values$/)
})

it("leaves out a shared variable whose name the notebook defines itself", () => {
  // Given shared lists, and after an import a list and a Fixed variable of
  // the notebook with two of their names
  const list = (name: string, label: string): ListVariable => ({
    ...variable,
    name,
    label,
  })
  barState.shared = {
    variables: ["symbol", "side", "venue"].map((name) =>
      list(name, `Shared ${name}`),
    ),
    listOptions: {},
    errors: {},
    waiting: [],
  }
  barState.notebook = {
    settings: {
      variables: [
        list("Symbol", "Own symbol"),
        { name: "side", kind: "expression", value: "'buy'" },
      ],
    },
    listOptions: {},
    variableErrors: {},
    variablesPending: false,
  }

  // When the bar shows them
  renderComponent(<VariablesBar />)

  // Then no picker changes a value that cells here do not read
  const labels = screen
    .getAllByRole("button")
    .map((picker) => picker.getAttribute("aria-label"))
  expect(labels).toEqual(["Shared venue", "Own symbol"])
})

it.each([
  { error: "table does not exist [table=gone]", waiting: [], icons: 2 },
  {
    error: "Set a time range in the toolbar first.",
    waiting: ["instrument"],
    icons: 1,
  },
])(
  "shows the error of typed values, with a mark if they are wrong: $error",
  async ({ error, waiting, icons }) => {
    // Given a shared list of typed values whose picked one has an error
    const user = userEvent.setup()
    barState.shared = {
      variables: [variable],
      listOptions: {},
      errors: { instrument: error },
      waiting,
    }
    barState.notebook = {
      settings: {},
      listOptions: {},
      variableErrors: {},
      variablesPending: false,
    }
    renderComponent(<VariablesBar />)
    const trigger = screen.getByRole("button", { name: "@instrument" })

    // When the user opens it
    await user.click(trigger)

    // Then it says why, and has a second icon only if the value is at fault
    expect(trigger.querySelectorAll("svg")).toHaveLength(icons)
    expect(screen.getByRole("dialog")).toHaveTextContent(error)
  },
)

it("clears the search on Escape without closing or committing multi-select drafts", async () => {
  // Given an open multi-select list picker with search enabled
  const user = userEvent.setup()
  const onChange = vi.fn()
  renderComponent(
    <VirtuosoMockContext.Provider
      value={{ viewportHeight: 352, itemHeight: 32 }}
    >
      <ListPicker
        variable={{ ...variable, multi: true, selected: [] }}
        options={customListOptions(variable)}
        onChange={onChange}
      />
    </VirtuosoMockContext.Provider>,
  )
  const trigger = screen.getByRole("button", { name: "@instrument" })
  await user.click(trigger)
  const search = screen.getByRole("textbox")

  // When the user filters, selects an item from search, and presses Escape
  await user.type(search, "1{Enter}")
  expect(trigger).toHaveTextContent("1")
  expect(onChange).not.toHaveBeenCalled()
  await user.keyboard("{Escape}")

  // Then the search clears with focus preserved and the popover stays open without committing
  expect(screen.getByRole("dialog")).toBeInTheDocument()
  expect(search).toHaveValue("")
  expect(search).toHaveFocus()
  expect(onChange).not.toHaveBeenCalled()

  // When the user filters again, clicks an option to focus the list, and presses Escape
  await user.type(search, "2")
  await user.click(await screen.findByRole("option", { name: "2" }))
  expect(trigger).toHaveTextContent("1, 2")
  await user.keyboard("{Escape}")

  // Then the search clears, focus returns to search, and the popover still stays open
  expect(screen.getByRole("dialog")).toBeInTheDocument()
  expect(search).toHaveValue("")
  expect(search).toHaveFocus()
  expect(onChange).not.toHaveBeenCalled()

  // When Escape is pressed again with an empty search
  await user.keyboard("{Escape}")

  // Then the popover closes and commits the full multi-select draft
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(onChange).toHaveBeenCalledTimes(1)
  expect(onChange).toHaveBeenCalledWith([
    { value: "1", label: "1" },
    { value: "2", label: "2" },
  ])
})

it("exposes full trigger and option labels via title, including stale markers", async () => {
  // Given a list with long shared-prefix options and a long stale selection
  const user = userEvent.setup()
  const currentLabel =
    "us-east-1-production-primary-order-matching-engine-alpha"
  const staleLabel = "us-east-1-production-primary-order-matching-engine-legacy"
  renderComponent(
    <VirtuosoMockContext.Provider
      value={{ viewportHeight: 352, itemHeight: 32 }}
    >
      <ListPicker
        variable={{
          ...variable,
          multi: true,
          includeAll: true,
          selected: [
            { value: "alpha", label: currentLabel },
            { value: "legacy", label: staleLabel },
          ],
        }}
        options={[{ value: "alpha", label: currentLabel }]}
        onChange={vi.fn()}
      />
    </VirtuosoMockContext.Provider>,
  )

  // When the user inspects the trigger and opens the options list
  const trigger = screen.getByRole("button", { name: "@instrument" })
  expect(trigger).toHaveAttribute("title", `${currentLabel}, ${staleLabel}`)
  await user.click(trigger)

  // Then every option label carries a title matching its full visible text
  const allOption = await screen.findByRole("option", { name: "All" })
  const currentOption = screen.getByRole("option", { name: currentLabel })
  const staleOption = screen.getByRole("option", {
    name: `${staleLabel} (not in current values)`,
  })
  expect(allOption.querySelector("[title]")).toHaveAttribute("title", "All")
  expect(currentOption.querySelector("[title]")).toHaveAttribute(
    "title",
    currentLabel,
  )
  expect(staleOption.querySelector("[title]")).toHaveAttribute(
    "title",
    `${staleLabel} (not in current values)`,
  )
})
