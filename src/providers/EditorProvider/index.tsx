import { loader, type Monaco } from "@monaco-editor/react"
import type { editor, IRange } from "monaco-editor"
import React, {
  createContext,
  MutableRefObject,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
} from "react"
import {
  appendQuery,
  clearModelMarkers,
  insertTextAtCursor,
  QuestDBLanguageName,
  QueryKey,
  normalizeQueryText,
  parseQueryKey,
  createQueryKey,
  getQueriesFromText,
} from "../../scenes/Editor/Monaco/utils"
import { useSchemaCompletionProvider } from "../../scenes/Editor/Monaco/questdb-sql/useSchemaCompletionProvider"
import {
  cloneNotebookViewStateWithCellIdMap,
  nextCopyLabel,
} from "../../scenes/Editor/Notebook/notebookUtils"
import { snapshotResultsMatchQueries } from "../../scenes/Editor/Notebook/statementIdentity"
import { NotebookToolError } from "../../utils/notebooks/notebookToolError"
import type { NotebookBatch } from "../../utils/notebooks/notebookTransfer"
import {
  authSessionState,
  type AuthSession,
} from "../../modules/OAuth2/authSessionState"
import type { ConversationId } from "../AIConversationProvider/types"
import { normalizeSql } from "../../utils/formatSql"
import type { Buffer, PreviewContent } from "../../store/buffers"
import {
  type BufferPosition,
  closedBuffersToDelete,
  nextOpenPosition,
  positionsAfterMove,
  positionsWithout,
  sortPinnedBuffers,
} from "../../utils/buffers/tabOrder"
import {
  resolveNextActiveBuffer,
  pushRecentBuffer,
} from "../../utils/buffers/nextActiveBuffer"
import { promoteActivePreview } from "../../utils/buffers/previewPromotion"
import { appendQueryTarget } from "../../utils/buffers/appendQueryTarget"
import { tabLimitReachedMessage } from "../../utils/buffers/tabLimit"
import type { ExampleDashboard } from "../SettingsProvider/types"
import { useSettings } from "../SettingsProvider/context"
import { hasExampleDashboards } from "../../utils/examples/hasExampleDashboards"
import {
  readExampleLink,
  clearExampleLinkParams,
  planExampleStartup,
} from "../../utils/examples/exampleLink"
import {
  examplePersonalizationReason,
  notebookExampleDefinitionChanged,
} from "../../utils/examples/examplePersonalization"
import { findOpenExampleCopy } from "../../utils/examples/findOpenExampleCopy"
import { findRunAllNotebook } from "../../utils/notebooks/runAllNotebook"
import { stripCellResults } from "../../scenes/Editor/Notebook/notebookUtils"
import { getValue, setValue } from "../../utils/localStorage"
import { StoreKey } from "../../utils/localStorage/types"
import { tabKindOf } from "../../utils/ai/workspaceInfo"
import type { ExecutionRefs } from "../../scenes/Editor/index"
import {
  bufferStore,
  BufferType,
  bufferTypeOf,
  fallbackBuffer,
  makeBuffer,
  makeFallbackBuffer,
} from "../../store/buffers"
import { toast } from "../../components/Toast"
import { ExampleDashboardLoading } from "./ExampleDashboardLoading"
import {
  fetchExampleDefinition,
  refreshStoredDashboard,
  type StoredDashboardSource,
} from "./refreshStoredExamples"
import {
  createNotebookOpeners,
  exampleErrorMessage,
  runCellsAutomatically,
  runNotebookAutomatically,
  type ExampleRequest,
} from "./notebookOpeners"
import { db } from "../../store/db"
import {
  copyNotebookSnapshots,
  deleteNotebookSnapshots,
  pruneToRecentNotebooks,
} from "../../store/notebookResults"
import {
  copyStoredOptions,
  deleteAllStoredOptions,
  notebookOptionsOwner,
} from "../../store/notebookOptions"
import {
  flushNotebookColumnSizing,
  removeNotebookBufferLayouts,
} from "../../scenes/Editor/Notebook/notebookColumnLayoutStore"
import { deleteOrphanCellResults } from "../../scenes/Editor/Notebook/orphanCellResults"
import { eventBus } from "../../modules/EventBus"
import { EventType } from "../../modules/EventBus/types"
import {
  emitUserAction,
  getBufferActionSeq,
} from "../../utils/notebooks/notebookAIBridge"
import {
  getController,
  forgetBuffer,
  noteAgentSwitchedAway,
  noteNotebookOpening,
  noteNotebookRemoval,
  releaseArchivedBuffer,
  setNotebookFullscreen,
  withBoundNotebookReadOnly,
} from "../../utils/notebooks/notebookController"
import { enqueueBufferTask } from "../../utils/notebooks/notebookBufferQueue"
import { aiConversationStore } from "../../store/aiConversations"
import { isMonitoringDashboard } from "../../utils/monitoring/identity"

import { useLiveQuery } from "dexie-react-hooks"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"

export const MAX_TABS = 100

const SNAPSHOT_COPY_ERROR_TOAST_ID = "notebook-snapshot-copy-error"

type IStandaloneCodeEditor = editor.IStandaloneCodeEditor

export type PreviewBufferContentDiff = {
  type: "diff"
  original: string
  modified: string
  conversationId?: ConversationId
}

export type PreviewBufferContentCode = {
  type: "code"
  value: string
}

export type PreviewBufferContent =
  | PreviewBufferContentDiff
  | PreviewBufferContentCode

export type ApplyAISQLChangeOptions = {
  newSQL: string
  queryKey?: QueryKey
}

export type ApplyAISQLChangeResult = {
  success: boolean
  finalQueryKey?: QueryKey
  queryStartOffset?: number
}

export type RemoveBufferOptions = {
  signal?: AbortSignal
  // An agent's removal is not reported back to it as a user action, a tab
  // that no longer exists is an error for it, and the tab it brings on screen
  // is the agent's opening.
  initiator?: "user" | "agent"
  // Whether the editor takes focus once the tab is gone. Off for callers that
  // keep keyboard focus themselves (the Tabs panel).
  focus?: boolean
}

export type DeleteBufferOptions = RemoveBufferOptions & {
  // Whether another tab is activated when the deleted tab was the active one.
  activateNext?: boolean
}

