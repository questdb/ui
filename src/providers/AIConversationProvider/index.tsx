import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  type SetStateAction,
} from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { db, type ConversationMeta } from "../../store/db"
import {
  aiConversationStore,
  mergeMessages,
  MessageConflictError,
  SuggestionNotApplied,
  type AppliedSuggestion,
  type SuggestionSQL,
} from "../../store/aiConversations"
import { actions, selectors } from "../../store"
import { withoutCompaction } from "./utils"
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
import { projectConversationTurns } from "../../utils/ai/turnView"
import { toast } from "../../components/Toast"
import { toastScriptRunning } from "../EditorProvider/scriptRunningToast"
import { planSuggestionApply, suggestionTabOf } from "./suggestionTarget"

export type AcceptSuggestionParams = {
  conversationId: ConversationId
  messageId: string
  reapply?: boolean
}

type SuggestionDecision = {
  suggestion: ConversationMessage
  field: "isAccepted" | "isRejected"
  note: string
  sql: SuggestionSQL
  showNewTab?: () => Promise<void>
}

const findUnchangedSuggestion = (
  messages: ConversationMessage[],
  suggestion: ConversationMessage,
) =>
  messages.find(
    (m) =>
      m.id === suggestion.id &&
      m.sql === suggestion.sql &&
      m.isAccepted === suggestion.isAccepted &&
      m.isRejected === suggestion.isRejected,
  )

