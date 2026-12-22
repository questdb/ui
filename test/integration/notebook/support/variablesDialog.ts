import { fireEvent, waitFor, within } from "@testing-library/react"

const byHook = (hook: string) =>
  document.querySelector<HTMLElement>(`[data-hook="${hook}"]`)

/** Sets an expression variable in the Variables dialog and applies it. */
export const applyInVariablesDialog = async (name: string, value: string) => {
  fireEvent.click(byHook("notebook-variables")!)
  const dialog = await waitFor(() => {
    const found = byHook("variables-dialog")
    if (!found) throw new Error("the Variables dialog is not open")
    return found
  })
  fireEvent.click(within(dialog).getByText(`@${name}`))
  fireEvent.change(within(dialog).getByLabelText("Value"), {
    target: { value },
  })
  fireEvent.click(byHook("variables-apply")!)
  await waitFor(() => {
    if (byHook("variables-dialog")) throw new Error("the dialog is still open")
  })
}
