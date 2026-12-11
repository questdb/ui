// @vitest-environment jsdom
import React from "react"
import { Provider, useDispatch, useSelector } from "react-redux"
import { createStore } from "redux"
import { renderComponent, getHook } from "../../test/component"
import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"
import { fireEvent } from "@testing-library/react"
import { useEscapeLayer } from "../../hooks/useEscapeLayer"
import rootReducer from "../../store/reducers"
import { actions, selectors } from "../../store"
import { Button } from "../Button"
import { Drawer } from "."
import { DRAWER_ESCAPE_EVENT, escapeClaimOf } from "./escapeClaim"
import { DrawerHost } from "../../scenes/Schema/TableDetailsDrawer/test/DrawerHost"
vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))

const Panels = () => {
  const dispatch = useDispatch()
  const active = useSelector(selectors.console.getActiveSidebar)
  return (
    <Drawer
      mode="side"
      title="Panel history"
      trigger={<span />}
      open={active !== null}
    >
      <Button
        onClick={() =>
          dispatch(
            actions.console.pushSidebarHistory({
              type: "tableDetails",
              payload: { tableName: "trades", kind: "table" },
            }),
          )
        }
      >
        Inspect trades
      </Button>
      <Button
        onClick={() =>
          dispatch(actions.console.pushSidebarHistory({ type: "aiChat" }))
        }
      >
        Open chat
      </Button>
      <Button
        onClick={() =>
          dispatch(actions.console.pushSidebarHistory({ type: "news" }))
        }
      >
        Open news
      </Button>
      <Button
        onClick={() =>
          dispatch(
            actions.console.pushSidebarHistory({
              type: "tableDetails",
              payload: { tableName: "prices", kind: "table" },
            }),
          )
        }
      >
        Inspect prices
      </Button>

      <div data-hook="current-panel">
        {active?.type === "tableDetails"
          ? active.payload?.tableName
          : active?.type}
      </div>
    </Drawer>
  )
}

describe("drawer history controls", () => {
  it("disables Forward after a new target replaces the forward branch", async () => {
    // Given
    const store = createStore(rootReducer)
    store.dispatch(
      actions.console.pushSidebarHistory({
        type: "tableDetails",
        payload: { tableName: "trades", kind: "table" },
      }),
    )
    renderComponent(
      <Provider store={store}>
        <DrawerHost>
          <Panels />
        </DrawerHost>
      </Provider>,
    )
    await userEvent.click(
      screen.getByRole("button", { name: "Inspect trades" }),
    )
    await userEvent.click(screen.getByRole("button", { name: "Open chat" }))
    await userEvent.click(screen.getByRole("button", { name: "Open news" }))
    expect(getHook("current-panel")).toHaveTextContent("news")
    // When
    await userEvent.click(getHook("sidebar-back-button"))
    await userEvent.click(getHook("sidebar-back-button"))
    // Then
    expect(getHook("current-panel")).toHaveTextContent("trades")
    expect(getHook("sidebar-back-button")).toBeDisabled()
    expect(getHook("sidebar-forward-button")).toBeEnabled()
    // When
    await userEvent.click(
      screen.getByRole("button", { name: "Inspect prices" }),
    )
    // Then
    expect(getHook("current-panel")).toHaveTextContent("prices")
    expect(getHook("sidebar-forward-button")).toBeDisabled()
    // When
    await userEvent.click(getHook("sidebar-back-button"))
    await userEvent.click(getHook("sidebar-forward-button"))
    // Then
    expect(getHook("current-panel")).toHaveTextContent("prices")
    expect(getHook("sidebar-forward-button")).toBeDisabled()
  })
})

