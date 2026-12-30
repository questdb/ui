import React from "react"
import styled, { useTheme } from "styled-components"
import { Information } from "../../../components/icons"
import { LinkSimpleIcon } from "@phosphor-icons/react"
import { DropdownMenu } from "../../../components/DropdownMenu"
import { PlayFilled } from "../../../components/icons/play-filled"
import { AISparkle } from "../../../components/AISparkle"
import { RunWithTimeoutMenu } from "../../../components/RunWithTimeoutMenu"
import {
  SERVER_DEFAULT_TIMEOUT,
  useDefaultQueryTimeoutMs,
  type QueryTimeoutOverride,
} from "../../../utils/queryTimeout"
import type { Request } from "./utils"
import {
  extractFullQueryText,
  extractQueryTextToRun,
} from "./queryDropdownUtils"

const HiddenTrigger = styled.div<{ style?: { top: string; left: string } }>`
  position: fixed;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
  top: ${(props) => props.style?.top || "0px"};
  left: ${(props) => props.style?.left || "0px"};
  z-index: 9998;
`

type QueryDropdownProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  positionRef: React.MutableRefObject<{ x: number; y: number } | null>
  queriesRef: React.MutableRefObject<Request[]>
  isContextMenuRef: React.MutableRefObject<boolean>
  isAIDropdownRef: React.MutableRefObject<boolean>
  onRunQuery: (query: Request) => void
  onRunQueryWithTimeout: (query: Request, timeout: QueryTimeoutOverride) => void
  onExplainQuery: (query: Request) => void
  onCopyQueryLink: (query: Request) => void
  onAskAIRef: React.MutableRefObject<(query?: Request) => void>
}

export const QueryDropdown: React.FC<QueryDropdownProps> = ({
  open,
  onOpenChange,
  positionRef,
  queriesRef,
  isContextMenuRef,
  isAIDropdownRef,
  onRunQuery,
  onRunQueryWithTimeout,
  onExplainQuery,
  onCopyQueryLink,
  onAskAIRef,
}) => {
  const theme = useTheme()
  const hasDefaultQueryTimeout = useDefaultQueryTimeoutMs() !== undefined

  const runWithTimeoutHandlers = (query: Request) => ({
    onRun: (timeoutMs: number) => onRunQueryWithTimeout(query, timeoutMs),
    onRunWithServerDefault: hasDefaultQueryTimeout
      ? () => onRunQueryWithTimeout(query, SERVER_DEFAULT_TIMEOUT)
      : undefined,
  })
  const handleOpenChange = (isOpen: boolean) => {
    onOpenChange(isOpen)
  }

  const isExplainDisabled = (query: Request) => {
    if (!query) return false
    const queryText = query.selection ? query.selection.queryText : query.query
    return queryText.startsWith("EXPLAIN") || queryText.startsWith("explain")
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={handleOpenChange}>
      <DropdownMenu.Trigger asChild>
        <HiddenTrigger
          style={{
            top: positionRef.current?.y ? `${positionRef.current.y}px` : "0px",
            left: positionRef.current?.x ? `${positionRef.current.x}px` : "0px",
          }}
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content collisionPadding={8}>
          {isAIDropdownRef.current
            ? // AI dropdown - show "Ask AI about query X" options
              queriesRef.current.map((query, index) => (
                <DropdownMenu.Item
                  // eslint-disable-next-line react/no-array-index-key
                  key={`ask-ai-${query.query}-${index}`}
                  onClick={() => onAskAIRef.current(query)}
                  data-hook={`dropdown-item-ask-ai-${index}`}
                  icon={<AISparkle size={16} variant="filled" />}
                >
                  Ask AI about {extractQueryTextToRun(query)}
                </DropdownMenu.Item>
              ))
            : queriesRef.current.length > 1
              ? // Multiple queries - show options for each
                queriesRef.current
                  .map((query, index) => {
                    const items = [
                      <DropdownMenu.Item
                        // eslint-disable-next-line react/no-array-index-key
                        key={`run-${query.query}-${index}`}
                        onClick={() => onRunQuery(query)}
                        data-hook={`dropdown-item-run-query-${index}`}
                        icon={
                          <PlayFilled size={16} color={theme.color.editorRun} />
                        }
                      >
                        Run {extractQueryTextToRun(query)}
                      </DropdownMenu.Item>,
                    ]

                    if (isContextMenuRef.current) {
                      items.push(
                        <RunWithTimeoutMenu
                          // eslint-disable-next-line react/no-array-index-key
                          key={`run-with-timeout-${query.query}-${index}`}
                          label={`Run ${extractQueryTextToRun(query)} with timeout`}
                          {...runWithTimeoutHandlers(query)}
                          dataHook={`dropdown-item-run-with-timeout-${index}`}
                        />,
                        <DropdownMenu.Item
                          // eslint-disable-next-line react/no-array-index-key
                          key={`explain-${query.query}-${index}`}
                          disabled={isExplainDisabled(query)}
                          onClick={() => onExplainQuery(query)}
                          data-hook={`dropdown-item-explain-query-${index}`}
                          icon={<Information size={16} />}
                        >
                          Get query plan for {extractQueryTextToRun(query)}
                        </DropdownMenu.Item>,
                        <DropdownMenu.Item
                          // eslint-disable-next-line react/no-array-index-key
                          key={`copy-link-${query.query}-${index}`}
                          onClick={() => onCopyQueryLink(query)}
                          data-hook={`dropdown-item-copy-query-link-${index}`}
                          icon={<LinkSimpleIcon size={16} />}
                        >
                          Copy link to {extractFullQueryText(query)}
                        </DropdownMenu.Item>,
                      )
                    }

                    return items
                  })
                  .flat()
              : [
                  <DropdownMenu.Item
                    key="run"
                    onClick={() => onRunQuery(queriesRef.current[0])}
                    data-hook="dropdown-item-run-query"
                    icon={
                      <PlayFilled size={16} color={theme.color.editorRun} />
                    }
                  >
                    Run {extractQueryTextToRun(queriesRef.current[0])}
                  </DropdownMenu.Item>,
                  <RunWithTimeoutMenu
                    key="run-with-timeout"
                    label="Run with timeout"
                    {...runWithTimeoutHandlers(queriesRef.current[0])}
                    dataHook="dropdown-item-run-with-timeout"
                  />,
                  <DropdownMenu.Item
                    key="explain"
                    disabled={isExplainDisabled(queriesRef.current[0])}
                    onClick={() => onExplainQuery(queriesRef.current[0])}
                    data-hook="dropdown-item-get-query-plan"
                    icon={<Information size={16} />}
                  >
                    Get query plan for{" "}
                    {extractQueryTextToRun(queriesRef.current[0])}
                  </DropdownMenu.Item>,
                  <DropdownMenu.Item
                    key="copy-link"
                    onClick={() => onCopyQueryLink(queriesRef.current[0])}
                    data-hook="dropdown-item-copy-query-link"
                    icon={<LinkSimpleIcon size={16} />}
                  >
                    Copy link to {extractFullQueryText(queriesRef.current[0])}
                  </DropdownMenu.Item>,
                ]}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
