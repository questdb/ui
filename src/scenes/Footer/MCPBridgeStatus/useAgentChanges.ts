import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "../../../components/Toast"
import { useEditor } from "../../../providers/EditorProvider"
import { toastScriptRunning } from "../../../providers/EditorProvider/scriptRunningToast"
import { getWorkspace } from "../../../utils/notebooks/notebookAIBridge"
import { NotebookToolError } from "../../../utils/notebooks/notebookToolError"
import {
  onAgentEdit,
  type AgentEdit,
} from "../../../utils/notebooks/agentActivity"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"

const POPPER_AUTOHIDE_MS = 10_000

export type AgentChanges = {
  hasUnseen: boolean
  showPopper: boolean
  unread: boolean
  messagePrefix: string
  label: string
  view: () => Promise<void>
  dismiss: () => void
  markPopoverOpened: () => void
  setAutoHidePaused: (paused: boolean) => void
}

export const useAgentChanges = (): AgentChanges => {
  const { activeBuffer, buffers } = useEditor()
  const [latest, setLatest] = useState<AgentEdit | null>(null)
  const [popperVisible, setPopperVisible] = useState(false)
  const [autoHidePaused, setAutoHidePaused] = useState(false)
  const [unacknowledged, setUnacknowledged] = useState(false)
  const dismissedRef = useRef(false)

  const activeId = typeof activeBuffer.id === "number" ? activeBuffer.id : null
  const activeIdRef = useRef(activeId)
  useEffect(() => {
    activeIdRef.current = activeId
  }, [activeId])

  const latestRef = useRef(latest)
  useEffect(() => {
    latestRef.current = latest
  }, [latest])

  useEffect(
    () =>
      onAgentEdit((edit) => {
        if (edit.bufferId === activeIdRef.current) return
        setLatest(edit)
        setUnacknowledged(true)
        if (!dismissedRef.current) setPopperVisible(true)
      }),
    [],
  )

  // Also catches an edit that raced tab activation past the subscription's
  // ref guard — the invariant is derived, not event-time-only.
  useEffect(() => {
    if (latest && latest.bufferId === activeId) setLatest(null)
  }, [activeId, latest])

  useEffect(() => {
    if (!popperVisible || autoHidePaused) return
    const timer = window.setTimeout(
      () => setPopperVisible(false),
      POPPER_AUTOHIDE_MS,
    )
    return () => window.clearTimeout(timer)
  }, [popperVisible, autoHidePaused, latest])

  const hasUnseen = latest !== null && latest.bufferId !== activeId
  const showPopper = hasUnseen && popperVisible
  const unread = hasUnseen && unacknowledged
  const messagePrefix = `New changes from ${latest?.author ?? "the agent"} in`
  const label =
    latest !== null
      ? (buffers.find((b) => b.id === latest.bufferId)?.label ??
        `#${latest.bufferId}`)
      : ""

  const view = useCallback(async () => {
    if (!latest) return
    void trackEvent(ConsoleEvent.MCP_AGENT_CHANGES_VIEW)
    const workspace = getWorkspace()
    if (!workspace) {
      toast.error("The notebook workspace isn't ready yet. Try again shortly.")
      return
    }
    let activated: boolean
    try {
      activated = await workspace.activateNotebook(
        latest.bufferId,
        latest.cellId,
        "user",
      )
    } catch (error) {
      if (
        !(error instanceof NotebookToolError && error.code === "tabs_locked")
      ) {
        throw error
      }
      // Refused like the agent's switch while a script runs: the notice
      // stays for the user to view the change once the script ends.
      toastScriptRunning("View the agent's changes once it finishes.")
      return
    }
    if (!activated) {
      toast.error("Could not open the notebook. It may have been deleted.")
    }
    // An edit that landed during the await is a new notification — keep it.
    if (latestRef.current !== latest) return
    setLatest(null)
    setPopperVisible(false)
    setUnacknowledged(false)
    setAutoHidePaused(false)
  }, [latest])

  const dismiss = useCallback(() => {
    void trackEvent(ConsoleEvent.MCP_AGENT_CHANGES_DISMISS)
    dismissedRef.current = true
    setPopperVisible(false)
    setAutoHidePaused(false)
  }, [])

  const markPopoverOpened = useCallback(() => {
    setUnacknowledged(false)
    setPopperVisible(false)
    setAutoHidePaused(false)
  }, [])

  return useMemo(
    () => ({
      hasUnseen,
      showPopper,
      unread,
      messagePrefix,
      label,
      view,
      dismiss,
      markPopoverOpened,
      setAutoHidePaused,
    }),
    [
      hasUnseen,
      showPopper,
      unread,
      messagePrefix,
      label,
      view,
      dismiss,
      markPopoverOpened,
      setAutoHidePaused,
    ],
  )
}
