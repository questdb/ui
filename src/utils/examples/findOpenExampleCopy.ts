import type { Buffer } from "../../store/buffers"

// The open tab of an example, which opening the example again activates. A
// closed copy, or one only previewed from the closed tabs, is not reused.
export const findOpenExampleCopy = (
  buffers: Buffer[],
  templateId: string,
): Buffer | undefined =>
  buffers.find(
    (buffer) =>
      buffer.templateId === templateId &&
      !buffer.archived &&
      !buffer.isTemporary,
  )
