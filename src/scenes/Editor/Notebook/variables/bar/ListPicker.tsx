import React, { useRef, useState } from "react"
import styled from "styled-components"
import * as RadixPopover from "@radix-ui/react-popover"
import { formatDistanceToNow } from "date-fns"
import { ArrowClockwiseIcon, WarningIcon } from "@phosphor-icons/react"
import {
  IconButton,
  Input,
  SelectMenuTriggerButton,
  Text,
} from "../../../../../components"
import { menuContainerStyles } from "../../../../../components/menuStyles"
import type { VirtualizedTreeHandle } from "../../../../../components/VirtualizedTree"
import { ListPickerOptions, type PickerOption } from "./ListPickerOptions"
import type {
  ListVariable,
  VariableOption,
} from "../../../../../store/notebook"
import type { VariableOptionsState } from "../useVariableOptions"
import {
  sameSelection,
  toggleOption,
  type ListSelection,
} from "./listSelection"
import { PickerLabel } from "./PickerLabel"

const SEARCH_THRESHOLD = 8

const Trigger = styled(SelectMenuTriggerButton)`
  min-width: 16rem;
  max-width: 28rem;
`

const ErrorMark = styled.span`
  display: inline-flex;
  color: ${({ theme }) => theme.color.statusDanger};
`

const SearchBox = styled.div`
  padding: 0.4rem 0.6rem 0.6rem;
  input {
    width: 100%;
  }
`

const Content = styled(RadixPopover.Content)`
  ${menuContainerStyles}
  width: 28rem;
  max-width: calc(100vw - 1.6rem);
`

const Empty = styled.div`
  padding: 0.6rem 0.8rem;
  font-size: ${({ theme }) => theme.fontSize.sm};
  color: ${({ theme }) => theme.color.contentSecondary};
`

const Footer = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  margin-top: 0.4rem;
  padding: 0.6rem 0.4rem 0.2rem 0.8rem;
  border-top: 1px solid ${({ theme }) => theme.color.borderSubtle};
