import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
} from "react"
import styled from "styled-components"
import { useSelector } from "react-redux"
import { selectors } from "../../store"
import { useEditor } from "../../providers/EditorProvider"
import { useLocalStorage } from "../../providers/LocalStorageProvider"
import { useEscapeLayer } from "../../hooks/useEscapeLayer"
import { EscapePriority } from "../../utils/escapeKey"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { setNotebookFullscreen } from "../../utils/notebooks/notebookController"

type ExitTrigger = "escape" | "panel"

const FullscreenContext = createContext(false)
const RevealSelectedPanelContext = createContext<(() => void) | undefined>(
  undefined,
)

export const useFullscreen = () => useContext(FullscreenContext)
export const useRevealSelectedPanel = () =>
  useContext(RevealSelectedPanelContext)

// Hidden, not unmounted: the console chrome keeps its state for the return.
const ChromeBox = styled.div`
  display: contents;

  &[hidden] {
    display: none;
  }
`

export const ConsoleChrome: React.FC<React.PropsWithChildren> = ({
  children,
}) => <ChromeBox hidden={useFullscreen()}>{children}</ChromeBox>

// A docked panel can only show with the console chrome, so opening one ends
// Fullscreen. Panels that were open before Fullscreen started stay hidden.
const useExitOnOpenedPanel = (fullscreen: boolean, exit: () => void) => {
  const activeSidebar = useSelector(selectors.console.getActiveSidebar)
  const { leftPanelState } = useLocalStorage()
  const sidebarType = activeSidebar?.type ?? null
  const leftPanelType = leftPanelState.type
  const previousRef = useRef({ sidebarType, leftPanelType })

  useEffect(() => {
    const previous = previousRef.current
    previousRef.current = { sidebarType, leftPanelType }
    const opened =
      (sidebarType !== null && sidebarType !== previous.sidebarType) ||
      (leftPanelType !== null && leftPanelType !== previous.leftPanelType)
    if (fullscreen && opened) exit()
  }, [sidebarType, leftPanelType, fullscreen, exit])
}

export const FullscreenProvider: React.FC<React.PropsWithChildren> = ({
  children,
}) => {
  const { activeBuffer, buffers, pendingDashboardTitle } = useEditor()
  const notebook = buffers.find((buffer) => buffer.id === activeBuffer.id)
  const notebookId = notebook?.id
  const fullscreen =
    pendingDashboardTitle === undefined &&
    notebook !== undefined &&
    !notebook.archived &&
    !notebook.isTemporary &&
    notebook.notebookViewState?.fullscreen === true

  const exit = useCallback(
    (trigger: ExitTrigger) => {
      if (typeof notebookId !== "number") return
      void trackEvent(ConsoleEvent.NOTEBOOK_FULLSCREEN_CHANGE, {
        notebookId,
        fullscreen: false,
        trigger,
      })
      void setNotebookFullscreen(notebookId, false).catch(() => undefined)
    },
    [notebookId],
  )

  useEscapeLayer(fullscreen, {
    priority: EscapePriority.notebookFullscreen,
    onEscape: () => {
      exit("escape")
      return true
    },
  })
  const exitForPanel = useCallback(() => exit("panel"), [exit])
  useExitOnOpenedPanel(fullscreen, exitForPanel)

  return (
    <FullscreenContext.Provider value={fullscreen}>
      <RevealSelectedPanelContext.Provider
        value={fullscreen ? exitForPanel : undefined}
      >
        {children}
      </RevealSelectedPanelContext.Provider>
    </FullscreenContext.Provider>
  )
}
