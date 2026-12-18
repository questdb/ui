import { RefreshRate } from "../scenes/Editor/Metrics/utils"
/*******************************************************************************
 *     ___                  _   ____  ____
 *    / _ \ _   _  ___  ___| |_|  _ \| __ )
 *   | | | | | | |/ _ \/ __| __| | | |  _ \
 *   | |_| | |_| |  __/\__ \ |_| |_| | |_) |
 *    \__\_\\__,_|\___||___/\__|____/|____/
 *
 *  Copyright (c) 2014-2019 Appsicle
 *  Copyright (c) 2019-2022 QuestDB
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 ******************************************************************************/

import { db } from "./db"
import { Dexie } from "dexie"
import { examplePersonalizationReason } from "../utils/examples/examplePersonalization"
import { endsRunAllLink } from "../utils/notebooks/runAllNotebook"
import { trackEvent } from "../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../modules/ConsoleEventTracker/events"
import type { editor } from "monaco-editor"
import {
  MetricType,
  MetricViewMode,
  SampleBy,
} from "scenes/Editor/Metrics/utils"
import type { NotebookViewState } from "./notebook"
import { createDefaultNotebookViewState } from "./notebook"
import type { MonitoringSource } from "../utils/monitoring/types"

export enum BufferType {
  SQL = "SQL",
  METRICS = "Metrics",
  NOTEBOOK = "Notebook",
}

export const bufferTypeOf = (buffer: {
  notebookViewState?: NotebookViewState | null
  metricsViewState?: MetricsViewState | null
}): BufferType =>
  buffer.notebookViewState != null
    ? BufferType.NOTEBOOK
    : buffer.metricsViewState != null
      ? BufferType.METRICS
      : BufferType.SQL

export type Metric = {
  tableId?: number
  metricType: MetricType
  position: number
  color: string
  removed: boolean
}

export type MetricsViewState = {
  dateFrom?: string
  dateTo?: string
  refreshRate?: RefreshRate
  sampleBy?: SampleBy
  viewMode?: MetricViewMode
  metrics?: Metric[]
}

export type PreviewContentDiff = {
  type: "diff"
  original: string
  modified: string
  conversationId?: string
}

export type PreviewContentCode = {
  type: "code"
  value: string
}

export type PreviewContent = PreviewContentDiff | PreviewContentCode

// The editor tab and the exact script text a Run all ran.
export type RunAllSource = {
  bufferId: number
  script: string
}

/**
 * Buffer schema - used for tab persistence.
 * Import validation: See validateBufferSchema()
 */
export type Buffer = {
  /** auto incremented number by Dexie */
  id?: number
  label: string
  value: string
  position: number
  archived?: boolean
  archivedAt?: number
  editorViewState?: editor.ICodeEditorViewState
  metricsViewState?: MetricsViewState
  notebookViewState?: NotebookViewState
  monitoring?: MonitoringSource
  isTemporary?: boolean
  isPreviewBuffer?: boolean
  previewContent?: PreviewContent
  // Set on notebooks opened from the Tabs panel's example dashboards, or
  // created as a table's monitoring dashboard, so a second open of the same
  // one activates the open tab instead of creating another copy.
  templateId?: string
  // Set on a notebook a Run all of a script created, so a later Run all of
  // the same text from the same tab runs in it instead of adding another
  // (findRunAllNotebook). Removed when the notebook is closed, renamed or
  // edited (endsRunAllLink, in bufferStore.update).
  runAllSource?: RunAllSource
}

export const MAX_BUFFER_NAME_LENGTH = 100

export const exceedsBufferNameLimit = (label: string): boolean =>
  label.length > MAX_BUFFER_NAME_LENGTH

export const defaultEditorViewState: editor.ICodeEditorViewState = {
  cursorState: [
    {
      inSelectionMode: false,
      selectionStart: {
        lineNumber: 1,
        column: 1,
      },
      position: {
        lineNumber: 1,
        column: 1,
      },
    },
  ],
  contributionsState: [
    {
      "editor.contrib.wordHighlighter": false,
      "editor.contrib.folding": {
        lineCount: 1,
        provider: "indent",
        foldedImports: false,
      },
    },
  ],
  viewState: {
    scrollLeft: 0,
    firstPosition: {
      lineNumber: 1,
      column: 1,
    },
    firstPositionDeltaTop: 0,
  },
}

