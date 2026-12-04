import { describe, expect, it } from "vitest"
import sharedDefinitions from "../../consts/shared-definitions.json"
import { CHART_TYPES } from "../../scenes/Editor/Notebook/CellChart/chartTypes"

const propertiesOf = (name: string) =>
  sharedDefinitions.find((tool) => tool.name === name)?.inputSchema.properties

describe("published chart query schemas", () => {
  it.each([
    [
      "set_cell_chart_config",
      propertiesOf("set_cell_chart_config")?.queries?.items,
    ],
    [
      "apply_notebook_state",
      propertiesOf("apply_notebook_state")?.cells?.items.properties.chart_config
        .properties.queries.items,
    ],
  ] as const)(
    "%s supports saved queries with and without Events roles",
    (_, schema) => {
      // Given the two chart query shapes a strict tool client can send
      const ordinary = schema?.anyOf.find((s) => !s.properties.events)
      const mapped = schema?.anyOf.find((s) => s.properties.events)

      // When the client describes a query without an Events mapping
      // Then every stored chart type fits the ordinary shape with its original keys
      expect(ordinary?.properties.type.enum).toEqual(
        expect.arrayContaining([...CHART_TYPES]),
      )
      expect(ordinary?.required).not.toContain("events")

      // When it adds an Events mapping, the same query options remain available
      expect(new Set(mapped?.required)).toEqual(
        new Set(["events", ...(ordinary?.required ?? [])]),
      )
      // Then it can name each role explicitly or leave it unmapped with null
      const roles = ["time", "end", "label", "tone"]
      expect(mapped?.properties.events).toMatchObject({
        type: ["object", "null"],
        additionalProperties: false,
        properties: Object.fromEntries(
          roles.map((role) => [role, { type: ["string", "null"] }]),
        ),
      })
      expect(new Set(mapped?.properties.events?.required)).toEqual(
        new Set(roles),
      )
    },
  )
})
