import React, { useState, useMemo, useRef, useEffect } from "react"
import styled, { css, useTheme } from "styled-components"
import { SidebarSimpleIcon, XIcon } from "@phosphor-icons/react"
import {
  useAIStatus,
  AIOperationStatus,
  isBlockingAIStatus,
} from "../../providers/AIStatusProvider"
import { color } from "../../utils"
import { slideAnimation } from "../Animation"
import { AISparkle } from "../AISparkle"
import { assistantLinearGradientHorizontal } from "../../theme"
import { useAIConversation } from "../../providers/AIConversationProvider"
import { Button } from "../Button"
import { AIStopButton } from "../AIStopButton"
import {
  AssistantModes,
  buildOperationSections,
  SectionIcon,
} from "./AssistantModes"
import { useSelector } from "react-redux"
import { selectors } from "../../store"
import { floatingSurfaceStyles } from "../overlayStyles"
import { OVERLAY_Z_INDEX } from "../Overlay"
import { useLocalAgent } from "../../utils/localAgent/LocalAgentContext"
import {
  useFullscreen,
  useRevealSelectedPanel,
} from "../../scenes/Layout/fullscreen"

const CaretGradient = (props: React.SVGProps<SVGSVGElement>) => {
  const theme = useTheme()
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      {...props}
    >
      <path
        d="M4.5 15L12 7.5L19.5 15"
        stroke="url(#paint0_linear_214_5568)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <defs>
        <linearGradient
          id="paint0_linear_214_5568"
          x1="12"
          y1="7.5"
          x2="12"
          y2="15"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor={theme.color.aiPinkStart} />
          <stop offset="1" stopColor={theme.color.aiPinkEnd} />
        </linearGradient>
      </defs>
    </svg>
  )
}

const Container = styled.div`
  ${floatingSurfaceStyles}
  position: absolute;
  /* The message about an agent's changes shows below it. */
  bottom: calc(2rem + var(--agent-changes-height, 0px));
  right: 2rem;
  width: 38.3rem;
  padding: 1.2rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
  z-index: ${OVERLAY_Z_INDEX - 1};
  max-height: 50vh;
`

const ChatStreaming = styled.div`
  background: ${color("surfaceRaised")};
  border-radius: 0.4rem;
  padding: 2rem;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 1rem;
  align-items: center;
  max-height: 13.8rem;
  position: relative;
  overflow: hidden;
  flex-shrink: 0;
`

const CloseButton = styled(Button).attrs({ variant: "ghost" })`
  width: 2.4rem;
  height: 2.4rem;
  padding: 0;
  flex-shrink: 0;
`

const ChatStreamingOverlay = styled.div`
  background: linear-gradient(
    180deg,
    ${color("surfaceRaised")} 0%,
    ${({ theme }) => theme.color.transparent} 60%
  );
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 1001;
`

const ThoughtStreams = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
  width: 32rem;
`

const ThoughtStream = styled.div<{
  $active: boolean
  $abort: boolean
  $level: number
}>`
  background: ${color("surfaceInset")};
  border: 1px solid transparent;
  background:
    linear-gradient(${color("surfaceInset")}, ${color("surfaceInset")})
      padding-box,
    ${({ theme }) => assistantLinearGradientHorizontal(theme.color)} border-box;
  ${({ $abort }) =>
    $abort &&
    css`
      background: ${color("statusDanger")};
    `}
  border-radius: 1rem;
  display: flex;
  gap: 0.8rem;
  align-items: center;
  padding: 0;
  height: 4.3rem;
  width: 32rem;
  position: relative;
  margin-bottom: ${({ $level }) => ($level ? `-1.2rem` : 0)};
  transition: transform 200ms;
  z-index: ${({ $active }) => ($active ? 10 : 1)};
  ${({ $level }) =>
    $level &&
    css`
      transform: scale(${1 - Math.abs($level) * 0.05});
      transform-origin: bottom center;
    `}
