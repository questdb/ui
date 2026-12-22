import isEqual from "lodash.isequal"
import type { ColumnLayout } from "../../../components/ResultGrid/types"

import { markTemplateColumnsCustomized } from "../../../store/templateColumns"
import { enqueueBufferTask } from "../../../utils/notebooks/notebookBufferQueue"

const STORAGE_KEY = "notebook.grid.layout"
const LRU_MAX = 20

const sizingFlushes = new Map<number, Set<() => void>>()

export const registerNotebookColumnSizingFlush = (
  bufferId: number,
  flush: () => void,
): (() => void) => {
  const flushes = sizingFlushes.get(bufferId) ?? new Set()
  flushes.add(flush)
  sizingFlushes.set(bufferId, flushes)
  return () => {
    flushes.delete(flush)
    if (flushes.size === 0) sizingFlushes.delete(bufferId)
  }
}

export const flushNotebookColumnSizing = (bufferId: number): void => {
  sizingFlushes.get(bufferId)?.forEach((flush) => flush())
}

type CellLayouts = Record<string, ColumnLayout>
type BufferLayouts = Record<string, CellLayouts>
type LayoutStore = Record<string, BufferLayouts>

const readStore = (): LayoutStore => {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as LayoutStore
  } catch {
    return {}
  }
}

const writeStore = (store: LayoutStore): void => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
  } catch {
    // ignore quota / serialization errors — persistence is best-effort
  }
}

export const loadNotebookColumnLayout = (
  bufferId: number | undefined,
  cellId: string,
  queryKey: string,
): ColumnLayout | null => {
  if (bufferId === undefined) return null
  return readStore()[bufferId]?.[cellId]?.[queryKey] ?? null
}

// Reset layout commits an empty pin list before it removes the entry, so an
// entry can change without holding anything the user arranged.
const isCustomLayout = (layout: ColumnLayout): boolean =>
  Object.keys(layout.columnSizing ?? {}).length > 0 ||
  (layout.columnOrder?.length ?? 0) > 0 ||
  (layout.pinnedColumns?.length ?? 0) > 0

export const saveNotebookColumnLayout = (
  bufferId: number | undefined,
  cellId: string,
  queryKey: string,
  partial: ColumnLayout,
): void => {
  if (bufferId === undefined) return
  const store = readStore()
  if (!store[bufferId]) store[bufferId] = {}
  if (!store[bufferId][cellId]) store[bufferId][cellId] = {}
  const cell = store[bufferId][cellId]
  const existing = cell[queryKey]
  // Re-insert last so key order is recency; the caller's queryKey must be
  // non-integer-like or it sorts first and breaks this LRU.
  delete cell[queryKey]
  cell[queryKey] = { ...existing, ...partial }
  const keys = Object.keys(cell)
  for (let i = 0; i < keys.length - LRU_MAX; i++) {
    delete cell[keys[i]]
  }
  writeStore(store)
  if (isCustomLayout(cell[queryKey]) && !isEqual(existing, cell[queryKey])) {
    // Close uses this queue before checking whether the template was detached.
    void enqueueBufferTask(bufferId, () =>
      markTemplateColumnsCustomized(bufferId),
    ).catch(() => undefined)
  }
}

export const removeNotebookColumnLayout = (
  bufferId: number | undefined,
  cellId: string,
  queryKey: string,
): void => {
  if (bufferId === undefined) return
  const store = readStore()
  const cell = store[bufferId]?.[cellId]
  if (!cell?.[queryKey]) return
  delete cell[queryKey]
  writeStore(store)
}

// The cells of a notebook that have a saved column layout.
export const listNotebookCellLayoutIds = (
  bufferId: number | undefined,
): string[] =>
  bufferId === undefined ? [] : Object.keys(readStore()[bufferId] ?? {})

export const removeNotebookCellLayouts = (
  bufferId: number | undefined,
  cellId: string,
): void => {
  if (bufferId === undefined) return
  const store = readStore()
  if (!store[bufferId]?.[cellId]) return
  delete store[bufferId][cellId]
  writeStore(store)
}

export const removeNotebookBufferLayouts = (bufferId: number): void => {
  const store = readStore()
  if (!store[bufferId]) return
  delete store[bufferId]
  writeStore(store)
}
