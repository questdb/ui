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
  // Custom names are reported with option null. Without an active row to
  // pick, Enter uses the typed search, or closes if the search is empty: a
  // name typed in full, in any case, picks its row; any other text is added
  // as typed, the "Add" row listed first.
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
  // Enter without an active row then picks a name typed in full or the only
  // match, and otherwise highlights the first match for a second Enter.
  allowCreate?: boolean
}

const ITEM_HEIGHT_REM = 3.2
const MAX_LIST_HEIGHT_REM = 25.6
let nextId = 0

const itemKey = (item: ListItem<SearchableSelectOption>) =>
  `${item.option === null ? "custom" : "option"}:${item.value}`

const itemText = (item: ListItem<SearchableSelectOption>) =>
  item.create ? `Add “${item.label}”` : item.label

// The active row is the highlighted row and the input's active descendant.
// Keys act on it, so no key ever acts on a row the user cannot see:
//   - Arrows, Home, End, PageUp and PageDown move it, starting from it, or
//     from a single-select's value.
//   - Space toggles it in a multi-select, as often as pressed, and it stays
//     active, as in a checkbox list.
//   - Enter picks it, unless "enterCloses" is set: then Enter closes without
//     a change. It is set on the row just picked, so Enter, Enter adds a row
//     and closes, and on the selection a keyboard open starts on, so opening
//     and pressing Enter never changes a selection. Without a selection, a
//     keyboard open starts on the first row, which Enter picks. Moving to
//     another row clears it.
// "via" is how it became active. A pointer row is hover feedback: it clears
// when the pointer leaves it or the list scrolls under it. Only keyboard
// rows scroll into view.
type ActiveItem = {
  key: string
  via: "keyboard" | "pointer"
  enterCloses: boolean
}

const PAGE_ROWS = 8

const isComposing = (event: KeyboardEvent) =>
  event.isComposing || event.keyCode === 229

const isImeEvent = (event: React.KeyboardEvent) =>
  isComposing(event.nativeEvent)

// Modified Enter and Space belong to shortcuts around the picker, such as
// Ctrl+Shift+Enter running a notebook, never to the picker itself.
const hasCommandModifier = (event: React.KeyboardEvent) =>
  event.ctrlKey || event.metaKey || event.altKey