`

const ThoughtStreamContent = styled.div`
  display: flex;
  align-items: center;
  background: ${color("surfaceInset")};
  gap: 0.8rem;
  width: 100%;
  height: 100%;
  border-radius: 1rem;
  padding: 0.95rem 1.2rem;
`

const ThoughtText = styled.div<{ $active: boolean }>`
  font-weight: 500;
  font-size: 1.6rem;
  color: ${color("contentSecondary")};
  ${({ $active }) => $active && slideAnimation}
`

const Header = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  flex-shrink: 0;
`

const HeaderLeft = styled.div`
  display: flex;
  flex: 1 0 0;
  gap: 1rem;
  align-items: center;
  justify-content: flex-start;
  min-height: 0;
  min-width: 0;
`

const WorkingText = styled.div`
  font-family: ${({ theme }) => theme.fontMonospace};
  font-size: 1.6rem;
  color: ${color("contentPrimary")};
  text-transform: uppercase;
  white-space: nowrap;
`

const ViewChatButton = styled(Button).attrs({ variant: "ghost" })`
  flex-shrink: 0;
  padding: 0 0.6rem;
  white-space: nowrap;
`

const ChevronButton = styled(Button).attrs({ variant: "ghost" })`
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2.4rem;
  height: 2.4rem;
  flex-shrink: 0;
  margin-right: 1rem;
`

const AssistantModesContainer = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1.2rem;
  align-items: flex-start;
  padding-top: 0.8rem;
  width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  min-height: 0;
  flex: 1 1 auto;
  max-height: 100%;
  box-shadow: inset 0 0.1rem 0.4rem ${({ theme }) => theme.color.shadowMedium};
