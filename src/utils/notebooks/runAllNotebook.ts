import type { Buffer, RunAllSource } from "../../store/buffers"
import { notebookAuthoredContentChanged } from "../examples/examplePersonalization"

// The open notebook an earlier Run all of exactly this script, from this tab,
// created: a new Run all runs there instead of adding another notebook. The
// script text is compared as is (no parsing, trimming or normalization), so
// any difference, whitespace included, gets a new notebook. A closed tab, one
// only previewed from the closed tabs, and an AI preview are never reused.
export const findRunAllNotebook = (
  buffers: Buffer[],
  source: RunAllSource,
): Buffer | undefined =>
  buffers.find(
    (buffer) =>
      buffer.runAllSource !== undefined &&
      buffer.runAllSource.bufferId === source.bufferId &&
      buffer.runAllSource.script === source.script &&
      buffer.notebookViewState !== undefined &&
      !buffer.archived &&
      !buffer.isTemporary &&
      !buffer.isPreviewBuffer,
  )

// Whether this write ends the notebook's link to the Run all that created
// it, as a template link ends on the first personalization: the notebook is
// closed, renamed, or its authored content (cells, names, modes, charts,
// manual sizes, layout, variables) changes. Results, run status and focus do
// not count. A reused run then never runs cells the user changed, and never
// overwrites a notebook the user closed or named.
export const endsRunAllLink = (
  before: Buffer,
  update: Partial<Buffer>,
): boolean => {
  if (before.runAllSource === undefined) return false
  if (update.archived === true) return true
  if (update.label !== undefined && update.label !== before.label) return true
  return (
    before.notebookViewState !== undefined &&
    update.notebookViewState !== undefined &&
    notebookAuthoredContentChanged(
      before.notebookViewState,
      update.notebookViewState,
    )
  )
}
