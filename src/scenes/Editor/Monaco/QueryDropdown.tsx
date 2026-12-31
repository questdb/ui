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

const QueryMenu = styled(DropdownMenu.Content)`
  max-height: var(--radix-dropdown-menu-content-available-height);
  overflow-y: auto;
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

  const queries = queriesRef.current
  const multiple = queries.length > 1
  const contextMenu = isContextMenuRef.current
  const grouped = contextMenu && queries.length > 2

  const queryActions = (query: Request, index: number) => {
    const suffix = multiple ? `-${index}` : ""
    const text = extractQueryTextToRun(query)
    const sql = query.selection?.queryText ?? query.query
    return (
      <>
        <DropdownMenu.Item
          onClick={() => onRunQuery(query)}
          data-hook={`dropdown-item-run-query${suffix}`}
          icon={<PlayFilled size={16} color={theme.color.editorRun} />}
        >
          {grouped ? "Run" : `Run ${text}`}
        </DropdownMenu.Item>
        {(!multiple || contextMenu) && (
          <>
            <RunWithTimeoutMenu
              label={
                multiple && !grouped
                  ? `Run ${text} with timeout`
                  : "Run with timeout"
              }
              onRun={(ms) => onRunQueryWithTimeout(query, ms)}
              onRunWithServerDefault={
                hasDefaultQueryTimeout
                  ? () => onRunQueryWithTimeout(query, SERVER_DEFAULT_TIMEOUT)
                  : undefined
              }
              dataHook={`dropdown-item-run-with-timeout${suffix}`}
            />
            <DropdownMenu.Item
              disabled={sql.startsWith("EXPLAIN") || sql.startsWith("explain")}
              onClick={() => onExplainQuery(query)}
              data-hook={
                multiple
                  ? `dropdown-item-explain-query${suffix}`
                  : "dropdown-item-get-query-plan"
              }
              icon={<Information size={16} />}
            >
              {grouped ? "Get query plan" : `Get query plan for ${text}`}
            </DropdownMenu.Item>
            <DropdownMenu.Item
              onClick={() => onCopyQueryLink(query)}
              data-hook={`dropdown-item-copy-query-link${suffix}`}
              icon={<LinkSimpleIcon size={16} />}
            >
              {grouped
                ? query.selection
                  ? "Copy link to full query"
                  : "Copy link"
                : `Copy link to ${extractFullQueryText(query)}`}
            </DropdownMenu.Item>
          </>
        )}
      </>
    )
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <HiddenTrigger
          style={{
            top: positionRef.current?.y ? `${positionRef.current.y}px` : "0px",
            left: positionRef.current?.x ? `${positionRef.current.x}px` : "0px",
          }}
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <QueryMenu collisionPadding={8}>
          {queries.map((query, index) => {
            const key = `${query.row}:${query.column}:${index}`
            if (isAIDropdownRef.current) {
              return (
                <DropdownMenu.Item
                  key={key}
                  onClick={() => onAskAIRef.current(query)}
                  data-hook={`dropdown-item-ask-ai-${index}`}
                  icon={<AISparkle size={16} variant="filled" />}
                >
                  Ask AI about {extractQueryTextToRun(query)}
                </DropdownMenu.Item>
              )
            }
            if (!grouped) {
              return (
                <React.Fragment key={key}>
                  {queryActions(query, index)}
                </React.Fragment>
              )
            }
            const sql = query.selection?.queryText ?? query.query
            return (
              <DropdownMenu.Sub key={key}>
                <DropdownMenu.SubTrigger
                  data-hook={`dropdown-item-query-${index}`}
                  title={sql}
                >
                  {sql.length > 30 ? `${sql.slice(0, 30)}…` : sql}
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent
                    sideOffset={8}
                    alignOffset={-9}
                    collisionPadding={8}
                  >
                    {queryActions(query, index)}
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            )
          })}
        </QueryMenu>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
