// @vitest-environment jsdom
import React, { act } from "react"
import { fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import { Button } from "../Button"
import { Dialog } from "../Dialog"
import { Popover } from "../Popover"
import { Tooltip } from "../Tooltip"
import { ToastContainer, toast } from "."

describe("ToastContainer", () => {
  // Alt+T adds an editor tab; pressed elsewhere it must not move focus.
  it("leaves focus where it is on Alt+T while a toast is shown", async () => {
    renderComponent(
      <>
        <textarea aria-label="cell" />
        <ToastContainer />
      </>,
    )
    const cell = document.querySelector("textarea") as HTMLTextAreaElement
    cell.focus()
    act(() => {
      toast.success("Copied to clipboard")
    })
    await waitFor(() =>
      expect(document.querySelector(".Toastify__toast")).not.toBeNull(),
    )

    fireEvent.keyDown(cell, { key: "t", code: "KeyT", altKey: true })

    expect(document.activeElement).toBe(cell)
  })

  it("takes a press on a toast without closing the dialog and popover that are open", async () => {
    // Given a dialog that asks to close on any press or focus outside it, with
    // a popover open in it. Only the stylesheet lets a toast take the pointer.
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    const EditorDialog = () => {
      const [open, setOpen] = React.useState(true)
      return (
        <Dialog.Root open={open} onOpenChange={setOpen}>
          <Dialog.Content onInteractOutside={() => setOpen(false)}>
            <Dialog.Title>Edit</Dialog.Title>
            <Popover trigger={<Button>Values</Button>}>
              <input aria-label="Search" />
            </Popover>
          </Dialog.Content>
        </Dialog.Root>
      )
    }
    renderComponent(
      <>
        <ToastContainer />
        <EditorDialog />
      </>,
    )
    await user.click(screen.getByRole("button", { name: "Values" }))
    const search = screen.getByRole("textbox", { name: "Search" })
    await user.click(search)
    const onClose = vi.fn()
    act(() => {
      toast.error("Could not import", { onClose })
    })

    // When the user dismisses a toast with its button
    await user.click(await screen.findByRole("button", { name: "close" }))

    // Then only the toast closes, and the focus stays
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(search).toHaveFocus()
    expect(screen.getByText("Edit")).toBeInTheDocument()

    // And a press beside the dialog still closes both
    await user.click(document.body)
    expect(search).not.toBeInTheDocument()
    expect(screen.queryByText("Edit")).toBeNull()
  })

  it("allows selecting text in a toast when no dismissable overlay is open", async () => {
    // Given a persistent toast with only non-dismissable elements present
    const user = userEvent.setup()
    window.getSelection()?.removeAllRanges()
    renderComponent(
      <>
        <div role="dialog" aria-label="Docked panel">
          Side panel
        </div>
        <Tooltip open content="Hint">
          <Button>Info</Button>
        </Tooltip>
        <ToastContainer />
      </>,
    )
    const message = "Could not download query result"
    act(() => {
      toast.error(message, { autoClose: false, closeOnClick: false })
    })
    const text = await screen.findByText(message)

    // When the user selects the toast text
    await user.tripleClick(text)

    // Then the toast text is selected
    expect(window.getSelection()?.toString()).toBe(message)
  })

  it("does not announce the Alt+T shortcut", () => {
    renderComponent(<ToastContainer />)

    expect(document.querySelector("section.Toastify")).toHaveAttribute(
      "aria-label",
      "Notifications",
    )
  })
})
