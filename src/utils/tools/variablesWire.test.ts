import { describe, expect, it } from "vitest"
import type { NotebookVariable } from "../../store/notebook"
import { resolveVariableWrites } from "./variablesWire"

describe("resolveVariableWrites", () => {
  const saved: NotebookVariable = {
    name: "venue",
    label: "Trading venue",
    description: "Exchange code, quoted",
    kind: "text",
    value: "'LSE'",
    valueAuthored: true,
  }
  const keep = {
    name: "venue",
    kind: null,
    label: null,
    description: null,
    value: null,
  }

  it("keeps the label and description of a variable written with nulls", () => {
    expect(resolveVariableWrites([keep], [saved])).toEqual([saved])
  })

  it("clears a label or description written as an empty string", () => {
    expect(
      resolveVariableWrites([{ ...keep, label: "", description: "" }], [saved]),
    ).toEqual([{ ...saved, label: undefined, description: undefined }])
  })
})
