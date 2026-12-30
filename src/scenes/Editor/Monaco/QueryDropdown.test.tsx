// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { renderComponent, getHook } from "../../../test/component"
import { QueryDropdown } from "./QueryDropdown"
import type { Request } from "./utils"
import {
  SERVER_DEFAULT_TIMEOUT,
  setDefaultQueryTimeoutMs,
} from "../../../utils/queryTimeout"

const showMenu = (queries: Partial<Request>[]) => {
  const onRunQuery = vi.fn()
  const onRunQueryWithTimeout = vi.fn()
  const onExplainQuery = vi.fn()
  const menu = (items: Partial<Request>[]) => (
    <QueryDropdown
      open
      onOpenChange={vi.fn()}
      positionRef={{ current: null }}
      queriesRef={{ current: items as Request[] }}
      isContextMenuRef={{ current: true }}
      isAIDropdownRef={{ current: false }}
      onRunQuery={onRunQuery}
      onRunQueryWithTimeout={onRunQueryWithTimeout}
      onExplainQuery={onExplainQuery}
      onCopyQueryLink={vi.fn()}
      onAskAIRef={{ current: vi.fn() }}
    />
  )
  const view = renderComponent(menu(queries))
  return {
    onRunQuery,
    onRunQueryWithTimeout,
    onExplainQuery,
    changeQueries: (items: Partial<Request>[]) => view.rerender(menu(items)),
  }
}

describe("query menu", () => {
  it("groups context actions by query for more than two statements", async () => {
    // Given
    const queries = [
      { query: "select 11" },
      { query: "select 22" },
      { query: "select 33" },
    ]
    const { onRunQuery } = showMenu(queries)
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["select 11", "select 22", "select 33"])
    // When
    await userEvent
      .setup()
      .click(screen.getByRole("menuitem", { name: "select 22" }))
    expect(getHook("dropdown-item-run-with-timeout-1")).toHaveTextContent(
      "Run with timeout",
    )
    expect(getHook("dropdown-item-explain-query-1")).toHaveTextContent(
      "Get query plan",
    )
    expect(getHook("dropdown-item-copy-query-link-1")).toHaveTextContent(
      "Copy link",
    )
    fireEvent.click(getHook("dropdown-item-run-query-1"))
    // Then
    expect(onRunQuery).toHaveBeenCalledTimes(1)
    expect(onRunQuery).toHaveBeenCalledWith(queries[1])
  })
  it("identifies the full query as the link target in a selection submenu", async () => {
    // Given a glyph with a selected fragment and two more statements
    showMenu([
      {
        query: "select 1, 2",
        selection: { queryText: "select 1", startOffset: 0, endOffset: 8 },
      },
      { query: "select 3" },
      { query: "select 4" },
    ])

    // When the user opens the fragment's actions
    await userEvent
      .setup()
      .click(screen.getByRole("menuitem", { name: "select 1" }))

    // Then Copy link makes clear that it includes the rest of the statement
    expect(getHook("dropdown-item-copy-query-link-0")).toHaveTextContent(
      "Copy link to full query",
    )
  })

  it("uses the selected SQL for run and explain labels and preserves the full request", () => {
    // Given
    const selected = "select md5(concat('1', x)) as md from long_sequence(100)"
    const query = {
      query: `create table long_seq as (\n${selected}\n);`,
      selection: { queryText: selected },
    } as Request
    const { onRunQuery, onExplainQuery, changeQueries } = showMenu([
      { query: query.query },
    ])
    expect(getHook("dropdown-item-run-query")).toHaveTextContent(
      'Run "create table long_seq as (',
    )
    expect(getHook("dropdown-item-get-query-plan")).toHaveTextContent(
      'Get query plan for "create table long_seq as (',
    )
    // When
    changeQueries([query])
    // Then
    expect(getHook("dropdown-item-run-query")).toHaveTextContent(
      "Run \"select md5(concat('1', x)) as ...\"",
    )
    expect(getHook("dropdown-item-get-query-plan")).toHaveTextContent(
      "Get query plan for \"select md5(concat('1', x)) as ...\"",
    )
    expect(getHook("dropdown-item-copy-query-link")).toHaveTextContent(
      'Copy link to "create table long_seq as (',
    )
    // When
    fireEvent.click(getHook("dropdown-item-run-query"))
    fireEvent.click(getHook("dropdown-item-get-query-plan"))
    // Then
    expect(onRunQuery).toHaveBeenCalledTimes(1)
    expect(onRunQuery).toHaveBeenCalledWith(query)
    expect(onExplainQuery).toHaveBeenCalledTimes(1)
    expect(onExplainQuery).toHaveBeenCalledWith(query)
  })
})

