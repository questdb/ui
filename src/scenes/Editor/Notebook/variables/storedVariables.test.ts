import { describe, expect, it } from "vitest"
import type { ListVariable, NotebookVariable } from "../../../../store/notebook"
import { expressions } from "../../../../test/variables"
import { withPickedValue } from "./storedVariables"

const list: ListVariable = {
  kind: "list",
  name: "side",
  source: { type: "custom", entries: "1,2" },
  selected: "all",
  all: { mode: "list" },
  includeAll: true,
  multi: false,
  sort: "none",
  valueAuthored: true,
}
const selected = [{ value: "1", label: "1" }]
const pickedInList = { ...list, selected, valueAuthored: undefined }

describe("withPickedValue", () => {
  it("rebases just the selection and clears its authored flag on a peer's list", () => {
    // Given a list with an authored value and newer display settings
    const stored: ListVariable = {
      ...list,
      label: "Side",
      description: "Pick one",
      sort: "alphaAsc",
    }

    // When a click replaces the selected value
    const next = withPickedValue(stored, pickedInList)

    // Then the display settings stay and the new selection is not authored
    expect(next).toEqual({ ...stored, selected, valueAuthored: undefined })
  })

  it.each<[string, NotebookVariable, NotebookVariable]>([
    ["renamed", expressions({ SYM: "1" })[0], expressions({ sym: "3" })[0]],
    [
      "retyped",
      { name: "sym", kind: "text", value: "1" },
      expressions({ sym: "3" })[0],
    ],
    [
      "gave other values",
      { ...list, source: { type: "custom", entries: "3,4" } },
      pickedInList,
    ],
  ])("refuses a stale pick for a variable a peer %s", (_, stored, picked) => {
    // Given a pick from an earlier definition, when the stored variable no
    // longer matches, then the pick cannot replace that variable
    expect(withPickedValue(stored, picked)).toBeNull()
  })

  it("keeps the last of two picks", () => {
    // Given a value that a peer stored after this tab read the one before
    const [stored] = expressions({ sym: "2" })

    // When this tab picks another one
    const [picked] = expressions({ sym: "3" })

    // Then it is stored without a conflict
    expect(withPickedValue(stored, picked)).toEqual(picked)
  })
})