type AIConversationContextType = {
  conversationMetas: Map<ConversationId, ConversationMeta>
  chatWindowState: ChatWindowState
  isLoadingMessages: boolean
  isStreaming: boolean
  getChatDispatchState: (id: ConversationId) => {
    owner: symbol
    messages: ConversationMessage[]
    claimFirstNotebookTurn: () => () => void
  } | null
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
  findQueryByConversationId: (
    conversationId: ConversationId,
  ) => { queryKey: QueryKey; bufferId: number } | null
  hasConversationForQuery: (bufferId: number, queryKey: QueryKey) => boolean

  createConversation: (options: {
    bufferId?: number
    queryKey?: QueryKey
    tableId?: number
    notebookBufferId?: number
  }) => Promise<AIConversation>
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
  ) => Promise<void>
  openOrCreateBlankChatWindow: () => Promise<void>
  openBlankChatWindow: () => Promise<void>
  closeChatWindow: () => void
  openHistoryView: () => void
  closeHistoryView: () => void
  deleteConversation: (conversationId: ConversationId) => Promise<void>

  addMessage: (
    message: ConversationMessage,
    messageIdsToRemove?: string[],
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
  persistFirstNotebookMessage: (
    conversationId: ConversationId,
    message: ConversationMessage,
  ) => Promise<boolean>
  getLastRoundMessages: (conversationId: ConversationId) => Promise<{
    lastUserMessage?: ConversationMessage
    lastAssistantMessage?: ConversationMessage
  }>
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

  const conversationMetas = useMemo(
    () => new Map(conversationMetasArray?.map((m) => [m.id, m]) ?? []),
    [conversationMetasArray],
  )

  const userActionDigestsRef = useRef(
    new Map<ConversationId, ReturnType<typeof createUserActionDigestState>>(),
  )
  const conversationMetasRef = useRef(conversationMetas)
  useEffect(() => {
    conversationMetasRef.current = conversationMetas
  }, [conversationMetas])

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

  // Flows persist the messages right after updating them, before React has
  // rendered the update, so the ref advances with every update itself.
  const activeConversationMessagesRef = useRef<ConversationMessage[]>([])
  const savedMessagesRef = useRef<ConversationMessage[]>([])
  const setActiveConversationMessages = useCallback(
    (update: SetStateAction<ConversationMessage[]>) => {
      const next =
        typeof update === "function"
          ? update(activeConversationMessagesRef.current)
          : update
      activeConversationMessagesRef.current = next
      setActiveConversationMessagesState(next)
    },
    [],
  )
  // The conversation the messages belong to. It changes together with the
  // messages, so a flow still finishing in another chat never saves the
  // messages of the chat the user has switched to.
  const activeMessagesConversationIdRef = useRef<ConversationId | null>(null)
  const showConversationMessages = useCallback(
    (
      conversationId: ConversationId | null,
      messages: ConversationMessage[],
    ) => {
      activeMessagesConversationIdRef.current = conversationId
      savedMessagesRef.current = messages
      setActiveConversationMessages(messages)
    },
    [setActiveConversationMessages],
  )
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

  const activeConversationIdRef = useRef(activeConversationId)
  useEffect(() => {
    activeConversationIdRef.current = activeConversationId
  }, [activeConversationId])

  const isOpeningChatWindowRef = useRef(false)
  const chatDispatchOwner = useRef(Symbol())
  const pendingSubmissions = useRef(new Set<ConversationId>())
  const setHasPendingSubmission = useCallback(
    (id: ConversationId, pending: boolean) => {
      if (pending) pendingSubmissions.current.add(id)
      else pendingSubmissions.current.delete(id)
    },
    [],
  )
  // A switch revokes dispatch before its first await. Conversely, once the
  // first notebook write starts, a switch cannot replace the flow's transcript.
  const firstNotebookTurn = useRef<symbol | null>(null)
  const claimFirstNotebookTurn = useCallback(() => {
    const claim = Symbol()
    firstNotebookTurn.current = claim
    return () => {
      if (firstNotebookTurn.current === claim) firstNotebookTurn.current = null
    }
  }, [])
  const getChatDispatchState = useCallback(
    (id: ConversationId) =>
      !isOpeningChatWindowRef.current &&
      !firstNotebookTurn.current &&
      activeConversationIdRef.current === id
        ? {
            owner: chatDispatchOwner.current,
            messages: activeConversationMessagesRef.current,
            claimFirstNotebookTurn,
          }
        : null,
    [claimFirstNotebookTurn],
  )

  // Stop can be followed by another send or a switch before its save finishes.
  // Each save from this drawer must use the previous one's committed revision.
  const savingMessages = useRef(Promise.resolve(false))
  const saveTranscript = useCallback(
    (
      conversationId: ConversationId,
      updateTimestamp: boolean,
      decision?: SuggestionDecision,
    ) => {
      const save = async () => {
        if (conversationId !== activeMessagesConversationIdRef.current)
          return false
        const local = activeConversationMessagesRef.current
        const basedOn = savedMessagesRef.current
        if (local === basedOn && !local.length) return !decision

        // Stage the decision inside the save queue. Neither a concurrent flush
        // nor a failed save can publish the note without its SQL, or vice versa.
        let messages = local
        if (decision) {
          const { suggestion, field, note } = decision
          const target = findUnchangedSuggestion(local, suggestion)
          if (!target) return false
          messages = local.map((m) =>
            m === target ? { ...m, [field]: true } : m,
          )
          if (target.isCompacted) messages = withoutCompaction(messages)
          messages.push({
            id: crypto.randomUUID(),
            role: "user",
            readAccess: target.readAccess,
            schemaAccess: target.schemaAccess,
            content: note,
            timestamp: Date.now(),
            hideFromUI: true,
          })
        }

        let saved: ConversationMessage[] | void
        let conflict = false
        try {
          saved = await aiConversationStore.saveMessages(
            conversationId,
            messages,
            messages === basedOn
              ? undefined
              : {
                  basedOn,
                  ...(updateTimestamp && { updatedAt: Date.now() }),
                  ...(decision && {
                    suggestionSQL: {
                      messageId: decision.suggestion.id,
                      ...decision.sql,
                    },
                  }),
                },
          )
        } catch (e) {
          if (decision && e instanceof SuggestionNotApplied) return false
          if (!decision || !(e instanceof MessageConflictError)) throw e
          // Metadata is live. Refresh the matching transcript too, without
          // replaying the losing decision or dropping unrelated local edits.
          saved = await aiConversationStore.openMessages(conversationId)
          conflict = true
          toast.error(e.message)
        }
        // Activate only a committed tab, before announcing Accepted. A display
        // failure cannot undo the saved edit or leave the drawer on its old base.
        if (saved && !conflict && decision?.showNewTab) {
          try {
            await decision.showNewTab()
          } catch (error) {
            console.error("Failed to show the new SQL tab:", error)
            toast.error("Failed to show the new SQL tab")
          }
        }
        // The store skips an unchanged snapshot. Only a clean drawer can
        // leave without a committed result (e.g. the chat was deleted).
        if (!saved) return messages === basedOn
        if (savedMessagesRef.current !== basedOn) return false
        const base = conflict ? basedOn : local
        if (saved !== base) {
          const current = activeConversationMessagesRef.current
          setActiveConversationMessages(
            current === base ? saved : mergeMessages(base, current, saved),
          )
        }
        savedMessagesRef.current = saved
        return !conflict
      }
      savingMessages.current = savingMessages.current.then(save).catch((e) => {
        console.error("Failed to persist messages:", e)
        toast.error("Failed to save conversation")
        return false
      })
      return savingMessages.current
    },
    [setActiveConversationMessages],
  )
  const persistMessages = useCallback(
    async (conversationId: ConversationId) => {
      await saveTranscript(conversationId, true)
    },
    [saveTranscript],
  )

  const persistFirstNotebookMessage = useCallback(
    async (conversationId: ConversationId, message: ConversationMessage) => {
      if (conversationId !== activeMessagesConversationIdRef.current)
        return false
      try {
        const first: [ConversationMessage] = [message]
        const saved = await aiConversationStore.saveFirstNotebookMessage(
          conversationId,
          first,
        )
        if (
          !saved ||
          conversationId !== activeMessagesConversationIdRef.current
        )
          return false
        savedMessagesRef.current = first
        return true
      } catch {
        toast.error("Failed to save conversation")
        return false
      }
    },
    [],
  )

  const getLastRoundMessages = useCallback(
    async (
      conversationId: ConversationId,
    ): Promise<{
      lastUserMessage?: ConversationMessage
      lastAssistantMessage?: ConversationMessage
    }> => {
      const messages = await aiConversationStore.getMessages(conversationId)
      const { visibleEntries, previousVisibleUserByAnchorIndex } =
        projectConversationTurns(messages)
      const lastEntry = visibleEntries[visibleEntries.length - 1]
      const lastAssistantMessage =
        lastEntry?.type === "assistantTurn"
          ? lastEntry.anchorMessage
          : undefined

      let lastUserMessage: ConversationMessage | undefined
      if (lastEntry?.type === "assistantTurn") {
        lastUserMessage = previousVisibleUserByAnchorIndex.get(
          lastEntry.anchorIndex,
        )
      } else if (lastEntry?.type === "user") {
        lastUserMessage = lastEntry.message
      }

      return {
        lastUserMessage,
        lastAssistantMessage,
      }
    },
    [],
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

  const findQueryByConversationId = useCallback(
    (
      conversationId: ConversationId,
    ): { queryKey: QueryKey; bufferId: number } | null => {
      const meta = conversationMetas.get(conversationId)
      if (!meta) return null
      if (!meta.queryKey || !meta.bufferId) return null
      return { queryKey: meta.queryKey, bufferId: meta.bufferId }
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
          activeConversationMessagesRef.current.length > 0)
      )
    },
    [findConversationByQuery, activeConversationId],
  )

  const createConversation = useCallback(
    async (options: {
      bufferId?: number
      queryKey?: QueryKey
      tableId?: number
      notebookBufferId?: number
    }): Promise<AIConversation> => {
      const id = crypto.randomUUID()
      const { queryText } = getQueryInfoFromKey(options.queryKey)
      const meta: ConversationMeta = {
        id,
        queryKey: options.queryKey,
        bufferId: options.bufferId,
        tableId: options.tableId,
        notebookBufferId: options.notebookBufferId,
        currentSQL: queryText,
        conversationName: "AI Assistant",
        updatedAt: Date.now(),
        hasMessages: false,
      }

      await aiConversationStore.saveMeta(meta)

      return { ...meta, messages: [] }
    },
    [],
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
            await db.ai_conversations.update(id, { queryKey })
          }
        })
      }

      return shiftedQueryKeys
    },
    [conversationMetas],
  )

  const addMessage = useCallback(
    (message: ConversationMessage, messageIdsToRemove?: string[]) => {
      setActiveConversationMessages((prev) => {
        let newMessages = [...prev]
        if (messageIdsToRemove) {
          newMessages = newMessages.filter(
            (msg) => !messageIdsToRemove.includes(msg.id),
          )
        }
        // The store recognizes the first notebook message's saved payloads by identity.
        newMessages.push(message)
        return newMessages
      })
    },
    [],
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
      const meta = conversationMetas.get(conversationId)

      setActiveConversationMessages((prev) => {
        let hasSQLChange = false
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
            }
          }

          return { ...msg, ...finalUpdates }
        })

        if (hasSQLChange && updates.sql) {
          void aiConversationStore.updateMeta(conversationId, {
            currentSQL: updates.sql,
            updatedAt: Date.now(),
          })
        }

        return updatedMessages
      })
    },
    [conversationMetas],
  )

  const markHistorySeen = useCallback(
    async (
      conversationId: ConversationId,
      anchorMessageId: string,
      localAgentSessionId: string,
    ) => {
      const mark = (messages: ConversationMessage[]) =>
        messages.map((message) =>
          message.id === anchorMessageId
            ? { ...message, localAgentSessionId }
            : message,
        )
      if (conversationId === activeMessagesConversationIdRef.current) {
        setActiveConversationMessages(mark)
        return
      }
      try {
        const saved = await aiConversationStore.openMessages(conversationId)
        // The chat was deleted, or Retry replaced the turn.
        if (!saved.some((message) => message.id === anchorMessageId)) return
        await aiConversationStore.saveMessages(conversationId, mark(saved), {
          basedOn: saved,
        })
      } catch (e) {
        console.error("Failed to save the agent's history mark:", e)
      }
    },
    [setActiveConversationMessages],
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
      await aiConversationStore.updateMeta(conversationId, {
        conversationName: name,
      })
    },
    [],
  )

  const openChatWindow = useCallback(
    async (
      conversationId: ConversationId,
      options?: { loadMessages?: boolean },
    ) => {
      const loadMessages = options?.loadMessages ?? true

      if (isOpeningChatWindowRef.current) return
      const prevId = activeConversationIdRef.current
      if (firstNotebookTurn.current && prevId !== conversationId) return
      if (
        prevId === conversationId &&
        !chatWindowState.isHistoryOpen &&
        activeSidebar?.type === "aiChat"
      )
        return

      isOpeningChatWindowRef.current = true
      if (prevId !== conversationId) {
        // Revoke dispatch ownership before the outgoing transcript is saved.
        chatDispatchOwner.current = Symbol()
        setIsLoadingMessages(true)
      }

      try {
        let outgoing = activeConversationMessagesRef.current
        if (prevId && prevId !== conversationId) {
          const prevMeta = conversationMetas.get(prevId)
          const empty =
            outgoing.length === 0 && outgoing === savedMessagesRef.current
          if (prevMeta && empty && !pendingSubmissions.current.has(prevId)) {
            await aiConversationStore.deleteConversation(prevId, {
              onlyIfEmpty: true,
            })
          } else if (!(await saveTranscript(prevId, false))) {
            return
          }
        }

        // A closed drawer can still own a turn. Refresh only a clean snapshot
        // and only if it stays clean while we check storage.
        const reopening = loadMessages && prevId === conversationId
        if (
          !firstNotebookTurn.current &&
          (!reopening || outgoing === savedMessagesRef.current)
        ) {
          const messages = loadMessages
            ? await aiConversationStore.openMessages(
                conversationId,
                reopening ? outgoing : undefined,
              )
            : []
          // The bridge can acknowledge a stopped prompt during either await.
          // Save its history mark before replacing the outgoing transcript.
          while (
            prevId &&
            prevId !== conversationId &&
            outgoing !== activeConversationMessagesRef.current
          ) {
            outgoing = activeConversationMessagesRef.current
            if (!(await saveTranscript(prevId, false))) return
          }
          if (
            !reopening ||
            (outgoing === activeConversationMessagesRef.current &&
              outgoing === savedMessagesRef.current)
          )
            showConversationMessages(conversationId, messages)
        }

        activeConversationIdRef.current = conversationId
        setChatWindowState((prev) => ({
          ...prev,
          isHistoryOpen: false,
          previousConversationId: null,
          activeConversationId: conversationId,
        }))
        dispatch(actions.console.pushSidebarHistory({ type: "aiChat" }))
        void trackEvent(ConsoleEvent.AI_CHAT_OPEN)
      } finally {
        isOpeningChatWindowRef.current = false
        setIsLoadingMessages(false)
      }
    },
    [
      activeSidebar,
      chatWindowState,
      conversationMetas,
      saveTranscript,
      showConversationMessages,
    ],
  )

  const closeChatWindow = useCallback(() => {
    void trackEvent(ConsoleEvent.AI_CHAT_CLOSE)
    dispatch(actions.console.closeSidebar())
    if (chatWindowState.activeConversationId) {
      if (
        activeConversationMessagesRef.current.length === 0 &&
        !pendingSubmissions.current.has(chatWindowState.activeConversationId)
      ) {
        void aiConversationStore.deleteConversation(
          chatWindowState.activeConversationId,
          { onlyIfEmpty: true },
        )
      }
    }
  }, [chatWindowState.activeConversationId])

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
      const newConversation = await createConversation({
        bufferId: options.bufferId,
        queryKey: options.queryKey,
      })
      await openChatWindow(newConversation.id)
    },
    [
      closeChatWindow,
      findConversationByQuery,
      createConversation,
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

    const blankConversation = await createConversation({})
    await openChatWindow(blankConversation.id)
  }, [
    chatWindowState.activeConversationId,
    conversationMetas,
    conversationMetasArray,
    openChatWindow,
    createConversation,
  ])

  const openBlankChatWindow = useCallback(async () => {
    const blankConversation = await createConversation({})
    await openChatWindow(blankConversation.id, { loadMessages: false })
  }, [createConversation, openChatWindow])

  const openNotebookChat = useCallback(
    async (notebookBufferId: number): Promise<void> => {
      const existing = findNotebookChat(notebookBufferId)
      if (existing) return openChatWindow(existing.id)

      const created = await createConversation({ notebookBufferId })
      await openChatWindow(created.id, { loadMessages: false })
    },
    [findNotebookChat, createConversation, openChatWindow],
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

      let fallbackId: ConversationId | null = null
      let latestUpdatedAt = 0
      for (const [id, meta] of conversationMetas) {
        if (id !== conversationId && meta.updatedAt > latestUpdatedAt) {
          latestUpdatedAt = meta.updatedAt
          fallbackId = id
        }
      }

      if (activeConversationId === conversationId) {
        if (fallbackId) {
          const msgs = await aiConversationStore.openMessages(fallbackId)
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
    [activeConversationId, conversationMetas, showConversationMessages],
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

      const message = activeConversationMessagesRef.current.find(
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
              activeConversationMessagesRef.current,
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
          note: `${decision} Now the query is:\n\n\`\`\`sql\n${normalizedSQL.replaceAll(/\s+/g, " ").trim()}\n\`\`\``,
          sql: {
            apply,
            currentSQL: normalizedSQL,
            ...(meta.tableId != null && { tableId: undefined }),
          },
          showNewTab: async () => {
            if (target?.bufferId != null)
              await showNewTab(target.bufferId, normalizedSQL)
          },
        })
        if (!saved || !target) return false
        if (target.bufferId != null) {
          dispatch(
            actions.query.moveNotificationNamespace(
              meta.bufferId ?? conversationId,
              target.bufferId,
              target.queryKey,
            ),
          )
        } else {
          dispatch(
            actions.query.updateNotificationKey(
              createDetachedQueryKey(normalizedSQL),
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

      const suggestion = activeConversationMessagesRef.current.find(
        (m) => m.id === messageId,
      )
      if (!suggestion?.sql || suggestion.isAccepted || suggestion.isRejected)
        return
      await saveTranscript(conversationId, true, {
        suggestion,
        field: "isRejected",
        note: "User rejected your latest change. Please use the previous version as the base for future modifications.",
        sql: {
          currentSQL:
            suggestion.previousSQL ??
            getQueryInfoFromKey(meta.queryKey).queryText,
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
      setHasPendingSubmission,
      setScrollToMessageId,
      getConversationMeta,
      findConversationByQuery,
      findConversationByTableId,
      findQueryByConversationId,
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
      updateMessagesWithCompaction,
      updateConversationName,
      acceptSuggestion,
      rejectSuggestion,
      persistMessages,
      persistFirstNotebookMessage,
      getLastRoundMessages,
    }),
    [
      setIsStreaming,
      getChatDispatchState,
      setHasPendingSubmission,
      setScrollToMessageId,
      getConversationMeta,
      findConversationByQuery,
      findConversationByTableId,
      findQueryByConversationId,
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
      updateMessagesWithCompaction,
      updateConversationName,
      acceptSuggestion,
      rejectSuggestion,
      persistMessages,
      persistFirstNotebookMessage,
      getLastRoundMessages,
    ],
  )

  const value = useMemo<AIConversationContextType>(
    () => ({
      conversationMetas,
      chatWindowState,
      isLoadingMessages,
      isStreaming,
      setIsStreaming,
      getChatDispatchState,
      setHasPendingSubmission,
      scrollToMessageId,
      setScrollToMessageId,
      getConversationMeta,
      findConversationByQuery,
      findConversationByTableId,
      hasConversationForQuery,
      findQueryByConversationId,
      createConversation,
      handleGlyphClick,
      shiftQueryKeysForBuffer,
      openChatWindow,
      openOrCreateBlankChatWindow,
      openBlankChatWindow,
      openNotebookChat,
      findNotebookChat,
      findOrCreateNotebookChat,
      bindConversationToNotebook,
      captureUserActionDigest,
      closeChatWindow,
      openHistoryView,
      closeHistoryView,
      deleteConversation,
      addMessage,
      removeMessages,
      updateMessage,
      markHistorySeen,
      updateMessagesWithCompaction,
      updateConversationName,
      acceptSuggestion,
      rejectSuggestion,
      persistMessages,
      persistFirstNotebookMessage,
      getLastRoundMessages,
    }),
    [
      conversationMetas,
      chatWindowState,
      isLoadingMessages,
      isStreaming,
      setIsStreaming,
      getChatDispatchState,
      setHasPendingSubmission,
      scrollToMessageId,
      setScrollToMessageId,
      getConversationMeta,
      findConversationByQuery,
      findConversationByTableId,
      hasConversationForQuery,
      findQueryByConversationId,
      createConversation,
      handleGlyphClick,
      shiftQueryKeysForBuffer,
      openChatWindow,
      openOrCreateBlankChatWindow,
      openBlankChatWindow,
      openNotebookChat,
      findNotebookChat,
      findOrCreateNotebookChat,
      bindConversationToNotebook,
      captureUserActionDigest,
      closeChatWindow,
      openHistoryView,
      closeHistoryView,
      deleteConversation,
      addMessage,
      removeMessages,
      updateMessage,
      markHistorySeen,
      updateMessagesWithCompaction,
      updateConversationName,
      acceptSuggestion,
      rejectSuggestion,
      persistMessages,
      persistFirstNotebookMessage,
      getLastRoundMessages,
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
