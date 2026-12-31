import React, { useState } from "react"
import styled, { css, useTheme } from "styled-components"
import {
  DotsSixVerticalIcon,
  PlusIcon,
  WarningIcon,
} from "@phosphor-icons/react"
import { Button, ButtonBase, IconButton, Text } from "../../../../../components"
import { Trash } from "../../../../../components/icons"
import type { TimeRange } from "../../../../../store/notebook"
import { statusInfoFocus } from "../../../../../theme"
import { summarize } from "../bar/ListPicker"
import { customListOptions } from "../listOptions"
import type { VariableScope } from "../scope"
import { TIME_VARIABLE_NAMES, timeRangeToDeclareEntries } from "../timeRange"
import { DeclarationLines } from "../TimeRangeDeclarations"
import type { VariableOptionsState } from "../useVariableOptions"
import {
  draftsInScope,
  type DraftProblem,
  type VariableDraft,
} from "../variableDrafts"

const Pane = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2.4rem;
  padding: 1.6rem 0;
  overflow-y: auto;
`

const Section = styled.div`
  display: flex;
  flex-direction: column;
`

const SectionTitle = styled(Text).attrs({
  size: "lg",
  weight: 600,
  color: "contentPrimary",
})`
  display: block;
  padding: 0 1.8rem;
  margin-bottom: 0.8rem;
