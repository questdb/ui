import React, {
  useState,
  useRef,
  useEffect,
  forwardRef,
  useImperativeHandle,
  useMemo,
} from "react"
import { useSelector } from "react-redux"
import styled from "styled-components"
import { Box, Button, IconButton, TextArea } from "../../../components"
import { Text } from "../../../components/Text"
import { color } from "../../../utils"
import { ArrowUpIcon, CodeBlockIcon, NotebookIcon } from "@phosphor-icons/react"
import {
  useAIStatus,
  isBlockingAIStatus,
} from "../../../providers/AIStatusProvider"
import { AIStopButton } from "../../../components/AIStopButton"
import { slideAnimation } from "../../../components/Animation"
import { assistantLinearGradientHorizontal } from "../../../theme"
import { TableIcon } from "../../Schema/table-icon"
import { getTableKind } from "../../../utils/questdb/types"
import { selectors } from "../../../store"
import { CircleNotchSpinner } from "../Monaco/icons"

const InputContainer = styled(Box)`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.8rem;
  padding: 1rem 1.2rem;
  flex-shrink: 0;
  width: 100%;
  margin-top: auto;
  border-top: 1px solid ${color("interactionNeutral")};
`

const InputWrapper = styled(Box)`
  display: flex;
  position: relative;
  width: 100%;
  overflow: hidden;
`

const StyledTextArea = styled(TextArea).attrs({ $tone: "accent" })<{
  $hasContext: boolean
}>`
  flex: 1;
  min-height: 8rem;
  max-height: 30rem;
  line-height: 1.3;
  padding: ${({ $hasContext }) =>
    $hasContext
      ? "4.4rem 4.5rem 1.2rem 1.2rem"
      : "1.2rem 4.5rem 1.2rem 1.2rem"};
  resize: none;
`

const SendButton = styled(IconButton)`
  position: absolute;
  right: 0.8rem;
  bottom: 0.8rem;
`

const ContextBadgeContainer = styled.div`
  position: absolute;
  padding: 0.8rem;
  top: 2px;
  border-radius: 0.6rem;
  left: 1px;
  width: calc(100% - 0.2rem);
  display: inline-flex;
`

const ContextBadge = styled(Button).attrs<{ $warn?: boolean }>((props) => ({
  variant: props.$warn ? "dangerGhost" : "tertiary",
}))<{ $warn?: boolean }>`
  display: flex;
  padding: 0.3rem 0.6rem;
  align-items: center;
  gap: 0.4rem;
  line-height: 1.4;
  border-radius: 0.6rem;
  font-size: 1.3rem;
  user-select: none;
  height: unset;
`

const ContextBadgeIcon = styled.div<{ $warn?: boolean }>`
  display: flex;
  align-items: center;
  color: ${color("contentSecondary")};
  flex-shrink: 0;

  svg {
    color: ${({ $warn, theme }) =>
      $warn ? theme.color.statusDanger : color("contentSecondary")};
  }
`

const ThoughtStream = styled.div`
  display: flex;
  position: relative;
  width: 100%;
  background: ${color("surfaceInset")};
  border: 1px solid transparent;
  background:
    linear-gradient(${color("surfaceInset")}, ${color("surfaceInset")})
      padding-box,
    ${({ theme }) => assistantLinearGradientHorizontal(theme.color)} border-box;
  border-radius: 0.6rem;
  height: 4rem;
`

const ThoughtStreamContent = styled.div`
  display: flex;
  align-items: center;
  background: ${color("surfaceInset")};
  gap: 0.8rem;
  width: 100%;
  height: 100%;
  border-radius: 0.6rem;
  padding: 0 1.2rem;
  padding-right: 4.5rem;
`

const ThoughtText = styled.div`
  font-weight: 500;
  font-size: 1.4rem;
  color: ${color("contentSecondary")};
  ${slideAnimation}
`

const StopButtonWrapper = styled.div`
  position: absolute;
  right: 0.8rem;
  top: 50%;
  transform: translateY(-50%);
`

export type NotebookContext = {
  label: string
  warn?: "archived" | "deleted" | null
  onClick: () => void | Promise<void>
}

export type ChatInputProps = {
  onSend: (message: string, onAccepted: () => void) => void
  isSubmitting: boolean
  disabled?: boolean
  placeholder?: string
  contextSQL?: string
  contextTableId?: number
  contextNotebook?: NotebookContext
  onContextClick: () => void
}

const truncateText = (text: string, maxLength: number = 30): string => {
  if (!text) return ""
  const trimmed = text.trim().replace(/\s+/g, " ")
  if (trimmed.length <= maxLength) return trimmed
  return trimmed.slice(0, maxLength) + "..."
}

