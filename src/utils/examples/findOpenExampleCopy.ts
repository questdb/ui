import type { Buffer } from "../../store/buffers"
import { exampleTemplateIdOf } from "./exampleIdentity"

// The open tab of an example, which opening the example again activates. A
// closed copy, or one only previewed from the closed tabs, is not reused. A
// monitoring dashboard is not an example copy, whatever its template id.
export const findOpenExampleCopy = (
  buffers: Buffer[],
  templateId: string,
): Buffer | undefined =>
  buffers.find(
    (buffer) =>
      exampleTemplateIdOf(buffer) === templateId &&
      !buffer.archived &&
      !buffer.isTemporary,
  )