export type EditorContext = {
  editorRef: MutableRefObject<IStandaloneCodeEditor | null>
  monacoRef: MutableRefObject<Monaco | null>
  insertTextAtCursor: (text: string) => void
  appendQuery: (query: string) => void
  tabsDisabled: boolean
  setTabsDisabled: (disabled: boolean) => void
  buffers: Buffer[]
  activeBuffer: Buffer
  pendingDashboardTitle?: string
  // The tab on screen and the script lock as the latest switch and lock left
  // them, before React renders them into activeBuffer and tabsDisabled. Code
  // that decides after an await reads these: a switch or a script that
  // started meanwhile may not have rendered yet.
  getActiveBuffer: () => Buffer
  getActiveBufferId: () => Buffer["id"]
  getTabsDisabled: () => boolean
  // The live closed-tab preview, available only when a provider is mounted.
  getPreviewedBufferId?: () => number | null
  setActiveBuffer: (
    buffer: Buffer,
    options?: {
      focus?: boolean
      fromSearch?: boolean
      canActivate?: () => boolean
      signal?: AbortSignal
      notebookBatch?: NotebookBatch
      // An agent's switch (activate_tab, activate_notebook, or the next tab
      // after its archive_tab or delete_tab of the tab on screen) is named to
      // the runs of the notebooks it leaves and opens; a user's switch is not.
      initiator?: "user" | "agent"
      // The removed tab this one replaces on screen. The console made that
      // switch, not the user: an example requested on the removed tab is still
      // opened on screen when it loads.
      replacesRemovedId?: number
    },
  ) => Promise<boolean>
  takeNotebookBatch: (bufferId: number) => NotebookBatch | undefined
  // Changes when a batch is queued for the notebook already on screen, which
  // then takes it as a notebook takes one when it mounts.
  notebookBatchQueued: number
  addBuffer: (
    buffer?: Partial<Buffer>,
    options?: {
      shouldSelectAll?: boolean
      afterBufferId?: number
      activate?: boolean
      signal?: AbortSignal
      // The error shown at the tab limit, instead of the general one.
      tabLimitMessage?: string
    },
  ) => Promise<Buffer | undefined>
  addOrReuseBuffer: AddOrReuseBuffer
  deleteBuffer: (id: number, options?: DeleteBufferOptions) => Promise<void>
  archiveBuffer: (id: number, options?: RemoveBufferOptions) => Promise<void>
  duplicateNotebook: (
    id: number,
    options?: { activate?: boolean; signal?: AbortSignal },
  ) => Promise<Buffer | undefined>
  updateBuffer: (
    id: number,
    buffer?: Partial<Buffer>,
    setNewActiveBuffer?: boolean,
    signal?: AbortSignal,
  ) => Promise<void>
  closeBuffer: (id: number, options?: { focus?: boolean }) => Promise<void>
  restoreBuffer: (id: number, options?: { focus?: boolean }) => Promise<void>
  keepBufferOpen: (id: number, options?: { focus?: boolean }) => Promise<void>
  reorderBuffer: (id: number, toIndex: number) => Promise<void>
  clearArchivedBuffers: () => Promise<void>
  openExampleDashboard: (example: ExampleDashboard) => Promise<void>
  // Ids of the example dashboards whose file is being fetched.
  openingExampleIds: string[]
  runImportedNotebookCells: (
    bufferId: number,
    cellIds: string[],
  ) => Promise<void>
  openTableNotebook: (table: {
    name: string
    designatedTimestamp?: string
  }) => Promise<void>
  editorReadyTrigger: (editor: IStandaloneCodeEditor) => void
  previewBuffer: (id: number) => Promise<void>
  discardPreview: () => Promise<void>
  queryParamProcessedRef: MutableRefObject<boolean>
  isNavigatingFromSearchRef: MutableRefObject<boolean>
  // Opens the AI preview tab, or updates the existing one (also one still
  // being added), and activates it; while a script locks the tabs, only in
  // the background.
  showPreviewBuffer: (content: PreviewBufferContent) => Promise<void>
  // Closes the AI preview tabs. While a script locks the tabs, keyboard focus
  // stays where it is.
  closePreviewBuffer: () => Promise<void>
  // Puts an AI suggestion into the tab on screen. Refused while a script
  // locks the tabs: the tab on screen is the one running it.
  applyAISQLChange: (options: ApplyAISQLChangeOptions) => ApplyAISQLChangeResult
  // The AI chat's way to bring a tab on screen. Resolves whether the tab is
  // on screen once the switch has settled, with the tabs still free, so that
  // the caller may change the editor: a running script locks the tabs, and
  // then no tab is switched and the editor is left as it is.
  showBufferForAI: (bufferId: number, settleMs?: number) => Promise<boolean>
  executionRefs: MutableRefObject<ExecutionRefs>
  cleanupExecutionRefs: (bufferId: number) => void
  // Resolves whether the query is still where its key says, so that the
  // caller need not open a copy. It is then shown and highlighted in its tab,
  // unless a script locks the tabs: the running editor is left as it is.
  highlightQuery: (queryKey: QueryKey, bufferId: number) => Promise<boolean>
}

const defaultValues = {
  editorRef: { current: null },
  monacoRef: { current: null },
  insertTextAtCursor: () => undefined,
  appendQuery: () => undefined,
  tabsDisabled: false,
  setTabsDisabled: () => undefined,
  buffers: [],
  activeBuffer: fallbackBuffer,
  pendingDashboardTitle: undefined,
  getActiveBuffer: () => fallbackBuffer,
  getActiveBufferId: () => fallbackBuffer.id,
  getTabsDisabled: () => false,
  setActiveBuffer: () => Promise.resolve(false),
  takeNotebookBatch: () => undefined,
  notebookBatchQueued: 0,
  addBuffer: () => Promise.resolve(fallbackBuffer),
  addOrReuseBuffer: () =>
    Promise.resolve({ buffer: fallbackBuffer, count: 1, reused: false }),
  deleteBuffer: () => Promise.resolve(),
  archiveBuffer: () => Promise.resolve(),
  duplicateNotebook: () => Promise.resolve(undefined),
  updateBuffer: () => Promise.resolve(),
  closeBuffer: () => Promise.resolve(),
  restoreBuffer: () => Promise.resolve(),
  keepBufferOpen: () => Promise.resolve(),
  reorderBuffer: () => Promise.resolve(),
  clearArchivedBuffers: () => Promise.resolve(),
  openExampleDashboard: () => Promise.resolve(),
  openingExampleIds: [],
  runImportedNotebookCells: () => Promise.resolve(),
  openTableNotebook: () => Promise.resolve(),
  editorReadyTrigger: () => undefined,
  previewBuffer: () => Promise.resolve(),
  discardPreview: () => Promise.resolve(),
  queryParamProcessedRef: { current: false },
  isNavigatingFromSearchRef: { current: false },
  showPreviewBuffer: () => Promise.resolve(),
  closePreviewBuffer: () => Promise.resolve(),
  applyAISQLChange: () => ({ success: false }),
  showBufferForAI: () => Promise.resolve(false),
  executionRefs: { current: {} },
  cleanupExecutionRefs: () => undefined,
  highlightQuery: () => Promise.resolve(false),
}

const isPendingImportDeletion = (buffer: Buffer) =>
  (buffer as Record<string, unknown>)._markedForDeletion === true

// The stored tabs without the rows a running import is about to delete.
const loadStoredBuffers = async () =>
  (await bufferStore.getAll()).filter(
    (buffer) => !isPendingImportDeletion(buffer),
  )

type AddBufferOptions = NonNullable<Parameters<EditorContext["addBuffer"]>[1]>

export type AddedBuffer = {
  buffer: Buffer
  // The number of stored tabs afterwards.
  count: number
  // An open tab was returned and no tab was added: the open copy of the
  // example or monitoring dashboard, or the AI preview tab, updated with the
  // new preview.
  reused: boolean
}

// addBuffer, also telling whether an open copy was used instead of adding a
// tab.
export type AddOrReuseBuffer = (
  ...args: Parameters<EditorContext["addBuffer"]>
) => Promise<AddedBuffer | undefined>

const isOpenPreviewBuffer = (buffer: Buffer) =>
  buffer.isPreviewBuffer === true && !buffer.archived

// Adds a tab in one store transaction, named and placed from the stored tabs:
// a render's tab list can miss a tab another request or console tab has just
// added. A tab for an example or a monitoring dashboard (`templateId`) is not
// added while an open copy of it is (findOpenExampleCopy: for a dashboard, of
// the same table), and the open copy is returned instead: console tabs or
// requests that open the same template together leave one copy. Likewise the
// notebook of a Run all is not added while the one an earlier Run all of the
// same script from the same tab added is open (findRunAllNotebook): that one
// is returned, even at the tab limit. And there is one AI preview tab: a
// preview added while one is open, or is being added, replaces its content.
// Resolves undefined at the tab limit.
const addStoredBuffer = (
  newBuffer: Partial<Buffer> | undefined,
  {
    afterBufferId,
    signal,
  }: Pick<AddBufferOptions, "afterBufferId" | "signal"> = {},
): Promise<AddedBuffer | undefined> => {
  const fallback = makeFallbackBuffer(bufferTypeOf(newBuffer ?? {}))
  return db.transaction("rw", db.buffers, async () => {
    const storedBuffers = await loadStoredBuffers()
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError")
    }
    const openCopy =
      newBuffer?.templateId !== undefined
        ? findOpenExampleCopy(
            storedBuffers,
            newBuffer.templateId,
            newBuffer.monitoring?.target,
          )
        : newBuffer?.runAllSource !== undefined
          ? findRunAllNotebook(storedBuffers, newBuffer.runAllSource)
          : undefined
    if (openCopy) {
      return { buffer: openCopy, count: storedBuffers.length, reused: true }
    }
    const openPreview = newBuffer?.isPreviewBuffer
      ? storedBuffers.find(isOpenPreviewBuffer)
      : undefined
    if (openPreview) {
      const preview = {
        label: newBuffer?.label ?? openPreview.label,
        previewContent: newBuffer?.previewContent,
      }
      await db.buffers.update(openPreview.id as number, preview)
      return {
        buffer: { ...openPreview, ...preview },
        count: storedBuffers.length,
        reused: true,
      }
    }
    if (storedBuffers.length >= MAX_TABS) return undefined

    const currentDefaultTabNumbers = storedBuffers
      .filter((buffer) => {
        if (!buffer.label.startsWith(fallback.label)) return false
        if (newBuffer?.notebookViewState)
          return buffer.notebookViewState !== undefined
        if (newBuffer?.metricsViewState)
          return buffer.metricsViewState !== undefined
        return true
      })
      .map((buffer) => buffer.label.slice(fallback.label.length + 1))
      .filter(Boolean)
      .map((n) => parseInt(n, 10))
      .sort()

    const nextNumber = () => {
      for (let i = 0; i <= currentDefaultTabNumbers.length; i++) {
        const next = i + 1
        if (!currentDefaultTabNumbers.includes(next)) {
          return next
        }
      }
    }

    const activeBuffers = sortPinnedBuffers(storedBuffers)
    const insertAfter =
      afterBufferId !== undefined
        ? activeBuffers.find((b) => b.id === afterBufferId)
        : undefined
    const position = insertAfter
      ? insertAfter.position + 1
      : nextOpenPosition(storedBuffers)

    const buffer = makeBuffer({
      ...newBuffer,
      label: newBuffer?.label ?? `${fallback.label} ${nextNumber()}`,
      position,
    })

    if (insertAfter) {
      const toShift = activeBuffers.filter(
        (b) => typeof b.id === "number" && b.position >= position,
      )
      for (const b of toShift) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError")
        }
        await db.buffers.update(b.id as number, {
          position: b.position + 1,
        })
      }
    }
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError")
    }
    const id = await db.buffers.add(buffer)
    return {
      buffer: { ...buffer, id },
      count: storedBuffers.length + 1,
      reused: false,
    }
  })
}