export const makeBuffer = ({
  label,
  value,
  editorViewState = defaultEditorViewState,
  metricsViewState,
  notebookViewState,
  monitoring,
  position,
  archived,
  archivedAt,
  isTemporary,
  isPreviewBuffer,
  previewContent,
  templateId,
  runAllSource,
}: {
  label: string
  value?: string
  editorViewState?: editor.ICodeEditorViewState
  metricsViewState?: MetricsViewState
  notebookViewState?: NotebookViewState
  monitoring?: MonitoringSource
  position: number
  archived?: boolean
  archivedAt?: number
  isTemporary?: boolean
  isPreviewBuffer?: boolean
  previewContent?: PreviewContent
  templateId?: string
  runAllSource?: RunAllSource
}): Omit<Buffer, "id"> => ({
  label,
  value: value ?? "",
  editorViewState:
    metricsViewState || notebookViewState || isPreviewBuffer
      ? undefined
      : editorViewState,
  metricsViewState,
  notebookViewState,
  monitoring,
  position,
  archived,
  archivedAt,
  isTemporary,
  isPreviewBuffer,
  previewContent,
  templateId,
  runAllSource,
})

export const makeFallbackBuffer = (bufferType: BufferType): Buffer => {
  return {
    id: 1,
    ...makeBuffer({
      label: bufferType,
      position: 0,
      ...(bufferType === BufferType.NOTEBOOK
        ? { notebookViewState: createDefaultNotebookViewState() }
        : {}),
    }),
  }
}

export const fallbackBuffer = {
  id: 1,
  ...makeBuffer({ label: "SQL", position: 0 }),
}

export const bufferStore = {
  getAll: () => db.buffers.toArray(),

  getById: (id: number) => db.buffers.get(id),

  getMetaById: (id: number) =>
    db.buffers.get(id).then((buffer) => ({
      archived: buffer?.archived,
      archivedAt: buffer?.archivedAt,
      label: buffer?.label,
      type: buffer?.notebookViewState
        ? BufferType.NOTEBOOK
        : buffer?.metricsViewState
          ? BufferType.METRICS
          : BufferType.SQL,
    })),

  getActiveId: () =>
    db.editor_settings.where("key").equals("activeBufferId").first(),

  setActiveId: (id: number, expectedId?: number, signal?: AbortSignal) =>
    db.editor_settings
      .where("key")
      .equals("activeBufferId")
      .modify((setting) => {
        signal?.throwIfAborted()
        if (expectedId === undefined || setting.value === expectedId)
          setting.value = id
      }),

  getBufferTypeById: (id: number) =>
    db.buffers
      .get(id)
      .then((buffer) =>
        buffer?.notebookViewState
          ? BufferType.NOTEBOOK
          : buffer?.metricsViewState
            ? BufferType.METRICS
            : BufferType.SQL,
      ),

  update: async (id: number, buffer: Partial<Buffer>, signal?: AbortSignal) => {
    // The comparison and detachment share a transaction. Both live edits and
    // headless MCP edits use this path, and concurrent writes cannot report
    // the same first customization twice. A Run all link ends the same way.
    const { count, templateId, reason } = await db.transaction(
      "rw",
      db.buffers,
      async () => {
        const before = await db.buffers.get(id)
        signal?.throwIfAborted()
        const reason = before && examplePersonalizationReason(before, buffer)
        const count = await db.buffers.update(id, {
          ...buffer,
          ...(reason ? { templateId: undefined } : {}),
          ...(before && endsRunAllLink(before, buffer)
            ? { runAllSource: undefined }
            : {}),
        })
        return { count, templateId: before?.templateId, reason }
      },
    )
    if (count && reason) {
      // An agent may call this inside its document transaction, whose table
      // scope excludes telemetry. Record independently after the write.
      void Dexie.ignoreTransaction(() =>
        trackEvent(ConsoleEvent.NOTEBOOK_EXAMPLE_PERSONALIZE, {
          templateId,
          reason,
        }),
      )
    }
    return count
  },

  delete: (id: number) => db.buffers.delete(id),

  deleteAll: () => db.buffers.clear(),
}
