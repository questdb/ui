import type { Buffer } from "../../store/buffers"
import type { MonitoringKind, MonitoringTarget } from "./types"

// Kept apart from the templates (dashboard.ts), which load only when a
// dashboard is created.

const TEMPLATE_PREFIX = "monitoring:"

// The version of the dashboards' structure: their cells, layout, variables
// and SQL. Bump it in the release that changes what a created dashboard
// holds. An open, unedited dashboard of another version (or of an id without
// a version, `monitoring:{kind}`, from before versions) is then not reused:
// the button creates one with the new structure next to it.
export const MONITORING_TEMPLATE_VERSION = 1

// A dashboard's `templateId` names its template and that template's version,
// never its table: it is sent with template telemetry, which carries no table
// names. The table is in `Buffer.monitoring`.
export const monitoringTemplateId = (kind: MonitoringKind): string =>
  `${TEMPLATE_PREFIX}${kind}:v${MONITORING_TEMPLATE_VERSION}`

export const isMonitoringTemplateId = (templateId: string | undefined) =>
  templateId !== undefined && templateId.startsWith(TEMPLATE_PREFIX)

// An open, unedited dashboard, of any version: it still has its template's
// id.
export const isMonitoringDashboard = (buffer: Buffer): boolean =>
  isMonitoringTemplateId(buffer.templateId) && buffer.monitoring !== undefined

// QuestDB table names are unique regardless of case, so opens of one table
// under any case share a lock. Reuse also requires the exact name: the
// dashboard SQL matches it case-sensitively.
export const monitoringTargetKey = (target: MonitoringTarget): string =>
  JSON.stringify([target.kind, target.name.toLowerCase()])
