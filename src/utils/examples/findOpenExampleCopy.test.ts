import { describe, expect, it } from "vitest"
import { makeBuffer, type Buffer } from "../../store/buffers"
import { monitoringTemplateId } from "../monitoring/identity"
import type { MonitoringTarget } from "../monitoring/types"
import { findOpenExampleCopy } from "./findOpenExampleCopy"

const TRADES: MonitoringTarget = { kind: "table", name: "trades" }
const DASHBOARD_ID = monitoringTemplateId("table")

const stored = (fields: Partial<Buffer>): Buffer => ({
  ...makeBuffer({
    label: "Stored",
    position: 0,
    notebookViewState: { cells: [] },
    ...fields,
  }),
  id: 1,
})
const dashboard = (fields: Partial<Buffer> = {}): Buffer =>
  stored({
    label: "trades · monitoring",
    templateId: DASHBOARD_ID,
    monitoring: { target: TRADES },
    ...fields,
  })

// The open tab a request reuses, from the one stored tab: a monitoring
// dashboard request names its template id and its table, an example request
// only its id.
const CASES: Array<{
  stored: string
  buffer: Buffer
  request: [templateId: string, target?: MonitoringTarget]
  reused: boolean
}> = [
  {
    stored: "the same table's dashboard",
    buffer: dashboard(),
    request: [DASHBOARD_ID, TRADES],
    reused: true,
  },
  {
    stored: "another table's dashboard",
    buffer: dashboard({
      label: "quotes · monitoring",
      monitoring: { target: { kind: "table", name: "quotes" } },
    }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    stored: "the same name's dashboard of another kind",
    buffer: dashboard({
      templateId: monitoringTemplateId("matview"),
      monitoring: { target: { kind: "matview", name: "trades" } },
    }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    // The dashboard SQL matches the table name exactly.
    stored: "the dashboard of the table's name in another case",
    buffer: dashboard({
      monitoring: { target: { kind: "table", name: "TRADES" } },
    }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    stored: "an edited dashboard, detached from its template",
    buffer: dashboard({ templateId: undefined }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    stored: "an archived dashboard",
    buffer: dashboard({ archived: true }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    stored: "a dashboard previewed from the closed tabs",
    buffer: dashboard({ isTemporary: true }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    stored: "a dashboard with an id from before versions",
    buffer: dashboard({ templateId: "monitoring:table" }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    stored: "a configured example whose id is the dashboard's",
    buffer: stored({ templateId: DASHBOARD_ID }),
    request: [DASHBOARD_ID, TRADES],
    reused: false,
  },
  {
    stored: "a dashboard whose id is the example's",
    buffer: dashboard(),
    request: [DASHBOARD_ID],
    reused: false,
  },
  {
    stored: "the example's open copy",
    buffer: stored({ templateId: "trades" }),
    request: ["trades"],
    reused: true,
  },
  {
    stored: "the example's archived copy",
    buffer: stored({ templateId: "trades", archived: true }),
    request: ["trades"],
    reused: false,
  },
]

describe("the open copy of a template", () => {
  it.each(CASES)(
    "is reused: $reused, for $stored",
    ({ buffer, request, reused }) => {
      // Given one stored tab
      // When a template is opened again
      const open = findOpenExampleCopy([buffer], ...request)

      // Then only an open, unedited copy of the same template, and for a
      // dashboard of the same table, is reused
      expect(open).toBe(reused ? buffer : undefined)
    },
  )
})
