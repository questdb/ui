import type { Buffer } from "../../store/buffers"
import { db } from "../../store/db"
import {
  deleteAllStoredOptions,
  notebookOptionsOwner,
} from "../../store/notebookOptions"
import { deleteNotebookSnapshots } from "../../store/notebookResults"
import { fetchExampleDashboard } from "../../utils/examples/exampleDashboards"
import { notebookExampleDefinitionChanged } from "../../utils/examples/examplePersonalization"
import { findOpenExampleCopy } from "../../utils/examples/findOpenExampleCopy"
import { isMonitoringDashboard } from "../../utils/monitoring/identity"
import type { MonitoringTarget } from "../../utils/monitoring/types"
import { getBufferActionSeq } from "../../utils/notebooks/notebookAIBridge"
import { enqueueBufferTask } from "../../utils/notebooks/notebookBufferQueue"
import { getController } from "../../utils/notebooks/notebookController"
import type { ExampleDashboard } from "../SettingsProvider/types"

// Stored copies can fall back quickly; new opens have no copy to show.
const UPDATE_TIMEOUT_MS = 3000
const OPEN_TIMEOUT_MS = 30_000

export const fetchExampleDefinition = (
  path: string,
  timeoutMs = OPEN_TIMEOUT_MS,
) =>
  fetchExampleDashboard(path, (url) =>
    fetch(url, {
      cache: "no-cache",
      signal: AbortSignal.timeout(timeoutMs),
    }),
  )

export type StoredDashboardSource =
  | { example: ExampleDashboard }
  | { monitoring: MonitoringTarget }

// Check the definition before mounting. A load may not overwrite a tab
// adopted, closed or updated in another console meanwhile.
export const refreshStoredDashboard = async (
  id: number,
  source: StoredDashboardSource,
): Promise<{ buffer?: Buffer; updated?: true }> => {
  const actionSeq = getBufferActionSeq(id)
  const matches = (buffer: Buffer) =>
    "example" in source
      ? Boolean(findOpenExampleCopy([buffer], source.example.id))
      : isMonitoringDashboard(buffer) &&
        buffer.monitoring?.target.kind === source.monitoring.kind &&
        buffer.monitoring.target.name === source.monitoring.name &&
        !buffer.archived &&
        !buffer.isTemporary
  try {
    const before = await db.buffers.get(id)
    if (!before?.notebookViewState || !matches(before))
      return { buffer: before }
    const originalView = before.notebookViewState
    const label = "example" in source ? source.example.title : before.label
    const definition =
      "example" in source
        ? (await fetchExampleDefinition(source.example.path, UPDATE_TIMEOUT_MS))
            .notebookViewState
        : (
            await import("../../utils/monitoring/dashboard")
          ).rebuildMonitoringDashboard(source.monitoring, originalView)
    return await enqueueBufferTask(id, () =>
      db.transaction(
        "rw",
        db.buffers,
        db.notebook_results,
        db.notebook_options,
        async () => {
          const current = await db.buffers.get(id)
          const view = current?.notebookViewState
          if (
            !current ||
            !view ||
            !matches(current) ||
            getBufferActionSeq(id) !== actionSeq ||
            getController(id) ||
            current.label !== before.label ||
            notebookExampleDefinitionChanged(originalView, view)
          )
            return { buffer: current }
          if (
            current.label === label &&
            !notebookExampleDefinitionChanged(view, definition)
          )
            return { buffer: current }
          const patch = {
            label,
            notebookViewState: {
              ...definition,
              fullscreen: view.fullscreen,
            },
          }
          await db.buffers.update(id, patch)
          await deleteNotebookSnapshots(id)
          await deleteAllStoredOptions(notebookOptionsOwner(id))
          return { buffer: { ...current, ...patch }, updated: true }
        },
      ),
    )
  } catch (error) {
    console.warn("Could not refresh dashboard:", error)
    return { buffer: await db.buffers.get(id) }
  }
}
