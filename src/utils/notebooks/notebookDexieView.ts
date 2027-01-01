import { eventBus } from "../../modules/EventBus"
import { EventType } from "../../modules/EventBus/types"
import { db } from "../../store/db"
import { bufferStore } from "../../store/buffers"
import { refuse } from "../../store/storeChange"
import {
  dropLegacyChartConfigs,
  dropMalformedHighlightConfigs,
  exceedsCellLineLimit,
  MAX_CELL_LINES,
  migrateGridHighlights,
  migrateLegacyCellNames,
} from "../../store/notebook"
import type {
  NotebookCell,
  NotebookMode,
  NotebookSettings,
  NotebookViewState,
} from "../../store/notebook"
import { isCellPaneView } from "../../store/notebook"
import {
  migrateNotebookFormat,
  sanitizeVisualConfig,
} from "../../store/notebookFormat"
import { NotebookToolError } from "./notebookToolError"
import { withNormalizedVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import { readCellTime } from "../../scenes/Editor/Notebook/variables/cellTime"
import { isValidTimeRange } from "../../scenes/Editor/Notebook/variables/timeRange"
import { buildPersistPayload } from "../../scenes/Editor/Notebook/notebookUtils"
import { foldLegacyMaximizedHeights } from "../../scenes/Editor/Notebook/cellSizing"

// Persisted-view IO for notebook buffers: migrated reads, full-view commits,
// and the cell guards shared by the Dexie controller and the headless run
// engine.

type NotebookBufferMeta =
  | { kind: "ok"; label: string; view: NotebookViewState }
  | { kind: "archived"; label: string }
  | { kind: "deleted" }
  | { kind: "not_a_notebook" }

// Main persisted `isViewMaximized`. Materialize the stored pane view and drop
// the legacy key from the runtime view. A stored "editor" predates the
// discard-on-editor model and normalizes to the split default. Markdown
// carries no SQL sub-state: imports predating the type gate could persist
// draw/result fields on prose, which would reserve a phantom result pane.
const MARKDOWN_FOREIGN_FIELDS = [
  "paneView",
  "isViewMaximized",
  "mode",
  "chartConfig",
  "deferInitialDraw",
  "highlightConfig",
  "gridMode",
  "autoRefresh",
  "timeRange",
  "timeShift",
  "showTimeRange",
  "bottomHeight",
  "bottomResized",
  "result",
  "lastRunStatus",
  "lastRunError",
] as const

const migrateCellPaneView = (cell: NotebookCell): NotebookCell => {
  const raw = cell as NotebookCell & Record<string, unknown>
  if (cell.type === "markdown") {
    const next = { ...raw }
    for (const field of MARKDOWN_FOREIGN_FIELDS) delete next[field]
    return next as NotebookCell
  }
  const storedView = isCellPaneView(raw.paneView) ? raw.paneView : undefined
  const inferredMaximized =
    storedView === undefined && raw.isViewMaximized === true
  const { timeRange: _, timeShift: __, showTimeRange: ___, ...rest } = raw
  const next = {
    ...rest,
    ...readCellTime(raw, cell.type),
    paneView: storedView ?? (inferredMaximized ? "result" : "editor_result"),
  } as NotebookCell & Record<string, unknown>
  if (next.chartConfig?.visual) {
    next.chartConfig = {
      ...next.chartConfig,
      visual: sanitizeVisualConfig(next.chartConfig.visual),
    }
  }
  delete next.isViewMaximized
  const highlights = migrateGridHighlights(next.gridMode, next.highlightConfig)
  if (highlights !== undefined) next.highlightConfig = highlights
  delete next.gridMode
  return inferredMaximized
    ? foldLegacyMaximizedHeights(next as NotebookCell)
    : (next as NotebookCell)
}

// The label and the declarations of a range throw when it cannot be read.
const sanitizeSettingsTimeRange = (
  view: NotebookViewState,
): NotebookViewState => {
  if (!view.settings) return view
  const { timeRange, ...settings } = view.settings
  if (isValidTimeRange(timeRange)) {
    return {
      ...view,
      settings: {
        ...settings,
        timeRange: { from: timeRange.from, to: timeRange.to },
      },
    }
  }
  return { ...view, settings }
}

export const migratePersistedNotebookView = (view: NotebookViewState) => {
  const migrated = withNormalizedVariables(
    dropMalformedHighlightConfigs(
      dropLegacyChartConfigs(migrateLegacyCellNames(view)),
    ),
  )
  const state = sanitizeSettingsTimeRange(migrateNotebookFormat(migrated).state)
  return { ...state, cells: state.cells.map(migrateCellPaneView) }
}

export const readNotebookBufferMeta = async (
  bufferId: number,
): Promise<NotebookBufferMeta> => {
  const buffer = await bufferStore.getById(bufferId)
  if (!buffer) return { kind: "deleted" }
  if (buffer.archived) return { kind: "archived", label: buffer.label }
  if (!buffer.notebookViewState) return { kind: "not_a_notebook" }
  return {
    kind: "ok",
    label: buffer.label,
    view: migratePersistedNotebookView(buffer.notebookViewState),
  }
}

export const readNotebookView = async (
  bufferId: number,
): Promise<NotebookViewState> => {
  const meta = await readNotebookBufferMeta(bufferId)
  switch (meta.kind) {
    case "deleted":
      throw new NotebookToolError(
        "deleted",
        `Notebook ${bufferId} no longer exists.`,
      )
    case "archived":
      throw new NotebookToolError(
        "archived",
        `Notebook "${meta.label}" is archived.`,
      )
    case "not_a_notebook":
      throw new NotebookToolError(
        "not_a_notebook",
        `Buffer ${bufferId} exists but is not a notebook.`,
      )
    default:
      return meta.view
  }
}

const SEARCH_PUBLISH_DEBOUNCE_MS = 300

const searchPublishTimers = new Map<number, ReturnType<typeof setTimeout>>()

const schedulePublishSearchUpdate = (bufferId: number): void => {
  const existing = searchPublishTimers.get(bufferId)
  if (existing !== undefined) clearTimeout(existing)
  searchPublishTimers.set(
    bufferId,
    setTimeout(() => {
      searchPublishTimers.delete(bufferId)
      eventBus.publish(EventType.BUFFERS_UPDATED, {
        type: "update",
        metaUpdate: false,
        contentUpdate: true,
        bufferId,
      })
    }, SEARCH_PUBLISH_DEBOUNCE_MS),
  )
}

export const cancelPendingSearchPublish = (bufferId: number): void => {
  const timer = searchPublishTimers.get(bufferId)
  if (timer !== undefined) {
    clearTimeout(timer)
    searchPublishTimers.delete(bufferId)
  }
}

export type ViewParts = {
  cells: NotebookCell[]
  settings: NotebookSettings
  maximizedCellId: string | null
  focusedCellId: string | null
  notebookMode: NotebookMode
  fullscreen: boolean
}

export const partsOf = (view: NotebookViewState): ViewParts => ({
  cells: view.cells,
  settings: view.settings ?? {},
  maximizedCellId: view.maximizedCellId ?? null,
  focusedCellId: view.focusedCellId ?? null,
  notebookMode: view.notebookMode ?? "edit",
  fullscreen: view.fullscreen ?? false,
})

type CommitOutcome = "committed" | "archived" | "deleted"

/** Ends the transaction of `storeChange` when there is no notebook to write. */
export const requireCommitted = (outcome: CommitOutcome): void => {
  if (outcome !== "committed") refuse({ kind: outcome })
}

// Re-reads the row inside the write transaction and rejects an archived or
// deleted buffer atomically with the update. Archive and delete both bypass the
// buffer queue (direct Dexie writes), so a task that read a live view can reach
// here after the user archived/deleted the notebook; a bare update() would
// silently overwrite the archived row (or report 0 rows on a deleted one) and
// pretend it committed, surfacing the hidden edit when the notebook is restored.
// `intoArchived` is for an edit the user made before the notebook was closed.
export const updateNotebookView = async (
  bufferId: number,
  update: () => NotebookViewState,
  intoArchived = false,
  signal?: AbortSignal,
): Promise<CommitOutcome> => {
  const outcome = await db.transaction(
    "rw",
    db.buffers,
    async (): Promise<CommitOutcome> => {
      const buffer = await bufferStore.getById(bufferId)
      signal?.throwIfAborted()
      if (!buffer) return "deleted"
      if (buffer.archived && !intoArchived) return "archived"
      const updated = await bufferStore.update(
        bufferId,
        { notebookViewState: update() },
        signal,
      )
      return updated === 0 ? "deleted" : "committed"
    },
  )
  if (outcome === "committed") schedulePublishSearchUpdate(bufferId)
  return outcome
}

export const commitView = (
  bufferId: number,
  parts: ViewParts,
  signal?: AbortSignal,
): Promise<CommitOutcome> =>
  updateNotebookView(bufferId, () => buildPersistPayload(parts), false, signal)

export const requireCellIn = (
  cells: NotebookCell[],
  cellId: string,
  bufferId: number,
): NotebookCell => {
  const cell = cells.find((c) => c.id === cellId)
  if (!cell) {
    throw new NotebookToolError(
      "unknown_cell",
      `Cell ${cellId} not found in notebook ${bufferId}.`,
    )
  }
  return cell
}

export const requireCellWithinLineLimit = (value: string): void => {
  if (exceedsCellLineLimit(value)) {
    throw new NotebookToolError(
      "cell_too_large",
      `Cell content has ${value.split("\n").length} lines, over the ${MAX_CELL_LINES}-line limit. Split it into multiple cells.`,
    )
  }
}

export const __resetNotebookDexieViewForTests = (): void => {
  for (const timer of searchPublishTimers.values()) {
    clearTimeout(timer)
  }
  searchPublishTimers.clear()
}