describe("drawer and Escape", () => {
  const SideDrawer = ({
    claim,
    onDismiss,
    onClaimed,
  }: {
    claim: boolean
    onDismiss: () => void
    onClaimed: () => void
  }) => (
    <Drawer
      mode="side"
      title="Chat"
      trigger={<span />}
      open
      onDismiss={onDismiss}
    >
      <section
        {...escapeClaimOf(claim)}
        data-hook="waiting-card"
        ref={(node) => node?.addEventListener(DRAWER_ESCAPE_EVENT, onClaimed)}
      >
        <Button>Answer</Button>
      </section>
    </Drawer>
  )

  it("hands Escape to a card that claims it, and stays open", async () => {
    // Given a card waiting on the user, with focus in it
    const onDismiss = vi.fn()
    const onClaimed = vi.fn()
    renderComponent(
      <Provider store={createStore(rootReducer)}>
        <DrawerHost>
          <SideDrawer claim onDismiss={onDismiss} onClaimed={onClaimed} />
        </DrawerHost>
      </Provider>,
    )
    screen.getByRole("button", { name: "Answer" }).focus()

    // When
    await userEvent.keyboard("{Escape}")

    // Then
    expect(onClaimed).toHaveBeenCalledTimes(1)
    expect(onDismiss).not.toHaveBeenCalled()
  })

  it("closes on Escape when no card claims it", async () => {
    // Given
    const onDismiss = vi.fn()
    const onClaimed = vi.fn()
    renderComponent(
      <Provider store={createStore(rootReducer)}>
        <DrawerHost>
          <SideDrawer
            claim={false}
            onDismiss={onDismiss}
            onClaimed={onClaimed}
          />
        </DrawerHost>
      </Provider>,
    )
    screen.getByRole("button", { name: "Answer" }).focus()

    // When
    await userEvent.keyboard("{Escape}")

    // Then
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onClaimed).not.toHaveBeenCalled()
  })
})

const SidePanel = ({
  autoFocusInput = false,
  onDismiss,
}: {
  autoFocusInput?: boolean
  onDismiss?: () => void
}) => {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <Button data-hook="panel-toggle" onClick={() => setOpen(true)}>
        Open panel
      </Button>
      <Drawer
        mode="side"
        title="Side panel"
        withCloseButton
        trigger={<span data-hook="panel-trigger" />}
        open={open}
        onDismiss={() => {
          onDismiss?.()
          setOpen(false)
        }}
      >
        <p data-hook="panel-text">Plain text</p>
        {autoFocusInput && <input data-hook="panel-input" autoFocus />}
      </Drawer>
    </>
  )
}

const renderSidePanel = (panel: React.ReactElement) =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>
      <DrawerHost>{panel}</DrawerHost>
    </Provider>,
  )

describe("side drawer focus", () => {
  it("moves focus into the panel when it opens", async () => {
    // Given
    renderSidePanel(<SidePanel />)
    // When
    await userEvent.click(getHook("panel-toggle"))
    // Then
    expect(getHook("sidebar-close-button")).toHaveFocus()
  })

  it("keeps the focus a panel's own content took on open", async () => {
    // Given
    renderSidePanel(<SidePanel autoFocusInput />)
    // When
    await userEvent.click(getHook("panel-toggle"))
    // Then
    expect(getHook("panel-input")).toHaveFocus()
  })

  it("returns focus to the control that opened it when it closes", async () => {
    // Given a panel opened from a button, with focus moved into it
    renderSidePanel(<SidePanel />)
    await userEvent.click(getHook("panel-toggle"))
    expect(getHook("sidebar-close-button")).toHaveFocus()
    // When it is closed from inside
    await userEvent.click(getHook("sidebar-close-button"))
    // Then focus is back on the opener
    await waitFor(() => expect(getHook("panel-toggle")).toHaveFocus())
  })

  it("points the trigger's aria-controls at the open panel", async () => {
    // Given
    renderSidePanel(<SidePanel />)
    // When
    await userEvent.click(getHook("panel-toggle"))
    // Then
    // Radix puts the trigger attributes on the wrapper around `trigger`.
    const controls =
      getHook("panel-trigger").parentElement!.getAttribute("aria-controls")
    expect(controls).toBeTruthy()
    expect(document.getElementById(controls!)).toHaveAttribute("role", "dialog")
  })

  it("closes the panel before a higher-priority layer when focus is on the panel itself", async () => {
    // A click on plain text focuses the panel container (tabIndex -1).
    const cellEscape = vi.fn(() => true)
    const FocusedCell = () => {
      useEscapeLayer(true, { priority: 30, onEscape: cellEscape })
      return null
    }
    const dismiss = vi.fn()
    renderSidePanel(
      <>
        <FocusedCell />
        <SidePanel onDismiss={dismiss} />
      </>,
    )
    await userEvent.click(getHook("panel-toggle"))
    const panel = screen.getByRole("dialog")
    expect(panel).toHaveAttribute("tabindex", "-1")
    panel.focus()
    // When
    fireEvent.keyDown(panel, { key: "Escape" })
    // Then
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(cellEscape).not.toHaveBeenCalled()
  })
})
