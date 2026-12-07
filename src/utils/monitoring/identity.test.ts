import { describe, expect, it } from "vitest"
import { isMonitoringDashboard, monitoringTemplateId } from "./identity"
import { makeBuffer } from "../../store/buffers"
import type { MonitoringKind } from "./types"

describe("monitoring dashboard identity", () => {
  it.each<MonitoringKind>(["table", "matview"])(
    "names the %s template and its version, never a table",
    (kind) => {
      // Given a dashboard kind
      // When its template id is built
      const templateId = monitoringTemplateId(kind)

      // Then it is the kind and the template version
      expect(templateId).toBe(`monitoring:${kind}:v2`)
    },
  )

  it.each(["monitoring:table", "monitoring:table:v1", "monitoring:table:v2"])(
    "keeps a dashboard stored with %s a dashboard",
    (templateId) => {
      // Given an unedited dashboard stored by this or an earlier version
      const buffer = makeBuffer({
        label: "trades · monitoring",
        position: 0,
        templateId,
        monitoring: { target: { kind: "table", name: "trades" } },
      })

      // When it is classified
      // Then it is a monitoring dashboard, not an example
      expect(isMonitoringDashboard(buffer)).toBe(true)
    },
  )
})
