import { describe, expect, it } from "vitest"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import { toolStatusOf } from "./toolStatus"
import { bridgeTools } from "./tools"

// A suggestion is part of the answer, and the bridge shows the step of the
// two workspace reads itself.
const TOOLS_WITHOUT_STATUS = [
  "suggest_query",
  "get_workspace_state",
  "get_recent_user_actions",
]

describe("toolStatusOf", () => {
  it("gives a console tool the status it shows while it runs", () => {
    // When
    const status = toolStatusOf("get_tables")

    // Then
    expect(status).toBe(AIOperationStatus.RetrievingTables)
  })

  it("has a status for every tool the console offers, except the ones that show no step", () => {
    // When
    const withoutStatus = bridgeTools
      .map(({ name }) => name)
      .filter((name) => toolStatusOf(name) === null)

    // Then
    expect(withoutStatus.sort()).toEqual([...TOOLS_WITHOUT_STATUS].sort())
  })

  it.each(Object.getOwnPropertyNames(Object.prototype))(
    "has no status for a tool named %s, which the console does not have",
    (name) => {
      // When
      const status = toolStatusOf(name)

      // Then
      expect(status).toBeNull()
    },
  )
})