`

export const AIStatusIndicator: React.FC = () => {
  const {
    status,
    operationId,
    operationFailed,
    operationStoppedEarly,
    currentOperation,
    abortOperation,
    clearOperation,
  } = useAIStatus()
  const { chatWindowState, isLoadingMessages, openChatWindow } =
    useAIConversation()
  const [expanded, setExpanded] = useState(false)
  const [dismissed, setDismissed] = useState<{
    operationId?: number
    requestId?: string
  } | null>(null)
  const isCompleted = status === null && currentOperation.length > 0
  const isAborted = status === AIOperationStatus.Aborted
  const interrupted = isAborted || operationStoppedEarly
  const assistantModesRef = useRef<HTMLDivElement | null>(null)
  const activeSidebar = useSelector(selectors.console.getActiveSidebar)
  const statusRef = useRef<AIOperationStatus | null>(status)
  const operationIdRef = useRef<number | undefined>(operationId)
  const pendingQuestion = useLocalAgent()?.questions[0]
  const viewChatId =
    pendingQuestion?.conversationId ?? chatWindowState.activeConversationId
  // Fullscreen hides the indicator with the console chrome, and the chat with
  // it. Only a pending request for input still shows.
  const fullscreen = useFullscreen()
  const revealSelectedPanel = useRevealSelectedPanel()
  const chatSelected = activeSidebar?.type === "aiChat"
  // History and the loading screen replace the composer, even in this chat.
  const questionVisible =
    chatSelected &&
    !fullscreen &&
    !chatWindowState.isHistoryOpen &&
    !isLoadingMessages &&
    chatWindowState.activeConversationId === pendingQuestion?.conversationId

  const operationSections = useMemo(
    () =>
      buildOperationSections(
        currentOperation,
        status,
        status !== null,
        interrupted,
        operationFailed,
      ),
    [currentOperation, status, interrupted, operationFailed],
  )

  const handleToggleExpand = () => {
    setExpanded(!expanded)
    if (!expanded) {
      setTimeout(() =>
        assistantModesRef.current?.scrollTo({
          top: assistantModesRef.current.scrollHeight,
          behavior: "smooth",
        }),
      )
    }
  }

  const handleClose = () => {
    if (isCompleted) {
      clearOperation()
    }
    setDismissed({ operationId, requestId: pendingQuestion?.requestId })
  }

  const handleScrollNeeded = () => {
    setTimeout(() =>
      assistantModesRef.current?.scrollTo({
        top: assistantModesRef.current.scrollHeight,
        behavior: "smooth",
      }),
    )
  }

  useEffect(() => {
    if (expanded) {
      handleScrollNeeded()
    }
  }, [operationSections, expanded])

  useEffect(() => {
    if (
      operationIdRef.current !== operationId ||
      (!isBlockingAIStatus(statusRef.current) && isBlockingAIStatus(status))
    ) {
      setDismissed(null)
    }
    if (status === null && activeSidebar?.type === "aiChat") {
      clearOperation()
    }
    statusRef.current = status
    operationIdRef.current = operationId
  }, [status, operationId, activeSidebar, clearOperation])

  const isDismissed =
    dismissed !== null &&
    dismissed.operationId === operationId &&
    (!pendingQuestion || dismissed.requestId === pendingQuestion.requestId)

  if (
    !currentOperation ||
    currentOperation.length === 0 ||
    // Dismissing progress doesn't dismiss a later question in the same turn.
    isDismissed ||
    (pendingQuestion ? questionVisible : fullscreen || chatSelected)
  ) {
    return null
  }

  return (
    <Container data-hook="ai-status-indicator">
      <ChatStreaming>
        {operationSections.length > 1 && <ChatStreamingOverlay />}
        <ThoughtStreams>
          {operationSections.map((section, index) => (
            <ThoughtStream
              key={section.id}
              $active={section.state === "active"}
              $abort={section.state === "aborted"}
              $level={index - (operationSections.length - 1)}
            >
              <ThoughtStreamContent>
                <SectionIcon state={section.state} size={24} />
                <ThoughtText $active={section.state === "active"}>
                  {section.type}
                </ThoughtText>
              </ThoughtStreamContent>
            </ThoughtStream>
          ))}
        </ThoughtStreams>
      </ChatStreaming>
      <Header>
        <HeaderLeft>
          <AISparkle size={24} variant="filled" />
          <WorkingText
            role="status"
            aria-live="polite"
            data-hook="ai-status-text"
          >
            {isAborted
              ? "Cancelled"
              : isCompleted
                ? operationFailed
                  ? "Failed"
                  : operationStoppedEarly
                    ? "Stopped early"
                    : "Completed"
                : pendingQuestion
                  ? "Input requested"
                  : "Working..."}
          </WorkingText>
          {isBlockingAIStatus(status) && (
            <AIStopButton
              title="Cancel current operation"
              ariaLabel="Cancel current AI operation"
              onClick={abortOperation}
              dataHook="ai-status-stop"
            />
          )}
          {viewChatId && (
            <ViewChatButton
              onClick={() => {
                // A chat opened before Fullscreen is still the selected panel.
                if (chatSelected) revealSelectedPanel?.()
                void openChatWindow(viewChatId)
              }}
              data-hook="ai-status-view-chat"
            >
              View chat
              <SidebarSimpleIcon size={14} weight="fill" />
            </ViewChatButton>
          )}
        </HeaderLeft>
        <ChevronButton
          onClick={handleToggleExpand}
          type="button"
          aria-label={expanded ? "Hide activity" : "Show activity"}
          aria-expanded={expanded}
        >
          {expanded ? (
            <CaretGradient style={{ transform: "rotate(180deg)" }} />
          ) : (
            <CaretGradient />
          )}
        </ChevronButton>
        {!isAborted && (
          <CloseButton
            variant="ghost"
            aria-label="Dismiss AI status"
            onClick={handleClose}
          >
            <XIcon size={16} weight="bold" />
          </CloseButton>
        )}
      </Header>

      {expanded && (
        <AssistantModesContainer ref={assistantModesRef}>
          <AssistantModes
            operationHistory={currentOperation}
            status={status}
            isLive={status !== null}
            interrupted={interrupted}
            turnFailed={operationFailed}
            onScrollNeeded={handleScrollNeeded}
          />
        </AssistantModesContainer>
      )}
    </Container>
  )
}
