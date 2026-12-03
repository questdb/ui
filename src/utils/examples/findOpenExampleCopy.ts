import type { Buffer } from "../../store/buffers"
import { isMonitoringDashboard } from "../monitoring/identity"
import type { MonitoringTarget } from "../monitoring/types"

// The open tab of a template, which opening the template again activates
// instead of adding a copy: an example's copy (`templateId` is the example's
// id), or a monitoring dashboard (`templateId` names its kind and template
// version; `monitoringTarget` its table). A dashboard is reused only for the
// same table, by exact name, as its SQL matches the name. A closed copy, one
// only previewed from the closed tabs, or one detached from its template by an
// edit is not reused. An example never matches a monitoring dashboard, nor a
// dashboard an example, whatever their ids.
export const findOpenExampleCopy = (
  buffers: Buffer[],
  templateId: string,
  monitoringTarget?: MonitoringTarget,
): Buffer | undefined =>
  buffers.find(
    (buffer) =>
      buffer.templateId === templateId &&
      isMonitoringDashboard(buffer) === (monitoringTarget !== undefined) &&
      (monitoringTarget === undefined ||
        (buffer.monitoring?.target.kind === monitoringTarget.kind &&
          buffer.monitoring.target.name === monitoringTarget.name)) &&
      !buffer.archived &&
      !buffer.isTemporary,
  )