// The row Enter picks for the typed search when no row is active, or none
// when only the user can choose among several matches.
const defaultItem = <O extends SearchableSelectOption>(
  filtered: ListItem<O>[],
  query: string,
  allowCreate: boolean,
): ListItem<O> | undefined => {
  const selectable = filtered.filter((entry) => !entry.disabled)
  const existing = selectable.filter((entry) => !entry.create)
  // Column names are case-insensitive, so a name typed in another case
  // still means its column.
  const exact = existing.filter(
    (entry) => entry.label.toLowerCase() === query.toLowerCase(),
  )
  const match =
    existing.find((entry) => entry.label === query) ??
    (exact.length === 1 ? exact[0] : undefined)
  if (match) return match
  // As the placeholder says, Enter adds what was typed: the "Add" row.
  if (allowCreate) return selectable.find((entry) => entry.create)
  return existing.length === 1 ? existing[0] : undefined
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
  // A row to scroll into view once it is listed, such as a name just added.
  const [revealKey, setRevealKey] = useState<string | null>(null)
  const [listId] = useState(() => `searchable-select-${++nextId}`)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<VirtuosoHandle>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const multiple = selectedValues !== undefined
  const hasSelection = multiple ? selectedValues.length > 0 : value !== ""
  // Whitespace filters nothing, so it does not count as a search.
  const search = query.trim()
  const searching = search !== ""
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
    // Derive custom options from the controlled selection, so they follow
    // external changes. One listed when the menu opened stays listed until it
    // closes: deselecting it neither moves the rows below under the pointer
    // nor leaves it impossible to select again.
    const names = selectedValues
      ? [...new Set([...pinned, ...selectedValues])]
      : value
        ? [value]
        : []
    const custom: ListItem<O>[] = names
      .filter(
        (name) =>
          !options.some((option) =>
            multiple ? option.value === name : option.label === name,
          ),
      )
      .map((name) => ({ label: name, value: name, option: null }))
    return [...custom, ...sorted]
  }, [options, selectedValues, multiple, value, pinned])

  const filtered = useMemo(() => {
    if (!search) {
      if (!multiple || pinned.length === 0) return items
      const pinnedSet = new Set(pinned)
      const top = pinned.flatMap((name) => {
        const item = items.find((entry) => entry.value === name)
        return item ? [item] : []
      })
      const rest = items.filter((entry) => !pinnedSet.has(entry.value))
      return [...top, ...rest]
    }
    const q = search.toLowerCase()
    const matches = items.filter((item) => item.label.toLowerCase().includes(q))
    // A name listed in another case is that column, never a new name.
    if (allowCreate && !items.some((item) => item.label.toLowerCase() === q)) {
      matches.unshift({
        label: search,
        value: search,
        option: null,
        create: true,
      })
    }
    return matches
  }, [items, multiple, search, allowCreate, pinned])

  const activeIndex = active
    ? filtered.findIndex(
        (item) => !item.disabled && itemKey(item) === active.key,
      )
    : -1
  const activeVia = activeIndex >= 0 ? active?.via : undefined

  const activate = (
    item: ListItem<O>,
    via: ActiveItem["via"],
    enterCloses = false,
  ) => setActive({ key: itemKey(item), via, enterCloses })

  // Arrow navigation without an active row starts from a single-select's
  // value, which a pointer open centers the list on.
  const valueIndex =
    !multiple && !searching
      ? filtered.findIndex((item) => !item.disabled && item.label === value)
      : -1

  const changeQuery = (nextQuery: string) => {
    setQuery(nextQuery)
    setActive(null)
  }

  const clearPointer = () => {
    setActive((current) => (current?.via === "pointer" ? null : current))
  }

  const changeOpen = (nextOpen: boolean, activateSelection = false) => {
    setPinned(nextOpen ? (selectedValues ?? []) : [])
    setOpen(nextOpen)
    changeQuery("")
    if (activateSelection) {
      // Start where the selection is, so opening and pressing Enter never
      // replaces a single value with another row.
      const enabled = items.filter((item) => !item.disabled)
      const selected = selectedValues
        ? selectedValues
            .map((name) => enabled.find((item) => item.value === name))
            .find(Boolean)
        : enabled.find((item) => item.label === value)
      const first = selected ?? enabled[0]
      // Only a selection is protected; with none, Enter picks the first row.
      if (first) activate(first, "keyboard", selected !== undefined)
    }
  }

  const closeAndFocusTrigger = () => {
    triggerRef.current?.focus()
    changeOpen(false)
  }

  // `via` is set when a listed row is picked from the list, so it stays
  // active, and Enter then closes. A pick from the typed search resets the
  // search.
  const selectItem = (item: ListItem<O>, via?: ActiveItem["via"]) => {
    if (item.disabled) return
    // As a native select, picking the current single value changes nothing.
    if (!multiple && isSelected(item)) {
      changeOpen(false)
      return
    }
    onSelect(item.value, item.option)
    if (multiple) {
      // A custom name stays listed until the menu closes, as one selected
      // when it opened, wherever it was added or deselected.
      if (item.option === null) {
        setPinned((current) =>
          current.includes(item.value) ? current : [...current, item.value],
        )
      }
      if (via && !searching) {
        setQuery("")
        activate(item, via, true)
      } else {
        changeQuery("")
      }
      inputRef.current?.focus()
      if (item.create) setRevealKey(itemKey(item))
    } else {
      changeOpen(false)
    }
  }

  // A single selection can be anywhere in the list, so the list opens
  // centered on it, which is also the active row of a keyboard open. A
  // multi-select lists its selection first.
  const initialIndex = valueIndex

  useEffect(() => {
    if (open) listRef.current?.scrollToIndex({ index: 0 })
  }, [search, open])

  useEffect(() => {
    if (revealKey === null) return
    const index = filtered.findIndex((item) => itemKey(item) === revealKey)
    if (open && index >= 0) listRef.current?.scrollIntoView({ index })
    setRevealKey(null)
  }, [revealKey, filtered, open])

  useEffect(() => {
    if (open && activeIndex >= 0 && activeVia === "keyboard") {
      listRef.current?.scrollIntoView({ index: activeIndex })
    }
  }, [activeIndex, activeVia, open])

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeEvent(event)) return
    if (
      (event.key === "Enter" || event.key === " ") &&
      hasCommandModifier(event)
    )
      return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const direction = event.key === "ArrowDown" ? 1 : -1
      if (activeIndex < 0 && valueIndex >= 0) {
        activate(filtered[valueIndex], "keyboard")
        return
      }
      let index = activeIndex >= 0 ? activeIndex : direction === 1 ? -1 : 0
      for (let step = 0; step < filtered.length; step++) {
        index = (index + direction + filtered.length) % filtered.length
        if (!filtered[index].disabled) {
          activate(filtered[index], "keyboard")
          break
        }
      }
    } else if (
      event.key === "PageDown" ||
      event.key === "PageUp" ||
      // Home and End move the caret while there is text to move it in.
      (!searching && (event.key === "Home" || event.key === "End"))
    ) {
      event.preventDefault()
      const enabled = filtered.flatMap((item, index) =>
        item.disabled ? [] : [index],
      )
      if (enabled.length === 0) return
      const from = activeIndex >= 0 ? activeIndex : valueIndex
      const target =
        event.key === "Home"
          ? enabled[0]
          : event.key === "End"
            ? enabled[enabled.length - 1]
            : event.key === "PageDown"
              ? (enabled.find((index) => index >= from + PAGE_ROWS) ??
                enabled[enabled.length - 1])
              : ([...enabled]
                  .reverse()
                  .find((index) => index <= from - PAGE_ROWS) ?? enabled[0])
      activate(filtered[target], "keyboard")
    } else if (
      multiple &&
      event.key === " " &&
      !searching &&
      activeIndex >= 0
    ) {
      event.preventDefault()
      selectItem(filtered[activeIndex], activeVia)
    } else if (event.key === "Enter") {
      event.preventDefault()
      if (activeIndex >= 0 && !active?.enterCloses) {
        selectItem(filtered[activeIndex], activeVia)
        return
      }
      if (!searching) {
        closeAndFocusTrigger()
        return
      }
      const item = defaultItem(filtered, search, allowCreate)
      if (item) {
        selectItem(item)
        return
      }
      // Several rows match and none can be chosen for the user: show the
      // first, so Enter has a visible result and a second Enter picks it.
      const first = filtered.find((entry) => !entry.disabled)
      if (first) activate(first, "keyboard")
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
            isImeEvent(event) ||
            !["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key) ||
            ((event.key === "Enter" || event.key === " ") &&
              hasCommandModifier(event))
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
            // Keys work from the search input. A click on the popover's
            // padding or the list's scroller would focus those instead and
            // leave every key without effect.
            onFocusCapture={(event) => {
              if (
                event.target !== inputRef.current &&
                !(event.target instanceof HTMLButtonElement)
              ) {
                inputRef.current?.focus()
              }
            }}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              inputRef.current?.focus()
            }}
            onEscapeKeyDown={(event) => {
              event.preventDefault()
              // Escape while an IME composes cancels the composition only.
              if (isComposing(event)) return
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
                    activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined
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
                    initialIndex > 0
                      ? { index: initialIndex, align: "center" }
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
                      data-highlighted={activeIndex === index ? "" : undefined}
                      data-disabled={item.disabled ? "" : undefined}
                      data-hook={`${dataHookBase}-item`}
                      onPointerMove={(event) => {
                        // Use motion, not pointer entry, which layout or
                        // scrolling can trigger. Motion within the active row
                        // keeps it, and whether Enter closes on it.
                        if (
                          item.disabled ||
                          event.pointerType !== "mouse" ||
                          (activeIndex === index && activeVia === "pointer")
                        )
                          return
                        activate(
                          item,
                          "pointer",
                          activeIndex === index && !!active?.enterCloses,
                        )
                      }}
                      onPointerLeave={
                        activeIndex === index ? clearPointer : undefined
                      }
                      onMouseDown={(event) => event.preventDefault()}
                      // The pointer rests on the clicked row, whatever was active.
                      onClick={() => selectItem(item, "pointer")}
                    >
                      <ItemLabel title={itemText(item)}>
                        {itemText(item)}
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