describe("run with timeout", () => {
  const openTimeoutOptions = async (dataHook: string) => {
    await userEvent.setup().click(getHook(dataHook))
    await screen.findByText("30m")
  }

  const enterCustomTimeout = (text: string) =>
    fireEvent.change(getHook("run-with-timeout-custom-input"), {
      target: { value: text },
    })

  it("runs the chosen query with a preset timeout", async () => {
    // Given a glyph menu for two queries on one line
    const queries = [{ query: "select 1" }, { query: "select 2" }]
    const { onRunQueryWithTimeout, onRunQuery } = showMenu(queries)

    // When the user runs the second query with a 30 minute timeout
    await openTimeoutOptions("dropdown-item-run-with-timeout-1")
    fireEvent.click(screen.getByText("30m"))

    // Then only that query runs, with that timeout
    expect(onRunQueryWithTimeout).toHaveBeenCalledWith(queries[1], 1_800_000)
    expect(onRunQuery).not.toHaveBeenCalled()
  })

  it("runs with a custom timeout in milliseconds", async () => {
    // Given a glyph menu for one query
    const queries = [{ query: "select 1" }]
    const { onRunQueryWithTimeout } = showMenu(queries)

    // When the user enters 7200000 ms and presses Enter
    await openTimeoutOptions("dropdown-item-run-with-timeout")
    enterCustomTimeout("7200000")
    fireEvent.keyDown(getHook("run-with-timeout-custom-input"), {
      key: "Enter",
    })

    // Then the query runs with a two hour timeout
    expect(onRunQueryWithTimeout).toHaveBeenCalledWith(queries[0], 7_200_000)
  })

  it("does not run with a custom timeout outside the allowed range", async () => {
    // Given a glyph menu for one query
    const { onRunQueryWithTimeout } = showMenu([{ query: "select 1" }])

    // When the user enters 0 ms and selects Run
    await openTimeoutOptions("dropdown-item-run-with-timeout")
    enterCustomTimeout("0")
    fireEvent.click(getHook("run-with-timeout-custom-run"))

    // Then the query does not run and the user sees the allowed range
    expect(onRunQueryWithTimeout).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Enter whole milliseconds from 1 to 2147483647",
    )
  })

  it("offers the server default only while an editor default is set", async () => {
    // Given an editor default timeout of 5 minutes
    act(() => setDefaultQueryTimeoutMs(300_000))
    const queries = [{ query: "select 1" }]
    const { onRunQueryWithTimeout } = showMenu(queries)

    // When the user runs the query with the server default
    await openTimeoutOptions("dropdown-item-run-with-timeout")
    fireEvent.click(getHook("run-with-timeout-server-default"))

    // Then the run skips the editor default
    expect(onRunQueryWithTimeout).toHaveBeenCalledWith(
      queries[0],
      SERVER_DEFAULT_TIMEOUT,
    )
  })

  it("hides the server default without an editor default", async () => {
    // Given no editor default timeout
    showMenu([{ query: "select 1" }])

    // When the user opens the timeout options
    await openTimeoutOptions("dropdown-item-run-with-timeout")

    // Then the menu has no server default option
    expect(screen.queryByText("Server default")).not.toBeInTheDocument()
  })

  it("keeps custom controls outside menu roles and supports keyboard editing and navigation", async () => {
    // Given the Run with timeout submenu is open
    const user = userEvent.setup()
    showMenu([{ query: "select 1" }])
    await openTimeoutOptions("dropdown-item-run-with-timeout")
    const dialog = getHook("dropdown-item-run-with-timeout-options")
    const input = getHook("run-with-timeout-custom-input")
    const runButton = getHook("run-with-timeout-custom-run")

    // Then the submenu is a dialog whose custom controls sit outside role="menu"
    expect(dialog).toHaveAttribute("role", "dialog")
    expect(dialog).not.toHaveAttribute("aria-orientation")
    expect(input.closest('[role="menu"]')).toBeNull()
    expect(runButton.closest('[role="menu"]')).toBeNull()

    // When typing and pressing Home, End, and Space in the custom input
    await user.click(input)
    await user.type(input, "12345")
    await user.keyboard("{Home}{End} ")

    // Then focus stays in the input and Space reaches the field value
    expect(input).toHaveFocus()
    expect(input).toHaveValue("12345 ")

    // When navigating between input, Run button, and presets by keyboard
    await user.keyboard("{Tab}")
    expect(runButton).toHaveFocus()
    await user.keyboard("{Shift>}{Tab}{/Shift}")
    expect(input).toHaveFocus()
    await user.keyboard("{Tab}{ArrowUp}")
    expect(screen.getByRole("menuitem", { name: "1h" })).toHaveFocus()
    await user.keyboard("{ArrowDown}")
    expect(input).toHaveFocus()
    await user.keyboard("{Tab}{Home}")
    expect(screen.getByRole("menuitem", { name: "5m" })).toHaveFocus()

    // When submitting an invalid custom value via the Run button
    await user.clear(input)
    await user.type(input, "0")
    await user.click(runButton)

    // Then the alert sits outside role="menu" and focus returns to the input
    expect(screen.getByRole("alert").closest('[role="menu"]')).toBeNull()
    expect(input).toHaveFocus()
  })

  it("keeps focus in custom input across preset hover and forwards Tab from the dialog container", async () => {
    // Given the Run with timeout submenu is open for one query
    const user = userEvent.setup()
    const queries = [{ query: "select 1" }]
    const { onRunQueryWithTimeout } = showMenu(queries)
    await openTimeoutOptions("dropdown-item-run-with-timeout")
    const dialog = getHook("dropdown-item-run-with-timeout-options")
    const input = getHook("run-with-timeout-custom-input")
    const runButton = getHook("run-with-timeout-custom-run")
    const preset30m = screen.getByRole("menuitem", { name: "30m" })

    // When the user types in Custom (ms), hovers a preset, slides back, and submits
    await user.click(input)
    await user.type(input, "12")
    const idleBackground = getComputedStyle(preset30m).backgroundColor
    await user.hover(preset30m)
    expect(input).toHaveFocus()
    expect(getComputedStyle(preset30m).backgroundColor).not.toBe(idleBackground)
    await user.hover(input)
    expect(input).toHaveFocus()
    expect(getComputedStyle(preset30m).backgroundColor).toBe(idleBackground)
    await user.type(input, "345{Enter}")

    // Then the custom duration runs rather than the hovered preset
    expect(onRunQueryWithTimeout).toHaveBeenCalledWith(queries[0], 12_345)

    // When focus lands on the dialog container, Tab and Shift+Tab reach custom controls
    await user.click(dialog)
    expect(dialog).toHaveFocus()
    await user.keyboard("{Tab}")
    expect(input).toHaveFocus()
    await user.click(dialog)
    expect(dialog).toHaveFocus()
    await user.keyboard("{Shift>}{Tab}{/Shift}")
    expect(runButton).toHaveFocus()
  })
})
