import isEqual from "lodash.isequal"
import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
} from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { db, type ConversationMeta } from "../../store/db"
import {
  aiConversationStore,
  applyConversationMetaPatch,
  hasLocalAgentAccessFlags,
  mergeLocalAgentAccess,
  messagesHaveLocalAgentAccess,
  metaHasLocalAgentAccess,
  type AppliedSuggestion,
  type PendingCurrentSQL,
} from "../../store/aiConversations"
import { actions, selectors } from "../../store"
import {
  ConversationSession,
  findUnchangedSuggestion,
  type SuggestionDecision,
} from "./conversationSession"
import type {
  ConversationCompaction,
  ConversationMessage,
  ChatWindowState,
  ConversationId,
  AIConversation,
} from "./types"
import {
  createUserActionDigestState,
  routesUserAction,
  type UserActionDigestCapture,
} from "./userActionDigest"
import {
  on as onUserAction,
  type UserActionEvent,
} from "../../utils/notebooks/notebookAIBridge"
import type { QueryKey } from "../../scenes/Editor/Monaco/utils"
import {
  normalizeQueryText,
  createQueryKey,
  createDetachedQueryKey,
  getQueryInfoFromKey,
  shiftQueryKey,
} from "../../scenes/Editor/Monaco/utils"
import { useEditor } from "../EditorProvider"
import { normalizeSql } from "../../utils/formatSql"
import { useDispatch, useSelector } from "react-redux"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { toastScriptRunning } from "../EditorProvider/scriptRunningToast"
import { planSuggestionApply, suggestionTabOf } from "./suggestionTarget"

export type AcceptSuggestionParams = {
  conversationId: ConversationId
  messageId: string
  reapply?: boolean
}

type AIConversationContextType = {
  conversationMetas: Map<ConversationId, ConversationMeta>
  chatWindowState: ChatWindowState
  isLoadingMessages: boolean
  isStreaming: boolean
  getChatDispatchState: (id: ConversationId) => {
    owner: symbol
    messages: ConversationMessage[]
    contentRevision: number
    session: ConversationSession
    draft?: ConversationMeta
  } | null
  hasLocalAgentHistory: (
    id: ConversationId,
    permission: "readAccess" | "schemaAccess",
  ) => boolean
  setHasPendingSubmission: (id: ConversationId, pending: boolean) => void
  setIsStreaming: (streaming: boolean) => void
  scrollToMessageId: string | null
  setScrollToMessageId: (messageId: string | null) => void

  getConversationMeta: (id: ConversationId) => ConversationMeta | undefined
  findConversationByQuery: (
    bufferId: number,
    queryKey: QueryKey,
  ) => ConversationMeta | undefined
  findConversationByTableId: (tableId: number) => ConversationMeta | undefined
  hasConversationForQuery: (bufferId: number, queryKey: QueryKey) => boolean

  createConversation: (options: {
    bufferId?: number
    queryKey?: QueryKey
    tableId?: number
    notebookBufferId?: number
  }) => AIConversation
  findNotebookChat: (notebookBufferId: number) => ConversationMeta | undefined
  findOrCreateNotebookChat: (
    notebookBufferId: number,
  ) => Promise<AIConversation>
  openNotebookChat: (notebookBufferId: number) => Promise<void>
  bindConversationToNotebook: (
    conversationId: ConversationId,
    notebookBufferId: number,
  ) => Promise<void>
  captureUserActionDigest: (
    conversationId: ConversationId,
  ) => UserActionDigestCapture | undefined
  handleGlyphClick: (options: {
    bufferId: number
    queryKey: QueryKey
  }) => Promise<void>
  shiftQueryKeysForBuffer: (
    bufferId: string | number,
    changeOffset: number,
    delta: number,
  ) => Promise<boolean>

  openChatWindow: (
    conversationId: ConversationId,
    options?: { loadMessages?: boolean },
  ) => Promise<boolean>
  openOrCreateBlankChatWindow: () => Promise<void>
  openBlankChatWindow: () => Promise<void>
  closeChatWindow: () => void
  openHistoryView: () => void
  closeHistoryView: () => void
  deleteConversation: (conversationId: ConversationId) => Promise<void>

  addMessage: (
    message: ConversationMessage,
    messageIdsToRemove?: ReadonlySet<string>,
  ) => void
  removeMessages: (messageIdsToRemove: string[]) => void
  updateMessage: (
    conversationId: ConversationId,
    messageId: string,
    updates: Partial<ConversationMessage>,
  ) => void
  // The agent session has seen the history before this turn. The bridge may
  // accept a stopped turn after the user left its chat: the mark then goes
  // to the chat's saved transcript.
  markHistorySeen: (
    conversationId: ConversationId,
    anchorMessageId: string,
    localAgentSessionId: string,
    persistIfIdle?: boolean,
  ) => Promise<void>
  // The agent received this quick action, in either case above.
  markDelivered: (
    conversationId: ConversationId,
    anchorMessageId: string,
    persistIfIdle?: boolean,
  ) => Promise<void>
  updateMessagesWithCompaction: (compaction: ConversationCompaction) => void
  updateConversationName: (
    conversationId: ConversationId,
    name: string,
    isGeneratedByAI?: boolean,
  ) => Promise<void>

  // Resolves whether the suggestion was applied. While a script runs, one for
  // an open tab is not: it waits until the script ends.
  acceptSuggestion: (params: AcceptSuggestionParams) => Promise<boolean>
  rejectSuggestion: (
    conversationId: ConversationId,
    messageId: string,
  ) => Promise<void>
  persistMessages: (conversationId: ConversationId) => Promise<void>
  persistFirstMessage: (
    conversationId: ConversationId,
    message: ConversationMessage,
  ) => Promise<boolean>
}

const AIConversationContext = createContext<
  AIConversationContextType | undefined