export type ChatInputHandle = {
  focus: () => void
}

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(
  (
    {
      onSend,
      isSubmitting,
      disabled = false,
      placeholder = "Ask a question or request a refinement...",
      contextSQL,
      contextTableId,
      contextNotebook,
      onContextClick,
    },
    ref,
  ) => {
    const [input, setInput] = useState("")
    const draftVersion = useRef(0)
    const textareaRef = useRef<HTMLTextAreaElement>(null)
    const tables = useSelector(selectors.query.getTables)

    const tableData = useMemo(() => {
      if (contextTableId == null) return null
      return tables.find((t) => t.id === contextTableId) ?? null
    }, [contextTableId, tables])

    // Notebook context wins over table/SQL when the chat is bound; bound chats never carry SQL context.
    const contextText = contextNotebook
      ? truncateText(contextNotebook.label)
      : tableData?.table_name
        ? truncateText(tableData.table_name)
        : contextSQL
          ? truncateText(contextSQL)
          : null
    const hasContext = Boolean(contextText)
    const notebookWarn = contextNotebook?.warn
    const notebookBadgeTitle = contextNotebook
      ? notebookWarn === "archived"
        ? `Notebook archived`
        : notebookWarn === "deleted"
          ? `Notebook deleted`
          : `Attached: ${contextNotebook.label} — click to switch`
      : undefined

    useImperativeHandle(ref, () => ({
      focus: () => {
        textareaRef.current?.focus()
      },
    }))
    const { status: aiStatus, abortOperation } = useAIStatus()

    const isAIInProgress = isBlockingAIStatus(aiStatus)

    useEffect(() => {
      // Auto-resize textarea
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto"
        textareaRef.current.style.height = `${textareaRef.current.scrollHeight}px`
      }
    }, [input, isAIInProgress])

    const handleSend = () => {
      const trimmed = input.trim()
      if (!trimmed || disabled || isSubmitting || isAIInProgress) return
      const submittedVersion = draftVersion.current
      onSend(trimmed, () => {
        if (draftVersion.current === submittedVersion) setInput("")
      })
    }

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        // Enter without Shift -> send message
        e.preventDefault()
        handleSend()
      }
      // Shift+Enter -> allow default behavior (new line)
    }

    const handleStop = () => {
      abortOperation()
    }

    const showThoughtStream = isAIInProgress

    return (
      <InputContainer>
        {showThoughtStream ? (
          <ThoughtStream data-hook="chat-assistant-modes">
            <ThoughtStreamContent>
              <CircleNotchSpinner size={20} />

              <ThoughtText role="status" aria-live="polite">
                {aiStatus}
              </ThoughtText>
            </ThoughtStreamContent>

            <StopButtonWrapper>
              <AIStopButton
                size="md"
                onClick={handleStop}
                title="Stop generation"
                ariaLabel="Stop AI generation"
                dataHook="chat-stop-button"
              />
            </StopButtonWrapper>
          </ThoughtStream>
        ) : (
          <InputWrapper>
            {hasContext && (
              <ContextBadgeContainer>
                <ContextBadge
                  type="button"
                  $warn={Boolean(notebookWarn)}
                  onClick={
                    contextNotebook
                      ? () => void contextNotebook.onClick()
                      : onContextClick
                  }
                  title={notebookBadgeTitle}
                  aria-label={`Chat context: ${contextText}`}
                  data-hook="chat-context-badge"
                >
                  <ContextBadgeIcon $warn={Boolean(notebookWarn)}>
                    {contextNotebook ? (
                      <NotebookIcon size={14} weight="regular" />
                    ) : tableData ? (
                      <TableIcon
                        kind={getTableKind(tableData)}
                        partitionBy={tableData.partitionBy}
                        walEnabled={tableData.walEnabled}
                        designatedTimestamp={tableData.designatedTimestamp}
                      />
                    ) : (
                      <CodeBlockIcon size={14} weight="regular" />
                    )}
                  </ContextBadgeIcon>
                  {notebookWarn === "archived"
                    ? `Archived: ${contextText}`
                    : notebookWarn === "deleted"
                      ? `Deleted: ${contextText}`
                      : contextText}
                </ContextBadge>
              </ContextBadgeContainer>
            )}
            <StyledTextArea
              ref={textareaRef}
              value={input}
              onChange={(e) => {
                draftVersion.current++
                setInput(e.target.value)
              }}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              aria-label="Chat with AI assistant"
              aria-keyshortcuts="Enter"
              disabled={disabled}
              rows={1}
              $hasContext={hasContext}
              data-hook="chat-input-textarea"
            />
            <SendButton
              label="Send message"
              variant="primary"
              onClick={handleSend}
              disabled={!input.trim() || disabled || isSubmitting}
              aria-busy={isSubmitting || undefined}
              title="Send (Enter) • New line (Shift+Enter)"
              data-hook="chat-send-button"
            >
              <ArrowUpIcon size={20} weight="bold" />
            </SendButton>
          </InputWrapper>
        )}
        <Text color="contentSecondary" size="sm" align="center">
          Chats are connected to a single query to improve responses.
        </Text>
      </InputContainer>
    )
  },
)
