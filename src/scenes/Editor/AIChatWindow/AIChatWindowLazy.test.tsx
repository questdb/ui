// @vitest-environment jsdom
import React from "react"
import { act, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { expect, it, vi } from "vitest"
import { renderComponent } from "../../../test/component"
import { actions, rootReducer } from "../../../store"
import { AIChatWindowLazy } from "./AIChatWindowLazy"

vi.mock("./index", () => {
  throw new TypeError("Failed to fetch dynamically imported module: /chat.js")
})

it("dismisses a failed Assistant on close and starts fresh on reopen", async () => {
  // Given an Assistant whose lazy import still fails after a retry
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  const store = createStore(rootReducer)
  renderComponent(
    <Provider store={store}>
      <AIChatWindowLazy />
    </Provider>,
  )
  act(() => {
    store.dispatch(actions.console.pushSidebarHistory({ type: "aiChat" }))
  })
  await userEvent.click(
    await screen.findByRole("button", { name: "Try again" }),
  )
  expect(screen.getByText("Something went wrong")).toBeVisible()

  // When the sidebar closes
  errors.mockClear()
  act(() => {
    store.dispatch(actions.console.closeSidebar())
  })

  // Then only reopening the Assistant triggers a new failure
  expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument()
  expect(
    screen.queryByRole("button", { name: "Try again" }),
  ).not.toBeInTheDocument()
  expect(errors).not.toHaveBeenCalled()
  act(() => {
    store.dispatch(actions.console.openSidebar())
  })
  expect(screen.getByText("Something went wrong")).toBeVisible()
  expect(errors).toHaveBeenCalledWith(
    "AIChatWindow error:",
    expect.any(Error),
    expect.anything(),
  )
})