`

type SelectionDraft = { base: ListSelection; selection: ListSelection }

const summarize = (
  selected: ListSelection,
  options: VariableOption[],
  cutsAll: boolean,
): string => {
  if (selected === "all")
    return cutsAll ? `All (first ${options.length.toLocaleString()})` : "All"
  if (selected.length === 0) return "None selected"
  if (selected.length <= 2)
    return selected
      .map(
        (item) =>
          options.find((o) => o.value === item.value)?.label ?? item.label,
      )
      .join(", ")
  return `${selected.length} of ${options.length}`
}

const describeStatus = (status: VariableOptionsState): string => {
  if (status.status === "loading") return "Loading values..."
  if (status.status === "error") return status.error ?? "Could not load values"
  const count = `${status.truncated ? "First " : ""}${status.options.length.toLocaleString()} value${
    status.options.length === 1 ? "" : "s"
  }`
  const when = status.fetchedAt
    ? `, ${formatDistanceToNow(status.fetchedAt, { addSuffix: true })}`
    : ""
  return `${count}${when}`
}

const matches = (option: VariableOption, query: string): boolean =>
  option.label.toLowerCase().includes(query) ||
  option.value.toLowerCase().includes(query)

type Props = {
  variable: ListVariable
  options: VariableOption[]
  status?: VariableOptionsState
  onChange: (selected: ListVariable["selected"]) => void
  onRefresh?: () => void
}

export const ListPicker = ({
  variable,
  options,
  status,
  onChange,
  onRefresh,
}: Props) => {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [activeId, setActiveId] = useState<string | null>(null)
  const [draft, setDraft] = useState<SelectionDraft | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const optionsRef = useRef<VirtualizedTreeHandle>(null)

  const current =
    draft !== null && draft.base === variable.selected
      ? draft.selection
      : variable.selected
  const selected = current === "all" ? [] : current
  const selectedValues = new Set(selected.map((o) => o.value))
  const known = new Set(options.map((o) => o.value))
  const stale = selected.filter((o) => !known.has(o.value))
  const listed = [...options, ...stale]
  const lowered = query.trim().toLowerCase()
  const visible = lowered
    ? listed.filter((option) => matches(option, lowered))
    : listed
  const showSearch = listed.length > SEARCH_THRESHOLD

  const items: PickerOption[] = open
    ? [
        ...(variable.includeAll && !lowered
          ? [
              {
                id: "all",
                option: null,
                stale: false,
                selected: current === "all",
              },
            ]
          : []),
        ...visible.map((option) => ({
          id: `option:${option.value}`,
          option,
          stale: !known.has(option.value),
          selected: selectedValues.has(option.value),
        })),
      ]
    : []

  // Start on the selection, or on the first match while filtering. Explicit
  // navigation follows the option, even if the list refreshes or reorders.
  const navigatedIndex =
    activeId === null ? -1 : items.findIndex((item) => item.id === activeId)
  const activeIndex =
    navigatedIndex >= 0
      ? navigatedIndex
      : lowered
        ? 0
        : Math.max(
            0,
            items.findIndex((item) => item.selected),
          )

  const changeQuery = (next: React.SetStateAction<string>) => {
    setActiveId(null)
    setQuery(next)
  }

  const selectItem = ({ option }: PickerOption) => {
    const selection =
      option === null
        ? "all"
        : variable.multi
          ? toggleOption(current, option)
          : [option]
    if (variable.multi) {
      setDraft({ base: variable.selected, selection })
    } else {
      if (!sameSelection(selection, variable.selected)) onChange(selection)
      setOpen(false)
      changeQuery("")
    }
  }

  const handleSearchKeyDown = (event: React.KeyboardEvent) => {
    if (items.length === 0) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      optionsRef.current?.focus()
      optionsRef.current?.navigateInTree({
        to: event.key === "ArrowDown" ? "start" : "end",
      })
    } else if (event.key === "Enter") {
      event.preventDefault()
      selectItem(items[activeIndex])
    }
  }

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    changeQuery("")
    if (next) return
    setDraft(null)
    if (!sameSelection(current, variable.selected)) onChange(current)
  }

  return (
    <RadixPopover.Root open={open} onOpenChange={handleOpenChange}>
      <PickerLabel
        variable={variable}
        onPointerDown={() => handleOpenChange(!open)}
      />
      <RadixPopover.Trigger asChild>
        <Trigger
          label={summarize(
            current,
            listed,
            variable.all.mode === "list" && status?.truncated === true,
          )}
          leadingIcon={
            status?.status === "error" ? (
              <ErrorMark>
                <WarningIcon size={14} />
              </ErrorMark>
            ) : undefined
          }
          aria-label={variable.label ?? `@${variable.name}`}
          data-hook={`variable-list-${variable.name}`}
        />
      </RadixPopover.Trigger>
      <RadixPopover.Portal>
        <Content
          data-hook="variable-list-popover"
          sideOffset={4}
          align="start"
          aria-label={variable.label ?? `@${variable.name}`}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            if (showSearch) inputRef.current?.focus()
            else optionsRef.current?.focus()
          }}
        >
          {showSearch && (
            <SearchBox>
              <Input
                ref={inputRef}
                value={query}
                aria-label={`Search ${variable.label ?? `@${variable.name}`} values`}
                placeholder="Search"
                data-hook="variable-list-search"
                onChange={(e) => changeQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
              />
            </SearchBox>
          )}
          {items.length > 0 ? (
            <ListPickerOptions
              key={query}
              ref={optionsRef}
              items={items}
              activeIndex={activeIndex}
              onActivate={setActiveId}
              multi={variable.multi}
              label={variable.label ?? `@${variable.name}`}
              id={`variable-option-${variable.name}`}
              searchRef={inputRef}
              onSearch={changeQuery}
              onSelect={selectItem}
            />
          ) : status?.status !== "loading" ? (
            <Empty data-hook="variable-list-empty">No matching values</Empty>
          ) : null}
          {status && (
            <Footer data-hook={`variable-list-status-${variable.name}`}>
              <Text
                size="xs"
                color={
                  status.status === "error"
                    ? "statusDanger"
                    : "contentSecondary"
                }
              >
                {describeStatus(status)}
              </Text>
              {onRefresh && (
                <IconButton
                  label="Refresh values"
                  data-hook="variable-list-refresh"
                  variant="ghost"
                  size="sm"
                  onClick={onRefresh}
                  disabled={status.status === "loading"}
                >
                  <ArrowClockwiseIcon size={14} />
                </IconButton>
              )}
            </Footer>
          )}
        </Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  )
}
