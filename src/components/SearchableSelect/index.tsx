import React, { useState, useRef, useEffect, useMemo } from "react"
import styled from "styled-components"
import * as RadixPopover from "@radix-ui/react-popover"
import { CheckIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react"
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso"
import { ButtonBase } from "../Button"
import { IconButton } from "../IconButton"
import { Input } from "../Input"
import { SelectMenuTriggerButton } from "../SelectMenu"
import {
  menuContainerStyles,
  menuInputStyles,
  menuItemStyles,
} from "../menuStyles"

export type SearchableSelectOption = {
  label: string
  value: string
  disabled?: boolean
}

type ListItem<O extends SearchableSelectOption> = SearchableSelectOption & {
  option: O | null
  create?: boolean
}

type Props<O extends SearchableSelectOption> = {
  options: O[]
  // Text shown while closed; selection reports the option's value.
  value: string
  // Controlled multi-selection; value remains the closed trigger label.
  selectedValues?: string[]
  // Custom names are reported with option null. With no active row, Enter
  // uses the typed search, or closes if the search is empty.
  onSelect: (value: string, option: O | null) => void
  // Clearing controlled state is required for the built-in Reset action.
  onReset: () => void
  placeholder?: string
  searchPlaceholder?: string
  emptyLabel?: string
  noMatchLabel?: string
  className?: string
  dataHookBase?: string
  ariaLabel?: string
  ariaInvalid?: boolean
  // Defaults to SelectMenuControl's size, so the two match side by side.
  labelFontSize?: string
  // When false, typing filters but never offers to add the typed name.
  // Enter without an active row then requires an unambiguous match.
  allowCreate?: boolean
}

const ITEM_HEIGHT_REM = 3.2
const MAX_LIST_HEIGHT_REM = 25.6
let nextId = 0

const itemKey = (item: ListItem<SearchableSelectOption>) =>
  `${item.option === null ? "custom" : "option"}:${item.value}`

// After a toggle, the row is where arrows resume, but Enter closes instead
// of toggling it back. A key toggle ("toggled") drops the highlight; a click
// under a still pointer ("clicked") keeps it, as hovered, until it leaves.
type ActiveItem = {
  key: string
  origin: "keyboard" | "pointer" | "toggled" | "clicked"
}

const defaultItem = <O extends SearchableSelectOption>(
  filtered: ListItem<O>[],
  query: string,
  requireUnambiguous: boolean,
): ListItem<O> | undefined => {
  const selectable = filtered.filter((entry) => !entry.disabled)
  const existing = selectable.filter((entry) => !entry.create)
  if (requireUnambiguous) {
    const exact = existing.filter(
      (entry) => entry.label.toLowerCase() === query.toLowerCase(),
    )
    return exact.length === 1
      ? exact[0]
      : existing.length === 1
        ? existing[0]
        : undefined
  }
  return (
    existing.find((entry) => entry.label === query) ??
    existing[0] ??
    selectable[0]
  )
}

const Trigger = styled(SelectMenuTriggerButton)`
  &&,
  &&:hover:not(:disabled):not([aria-disabled="true"]),
  &&[aria-expanded="true"] {
    background: ${({ theme }) => theme.color.surfaceInput};
  }

  &&[aria-invalid="true"] {
    border-color: ${({ theme }) => theme.color.statusDangerStrong};
  }
`

const DropdownContent = styled(RadixPopover.Content)`
  ${menuContainerStyles}
  width: max(30rem, var(--radix-popover-trigger-width));
  max-width: calc(100vw - 2rem);
  max-height: var(--radix-popover-content-available-height);
  overflow: hidden;
`

const SearchRow = styled.div`
  display: flex;
  align-items: center;
  gap: 1.5rem;
  flex-shrink: 0;
  margin: 0 0.4rem 0.6rem;
`

const SearchField = styled.div`
  display: flex;
  align-items: center;
  position: relative;
  flex: 1;
  min-width: 0;

  > svg {
    position: absolute;
    left: 0.8rem;
    color: ${({ theme }) => theme.color.contentSecondary};
    pointer-events: none;
  }
`

const ResetButton = styled(ButtonBase)`
  flex-shrink: 0;
  padding: 0.4rem 0;
  border: none;
  background: transparent;
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: 1.2rem;
  margin-right: 0.8rem;

  &:hover:not(:disabled) {
    color: ${({ theme }) => theme.color.contentPrimary};
    text-decoration: underline;
  }

  &:disabled {
    color: ${({ theme }) => theme.color.contentDisabled};
  }
`

const SearchInput = styled(Input)`
  ${menuInputStyles}
  width: 100%;
  padding: 0 3rem;
`

const ClearButton = styled(IconButton).attrs({ tabIndex: -1 })`
  position: absolute;
  right: 0.2rem;
`

const Item = styled.div`
  ${menuItemStyles}
  height: ${ITEM_HEIGHT_REM}rem;
  padding: 0.7rem 0.8rem;
  gap: 0.8rem;
  font-size: 1.3rem;
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
`

const ItemLabel = styled.span`
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
`

const Indicator = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.8rem;
  flex-shrink: 0;
  color: ${({ theme }) => theme.color.contentAccent};
`

const NoResults = styled.div`
  padding: 0.7rem 0.8rem;
  font-size: 1.3rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

export const SearchableSelect = <O extends SearchableSelectOption>({
  options,
  value,
  selectedValues,
  onSelect,
  onReset,
  placeholder = "Select an option",
  searchPlaceholder = "Search options",
  emptyLabel = "No options",
  noMatchLabel = "No options matched the filter",
  className,
  dataHookBase = "searchable-select",
  ariaLabel,
  ariaInvalid,
  labelFontSize = "1.3rem",
  allowCreate = true,
}: Props<O>) => {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState<ActiveItem | null>(null)
  // Selection captured when the menu opens. It is listed first and keeps its
  // place while the menu is open, so toggling never moves rows under the
  // pointer.
  const [pinned, setPinned] = useState<string[]>([])
  const [listId] = useState(() => `searchable-select-${++nextId}`)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<VirtuosoHandle>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const multiple = selectedValues !== undefined
  const hasSelection = multiple ? selectedValues.length > 0 : value !== ""
  const inputPlaceholder = allowCreate
    ? `${searchPlaceholder} (Enter to add)`
    : searchPlaceholder
  const isSelected = (item: ListItem<O>) =>
    !item.create &&
    (selectedValues
      ? selectedValues.includes(item.value)
      : item.label === value)

  const items = useMemo(() => {
    const sorted: ListItem<O>[] = [...options]
      .sort((a, b) =>
        a.label.toLowerCase().localeCompare(b.label.toLowerCase()),
      )
      .map((option) => ({ ...option, option }))
    // Derive custom options from the controlled selection so deselecting one
    // removes it immediately, including when the selection changes externally.
    const names = selectedValues ?? (value ? [value] : [])
    const custom: ListItem<O>[] = names
      .filter(
        (name) =>
          !options.some((option) =>
            multiple ? option.value === name : option.label === name,
          ),
      )
      .map((name) => ({ label: name, value: name, option: null }))
    return [...custom, ...sorted]
  }, [options, selectedValues, multiple, value])

  const filtered = useMemo(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      if (!multiple || pinned.length === 0) return items
      const pinnedSet = new Set(pinned)
      const top = pinned.flatMap((name) => {
        const item = items.find((entry) => entry.value === name)
        return item ? [item] : []
      })
      const rest = items.filter((entry) => !pinnedSet.has(entry.value))
      return [...top, ...rest]
    }
    const q = trimmed.toLowerCase()
    const matches = items.filter((item) => item.label.toLowerCase().includes(q))
    if (allowCreate && !items.some((item) => item.label === trimmed)) {
      matches.unshift({
        label: trimmed,
        value: trimmed,
        option: null,
        create: true,
      })
    }
    return matches
  }, [items, multiple, query, allowCreate, pinned])

  const navigationIndex = active
    ? filtered.findIndex(
        (item) => !item.disabled && itemKey(item) === active.key,
      )
    : -1
  const highlightedIndex = active?.origin === "toggled" ? -1 : navigationIndex
  const focusedIndex = active?.origin === "clicked" ? -1 : highlightedIndex

  const changeQuery = (nextQuery: string) => {
    setQuery(nextQuery)
    setActive(null)
  }

  const clearPointer = () => {
    setActive((current) =>
      current?.origin === "pointer" || current?.origin === "clicked"
        ? null
        : current,
    )
  }

  const changeOpen = (nextOpen: boolean, activateFirst = false) => {
    if (nextOpen) setPinned(selectedValues ?? [])
    setOpen(nextOpen)
    changeQuery("")
    if (activateFirst) {
      const enabled = items.filter((item) => !item.disabled)
      const first =
        selectedValues
          ?.map((name) => enabled.find((item) => item.value === name))
          .find(Boolean) ?? enabled[0]
      if (first) setActive({ key: itemKey(first), origin: "keyboard" })
    }
  }

  const closeAndFocusTrigger = () => {
    triggerRef.current?.focus()
    changeOpen(false)
  }

  const selectItem = (item: ListItem<O>, origin?: "toggled" | "clicked") => {
    if (item.disabled) return
    onSelect(item.value, item.option)
    if (multiple) {
      // Without a search, a listed option keeps its row after the toggle.
      if (origin && query === "" && item.option) {
        setActive({ key: itemKey(item), origin })
      } else {
        changeQuery("")
      }
      inputRef.current?.focus()
      if (item.create) listRef.current?.scrollToIndex({ index: 0 })
    } else {
      changeOpen(false)
    }
  }

  // Pointer opens can scroll to the single selection. Keyboard opens use
  // scrollIntoView below to reveal the active row instead.
  const selectedIndex =
    !multiple && !active && query === ""
      ? items.findIndex((item) => item.label === value)
      : -1

  useEffect(() => {
    if (open) listRef.current?.scrollToIndex({ index: 0 })
  }, [query, open])

  const activeOrigin = active?.origin
  useEffect(() => {
    if (open && focusedIndex >= 0 && activeOrigin === "keyboard") {
      listRef.current?.scrollIntoView({ index: focusedIndex })
    }
  }, [focusedIndex, activeOrigin, open])

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const direction = event.key === "ArrowDown" ? 1 : -1
      let index =
        navigationIndex >= 0 ? navigationIndex : direction === 1 ? -1 : 0
      for (let step = 0; step < filtered.length; step++) {
        index = (index + direction + filtered.length) % filtered.length
        if (!filtered[index].disabled) {
          setActive({ key: itemKey(filtered[index]), origin: "keyboard" })
          break
        }
      }
    } else if (
      event.key === "Enter" ||
      (multiple && event.key === " " && query === "" && focusedIndex >= 0)
    ) {
      event.preventDefault()
      if (focusedIndex >= 0) {
        selectItem(filtered[focusedIndex], "toggled")
        return
      }
      const typed = query.trim()
      if (typed === "") {
        closeAndFocusTrigger()
        return
      }
      const item = defaultItem(filtered, typed, !allowCreate)
      if (item) selectItem(item)
    } else if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      if (query) {
        changeQuery("")
      } else {
        changeOpen(false)
      }
    } else if (event.key === "Tab") {
      if (hasSelection && !event.shiftKey) return
      closeAndFocusTrigger()
    }
  }

  const triggerLabel = value || placeholder
  return (
    <RadixPopover.Root open={open} onOpenChange={changeOpen}>
      <RadixPopover.Trigger
        asChild
        onKeyDown={(event) => {
          if (
            open ||
            event.nativeEvent.isComposing ||
            !["ArrowDown", "Enter", " "].includes(event.key)
          )
            return
          // Intercept before the native Enter/Space click opens for search.
          event.preventDefault()
          changeOpen(true, true)
        }}
      >
        <Trigger
          ref={triggerRef}
          className={className}
          label={triggerLabel}
          labelFontSize={labelFontSize}
          fullWidth
          aria-label={
            ariaLabel && value && ariaLabel !== value
              ? `${ariaLabel}: ${value}`
              : ariaLabel
          }
          title={triggerLabel}
          aria-invalid={ariaInvalid}
          dataHook={`${dataHookBase}-trigger`}
        />
      </RadixPopover.Trigger>
      {open && (
        <RadixPopover.Portal>
          <DropdownContent
            align="start"
            sideOffset={4}
            data-hook={`${dataHookBase}-dropdown`}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              inputRef.current?.focus()
            }}
            onEscapeKeyDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
              if (query) changeQuery("")
              else changeOpen(false)
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              // Restore focus only if it was not moved to another control.
              if (document.activeElement === document.body) {
                triggerRef.current?.focus()
              }
            }}
          >
            <SearchRow>
              <SearchField>
                <MagnifyingGlassIcon size={16} aria-hidden="true" />
                <SearchInput
                  ref={inputRef}
                  role="combobox"
                  aria-label={ariaLabel ?? searchPlaceholder}
                  aria-expanded={open}
                  aria-controls={open ? listId : undefined}
                  aria-activedescendant={
                    focusedIndex >= 0 ? `${listId}-${focusedIndex}` : undefined
                  }
                  aria-autocomplete="list"
                  autoComplete="off"
                  value={query}
                  placeholder={inputPlaceholder}
                  onChange={(event) => changeQuery(event.target.value)}
                  onKeyDown={handleInputKeyDown}
                  data-hook={`${dataHookBase}-input`}
                />
                {query && (
                  <ClearButton
                    label="Clear search"
                    size="sm"
                    onClick={() => {
                      changeQuery("")
                      inputRef.current?.focus()
                    }}
                    data-hook={`${dataHookBase}-clear`}
                  >
                    <XIcon size={14} />
                  </ClearButton>
                )}
              </SearchField>
              <ResetButton
                disabled={!hasSelection}
                data-hook={`${dataHookBase}-reset`}
                onClick={(event) => {
                  event.stopPropagation()
                  onReset()
                  changeQuery("")
                  listRef.current?.scrollToIndex({ index: 0 })
                  inputRef.current?.focus()
                }}
                onKeyDown={(event) => {
                  if (event.key === "Tab" && !event.shiftKey) {
                    closeAndFocusTrigger()
                  }
                }}
              >
                Reset
              </ResetButton>
            </SearchRow>
            <div
              id={listId}
              role="listbox"
              aria-multiselectable={multiple || undefined}
              aria-label={ariaLabel ?? placeholder}
              onScrollCapture={clearPointer}
              style={{
                minHeight: 0,
                height: `${Math.min(Math.max(1, filtered.length) * ITEM_HEIGHT_REM, MAX_LIST_HEIGHT_REM)}rem`,
              }}
            >
              {filtered.length === 0 ? (
                <NoResults role="status">
                  {query ? noMatchLabel : emptyLabel}
                </NoResults>
              ) : (
                <Virtuoso
                  ref={listRef}
                  initialTopMostItemIndex={
                    selectedIndex > 0
                      ? { index: selectedIndex, align: "center" }
                      : 0
                  }
                  fixedItemHeight={
                    ITEM_HEIGHT_REM *
                    (parseFloat(
                      getComputedStyle(document.documentElement).fontSize,
                    ) || 16)
                  }
                  data={filtered}
                  computeItemKey={(_index, item) => itemKey(item)}
                  style={{ height: "100%" }}
                  itemContent={(index, item) => (
                    <Item
                      id={`${listId}-${index}`}
                      role="option"
                      aria-selected={isSelected(item)}
                      aria-disabled={item.disabled || undefined}
                      aria-posinset={index + 1}
                      aria-setsize={filtered.length}
                      data-highlighted={
                        highlightedIndex === index ? "" : undefined
                      }
                      data-disabled={item.disabled ? "" : undefined}
                      data-hook={`${dataHookBase}-item`}
                      onPointerMove={(event) => {
                        // Use motion, not pointer entry, which layout or scrolling can trigger.
                        if (
                          !item.disabled &&
                          event.pointerType === "mouse" &&
                          (activeOrigin !== "pointer" || focusedIndex !== index)
                        ) {
                          setActive({ key: itemKey(item), origin: "pointer" })
                        }
                      }}
                      onPointerLeave={
                        highlightedIndex === index ? clearPointer : undefined
                      }
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() =>
                        selectItem(
                          item,
                          activeOrigin === "pointer" && focusedIndex === index
                            ? "clicked"
                            : undefined,
                        )
                      }
                    >
                      <ItemLabel>
                        {item.create ? `Add “${item.label}”` : item.label}
                      </ItemLabel>
                      <Indicator>
                        {isSelected(item) && (
                          <CheckIcon size={16} weight="bold" />
                        )}
                      </Indicator>
                    </Item>
                  )}
                />
              )}
            </div>
          </DropdownContent>
        </RadixPopover.Portal>
      )}
    </RadixPopover.Root>
  )
}