const EditorContext = createContext<EditorContext>(defaultValues)

// The editor context value changes on every buffer write (each keystroke in the
// SQL editor). Layout-level consumers that only need to know which tab is
// active read this narrow, memoized summary instead.
export type ActiveBufferSummary = {
  id: number | undefined
  isNotebook: boolean
  canRerunResult: boolean
}

const ActiveBufferSummaryContext = createContext<ActiveBufferSummary>({
  id: undefined,
  isNotebook: false,
  canRerunResult: false,
})

const trackFullscreenLink = (notebookId: number) =>
  void trackEvent(ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE, {
    notebookId,
    fullscreen: true,
    trigger: "link",
  })

export const EditorProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const editorRef = useRef<IStandaloneCodeEditor>(null)
  const monacoRef = useRef<Monaco>(null)
  const executionRefs = useRef<ExecutionRefs>({})
  const [loadedMonaco, setLoadedMonaco] = useState<Monaco | null>(null)
  const [temporaryBufferId, setTemporaryBufferIdState] = useState<
    number | null
  >(null)
  const temporaryBufferIdRef = useRef<number | null>(null)
  const setTemporaryBufferId = useCallback((id: number | null) => {
    temporaryBufferIdRef.current = id
    setTemporaryBufferIdState(id)
  }, [])
  const getPreviewedBufferId = useCallback(
    () => temporaryBufferIdRef.current,
    [],
  )
  const [tabsDisabled, setTabsDisabledState] = useState(false)
  const tabsDisabledRef = useRef(false)
  const setTabsDisabled = useCallback((disabled: boolean) => {
    tabsDisabledRef.current = disabled
    setTabsDisabledState(disabled)
  }, [])
  const getTabsDisabled = useCallback(() => tabsDisabledRef.current, [])
  const rawBuffers = useLiveQuery(bufferStore.getAll, [])
  const buffers = useMemo(() => {
    if (!rawBuffers) return undefined
    return rawBuffers
      .filter((buffer) => !isPendingImportDeletion(buffer))
      .map((buffer) => ({
        ...buffer,
        isTemporary: buffer.id === temporaryBufferId,
      }))
  }, [rawBuffers, temporaryBufferId])

  const activeBufferId = useLiveQuery(
    () => bufferStore.getActiveId(),
    [],
  )?.value

  const [activeBuffer, setActiveBufferState] = useState<Buffer>(fallbackBuffer)
  const [notebookBatchQueued, setNotebookBatchQueued] = useState(0)
  const activeIsNotebook = !!activeBuffer.notebookViewState
  const canRerunResult =
    activeBuffer.editorViewState !== undefined && !activeBuffer.isTemporary
  const activeBufferSummary = useMemo<ActiveBufferSummary>(
    () => ({
      id: activeBuffer.id,
      isNotebook: activeIsNotebook,
      canRerunResult,
    }),
    [activeBuffer.id, activeIsNotebook, canRerunResult],
  )
  const activeBufferRef = useRef(activeBuffer)
  const notebookBatchRef = useRef<{
    bufferId: number
    batch: NotebookBatch
    session: AuthSession
  }>(undefined)
  const getActiveBuffer = useCallback(() => activeBufferRef.current, [])
  const getActiveBufferId = useCallback(() => activeBufferRef.current.id, [])
  const focusEditorOnMountRef = useRef(true)
  const recentBufferIdsRef = useRef<number[]>([])
  const bufferSwitchQueueRef = useRef<Promise<void>>(Promise.resolve())
  const bufferRemovalQueueRef = useRef<Promise<void>>(Promise.resolve())
  const searchUpdateTimeoutRef = useRef<number | null>(null)
  const queryParamProcessedRef = useRef(false)
  const isNavigatingFromSearchRef = useRef(false)

  const ranOnce = useRef(false)

  // Showcase deployments open the first example dashboard for a first-time
  // visitor, so the first paint is live charts rather than an empty editor.
  // SettingsProvider mounts us only after the configuration has loaded.
  const { consoleConfig } = useSettings()
  const [exampleLink] = useState(() =>
    readExampleLink({
      search: window.location.search,
      consoleConfig,
      autoOpened: getValue(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED) !== "",
    }),
  )
  const startupExample = exampleLink.fetchExample
  const checkedDashboardIds = useRef(new Set<number>())
  const [pendingDashboardRuns, setPendingDashboardRuns] = useState<number[]>([])
  const dashboardChecks = useRef(new Map<number, Promise<boolean>>())
  const [checkingDashboards, setCheckingDashboards] = useState(
    () => new Map<number, string>(),
  )
  const pendingDashboardTitle =
    typeof activeBuffer.id === "number" && !activeBuffer.isTemporary
      ? checkingDashboards.get(activeBuffer.id)
      : undefined
  // The first example is being fetched for a first-time visitor: a spinner
  // stands in for the console until the tab exists or the fetch fails.
  const [loadingFirstExample, setLoadingFirstExample] = useState(false)

  // One request per example or table at a time: a double-click must not create
  // two tabs while the first is still being fetched or written.
  const exampleRequestsRef = useRef(new Map<string, Promise<void>>())
  // The example the user asked for last: only its tab is activated when it
  // loads, whichever example's file arrives first, and only while the tab
  // active at that request still is.
  const lastExampleRequestRef = useRef<ExampleRequest | null>(null)
  const [openingExampleIds, setOpeningExampleIds] = useState<string[]>([])
  const tableNotebookRequestsRef = useRef(new Map<string, Promise<void>>())

  // A notebook whose example is no longer configured (the operator removed or
  // renamed it) becomes a regular notebook: listed with the user's tabs and
  // kept in history when closed.
  const examplesById = useMemo(
    () =>
      new Map(
        hasExampleDashboards(consoleConfig)
          ? consoleConfig.exampleDashboards.map((example) => [
              example.id,
              example,
            ])
          : [],
      ),
    [consoleConfig],
  )
  const dashboardToCheck = useCallback(
    (buffer: Buffer): StoredDashboardSource | undefined => {
      if (
        buffer.templateId === undefined ||
        buffer.id === undefined ||
        !buffer.notebookViewState ||
        buffer.archived ||
        buffer.isTemporary ||
        checkedDashboardIds.current.has(buffer.id)
      )
        return
      if (buffer.monitoring && isMonitoringDashboard(buffer))
        return { monitoring: buffer.monitoring.target }
      const example = examplesById.get(buffer.templateId)
      if (example) return { example }
    },
    [examplesById],
  )
  const prepareDashboard = useCallback(
    (buffer: Buffer, source: StoredDashboardSource, fullscreen = false) => {
      const id = buffer.id as number
      const inFlight = dashboardChecks.current.get(id)
      if (inFlight) return inFlight

      const title = "example" in source ? source.example.title : buffer.label
      setCheckingDashboards((checks) => new Map(checks).set(id, title))
      const stillActive = () =>
        activeBufferRef.current.id === id &&
        !activeBufferRef.current.isTemporary
      const ready = refreshStoredDashboard(id, source)
        .catch((error) => {
          console.warn("Could not restore the dashboard:", error)
          return { buffer, updated: undefined }
        })
        .then(async ({ buffer: current, updated }) => {
          checkedDashboardIds.current.add(id)
          if (updated) setPendingDashboardRuns((ids) => [...ids, id])
          if (!stillActive()) return false

          if (!current || current.archived) {
            // Another window can close the tab during the check. Do not
            // mount the stale copy or reclaim a tab the user switched away from.
            const next = (await loadStoredBuffers()).find(
              (tab) => tab.id !== id && !tab.archived,
            )
            if (next?.id !== undefined && stillActive()) {
              await bufferStore.setActiveId(next.id, id)
              if (stillActive()) {
                activeBufferRef.current = next
                setActiveBufferState(next)
              }
            }
            return false
          }
          if (fullscreen && current.templateId === buffer.templateId) {
            trackFullscreenLink(id)
            void setNotebookFullscreen(id, true).catch(() => undefined)
          }
          activeBufferRef.current = current
          setActiveBufferState(current)
          return true
        })
        .finally(() => {
          dashboardChecks.current.delete(id)
          setCheckingDashboards((checks) => {
            const next = new Map(checks)
            next.delete(id)
            return next
          })
        })
      dashboardChecks.current.set(id, ready)
      return ready
    },
    [],
  )
  useEffect(() => {
    if (!rawBuffers) return
    const stale = rawBuffers.filter(
      (buffer) =>
        typeof buffer.id === "number" &&
        buffer.templateId !== undefined &&
        !examplesById.has(buffer.templateId) &&
        !isMonitoringDashboard(buffer),
    )
    if (stale.length === 0) return
    void db
      .transaction("rw", db.buffers, async () => {
        for (const buffer of stale) {
          const id = buffer.id as number
          const current = await db.buffers.get(id)
          if (
            current &&
            current.templateId === buffer.templateId &&
            !isMonitoringDashboard(current)
          )
            await db.buffers.update(id, { templateId: undefined })
        }
      })
      .catch((error: unknown) => {
        console.error("Could not detach removed example dashboards:", error)
      })
  }, [rawBuffers, examplesById])

  useSchemaCompletionProvider(loadedMonaco)

  const cleanupExecutionRefs = useCallback((bufferId: number) => {
    delete executionRefs.current[bufferId.toString()]
  }, [])

  const setActiveBuffer = useCallback<EditorContext["setActiveBuffer"]>(
    (requestedBuffer, options) => {
      const switchBuffer = async (): Promise<
        boolean | { ready: Promise<boolean> }
      > => {
        const buffer = requestedBuffer
        const canActivate = options?.canActivate
        // A Run gesture belongs to this activation only. Reopening the
        // notebook later must never replay its SQL.
        const queueNotebookBatch = () => {
          notebookBatchRef.current =
            options?.notebookBatch && typeof buffer.id === "number"
              ? {
                  bufferId: buffer.id,
                  batch: options.notebookBatch,
                  session: authSessionState.capture(),
                }
              : undefined
        }
        try {
          const currentActiveBufferId = (await bufferStore.getActiveId())?.value
          options?.signal?.throwIfAborted()
          if (canActivate && !canActivate()) return false

          // Already active only if it is also the tab on screen: the stored id
          // alone can lag behind (see activateStored).
          if (currentActiveBufferId) {
            if (
              buffer.id === currentActiveBufferId &&
              activeBufferRef.current.id === buffer.id
            ) {
              const ready = dashboardChecks.current.get(buffer.id)
              if (ready && !options?.notebookBatch) return { ready }
              // The open notebook takes a new batch at once, which would stop
              // the script holding the tabs.
              if (options?.notebookBatch && tabsDisabledRef.current)
                return false
              if (!ready) {
                activeBufferRef.current = buffer
                setActiveBufferState(buffer)
              }
              if (options?.notebookBatch) {
                queueNotebookBatch()
                setNotebookBatchQueued((count) => count + 1)
              }
              return ready ? { ready } : true
            }
          }

          const previousBufferId = activeBufferRef.current.id
          const previousBuffer =
            typeof previousBufferId === "number"
              ? await bufferStore.getById(previousBufferId)
              : undefined

          options?.signal?.throwIfAborted()
          if (canActivate && !canActivate()) return false
          // Stop can still cancel the transaction's read. Once its write
          // commits, finish the switch rather than rolling the active id back.
          await bufferStore.setActiveId(
            buffer.id as number,
            undefined,
            options?.signal,
          )
          if (canActivate && !canActivate()) {
            // The editor or drawer changed while IndexedDB was writing. Keep
            // the visible tab and restore its id if this write still owns it.
            const restoreId =
              typeof currentActiveBufferId === "number"
                ? currentActiveBufferId
                : previousBufferId
            if (typeof restoreId === "number")
              await bufferStore.setActiveId(restoreId, buffer.id)
            return false
          }
          const recentIds = recentBufferIdsRef.current.filter(
            (id) => id !== buffer.id,
          )
          recentBufferIdsRef.current =
            previousBuffer &&
            !previousBuffer.archived &&
            !previousBuffer.isTemporary
              ? pushRecentBuffer(recentIds, previousBuffer.id as number)
              : recentIds
          queueNotebookBatch()
          // Before the switch unmounts the open notebook: its runs report the
          // agent's switch, not the user leaving.
          if (
            options?.initiator === "agent" &&
            previousBuffer?.notebookViewState &&
            previousBuffer.id !== buffer.id
          ) {
            noteAgentSwitchedAway(previousBuffer.id as number)
          }
          // Before the switch mounts the notebook it opens: its background
          // runs report the agent's own opening, not the user's.
          noteNotebookOpening(buffer.id as number, options?.initiator ?? "user")
          const exampleRequest = lastExampleRequestRef.current
          if (
            exampleRequest &&
            options?.replacesRemovedId !== undefined &&
            exampleRequest.activeBufferId === options.replacesRemovedId
          ) {
            lastExampleRequestRef.current = {
              ...exampleRequest,
              activeBufferId: buffer.id,
            }
          }
          const dashboard = dashboardToCheck(buffer)
          const ready = dashboard
            ? prepareDashboard(buffer, dashboard)
            : undefined
          activeBufferRef.current = buffer
          focusEditorOnMountRef.current = options?.focus !== false
          setActiveBufferState(buffer)

          if (options?.fromSearch) {
            isNavigatingFromSearchRef.current = true
          }

          if (
            editorRef.current &&
            monacoRef.current &&
            !buffer.notebookViewState
          ) {
            const currentModel = editorRef.current.getModel()
            if (currentModel) {
              currentModel.dispose()
            }

            const model = monacoRef.current.editor.createModel(
              buffer.value,
              QuestDBLanguageName,
            )
            editorRef.current.setModel(model)
            clearModelMarkers(monacoRef.current, editorRef.current)

            if (buffer.editorViewState) {
              editorRef.current.restoreViewState(buffer.editorViewState)
            }

            if (options?.focus !== false) {
              editorRef.current.focus()
            }
          }
          return ready ? { ready } : true
        } catch (e) {
          if (canActivate || options?.signal) throw e
          console.warn("Error setting active buffer:", e)
          return false
        }
      }
      const request = bufferSwitchQueueRef.current.then(switchBuffer)
      bufferSwitchQueueRef.current = request.then(
        () => undefined,
        () => undefined,
      )
      // The tab switch is committed; don't keep the switch queue locked
      // behind a definition fetch. Callers may still await the content.
      return request.then((result) =>
        typeof result === "boolean" ? result : result.ready,
      )
    },
    [dashboardToCheck, prepareDashboard],
  )

  const takeNotebookBatch = useCallback((bufferId: number) => {
    const pending = notebookBatchRef.current
    if (
      pending?.bufferId !== bufferId ||
      activeBufferRef.current.id !== bufferId
    )
      return
    notebookBatchRef.current = undefined
    if (pending.session.isCurrent()) return pending.batch
  }, [])

  useEffect(() => {
    if (notebookBatchRef.current?.bufferId !== activeBufferRef.current.id)
      notebookBatchRef.current = undefined
  }, [activeBuffer.id])

  const showBufferForAI: EditorContext["showBufferForAI"] = useCallback(
    async (bufferId, settleMs = 100) => {
      if (tabsDisabledRef.current) return false
      if (activeBufferRef.current.id !== bufferId) {
        const buffer = await bufferStore.getById(bufferId)
        if (!buffer || buffer.archived || tabsDisabledRef.current) return false
        await setActiveBuffer(buffer)
      }
      await new Promise((resolve) => setTimeout(resolve, settleMs))
      return !tabsDisabledRef.current && activeBufferRef.current.id === bufferId
    },
    [setActiveBuffer],
  )

  const highlightQuery = useCallback(
    async (queryKey: QueryKey, bufferId: number): Promise<boolean> => {
      const buffer = await bufferStore.getById(bufferId)
      if (!buffer || buffer.archived) {
        return false
      }

      const { queryText, startOffset, endOffset } = parseQueryKey(queryKey)
      const contentAtOffset = buffer.value.slice(startOffset, endOffset)
      if (normalizeQueryText(contentAtOffset) !== queryText) {
        return false
      }

      // A running script locks the tabs: the editor running it is neither
      // switched nor moved, here or once the tab switch has settled.
      if (!(await showBufferForAI(bufferId))) return true

      if (!editorRef.current) {
        return false
      }
      const model = editorRef.current.getModel()
      if (!model) {
        return false
      }

      const startPosition = model.getPositionAt(startOffset)
      const endPosition = model.getPositionAt(endOffset)

      editorRef.current.revealPositionNearTop(startPosition)
      editorRef.current.setPosition(startPosition)

      const decorationIds = model.deltaDecorations(
        [],
        [
          {
            range: {
              startLineNumber: startPosition.lineNumber,
              startColumn: startPosition.column,
              endLineNumber: endPosition.lineNumber,
              endColumn: endPosition.column,
            },
            options: {
              isWholeLine: false,
              className: "aiQueryHighlight",
            },
          },
        ],
      )

      editorRef.current.focus()

      setTimeout(() => {
        if (!model.isDisposed()) {
          model.deltaDecorations(decorationIds, [])
        }
      }, 1000)

      return true
    },
    [showBufferForAI],
  )

  const addOrReuseBuffer: AddOrReuseBuffer = useCallback(
    async (
      newBuffer,
      {
        shouldSelectAll = false,
        afterBufferId,
        activate = true,
        signal,
        tabLimitMessage,
      } = {},
    ) => {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError")
      }
      const added = await addStoredBuffer(newBuffer, { afterBufferId, signal })
      if (!added) {
        toast.error(tabLimitMessage ?? tabLimitReachedMessage(MAX_TABS))
        return undefined
      }

      const { buffer, count, reused } = added
      // A concurrent open may already have saved the definition we just fetched.
      if (
        buffer.id !== undefined &&
        buffer.templateId !== undefined &&
        (!reused ||
          (buffer.label === newBuffer?.label &&
            buffer.notebookViewState &&
            newBuffer.notebookViewState &&
            !notebookExampleDefinitionChanged(
              buffer.notebookViewState,
              newBuffer.notebookViewState,
            )))
      )
        checkedDashboardIds.current.add(buffer.id)
      if (!reused) {
        void trackEvent(ConsoleEvent.TAB_ADD, {
          type: bufferTypeOf(newBuffer ?? {}),
          count,
        })
      }

      const shouldActivate = activate && !tabsDisabledRef.current
      if (shouldActivate) {
        await setActiveBuffer(buffer, { focus: true })
      }

      if (
        shouldActivate &&
        shouldSelectAll &&
        editorRef.current &&
        !newBuffer?.notebookViewState
      ) {
        const model = editorRef.current.getModel()
        if (model) {
          editorRef.current.setSelection(model.getFullModelRange())
        }
      }

      return added
    },
    [setActiveBuffer],
  )

  const addBuffer: EditorContext["addBuffer"] = useCallback(
    async (newBuffer, options) =>
      (await addOrReuseBuffer(newBuffer, options))?.buffer,
    [addOrReuseBuffer],
  )

  const showPreviewBuffer: EditorContext["showPreviewBuffer"] = useCallback(
    async (content) => {
      const previewContent: PreviewContent =
        content.type === "diff"
          ? {
              type: "diff",
              original: content.original,
              modified: content.modified,
              conversationId: content.conversationId,
            }
          : {
              type: "code",
              value: content.value,
            }

      const label = content.type === "diff" ? "AI Suggestion" : "Preview"

      // The stored tabs decide whether the preview tab exists: a second click
      // before the tab list re-renders updates the tab the first one adds.
      await addOrReuseBuffer({
        label,
        value: "",
        isPreviewBuffer: true,
        previewContent,
      })
    },
    [addOrReuseBuffer],
  )

  // The page starts without the undo histories that kept deleted cells'
  // stored results, so those results go before any notebook opens.
  useEffect(() => {
    void deleteOrphanCellResults()
  }, [])

  useEffect(() => {
    let cancelled = false
    void loader.init().then((m) => {
      if (!cancelled) setLoadedMonaco(m)
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (ranOnce.current || !buffers || !activeBufferId) return
    ranOnce.current = true

    const stored = buffers.find((buffer) => buffer.id === activeBufferId)
    const restored =
      (stored && !stored.archived
        ? stored
        : buffers.find((buffer) => !buffer.archived)) ?? fallbackBuffer
    const activate = (buffer: Buffer) => {
      activeBufferRef.current = buffer
      setActiveBufferState(buffer)
      if (buffer.id !== undefined && buffer.id !== activeBufferId)
        void bufferStore.setActiveId(buffer.id)
    }
    const restore = (buffer: Buffer, fullscreen = false) => {
      const finish = (copy: Buffer) => {
        if (
          fullscreen &&
          copy.templateId === buffer.templateId &&
          copy.id === buffer.id &&
          copy.id !== undefined
        ) {
          trackFullscreenLink(copy.id)
          void setNotebookFullscreen(copy.id, true).catch(() => undefined)
        }
        activate(copy)
      }
      const dashboard = dashboardToCheck(buffer)
      if (dashboard) {
        void prepareDashboard(buffer, dashboard, fullscreen)
        activate(buffer)
      } else {
        finish(buffer)
      }
    }

    clearExampleLinkParams()
    const startup = planExampleStartup(exampleLink, buffers, MAX_TABS)
    if (startup.kind === "stored") {
      if (startup.error) toast.error(startup.error)
      if (startup.markAutoOpened)
        setValue(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
      restore(restored)
      return
    }
    if (startup.kind === "reuse") {
      void trackEvent(ConsoleEvent.TAB_PANEL_EXAMPLE_OPEN, {
        id: startup.example.id,
        source: "link",
        reused: true,
      })
      restore(startup.buffer, exampleLink.fullscreen)
      return
    }

    // A first visit or a link to a new example loads its definition before
    // inserting the tab. An existing stored tab remains the fallback.
    const { example, source, markAutoOpened } = startup
    setLoadingFirstExample(true)
    void trackEvent(ConsoleEvent.TAB_PANEL_EXAMPLE_OPEN, {
      id: example.id,
      source,
      reused: false,
    })
    void fetchExampleDefinition(example.path)
      .then(async ({ notebookViewState }) => {
        const added = await addStoredBuffer({
          label: example.title,
          notebookViewState: exampleLink.fullscreen
            ? { ...notebookViewState, fullscreen: true }
            : notebookViewState,
          templateId: example.id,
        })
        if (!added) throw new Error(tabLimitReachedMessage(MAX_TABS))
        const { buffer, reused } = added
        const id = buffer.id as number
        if (!reused) checkedDashboardIds.current.add(id)
        if (exampleLink.fullscreen) {
          trackFullscreenLink(id)
          if (reused) await setNotebookFullscreen(id, true)
        }
        await bufferStore.setActiveId(id)
        activeBufferRef.current = buffer
        setActiveBufferState(buffer)
        if (markAutoOpened)
          setValue(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
        if (!reused) setPendingDashboardRuns((ids) => [...ids, id])
        void trackEvent(ConsoleEvent.NOTEBOOK_EXAMPLE_LOAD, {
          templateId: example.id,
          source,
          outcome: "success",
        })
      })
      .catch((error) => {
        void trackEvent(ConsoleEvent.NOTEBOOK_EXAMPLE_LOAD, {
          templateId: example.id,
          source,
          outcome: "error",
        })
        console.error("Could not open the example dashboard:", error)
        toast.error(exampleErrorMessage(example.title, error))
        restore(restored)
      })
      .finally(() => setLoadingFirstExample(false))
  }, [buffers, activeBufferId, exampleLink, dashboardToCheck, prepareDashboard])

  // Wait for the workspace (including the notebook runtime) to mount before
  // filling the result panes of new and updated dashboards.
  useEffect(() => {
    if (
      pendingDashboardTitle ||
      loadingFirstExample ||
      activeBuffer === fallbackBuffer ||
      !pendingDashboardRuns.length
    )
      return
    for (const id of pendingDashboardRuns) void runNotebookAutomatically(id)
    setPendingDashboardRuns([])
  }, [
    activeBuffer,
    pendingDashboardTitle,
    loadingFirstExample,
    pendingDashboardRuns,
  ])

  if (loadingFirstExample && startupExample)
    return <ExampleDashboardLoading title={startupExample.title} />

  if (!buffers || !activeBufferId || activeBuffer === fallbackBuffer) {
    return null
  }

  const updateBuffer = async (
    id: number,
    payload?: Partial<Buffer>,
    setNewActiveBuffer = false,
    signal?: AbortSignal,
  ): Promise<void> => {
    // The SQL editor holds the active tab's cursor and scroll; for any other
    // tab it would save the active tab's position as that tab's.
    const editorViewState =
      id === activeBufferRef.current.id
        ? editorRef.current?.saveViewState()
        : undefined
    const bufferType = await bufferStore.getBufferTypeById(id)
    signal?.throwIfAborted()
    let newPosition = null
    let clearPreview = false

    if (payload && "isTemporary" in payload) {
      if (payload.isTemporary) {
        setTemporaryBufferId(id)
      } else if (id === temporaryBufferId) {
        if (payload.archived !== false) {
          newPosition = -1
        } else if (payload.position === undefined) {
          newPosition = nextOpenPosition(buffers)
        }
        clearPreview = true
      }
    }

    const { isTemporary: _, ...dbPayload } = payload || {}
    const isPreviewContentWrite =
      id === temporaryBufferId && !(payload && "isTemporary" in payload)
    const {
      value: _value,
      metricsViewState: _metrics,
      notebookViewState: _notebook,
      ...previewSafePayload
    } = dbPayload
    const effectivePayload = {
      ...(isPreviewContentWrite ? previewSafePayload : dbPayload),
      ...(newPosition !== null ? { position: newPosition } : {}),
    }

    if (Object.keys(effectivePayload).length > 0) {
      await bufferStore.update(
        id,
        {
          ...effectivePayload,
          ...(editorViewState && bufferType === BufferType.SQL
            ? { editorViewState }
            : {}),
        },
        signal,
      )
    }
    // A cancelled restore must leave a closed tab's preview in place.
    if (clearPreview && temporaryBufferIdRef.current === id) {
      setTemporaryBufferId(null)
    }
    const promotedActive = promoteActivePreview(activeBufferRef.current, id, {
      ...payload,
      ...effectivePayload,
    })
    if (promotedActive) {
      activeBufferRef.current = promotedActive
      setActiveBufferState(promotedActive)
    }
    if (setNewActiveBuffer) {
      await setActiveBufferOnRemoved(id)
    }
    if (searchUpdateTimeoutRef.current) {
      window.clearTimeout(searchUpdateTimeoutRef.current)
    }

    const searchUpdateKeys = ["value", "label", "archived", "notebookViewState"]
    const keys = Object.keys(payload || {})
    if (searchUpdateKeys.some((key) => keys.includes(key))) {
      searchUpdateTimeoutRef.current = window.setTimeout(() => {
        const contentOnlyKeys = ["value", "notebookViewState"]
        const metaUpdate = !(
          keys.length === 1 && contentOnlyKeys.includes(keys[0])
        )
        const contentUpdate = keys.some((key) => contentOnlyKeys.includes(key))
        eventBus.publish(EventType.BUFFERS_UPDATED, {
          type: "update",
          metaUpdate,
          contentUpdate,
          bufferId: id,
        })
        searchUpdateTimeoutRef.current = null
      }, 300)
    }
  }

  const setActiveBufferOnRemoved = async (
    id: number,
    focus = true,
    snapshot: Buffer[] = buffers,
    initiator: "user" | "agent" = "user",
  ) => {
    const activeBufferId = (await bufferStore.getActiveId())?.value
    recentBufferIdsRef.current = recentBufferIdsRef.current.filter(
      (recentId) => recentId !== id,
    )
    if (typeof activeBufferId !== "undefined" && activeBufferId === id) {
      const nextActive = await resolveNextActiveBuffer({
        snapshot,
        loadStored: loadStoredBuffers,
        removedId: id,
        recentIds: recentBufferIdsRef.current,
        previewId: temporaryBufferId,
      })
      // A tab the user opened meanwhile, such as an example they clicked
      // right after the close, stays on screen.
      await setActiveBuffer(nextActive ?? fallbackBuffer, {
        focus,
        initiator,
        replacesRemovedId: id,
        canActivate: () => activeBufferRef.current.id === id,
      })
    } else if (focus) {
      editorRef.current?.focus()
    }
  }

  // `ifGone`: a removal whose tab no longer exists. An agent's tool is told
  // so; the user's own removal, and the AI preview tab's, which two paths may
  // close at once, have nothing left to do.
  const enqueueBufferRemoval = (
    id: number,
    { initiator = "user", signal }: RemoveBufferOptions,
    remove: (target: Buffer, snapshot: Buffer[]) => Promise<void>,
    ifGone: "error" | "ignore" = initiator === "agent" ? "error" : "ignore",
  ) => {
    const result = bufferRemovalQueueRef.current.then(async () => {
      const stored = await loadStoredBuffers()
      // Stop can arrive while queued or reading the tabs. Once the write
      // starts, finish the switch and cleanup even if the turn stops.
      signal?.throwIfAborted()
      const target = stored.find((buffer) => buffer.id === id)
      if (!target) {
        if (ifGone === "error") {
          throw new NotebookToolError("deleted", `Tab ${id} no longer exists.`)
        }
        return
      }
      if (
        !target.archived &&
        !target.isPreviewBuffer &&
        sortPinnedBuffers(stored).length <= 1
      ) {
        const error = new NotebookToolError(
          "last_tab",
          "Cannot close or delete the only open tab. Create another tab first.",
        )
        if (initiator === "agent") throw error
        toast.error(error.message)
        return
      }
      await remove(target, stored)
    })
    bufferRemovalQueueRef.current = result.catch(() => undefined)
    return result
  }

  const archiveBuffer: EditorContext["archiveBuffer"] = (id, options = {}) =>
    enqueueBufferRemoval(id, options, async (target, snapshot) => {
      if (target.archived) return
      const { initiator = "user", focus, signal } = options
      await updateBuffer(
        id,
        {
          archived: true,
          archivedAt: new Date().getTime(),
          position: -1,
          // An explicitly archived example becomes a recoverable personal copy.
          // The example menu can then open a fresh copy of the template.
          ...(target.templateId !== undefined ? { templateId: undefined } : {}),
        },
        false,
        signal,
      )
      // Report a completed close only after the archive is stored, but before
      // switching tabs or compacting positions.
      if (initiator === "user") {
        emitUserAction({
          kind: "user_archived_tab",
          bufferId: id,
          tabKind: tabKindOf(target),
          label: target.label,
        })
      }
      // Before the switch unmounts the open notebook: its runs report the
      // archive, not the user leaving.
      if (target.notebookViewState) noteNotebookRemoval(id, "notebook_archived")
      await setActiveBufferOnRemoved(id, focus, snapshot, initiator)
      await compactPositionsAfterRemoval(target, snapshot)
      eventBus.publish(EventType.BUFFERS_UPDATED, {
        type: "archive",
        bufferId: id,
      })
      if (target.notebookViewState) {
        releaseArchivedBuffer(id)
      }
    })

  const duplicateNotebook: EditorContext["duplicateNotebook"] = async (
    id,
    { activate = true, signal } = {},
  ) => {
    // The stored row: the render-time list can miss what an earlier call of
    // the same agent tool batch changed, such as the name the copy follows.
    const source = await bufferStore.getById(id)
    const sourceView = source?.notebookViewState
    if (!sourceView) return undefined

    const { view, controller } = await withBoundNotebookReadOnly(
      id,
      (v, ctrl) => Promise.resolve({ view: v, controller: ctrl }),
      signal,
    ).catch((error) => {
      if (signal?.aborted) throw error
      return { view: sourceView, controller: undefined }
    })
    // Persist any throttled live chart frame so the copy carries the frame the
    // source currently shows, not the last one on disk.
    try {
      await controller?.flushChartSnapshots?.()
    } catch {
      // Best-effort — a flush failure must never block the duplicate
    }
    const { notebookViewState, cellIdMap } =
      cloneNotebookViewStateWithCellIdMap(view)
    const sourceQueries = new Map(
      view.cells.map((cell) => [cell.id, getQueriesFromText(cell.value)]),
    )
    const duplicate = await addBuffer(
      {
        label: nextCopyLabel(source.label),
        notebookViewState,
      },
      { afterBufferId: id, activate: false, signal },
    )
    if (!duplicate?.id) return undefined
    const duplicateId = duplicate.id
    if (source.templateId !== undefined) {
      void trackEvent(ConsoleEvent.NOTEBOOK_EXAMPLE_COPY, {
        templateId: source.templateId,
      })
    }

    const resultsCopied = enqueueBufferTask(duplicateId, async () => {
      await copyStoredOptions(
        notebookOptionsOwner(id),
        notebookOptionsOwner(duplicateId),
      ).catch(() => undefined)
      try {
        await copyNotebookSnapshots(id, duplicateId, cellIdMap, (snapshot) => {
          const queries = sourceQueries.get(snapshot.cellId)
          return (
            queries !== undefined &&
            snapshotResultsMatchQueries(snapshot.results, queries)
          )
        })
      } catch (error) {
        console.error("Failed to copy notebook result snapshots", error)
        toast.error(
          "The notebook was duplicated, but its saved results could not be copied.",
          { toastId: SNAPSHOT_COPY_ERROR_TOAST_ID },
        )
      }
    })

    if (activate) await setActiveBuffer(duplicate, { focus: true })
    else void resultsCopied.then(() => pruneToRecentNotebooks())
    return duplicate
  }

  const deleteBufferNow = async (
    target: Buffer,
    snapshot: Buffer[],
    {
      activateNext = true,
      initiator = "user",
      focus,
    }: DeleteBufferOptions = {},
    alreadyDeleted = false,
  ) => {
    const id = target.id as number
    // The AI diff tab is not a user tab and agents never see it in
    // <workspace>: its removal is not a user deletion, whatever path closed it.
    // Reported before the tab leaves the tab bar, so an agent never sees the
    // tab gone but not deleted: the tab list shows the delete before it is
    // committed (Dexie's optimistic live queries).
    if (initiator === "user" && !target.isPreviewBuffer) {
      emitUserAction({
        kind: "user_deleted_tab",
        bufferId: id,
        tabKind: tabKindOf(target),
        label: target.label,
      })
    }
    if (!alreadyDeleted) await bufferStore.delete(id)
    // Before the switch unmounts the open notebook: its runs report the
    // deletion, not the user leaving.
    if (target.notebookViewState) noteNotebookRemoval(id, "notebook_deleted")
    cleanupExecutionRefs(id)
    // Deleting the previewed tab ends the preview; don't keep pointing at a
    // row that no longer exists.
    if (id === temporaryBufferId) {
      setTemporaryBufferId(null)
    }
    // The AI preview tab closes on the user's Accept, Reject, Send or X:
    // the tab it leaves for is the user's opening, not the agent's.
    if (activateNext) {
      await setActiveBufferOnRemoved(
        id,
        focus,
        snapshot,
        target.isPreviewBuffer ? "user" : initiator,
      )
    }
    eventBus.publish(EventType.BUFFERS_UPDATED, {
      type: "delete",
      bufferId: id,
    })
    if (target.notebookViewState) {
      void deleteNotebookSnapshots(id)
      void enqueueBufferTask(id, () =>
        deleteAllStoredOptions(notebookOptionsOwner(id)),
      ).catch(() => undefined)
      removeNotebookBufferLayouts(id)
    }
    forgetBuffer(id)
    await compactPositionsAfterRemoval(target, snapshot)
  }

  const deleteBuffer: EditorContext["deleteBuffer"] = (id, options = {}) =>
    enqueueBufferRemoval(id, options, (target, snapshot) =>
      deleteBufferNow(target, snapshot, options),
    )

  // The one way an AI preview tab closes: the chat's Accept, Reject and Send,
  // and the tab's X. The preview belongs to the AI suggestion flow, not to the
  // user's tabs, so its removal is never reported as a user deletion; and a
  // preview another path has just closed (Accept and Send together) is left
  // closed.
  const deletePreviewBuffer = (id: number, options: RemoveBufferOptions) => {
    const previewOptions: RemoveBufferOptions = {
      ...options,
      initiator: "agent",
    }
    return enqueueBufferRemoval(
      id,
      previewOptions,
      (target, snapshot) => deleteBufferNow(target, snapshot, previewOptions),
      "ignore",
    )
  }

  const previewBuffer: EditorContext["previewBuffer"] = async (id) => {
    const buffer = buffers.find((b) => b.id === id)
    if (!buffer) return
    if (temporaryBufferId !== id) {
      if (temporaryBufferId !== null) {
        await updateBuffer(temporaryBufferId, { isTemporary: false })
      }
      await updateBuffer(id, { isTemporary: true })
    }
    await setActiveBuffer(
      { ...buffer, isTemporary: true },
      { focus: false, fromSearch: true },
    )
  }

  const discardPreview: EditorContext["discardPreview"] = async () => {
    if (temporaryBufferId === null) return
    await updateBuffer(temporaryBufferId, { isTemporary: false }, true)
  }

  const updateBuffersPositions = async (positions: BufferPosition[]) => {
    await db.transaction("rw", db.buffers, async () => {
      for (const { id, position } of positions) {
        await db.buffers.update(id, { position })
      }
    })
  }

  // Removing an open tab leaves a gap in the positions; a new tab would land
  // in the middle of the bar because addBuffer positions by count.
  const compactPositionsAfterRemoval = async (
    removed: Buffer,
    snapshot: Buffer[],
  ) => {
    if (removed.archived || removed.isTemporary) return
    await updateBuffersPositions(
      positionsWithout(snapshot, removed.id as number),
    )
  }

  const hasContent = (buffer: Buffer) =>
    buffer.value !== "" ||
    (buffer.metricsViewState?.metrics?.length ?? 0) > 0 ||
    buffer.notebookViewState != null

  const closeBuffer: EditorContext["closeBuffer"] = async (
    id,
    options = {},
  ) => {
    const buffer = buffers.find((b) => b.id === id)
    if (!buffer) return

    if (buffer.isTemporary) {
      await discardPreview()
      return
    }

    // The AI diff tab is not a user tab: it closes even next to a single tab,
    // and its removal is never reported to an agent as a user deletion.
    if (buffer.isPreviewBuffer) {
      await deletePreviewBuffer(id, options)
      return
    }

    if (sortPinnedBuffers(buffers).length === 1) return

    const isTemplate = (target: Buffer) =>
      target.templateId !== undefined &&
      (examplesById.has(target.templateId) || isMonitoringDashboard(target))
    if (isTemplate(buffer)) {
      // Keep the live handle if a tab switch unmounts it while close waits for
      // another removal. Its refs still contain any not-yet-persisted edit.
      const liveAtClose = getController(id)
      const actionSeq = getBufferActionSeq(id)
      let archive = false
      await enqueueBufferRemoval(id, options, async (_target, snapshot) => {
        // If the grid is still mounted, flush it now. Already unmounted
        // grids queued their save at teardown. Check the template after both.
        flushNotebookColumnSizing(id)
        await enqueueBufferTask(id, async () => {
          let current: Buffer
          try {
            // A chat keeps its notebook. Finish that lookup before checking
            // the stored and live document so edits made meanwhile survive.
            const hasConversation =
              await aiConversationStore.hasNotebookConversation(id)
            const stored = await bufferStore.getById(id)
            if (!stored || stored.archived) return
            if (!isTemplate(stored)) {
              archive = true
              return
            }
            current = stored
            const live = getController(id) ?? liveAtClose
            const view = await live?.readView()
            if (
              view &&
              examplePersonalizationReason(current, { notebookViewState: view })
            ) {
              // Save the authoritative live document, without its result data,
              // so closing before the debounce fires cannot discard an edit.
              await bufferStore.update(id, {
                notebookViewState: {
                  ...view,
                  // The live view carries no focus; keep the stored one.
                  focusedCellId:
                    view.focusedCellId ??
                    current.notebookViewState?.focusedCellId,
                  cells: stripCellResults(view.cells),
                },
              })
              archive = true
              return
            }
            if (hasConversation || getBufferActionSeq(id) !== actionSeq) {
              archive = true
              return
            }
            // A first chat message can land after the earlier lookup. Recheck
            // the stored template and chat in the same transaction as deletion.
            archive = !(await db.transaction(
              "rw",
              db.buffers,
              db.ai_conversations,
              async () => {
                const latest = await bufferStore.getById(id)
                if (
                  !latest ||
                  latest.archived ||
                  !isTemplate(latest) ||
                  (await aiConversationStore.hasNotebookConversation(id)) ||
                  getBufferActionSeq(id) !== actionSeq
                )
                  return false
                await bufferStore.delete(id)
                return true
              },
            ))
            if (archive) return
          } catch {
            // If the live document cannot be checked, keep the tab recoverable.
            archive = true
            return
          }
          await deleteBufferNow(current, snapshot, options, true)
        })
      })
      if (!archive) return
    }

    if (hasContent(buffer)) {
      void trackEvent(ConsoleEvent.TAB_ARCHIVE, { type: bufferTypeOf(buffer) })
      await archiveBuffer(id, options)
    } else {
      await deleteBuffer(id, options)
    }
  }

  const keepBufferOpen: EditorContext["keepBufferOpen"] = async (
    id,
    { focus = true } = {},
  ) => {
    const buffer = buffers.find((b) => b.id === id)
    if (!buffer) return
    const keptFields = {
      archived: false,
      archivedAt: undefined,
      isTemporary: false,
      position: nextOpenPosition(buffers),
    }
    await updateBuffer(id, keptFields)
    await setActiveBuffer({ ...buffer, ...keptFields }, { focus })
    // The kept tab is usually already active, so setActiveBuffer returned early
    // without focusing. Focus explicitly: the "Keep open" button that held focus
    // has just unmounted, and the first keystrokes would otherwise be lost.
    if (focus && !buffer.notebookViewState && !buffer.metricsViewState) {
      editorRef.current?.focus()
    }
  }

  const restoreBuffer: EditorContext["restoreBuffer"] = async (
    id,
    { focus = true } = {},
  ) => {
    if (id === temporaryBufferId) {
      await keepBufferOpen(id, { focus })
      return
    }
    const buffer = buffers.find((b) => b.id === id)
    if (!buffer) return
    const restoredFields = {
      archived: false,
      archivedAt: undefined,
      // Fresh read: the render-time list can miss a just-finished restore.
      position: nextOpenPosition(await bufferStore.getAll()),
    }
    await updateBuffer(id, restoredFields)
    await setActiveBuffer({ ...buffer, ...restoredFields }, { focus })
  }

  const reorderBuffer: EditorContext["reorderBuffer"] = async (id, toIndex) => {
    const positions = positionsAfterMove(buffers, id, toIndex)
    if (positions.length > 0) {
      await updateBuffersPositions(positions)
    }
  }

  const clearArchivedBuffers: EditorContext["clearArchivedBuffers"] =
    async () => {
      for (const buffer of closedBuffersToDelete(buffers)) {
        await deleteBuffer(buffer.id as number)
      }
    }

  const {
    appendNotebookCell,
    openNotebookWithCell,
    openExampleDashboard,
    openTableNotebook,
  } = createNotebookOpeners({
    buffers,
    temporaryBufferId,
    getTabsDisabled,
    activeBufferRef,
    addBuffer,
    addOrReuseBuffer,
    setActiveBuffer,
    exampleRequests: exampleRequestsRef.current,
    lastExampleRequestRef,
    tableNotebookRequests: tableNotebookRequestsRef.current,
    setOpeningExampleIds,
  })

  const closePreviewBuffer: EditorContext["closePreviewBuffer"] = async () => {
    // The stored tabs, not this render's: a preview tab added since must
    // close too, and so must every one an older build may have left.
    const previews = (await loadStoredBuffers()).filter(isOpenPreviewBuffer)
    for (const preview of previews) {
      // While a script runs, the preview is in the background, and focusing
      // the editor would pull the keyboard into the running script's tab.
      await deletePreviewBuffer(preview.id as number, {
        focus: !tabsDisabledRef.current,
      })
    }
  }

  const applyAISQLChange: EditorContext["applyAISQLChange"] = (options) => {
    const { newSQL, queryKey } = options

    // The tab on screen runs the script that locks the tabs.
    if (tabsDisabledRef.current || !editorRef.current) {
      return { success: false }
    }

    const model = editorRef.current.getModel()
    if (!model) {
      return { success: false }
    }

    let finalQueryStartOffset: number = 0
    let replaceRange: IRange | null = null
    let shouldReplace = false

    if (queryKey) {
      try {
        const { queryText, startOffset, endOffset } = parseQueryKey(queryKey)
        const currentEditorText = model.getValue()
        const queryInEditor = currentEditorText.slice(startOffset, endOffset)
        const normalizedQueryInEditor = normalizeQueryText(queryInEditor)
        const normalizedOriginalQuery = normalizeQueryText(queryText)

        if (normalizedQueryInEditor === normalizedOriginalQuery) {
          const startPosition = model.getPositionAt(startOffset)

          let extendedEndOffset = endOffset
          const textAfterQuery = currentEditorText.slice(
            endOffset,
            endOffset + 10,
          )
          const semicolonMatch = textAfterQuery.match(/^(\s*;)/)
          if (semicolonMatch) {
            extendedEndOffset = endOffset + semicolonMatch[0].length
          }

          const endPosition = model.getPositionAt(extendedEndOffset)
          replaceRange = {
            startLineNumber: startPosition.lineNumber,
            startColumn: startPosition.column,
            endLineNumber: endPosition.lineNumber,
            endColumn: endPosition.column,
          }
          finalQueryStartOffset = startOffset
          shouldReplace = true
        }
      } catch {
        // Invalid queryKey or query not found — fall back to appending.
      }
    }

    if (!shouldReplace || !replaceRange) {
      const lineNumber = model.getLineCount()
      const column = model.getLineMaxColumn(lineNumber)
      finalQueryStartOffset = model.getOffsetAt({ lineNumber, column })
      replaceRange = {
        startLineNumber: lineNumber,
        startColumn: column,
        endLineNumber: lineNumber,
        endColumn: column,
      }
    }

    // Apply the edit with proper semicolon handling
    // normalizeSql ensures: removes trailing semicolon, formats, then adds single semicolon
    const sqlWithSemicolon = normalizeSql(newSQL)
    const isAppend =
      replaceRange.startColumn === replaceRange.endColumn &&
      replaceRange.startLineNumber === replaceRange.endLineNumber
    editorRef.current.executeEdits("accept-ai-change", [
      {
        range: replaceRange,
        text: isAppend ? "\n" + sqlWithSemicolon + "\n" : sqlWithSemicolon,
        forceMoveMarkers: true,
      },
    ])

    // Recalculate positions after edit
    const finalModel = editorRef.current.getModel()
    if (!finalModel) {
      return { success: false }
    }

    const actualQueryStartOffset = isAppend
      ? finalQueryStartOffset + 1
      : finalQueryStartOffset
    const normalizedQuery = normalizeQueryText(sqlWithSemicolon)
    const actualQueryEndOffset = actualQueryStartOffset + normalizedQuery.length

    const finalStartPosition = finalModel.getPositionAt(actualQueryStartOffset)
    const finalEndPosition = finalModel.getPositionAt(actualQueryEndOffset)

    // Apply highlighting decoration
    const highlightRange = {
      startLineNumber: finalStartPosition.lineNumber,
      startColumn: finalStartPosition.column,
      endLineNumber: finalEndPosition.lineNumber,
      endColumn: finalEndPosition.column,
    }

    const decorationId = finalModel.deltaDecorations(
      [],
      [
        {
          range: highlightRange,
          options: {
            isWholeLine: false,
            className: "aiQueryHighlight",
          },
        },
      ],
    )

    // Set cursor to beginning of the query and focus the editor
    editorRef.current.setPosition(finalStartPosition)
    editorRef.current.revealPositionNearTop(finalStartPosition)
    editorRef.current.focus()

    setTimeout(() => {
      if (!finalModel.isDisposed()) {
        finalModel.deltaDecorations(decorationId, [])
      }
    }, 1000)

    // Return the final query key for caller to update conversation state
    const finalQueryKey = createQueryKey(
      normalizedQuery,
      actualQueryStartOffset,
    )

    return {
      success: true,
      finalQueryKey,
      queryStartOffset: actualQueryStartOffset,
    }
  }

  return (
    <EditorContext.Provider
      value={{
        editorRef,
        monacoRef,
        insertTextAtCursor: (text) => {
          if (editorRef?.current) {
            insertTextAtCursor(editorRef.current, text)
          }
        },
        appendQuery: (text) => {
          const targetBuffer = activeBufferRef.current
          switch (appendQueryTarget(targetBuffer)) {
            case "notebook-cell":
              if (targetBuffer.id !== undefined) {
                void appendNotebookCell(targetBuffer.id, text)
              }
              return
            case "new-notebook":
              void openNotebookWithCell(text)
              return
            case "new-sql-tab":
              void addBuffer({ value: text }, { shouldSelectAll: true })
              return
            case "editor":
              if (editorRef?.current) {
                appendQuery(editorRef.current, text)
              }
          }
        },
        tabsDisabled,
        setTabsDisabled,
        buffers,
        activeBuffer,
        pendingDashboardTitle,
        getActiveBuffer,
        getActiveBufferId,
        getTabsDisabled,
        getPreviewedBufferId,
        setActiveBuffer,
        takeNotebookBatch,
        notebookBatchQueued,
        addBuffer,
        addOrReuseBuffer,
        deleteBuffer,
        archiveBuffer,
        duplicateNotebook,
        updateBuffer,
        closeBuffer,
        restoreBuffer,
        keepBufferOpen,
        reorderBuffer,
        clearArchivedBuffers,
        openExampleDashboard,
        openingExampleIds,
        openTableNotebook,
        runImportedNotebookCells: runCellsAutomatically,
        previewBuffer,
        discardPreview,
        queryParamProcessedRef,
        isNavigatingFromSearchRef,
        showPreviewBuffer,
        closePreviewBuffer,
        applyAISQLChange,
        showBufferForAI,
        executionRefs,
        cleanupExecutionRefs,
        highlightQuery,
        editorReadyTrigger: (editor) => {
          if (
            focusEditorOnMountRef.current &&
            !activeBuffer.isTemporary &&
            !isNavigatingFromSearchRef.current
          ) {
            editor.focus()
          }

          if (activeBuffer.editorViewState) {
            editor.restoreViewState(activeBuffer.editorViewState)
          }
        },
      }}
    >
      <ActiveBufferSummaryContext.Provider value={activeBufferSummary}>
        {children}
      </ActiveBufferSummaryContext.Provider>
    </EditorContext.Provider>
  )
}

export const useEditor = () => useContext(EditorContext)

export const useActiveBufferSummary = () =>
  useContext(ActiveBufferSummaryContext)