`

const BuiltIns = styled.div`
  padding: 0 1.8rem;

  pre {
    font-size: 1.3rem;
    white-space: pre;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  [data-hook="declaration-lines"] {
    gap: 0.8rem;
  }
`

const MutedNames = styled.div`
  display: flex;
  flex-direction: column;
  padding: 0 1.8rem;
  gap: 0.8rem;
  color: ${({ theme }) => theme.color.contentMuted};
  font-family: ${({ theme }) => theme.fontMonospace};
  font-size: 1.3rem;
  line-height: 1.5;
`

const Hint = styled(Text).attrs({ size: "sm", color: "contentSecondary" })`
  display: block;
  padding: 0.6rem 1.8rem 0;
`

const Row = styled.div<{
  $selected: boolean
  $dragging: boolean
}>`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  padding: 0 1.2rem 0 0.6rem;
  border-radius: 0;
  background: transparent;
  user-select: none;
  opacity: ${({ $dragging }) => ($dragging ? 0.55 : 1)};
  transition: background-color 0.12s ease;

  &:hover {
    background: ${({ theme }) => theme.color.interactionHover};
  }

  ${({ $selected, theme }) =>
    $selected &&
    css`
      &,
      &:hover {
        background: ${theme.color.interactionNeutralHover};
        box-shadow:
          inset 0 1px 0 ${theme.color.borderSubtle},
          inset 0 -1px 0 ${theme.color.borderSubtle};
      }

      [data-hook="drag-handle"] {
        opacity: 0.45;
      }
    `}

  &:hover [data-hook="drag-handle"],
  &:focus-within [data-hook="drag-handle"],
  &:hover [data-hook="variable-delete"],
  &:focus-within [data-hook="variable-delete"] {
    opacity: 1;
  }
`

const RowSelectButton = styled(ButtonBase)`
  display: flex;
  align-items: center;
  gap: 0.4rem;
  width: 100%;
  min-width: 0;
  padding: 0.65rem 0.4rem;
  border: none;
  background: transparent;
  text-align: left;

  &&:focus-visible {
    outline: 1px solid ${({ theme }) => statusInfoFocus(theme.color.statusInfo)};
    outline-offset: -1px;
  }

  &&:active {
    filter: none;
  }
`

const DragHandle = styled(IconButton).attrs({
  variant: "ghost",
  size: "sm",
  "data-hook": "drag-handle",
})`
  width: 1.8rem;
  min-width: 1.8rem;
  height: 2.2rem;
  padding: 0;
  opacity: 0;
  transition: opacity 0.1s ease;

  &:focus-visible {
    opacity: 1;
  }

  && {
    cursor: grab;
  }

  &&:active {
    cursor: grabbing;
  }
`

const NameAndValue = styled.span`
  display: grid;
  gap: 0.2rem;
  flex: 1;
  min-width: 0;
`

const Name = styled.span<{ $empty: boolean }>`
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ${({ theme }) => theme.fontMonospace};
  font-size: 1.3rem;
  color: ${({ $empty, theme }) =>
    $empty ? theme.color.contentMuted : theme.color.editorSyntaxConstant};
  font-style: italic;
`

const Value = styled(Text).attrs({
  size: "sm",
  color: "contentSecondary",
  code: true,
  ellipsis: true,
})``

const Badges = styled.span`
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: 0.4rem;
`

const DeleteButton = styled(IconButton).attrs({
  variant: "dangerGhost",
  size: "sm",
  "data-hook": "variable-delete",
})`
  padding: 0.2rem;
  opacity: 0;
  transition: opacity 0.1s ease;

  &:focus-visible {
    opacity: 1;
  }
`

const AddButton = styled(Button).attrs({
  variant: "ghost",
  prefixIcon: <PlusIcon size={14} />,
})`
  width: 100%;
  justify-content: flex-start;
  padding: 0.65rem 1.2rem 0.65rem 1.8rem;
  border: none;
  border-radius: 0;
  height: auto;
  min-height: 3.2rem;
  margin-top: 0.2rem;
  color: ${({ theme }) => theme.color.contentSecondary};
  transition: background-color 0.12s ease;

  &&:hover:not(:disabled) {
    background: ${({ theme }) => theme.color.interactionHover};
    color: ${({ theme }) => theme.color.contentPrimary};
  }

  &&:focus-visible {
    outline: 1px solid ${({ theme }) => statusInfoFocus(theme.color.statusInfo)};
    outline-offset: -1px;
    box-shadow: none;
  }
`

type Props = {
  drafts: VariableDraft[]
  selectedKey: string | null
  problems: Record<string, DraftProblem | null>
  errors: Record<string, string>
  timeRange: TimeRange | undefined
  savedOptionsOf: (draft: VariableDraft) => VariableOptionsState | undefined
  onSelect: (key: string) => void
  onAdd: () => void
  onDelete: (key: string) => void
  onMove: (key: string, scope: VariableScope, toIndex: number) => void
}

export const VariableList = ({
  drafts,
  selectedKey,
  problems,
  errors,
  timeRange,
  savedOptionsOf,
  onSelect,
  onAdd,
  onDelete,
  onMove,
}: Props) => {
  const theme = useTheme()
  const [draggingKey, setDraggingKey] = useState<string | null>(null)

  const handleDragStart = (
    e: React.DragEvent<HTMLButtonElement>,
    key: string,
  ) => {
    setDraggingKey(key)
    e.dataTransfer.effectAllowed = "move"
    e.dataTransfer.setData("text/plain", key)
  }

  const handleDragOver = (
    e: React.DragEvent<HTMLElement>,
    scope: VariableScope,
    index: number,
  ) => {
    if (!draggingKey) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "move"
    const rect = e.currentTarget.getBoundingClientRect()
    const toIndex = e.clientY > rect.top + rect.height / 2 ? index + 1 : index
    onMove(draggingKey, scope, toIndex)
  }

  const handleDragEnd = () => setDraggingKey(null)

  const handleHandleKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    key: string,
    scope: VariableScope,
    index: number,
  ) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
    e.preventDefault()
    onMove(key, scope, e.key === "ArrowUp" ? index - 1 : index + 2)
  }

  const valueOf = (draft: VariableDraft): string => {
    const { variable } = draft
    if (variable.kind !== "list") return variable.value.trim()
    const status =
      variable.source.type === "query" ? savedOptionsOf(draft) : undefined
    const options = status?.options ?? customListOptions(variable)
    return summarize(variable, options, status)
  }

  const renderRow = (draft: VariableDraft, index: number) => {
    const { variable, scope } = draft
    const problem = problems[draft.key] ?? errors[draft.key]
    const value = valueOf(draft)
    const selected = draft.key === selectedKey
    return (
      <Row
        key={draft.key}
        $selected={selected}
        $dragging={draggingKey === draft.key}
        onDragOver={(e) => handleDragOver(e, scope, index)}
        onDrop={handleDragEnd}
        data-hook="variable-row"
        data-scope={scope}
      >
        <DragHandle
          label={`Reorder ${variable.name || "variable"} (drag or arrow keys)`}
          draggable
          onDragStart={(e) => handleDragStart(e, draft.key)}
          onDragEnd={handleDragEnd}
          onKeyDown={(e) => handleHandleKeyDown(e, draft.key, scope, index)}
        >
          <DotsSixVerticalIcon size={15} />
        </DragHandle>
        <RowSelectButton
          type="button"
          aria-pressed={selected}
          onClick={() => onSelect(draft.key)}
        >
          <NameAndValue>
            <Name $empty={variable.name === ""}>
              {variable.name ? `@${variable.name}` : "unnamed"}
            </Name>
            {value && <Value title={value}>{value}</Value>}
          </NameAndValue>
          {problem && (
            <Badges>
              <WarningIcon
                size={18}
                color={theme.color.statusDanger}
                aria-hidden="true"
              />
            </Badges>
          )}
        </RowSelectButton>
        <DeleteButton
          label={`Delete ${variable.name || "variable"}`}
          onClick={() => onDelete(draft.key)}
        >
          <Trash size={14} />
        </DeleteButton>
      </Row>
    )
  }

  const globalDrafts = draftsInScope(drafts, "global")
  const notebookDrafts = draftsInScope(drafts, "notebook")

  return (
    <Pane data-hook="variables-list">
      <Section>
        <SectionTitle>Time range</SectionTitle>
        {timeRange ? (
          <BuiltIns>
            <DeclarationLines
              entries={timeRangeToDeclareEntries(timeRange)}
              stacked
            />
          </BuiltIns>
        ) : (
          <>
            <MutedNames>
              {TIME_VARIABLE_NAMES.map((name) => (
                <span key={name}>@{name}</span>
              ))}
            </MutedNames>
            <Hint>
              Pick a time range in the toolbar to define these variables.
            </Hint>
          </>
        )}
      </Section>
      <Section data-hook="variables-global-section">
        <SectionTitle>All notebooks</SectionTitle>
        {globalDrafts.length === 0 && (
          <Hint>
            Set a variable&apos;s scope to &quot;All notebooks&quot; to share it
            with every notebook.
          </Hint>
        )}
        {globalDrafts.map(renderRow)}
      </Section>
      <Section data-hook="variables-notebook-section">
        <SectionTitle>This notebook</SectionTitle>
        {notebookDrafts.map(renderRow)}
        <AddButton onClick={onAdd} data-hook="variable-add">
          Add variable
        </AddButton>
      </Section>
    </Pane>
  )
}