>(undefined)

export const useAIConversation = () => {
  const context = useContext(AIConversationContext)
  if (!context) {
    throw new Error(
      "useAIConversation must be used within AIConversationProvider",
    )
  }
  return context
}

const ActiveConversationMessagesContext = createContext<
  ConversationMessage[] | undefined
>(undefined)

export const useActiveConversationMessages = () => {
  const context = useContext(ActiveConversationMessagesContext)
  if (context === undefined) {
    throw new Error(
      "useActiveConversationMessages must be used within AIConversationProvider",
    )
  }
  return context
}

type AIConversationActionsContextType = Omit<
  AIConversationContextType,
  | "conversationMetas"
  | "chatWindowState"
  | "isLoadingMessages"
  | "isStreaming"
  | "scrollToMessageId"
>

const AIConversationActionsContext = createContext<
  AIConversationActionsContextType | undefined
>(undefined)

export const useAIConversationActions = () => {
  const context = useContext(AIConversationActionsContext)
  if (!context) {
    throw new Error(
      "useAIConversationActions must be used within AIConversationProvider",
    )
  }
  return context
}

export const AIConversationProvider: React.FC<{
  children: React.ReactNode
}> = ({ children }) => {
  const dispatch = useDispatch()
  const activeSidebar = useSelector(selectors.console.getActiveSidebar)
  const conversationMetasArray = useLiveQuery(
    () => db.ai_conversations.toArray(),
    [],
    null,
  )

  // Empty drafts belong only to this drawer. Keep a just-published draft
  // visible until the live query takes over, without ever publishing it twice.
  const [drafts, setDrafts] = useState(
    new Map<ConversationId, ConversationMeta>(),
  )
  // Unsaved SQL proposed during the active session's turn (rolled back on
  // storage error or session switch, never written to IndexedDB out of band).
  const [pendingMetaSQL, setPendingMetaSQL] = useState<{
    conversationId: ConversationId
    sql: PendingCurrentSQL
  } | null>(null)
  // Committed metadata from saveMessages until useLiveQuery catches up.
  const [syncedMetas, setSyncedMetas] = useState(
    new Map<
      ConversationId,
      { meta: ConversationMeta; previousRevisions: Set<string | undefined> }
    >(),
  )
  const draftsRef = useRef(drafts)
  const setDraft = useCallback(
    (id: ConversationId, meta?: ConversationMeta) => {
      const next = new Map(draftsRef.current)
      if (meta) next.set(id, meta)
      else next.delete(id)
      draftsRef.current = next
      setDrafts(next)
    },
    [],
  )
  const conversationMetas = useMemo(() => {
    const all = new Map(drafts)
    for (const meta of conversationMetasArray ?? []) all.set(meta.id, meta)
    for (const [id, synced] of syncedMetas) {
      const current = all.get(id)
      if (current && synced.previousRevisions.has(current.messagesRevision)) {
        all.set(id, synced.meta)
      }
    }
    if (pendingMetaSQL) {
      const current = all.get(pendingMetaSQL.conversationId)
      if (current) {
        all.set(
          pendingMetaSQL.conversationId,
          applyConversationMetaPatch(current, {
            currentSQL: pendingMetaSQL.sql.currentSQL,
            currentSQLReadAccess: pendingMetaSQL.sql.currentSQLReadAccess,
            currentSQLSchemaAccess: pendingMetaSQL.sql.currentSQLSchemaAccess,
          }),
        )
      }
    }
    return all
  }, [conversationMetasArray, drafts, syncedMetas, pendingMetaSQL])

  const userActionDigestsRef = useRef(
    new Map<ConversationId, ReturnType<typeof createUserActionDigestState>>(),
  )
  const conversationMetasRef = useRef(conversationMetas)

  useEffect(() => {
    const cleanupUserActionListener = onUserAction(
      "user-action",
      (evt: UserActionEvent) => {
        for (const meta of conversationMetasRef.current.values()) {
          if (!routesUserAction(meta, evt)) continue
          let digest = userActionDigestsRef.current.get(meta.id)
          if (!digest) {
            digest = createUserActionDigestState()
            userActionDigestsRef.current.set(meta.id, digest)
          }
          digest.apply(evt)
        }
      },
    )
    return cleanupUserActionListener
  }, [])

  const [activeConversationMessages, setActiveConversationMessagesState] =
    useState<ConversationMessage[]>([])

  const sessionRef = useRef<ConversationSession | null>(null)
  const setActiveConversationMessages = useCallback(
    (update: (messages: ConversationMessage[]) => ConversationMessage[]) =>
      sessionRef.current?.edit(update),
    [],
  )
  const showConversationMessages = useCallback(
    (id: ConversationId | null, messages: ConversationMessage[]) => {
      const initialMeta = id
        ? (conversationMetasRef.current.get(id) ?? draftsRef.current.get(id))
        : undefined
      const session: ConversationSession | null = id
        ? new ConversationSession(
            id,
            messages,
            (next) => {
              if (sessionRef.current === session)
                setActiveConversationMessagesState(next)
            },
            initialMeta,
            {
              onPendingSQLChange: (sql) => {
                if (sessionRef.current === session) {
                  setPendingMetaSQL(sql ? { conversationId: id, sql } : null)
                }
              },
              onMetaCommitted: (meta, previousRevision) => {
                if (meta.messagesRevision === previousRevision) return
                setSyncedMetas((prev) => {
                  const next = new Map(prev)
                  const existing = prev.get(meta.id)
                  const previousRevisions =
                    existing &&
                    existing.meta.messagesRevision === previousRevision
                      ? new Set(existing.previousRevisions)
                      : new Set<string | undefined>()
                  previousRevisions.add(previousRevision)
                  if (draftsRef.current.has(meta.id)) {
                    previousRevisions.add(undefined)
                  }
                  next.set(meta.id, { meta, previousRevisions })
                  return next
                })
              },
            },
          )
        : null
      sessionRef.current = session
      setPendingMetaSQL(null)
      setActiveConversationMessagesState(messages)
    },
    [],
  )
  useEffect(() => {
    if (!conversationMetasArray) return
    const stored = new Map(
      conversationMetasArray.map((meta) => [meta.id, meta]),
    )
    for (const id of draftsRef.current.keys()) {
      if (stored.has(id)) setDraft(id)
    }
    setSyncedMetas((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map(prev)
      for (const [id, synced] of prev) {
        const live = stored.get(id)
        if (!live || !synced.previousRevisions.has(live.messagesRevision)) {
          next.delete(id)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [conversationMetasArray, setDraft])
  const renamedChatsRef = useRef<Set<ConversationId>>(new Set())

  const [isLoadingMessages, setIsLoadingMessages] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  const [scrollToMessageId, setScrollToMessageId] = useState<string | null>(
    null,
  )

  const [chatWindowState, setChatWindowState] = useState<ChatWindowState>({
    activeConversationId: null,
    isHistoryOpen: false,
    previousConversationId: null,
  })

  const activeConversationId = chatWindowState.activeConversationId

  useEffect(() => {
    const previous = conversationMetasRef.current
    conversationMetasRef.current = conversationMetas
    const session = sessionRef.current
    if (
      !session ||
      !previous.has(session.id) ||
      conversationMetas.has(session.id)
    )
      return

    // An explicit deletion in another tab must also release Stop and the
    // toolbar. Never interpret a stale drawer's local edits as a new chat.
    session.invalidate()
    userActionDigestsRef.current.delete(session.id)
    renamedChatsRef.current.delete(session.id)
    if (activeSidebar?.type === "aiChat" && !chatWindowState.isHistoryOpen) {
      dispatch(actions.console.closeSidebar())
    }
  }, [
    conversationMetas,
    activeSidebar,
    chatWindowState.isHistoryOpen,
    dispatch,
  ])

  const openingConversationIdRef = useRef<ConversationId | null>(null)
  const pendingSubmissions = useRef(new Set<ConversationId>())
  const setHasPendingSubmission = useCallback(
    (id: ConversationId, pending: boolean) => {
      if (pending) pendingSubmissions.current.add(id)
      else pendingSubmissions.current.delete(id)
    },
    [],
  )
  const getChatDispatchState = useCallback((id: ConversationId) => {
    const session = sessionRef.current
    if (openingConversationIdRef.current !== null || session?.id !== id)
      return null
    const draft = draftsRef.current.get(id)
    return {
      owner: session.owner,
      session,
      messages: session.messages,
      contentRevision: session.contentRevision,
      draft: draft?.hasMessages ? undefined : draft,
    }
  }, [])

  const hasLocalAgentHistory = useCallback(
    (id: ConversationId, permission: "readAccess" | "schemaAccess") => {
      const meta =
        conversationMetasRef.current.get(id) ?? draftsRef.current.get(id)
      if (metaHasLocalAgentAccess(meta, permission)) return true
      const session = sessionRef.current
      if (session?.id !== id) return false
      return (
        session.hasLocalAgentAccess(permission) ||
        messagesHaveLocalAgentAccess(session.messages, permission)
      )
    },
    [],
  )

  const saveTranscript = useCallback(
    async (
      id: ConversationId,
      updateTimestamp: boolean,
      decision?: SuggestionDecision,
    ) => {
      const session = sessionRef.current
      if (session?.id !== id) return false
      return (await session.commit(updateTimestamp, decision)) === "saved"
    },
    [],
  )
  const persistMessages = useCallback(
    async (id: ConversationId) => {
      await saveTranscript(id, true)
    },
    [saveTranscript],
  )
  const persistFirstMessage = useCallback(
    async (id: ConversationId, message: ConversationMessage) => {
      const session = sessionRef.current
      if (session?.id !== id) return false
      const draft = draftsRef.current.get(id)
      if (draft?.hasMessages || !(await session.saveFirst(message, draft)))
        return false
      if (draft && draftsRef.current.has(id))
        setDraft(id, {
          ...draft,
          ...mergeLocalAgentAccess(draft, [[message]]),
          hasMessages: true,
        })
      return session === sessionRef.current
    },
    [setDraft],
  )

  const getConversationMeta = useCallback(
    (id: ConversationId): ConversationMeta | undefined => {
      return conversationMetas.get(id)
    },
    [conversationMetas],
  )

  const findConversationByQuery = useCallback(
    (
      bufferId: string | number,
      queryKey: QueryKey,
    ): ConversationMeta | undefined => {
      for (const meta of conversationMetas.values()) {
        if (meta.bufferId === bufferId && meta.queryKey === queryKey) {
          return meta
        }
      }
      return undefined
    },
    [conversationMetas],
  )

  const findConversationByTableId = useCallback(
    (tableId: number): ConversationMeta | undefined => {
      for (const meta of conversationMetas.values()) {
        if (meta.tableId === tableId) {
          return meta
        }
      }
      return undefined
    },
    [conversationMetas],
  )

  const hasConversationForQuery = useCallback(
    (bufferId: string | number, queryKey: QueryKey): boolean => {
      const meta = findConversationByQuery(bufferId, queryKey)
      if (!meta) return false
      return (
        meta.hasMessages ||
        (chatWindowState.activeConversationId === meta.id &&
          (sessionRef.current?.messages.length ?? 0) > 0)
      )
    },
    [findConversationByQuery, activeConversationId],
  )

  const createConversation = useCallback(
    (options: {
      bufferId?: number
      queryKey?: QueryKey
      tableId?: number
      notebookBufferId?: number
    }): AIConversation => {
      const id = crypto.randomUUID()
      const { queryText } = getQueryInfoFromKey(options.queryKey)
      const meta: ConversationMeta = {
        id,
        queryKey: options.queryKey,
        bufferId: options.bufferId,
        tableId: options.tableId,
        notebookBufferId: options.notebookBufferId,
        currentSQL: queryText,
        currentSQLReadAccess: "restricted",
        currentSQLSchemaAccess: "restricted",
        ...(options.queryKey && {
          queryKeyReadAccess: "restricted",
          queryKeySchemaAccess: "restricted",
        }),
        conversationName: "AI Assistant",
        updatedAt: Date.now(),
        hasMessages: false,
      }

      setDraft(id, meta)
      return { ...meta, messages: [] }
    },
    [setDraft],
  )

  const findNotebookChat = useCallback(
    (notebookBufferId: number): ConversationMeta | undefined => {
      let best: ConversationMeta | undefined
      for (const meta of conversationMetas.values()) {
        if (meta.notebookBufferId !== notebookBufferId) continue
        if (!best || meta.updatedAt > best.updatedAt) best = meta
      }
      return best
    },
    [conversationMetas],
  )

  const findOrCreateNotebookChat = useCallback(
    async (notebookBufferId: number): Promise<AIConversation> => {
      const existing = findNotebookChat(notebookBufferId)
      if (existing) {
        const messages = await aiConversationStore.getMessages(existing.id)
        return { ...existing, messages }
      }
      return createConversation({ notebookBufferId })
    },
    [findNotebookChat, createConversation],
  )

  const { bindConversationToNotebook } = aiConversationStore

  const captureUserActionDigest = useCallback(
    (conversationId: ConversationId) =>
      userActionDigestsRef.current.get(conversationId)?.capture(),
    [],
  )

  const shiftQueryKeysForBuffer = useCallback(
    async (
      bufferId: string | number,
      changeOffset: number,
      delta: number,
    ): Promise<boolean> => {
      let shiftedQueryKeys = false
      const conversationsToShift: Record<string, QueryKey> = {}
      for (const [id, meta] of conversationMetas) {
        if (meta.bufferId === bufferId && meta.queryKey) {
          const { startOffset } = getQueryInfoFromKey(meta.queryKey)
          if (startOffset >= changeOffset) {
            const newQueryKey = shiftQueryKey(
              meta.queryKey,
              changeOffset,
              delta,
            )
            conversationsToShift[id] = newQueryKey
            shiftedQueryKeys = true
          }
        }
      }

      if (shiftedQueryKeys) {
        await db.transaction("rw", db.ai_conversations, async () => {
          for (const [id, queryKey] of Object.entries(conversationsToShift)) {
            const draft = draftsRef.current.get(id)
            if (draft && !draft.hasMessages)
              setDraft(id, { ...draft, queryKey })
            else await db.ai_conversations.update(id, { queryKey })
          }
        })
      }

      return shiftedQueryKeys
    },
    [conversationMetas, setDraft],
  )

  const addMessage = useCallback(
    (
      message: ConversationMessage,
      messageIdsToRemove?: ReadonlySet<string>,
    ) => {
      const session = sessionRef.current
      if (!session) return
      session.edit((prev) => {
        let newMessages = [...prev]
        if (messageIdsToRemove) {
          newMessages = newMessages.filter(
            (msg) => !messageIdsToRemove.has(msg.id),
          )
        }
        // Keep the original message object so stored payloads can be reused.
        newMessages.push(message)
        return newMessages
      })
      const accessPatch = session.claimLocalAgentAccessForPersist()
      if (!hasLocalAgentAccessFlags(accessPatch)) return
      const draft = draftsRef.current.get(session.id)
      if (draft) setDraft(session.id, { ...draft, ...accessPatch })
      if (
        (!draft || draft.hasMessages) &&
        typeof aiConversationStore.updateMeta === "function"
      ) {
        void aiConversationStore.updateMeta(session.id, accessPatch).then(
          () => session.finishLocalAgentAccessPersist(accessPatch, true),
          (error) => {
            session.finishLocalAgentAccessPersist(accessPatch, false)
            console.error("Failed to save local-agent access:", error)
          },
        )
      } else {
        session.finishLocalAgentAccessPersist(accessPatch, false)
      }
    },
    [setDraft],
  )

  const removeMessages = useCallback((messageIdsToRemove: string[]) => {
    if (messageIdsToRemove.length === 0) return
    setActiveConversationMessages((prev) =>
      prev.filter((message) => !messageIdsToRemove.includes(message.id)),
    )
  }, [])

  const updateMessage = useCallback(
    (
      conversationId: ConversationId,
      messageId: string,
      updates: Partial<ConversationMessage>,
    ) => {
      const session = sessionRef.current
      if (session?.id !== conversationId) return
      const meta =
        conversationMetasRef.current.get(conversationId) ??
        draftsRef.current.get(conversationId) ??
        conversationMetas.get(conversationId)

      let pendingSQL: PendingCurrentSQL | undefined
      session.edit((prev) => {
        let hasSQLChange = false
        let updatedMessage: ConversationMessage | undefined
        const updatedMessages = prev.map((msg) => {
          if (msg.id !== messageId) return msg

          let finalUpdates = updates
          const newSql = updates.sql

          if (
            newSql !== undefined &&
            msg.previousSQL === undefined &&
            updates.previousSQL === undefined &&
            meta
          ) {
            const { queryText: acceptedSQL } = getQueryInfoFromKey(
              meta.queryKey,
            )
            const normalizedNewSQL = normalizeQueryText(newSql || "")
            const normalizedAcceptedSQL = normalizeQueryText(acceptedSQL)
            const sqlActuallyChanged =
              normalizedNewSQL !== normalizedAcceptedSQL

            if (sqlActuallyChanged) {
              hasSQLChange = true
            }

            finalUpdates = {
              ...finalUpdates,
              previousSQL: acceptedSQL,
              ...(meta.queryKeyReadAccess !== undefined && {
                previousSQLReadAccess: meta.queryKeyReadAccess,
              }),
              ...(meta.queryKeySchemaAccess !== undefined && {
                previousSQLSchemaAccess: meta.queryKeySchemaAccess,
              }),
            }
          }

          const next = { ...msg, ...finalUpdates }
          updatedMessage = next
          return next
        })

        if (hasSQLChange && updates.sql?.trim() && updatedMessage) {
          pendingSQL = {
            messageId,
            currentSQL: updates.sql,
            currentSQLReadAccess: updatedMessage.readAccess,
            currentSQLSchemaAccess: updatedMessage.schemaAccess,
          }
        }

        return updatedMessages
      })

      if (pendingSQL) {
        session.setPendingCurrentSQL(pendingSQL)
      }
    },
    [conversationMetas],
  )

  const markAnswer = useCallback(
    async (
      conversationId: ConversationId,
      anchorMessageId: string,
      marks: Pick<
        ConversationMessage,
        "localAgentSessionId" | "localAgentDelivered"
      >,
      persistIfIdle = false,
    ) => {
      const mark = (messages: ConversationMessage[]) => {
        const index = messages.findIndex(
          (message) => message.id === anchorMessageId,
        )
        // The chat was deleted, or Retry replaced the turn.
        if (index < 0) return messages
        const answer = { ...messages[index], ...marks }
        if (isEqual(answer, messages[index])) return messages
        const marked = [...messages]
        marked[index] = answer
        return marked
      }
      const session = sessionRef.current
      if (session?.id === conversationId) {
        const before = session.messages
        session.edit(mark, { metadataOnly: true })
        if (
          persistIfIdle &&
          session.messages !== before &&
          !session.busy &&
          openingConversationIdRef.current === null
        ) {
          void session.commit(false)
        }
        return
      }
      try {
        const saved = await aiConversationStore.openMessages(conversationId)
        const marked = mark(saved)
        if (marked === saved) return
        await aiConversationStore.saveMessages(conversationId, marked, {
          basedOn: saved,
        })
      } catch (e) {
        console.error("Failed to save the agent's history mark:", e)
      }
    },
    [],
  )
  const markHistorySeen = useCallback(
    (
      id: ConversationId,
      anchorMessageId: string,
      localAgentSessionId: string,
      persistIfIdle?: boolean,
    ) =>
      markAnswer(id, anchorMessageId, { localAgentSessionId }, persistIfIdle),
    [markAnswer],
  )
  const markDelivered = useCallback(
    (id: ConversationId, anchorMessageId: string, persistIfIdle?: boolean) =>
      markAnswer(
        id,
        anchorMessageId,
        { localAgentDelivered: true },
        persistIfIdle,
      ),
    [markAnswer],
  )

  const updateMessagesWithCompaction = useCallback(
    ({ sources, summary }: ConversationCompaction) => {
      setActiveConversationMessages((prev) => {
        // Only the exact messages the model read can be summarized. A save
        // may have replaced a source while the request was running.
        const remaining = new Set(sources)
        let insertAt = 0
        const next = prev.map((message, index) => {
          if (!remaining.delete(message)) return message
          insertAt = index + 1
          return { ...message, isCompacted: true }
        })
        if (remaining.size) return prev
        next.splice(insertAt, 0, summary)
        return next
      })
    },
    [],
  )

  const updateConversationName = useCallback(
    async (
      conversationId: ConversationId,
      name: string,
      isGeneratedByAI?: boolean,
    ) => {
      if (isGeneratedByAI && renamedChatsRef.current.has(conversationId)) {
        return
      }
      renamedChatsRef.current.add(conversationId)
      const draft = draftsRef.current.get(conversationId)
      if (draft && !draft.hasMessages) {
        setDraft(conversationId, { ...draft, conversationName: name })
        return
      }
      await aiConversationStore.updateMeta(conversationId, {
        conversationName: name,
      })
    },
    [setDraft],
  )

  const discardEmptyDraft = useCallback(
    (session: ConversationSession) => {
      if (
        session.busy ||
        session.messages.length ||
        pendingSubmissions.current.has(session.id)
      )
        return
      if (draftsRef.current.has(session.id)) {
        setDraft(session.id)
        userActionDigestsRef.current.delete(session.id)
        renamedChatsRef.current.delete(session.id)
      } else {
        void aiConversationStore
          .discardLegacyDraft(session.id)
          .catch((error) => {
            console.error("Failed to discard empty conversation:", error)
          })
      }
    },
    [setDraft],
  )

  const discardUnopenedDraft = useCallback(
    (conversationId: ConversationId) => {
      const draft = draftsRef.current.get(conversationId)
      if (
        !draft ||
        draft.hasMessages ||
        sessionRef.current?.id === conversationId ||
        openingConversationIdRef.current === conversationId ||
        pendingSubmissions.current.has(conversationId)
      )
        return
      setDraft(conversationId)
      userActionDigestsRef.current.delete(conversationId)
      renamedChatsRef.current.delete(conversationId)
    },
    [setDraft],
  )

  const openChatWindow = useCallback(
    async (
      conversationId: ConversationId,
      options?: { loadMessages?: boolean },
    ): Promise<boolean> => {
      const loadMessages = options?.loadMessages ?? true

      if (openingConversationIdRef.current !== null) {
        discardUnopenedDraft(conversationId)
        return false
      }
      const previous = sessionRef.current
      const prevId = previous?.id
      if (previous?.busy && prevId !== conversationId) {
        discardUnopenedDraft(conversationId)
        return false
      }
      if (
        prevId === conversationId &&
        !chatWindowState.isHistoryOpen &&
        activeSidebar?.type === "aiChat"
      )
        return true

      openingConversationIdRef.current = conversationId
      if (prevId !== conversationId) {
        // Revoke dispatch ownership before the outgoing transcript is saved.
        previous?.revokeDispatch()
        setIsLoadingMessages(true)
      }

      let opened = false
      try {
        const switching = previous && prevId !== conversationId
        let saved = switching ? await previous.commit(false) : null

        // A closed drawer still owns its turn. Do not replace a dirty snapshot
        // or a session whose answer or late acknowledgement arrived mid-read.
        const reopening = previous?.id === conversationId
        const outgoing = previous?.messages
        if (!reopening || (!previous.dirty && !previous.busy)) {
          const messages =
            loadMessages &&
            draftsRef.current.get(conversationId)?.hasMessages !== false
              ? await aiConversationStore.openMessages(
                  conversationId,
                  reopening ? outgoing : undefined,
                )
              : []
          if (switching) {
            // A chat can always be left: a failed save has told the user, and
            // what it could not store goes with the session.
            while (previous.dirty && saved !== "storageError") {
              if (sessionRef.current?.id !== previous.id) return false
              saved = await previous.commit(false)
            }
            discardEmptyDraft(previous)
          }
          if (
            !reopening ||
            (previous.messages === outgoing && !previous.dirty)
          ) {
            showConversationMessages(conversationId, messages)
          }
        }

        setChatWindowState((prev) => ({
          ...prev,
          isHistoryOpen: false,
          previousConversationId: null,
          activeConversationId: conversationId,
        }))
        dispatch(actions.console.pushSidebarHistory({ type: "aiChat" }))
        void trackEvent(ConsoleEvent.AI_CHAT_OPEN)
        opened = true
        return true
      } finally {
        openingConversationIdRef.current = null
        if (!opened) discardUnopenedDraft(conversationId)
        setIsLoadingMessages(false)
      }
    },
    [
      activeSidebar,
      chatWindowState,
      discardEmptyDraft,
      discardUnopenedDraft,
      dispatch,
      showConversationMessages,
    ],
  )

  const openNewConversation = useCallback(
    async (options: Parameters<typeof createConversation>[0]) => {
      if (openingConversationIdRef.current !== null || sessionRef.current?.busy)
        return null
      const created = createConversation(options)
      if (!(await openChatWindow(created.id, { loadMessages: false })))
        return null
      return created
    },
    [createConversation, openChatWindow],
  )

  const closeChatWindow = useCallback(() => {
    void trackEvent(ConsoleEvent.AI_CHAT_CLOSE)
    dispatch(actions.console.closeSidebar())
    if (sessionRef.current) discardEmptyDraft(sessionRef.current)
  }, [discardEmptyDraft, dispatch])

  const handleGlyphClick = useCallback(
    async (options: {
      bufferId: number
      queryKey: QueryKey
    }): Promise<void> => {
      const existing = findConversationByQuery(
        options.bufferId,
        options.queryKey,
      )
      if (existing) {
        if (activeConversationId === existing.id) {
          if (activeSidebar?.type === "aiChat") {
            closeChatWindow()
            return
          }
        }
        await openChatWindow(existing.id)
        return
      }
      await openNewConversation({
        bufferId: options.bufferId,
        queryKey: options.queryKey,
      })
    },
    [
      closeChatWindow,
      findConversationByQuery,
      openChatWindow,
      openNewConversation,
      activeConversationId,
      activeSidebar,
    ],
  )

  const openOrCreateBlankChatWindow = useCallback(async () => {
    if (chatWindowState.activeConversationId) {
      const existingMeta = conversationMetas.get(
        chatWindowState.activeConversationId,
      )
      if (existingMeta) {
        await openChatWindow(chatWindowState.activeConversationId)
        return
      }
    }

    // Until the live query first resolves, conversationMetas is empty. Read the
    // stored list directly, so an early open does not hide existing chats.
    const metas =
      conversationMetasArray ?? (await db.ai_conversations.toArray())
    if (metas.length > 0) {
      const latestMeta = metas.reduce((latest, meta) =>
        meta.updatedAt > latest.updatedAt ? meta : latest,
      )
      await openChatWindow(latestMeta.id)
      return
    }

    await openNewConversation({})
  }, [
    chatWindowState.activeConversationId,
    conversationMetas,
    conversationMetasArray,
    openChatWindow,
    openNewConversation,
  ])

  const openBlankChatWindow = useCallback(async () => {
    await openNewConversation({})
  }, [openNewConversation])

  const openNotebookChat = useCallback(
    async (notebookBufferId: number): Promise<void> => {
      const existing = findNotebookChat(notebookBufferId)
      if (existing) {
        await openChatWindow(existing.id)
        return
      }

      await openNewConversation({ notebookBufferId })
    },
    [findNotebookChat, openChatWindow, openNewConversation],
  )

  const openHistoryView = useCallback(() => {
    void trackEvent(ConsoleEvent.AI_HISTORY_OPEN)
    setChatWindowState((prev) => ({
      ...prev,
      isHistoryOpen: true,
      previousConversationId: prev.activeConversationId,
    }))
  }, [])

  const closeHistoryView = useCallback(() => {
    setChatWindowState((prev) => ({
      ...prev,
      isHistoryOpen: false,
      activeConversationId:
        prev.previousConversationId ?? prev.activeConversationId,
    }))
  }, [])

  const deleteConversation = useCallback(
    async (conversationId: ConversationId) => {
      void trackEvent(ConsoleEvent.AI_CHAT_DELETE)
      await aiConversationStore.deleteConversation(conversationId)
      if (draftsRef.current.has(conversationId)) setDraft(conversationId)
      if (sessionRef.current?.id === conversationId)
        sessionRef.current.invalidate()

      let fallbackId: ConversationId | null = null
      let latestUpdatedAt = 0
      for (const [id, meta] of conversationMetas) {
        if (id !== conversationId && meta.updatedAt > latestUpdatedAt) {
          latestUpdatedAt = meta.updatedAt
          fallbackId = id
        }
      }

      if (sessionRef.current?.id === conversationId) {
        if (fallbackId) {
          const msgs = await aiConversationStore.openMessages(fallbackId)
          if (sessionRef.current?.id === conversationId)
            showConversationMessages(fallbackId, msgs)
        } else {
          showConversationMessages(null, [])
        }
      }

      setChatWindowState((prev) => {
        const updates: Partial<ChatWindowState> = {}
        if (prev.activeConversationId === conversationId) {
          updates.activeConversationId = fallbackId
        }
        if (prev.previousConversationId === conversationId) {
          updates.previousConversationId = fallbackId
        }
        return Object.keys(updates).length > 0 ? { ...prev, ...updates } : prev
      })
    },
    [conversationMetas, showConversationMessages, setDraft],
  )

  const {
    editorRef,
    buffers,
    activeBuffer,
    // Read after an await: a script can start while an accept waits, before
    // React renders tabsDisabled.
    getTabsDisabled,
    showBufferForAI,
    addBuffer,
    closePreviewBuffer,
    applyAISQLChange,
  } = useEditor()

  const showNewTab = useCallback(
    async (bufferId: number, normalizedSQL: string) => {
      const queryStartOffset = 0
      const normalizedQuery = normalizeQueryText(normalizedSQL)

      // While a script runs the new tab stays in the background. Never
      // highlight the script, even if it starts while the new tab settles.
      const shown = await showBufferForAI(bufferId, 200)
      const model = shown && editorRef.current?.getModel()
      if (model && editorRef.current) {
        const queryEndOffset = normalizedQuery.length

        const startPosition = model.getPositionAt(queryStartOffset)
        const endPosition = model.getPositionAt(queryEndOffset)

        const highlightRange = {
          startLineNumber: startPosition.lineNumber,
          startColumn: startPosition.column,
          endLineNumber: endPosition.lineNumber,
          endColumn: endPosition.column,
        }

        const decorationId = model.deltaDecorations(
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

        editorRef.current.revealPositionNearTop(startPosition)

        setTimeout(() => {
          if (!model.isDisposed()) {
            model.deltaDecorations(decorationId, [])
          }
        }, 2000)
      }
    },
    [showBufferForAI, editorRef],
  )

  const acceptSuggestion = useCallback(
    async (params: AcceptSuggestionParams): Promise<boolean> => {
      const { conversationId, messageId, reapply } = params

      if (activeConversationId !== conversationId) return false

      const meta = conversationMetas.get(conversationId)
      if (!meta) return false

      const message = sessionRef.current?.messages.find(
        (m) => m.id === messageId,
      )
      if (
        !message?.sql ||
        (!reapply && (message.isAccepted || message.isRejected))
      )
        return false

      const normalizedSQL = normalizeSql(message.sql, false)

      // The suggestion stays as it is, its preview tab included, for the user
      // to apply once the script that locks the tabs ends.
      const waitForScript = () => {
        toastScriptRunning("Apply the suggestion once it finishes.")
        return false
      }

      const conversationBufferId = meta.bufferId
      const plan = planSuggestionApply(
        suggestionTabOf(conversationBufferId, buffers, activeBuffer.id),
        getTabsDisabled(),
      )
      if (plan === "wait_for_script") return waitForScript()

      try {
        // The shared editor can switch models or receive a newer local edit
        // while this drawer waits for the preview, save queue or transaction.
        let model = editorRef.current?.getModel()
        let text = model?.getValue()
        await closePreviewBuffer()
        if (plan === "switch_then_edit") {
          if (
            conversationBufferId == null ||
            !(await showBufferForAI(conversationBufferId))
          )
            return getTabsDisabled() ? waitForScript() : false
          model = editorRef.current?.getModel()
          text = model?.getValue()
        }

        let target: AppliedSuggestion | undefined
        const apply = async () => {
          // Retry can replace the suggestion during the write, while a send
          // that merely appended another turn must not cancel this edit.
          if (
            !findUnchangedSuggestion(
              sessionRef.current?.messages ?? [],
              message,
            )
          )
            return null
          if (plan === "new_tab") {
            const created = await addBuffer(
              { value: normalizeSql(normalizedSQL) },
              { activate: false },
            )
            if (created?.id == null) return null
            target = {
              bufferId: created.id,
              queryKey: createQueryKey(normalizedSQL, 0),
            }
          } else {
            if (
              editorRef.current?.getModel() !== model ||
              model?.getValue() !== text
            )
              return null
            const result = applyAISQLChange({
              newSQL: normalizedSQL,
              queryKey: meta.queryKey,
            })
            if (!result.success || !result.finalQueryKey) {
              if (getTabsDisabled()) waitForScript()
              return null
            }
            target = { queryKey: result.finalQueryKey }
          }
          return target
        }

        const decision = reapply
          ? "User replaced query with one of your previous suggestions."
          : "User accepted your SQL change."
        const saved = await saveTranscript(conversationId, true, {
          suggestion: message,
          field: "isAccepted",
          note: `${decision} Now the query is:\n\n\`\`\`sql\n${normalizedSQL}\n\`\`\``,
          sql: {
            apply,
            resolveCurrentSQL: () => ({
              currentSQL: normalizedSQL,
              currentSQLReadAccess: message.readAccess,
              currentSQLSchemaAccess: message.schemaAccess,
              queryKeyReadAccess: message.readAccess,
              queryKeySchemaAccess: message.schemaAccess,
            }),
            ...(meta.tableId != null && { tableId: undefined }),
          },
          showNewTab: async () => {
            if (target?.bufferId != null)
              await showNewTab(target.bufferId, normalizedSQL)
          },
        })
        if (!saved || !target) return false
        // Chat ran the original suggestion, not the SQL formatted for the editor.
        const detachedKey = createDetachedQueryKey(message.sql)
        if (target.bufferId != null) {
          dispatch(
            actions.query.moveNotificationNamespace(
              meta.bufferId ?? conversationId,
              target.bufferId,
              { oldKey: detachedKey, newKey: target.queryKey },
            ),
          )
        } else {
          dispatch(
            actions.query.updateNotificationKey(
              detachedKey,
              target.queryKey,
              meta.bufferId,
              true,
            ),
          )
        }
        return true
      } catch (error) {
        console.error("Error applying changes:", error)
        return false
      }
    },
    [
      activeConversationId,
      conversationMetas,
      buffers,
      activeBuffer.id,
      getTabsDisabled,
      showBufferForAI,
      closePreviewBuffer,
      applyAISQLChange,
      addBuffer,
      editorRef,
      showNewTab,
      saveTranscript,
      dispatch,
    ],
  )

  const rejectSuggestion = useCallback(
    async (
      conversationId: ConversationId,
      messageId: string,
    ): Promise<void> => {
      if (activeConversationId !== conversationId) return

      const meta = conversationMetas.get(conversationId)
      if (!meta) return

      const suggestion = sessionRef.current?.messages.find(
        (m) => m.id === messageId,
      )
      if (!suggestion?.sql || suggestion.isAccepted || suggestion.isRejected)
        return
      await saveTranscript(conversationId, true, {
        suggestion,
        field: "isRejected",
        note: "User rejected your latest change. Please use the previous version as the base for future modifications.",
        sql: {
          resolveCurrentSQL: (committedMeta) => {
            if (committedMeta.queryKey) {
              return {
                currentSQL: getQueryInfoFromKey(committedMeta.queryKey)
                  .queryText,
                currentSQLReadAccess: committedMeta.queryKeyReadAccess,
                currentSQLSchemaAccess: committedMeta.queryKeySchemaAccess,
              }
            }
            const currentSQL = suggestion.previousSQL ?? ""
            return currentSQL.trim()
              ? {
                  currentSQL,
                  currentSQLReadAccess: suggestion.previousSQLReadAccess,
                  currentSQLSchemaAccess: suggestion.previousSQLSchemaAccess,
                }
              : {
                  currentSQL,
                  currentSQLReadAccess: "restricted",
                  currentSQLSchemaAccess: "restricted",
                }
          },
        },
      })
      await closePreviewBuffer()

      if (activeBuffer.isPreviewBuffer) {
        const originalBuffer = buffers.find(
          (b) => b.id === meta.bufferId && !b.archived,
        )
        if (originalBuffer) {
          await showBufferForAI(originalBuffer.id as number)
        }
      }
    },
    [
      activeConversationId,
      conversationMetas,
      saveTranscript,
      closePreviewBuffer,
      activeBuffer,
      buffers,
      showBufferForAI,
    ],
  )

  const actionsValue = useMemo<AIConversationActionsContextType>(
    () => ({
      setIsStreaming,
      getChatDispatchState,
      hasLocalAgentHistory,
      setHasPendingSubmission,
      setScrollToMessageId,
      getConversationMeta,
      findConversationByQuery,
      findConversationByTableId,
      hasConversationForQuery,
      createConversation,
      findNotebookChat,
      findOrCreateNotebookChat,
      openNotebookChat,
      bindConversationToNotebook,
      captureUserActionDigest,
      handleGlyphClick,
      shiftQueryKeysForBuffer,
      openChatWindow,
      openOrCreateBlankChatWindow,
      openBlankChatWindow,
      closeChatWindow,
      openHistoryView,
      closeHistoryView,
      deleteConversation,
      addMessage,
      removeMessages,
      updateMessage,
      markHistorySeen,
      markDelivered,
      updateMessagesWithCompaction,
      updateConversationName,
      acceptSuggestion,
      rejectSuggestion,
      persistMessages,
      persistFirstMessage,
    }),
    [
      setIsStreaming,
      getChatDispatchState,
      hasLocalAgentHistory,
      setHasPendingSubmission,
      setScrollToMessageId,
      getConversationMeta,
      findConversationByQuery,
      findConversationByTableId,
      hasConversationForQuery,
      createConversation,
      findNotebookChat,
      findOrCreateNotebookChat,
      openNotebookChat,
      bindConversationToNotebook,
      captureUserActionDigest,
      handleGlyphClick,
      shiftQueryKeysForBuffer,
      openChatWindow,
      openOrCreateBlankChatWindow,
      openBlankChatWindow,
      closeChatWindow,
      openHistoryView,
      closeHistoryView,
      deleteConversation,
      addMessage,
      removeMessages,
      updateMessage,
      markHistorySeen,
      markDelivered,
      updateMessagesWithCompaction,
      updateConversationName,
      acceptSuggestion,
      rejectSuggestion,
      persistMessages,
      persistFirstMessage,
    ],
  )

  const value = useMemo<AIConversationContextType>(
    () => ({
      ...actionsValue,
      conversationMetas,
      chatWindowState,
      isLoadingMessages,
      isStreaming,
      scrollToMessageId,
    }),
    [
      actionsValue,
      conversationMetas,
      chatWindowState,
      isLoadingMessages,
      isStreaming,
      scrollToMessageId,
    ],
  )

  return (
    <AIConversationActionsContext.Provider value={actionsValue}>
      <AIConversationContext.Provider value={value}>
        <ActiveConversationMessagesContext.Provider
          value={activeConversationMessages}
        >
          {children}
        </ActiveConversationMessagesContext.Provider>
      </AIConversationContext.Provider>
    </AIConversationActionsContext.Provider>
  )
}
