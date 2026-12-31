import React, {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react"
import styled from "styled-components"
import { MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react"
import { Button, Input, Text } from "../../../components"
import {
  claimEscape,
  isEscape,
  isEscapeClaimed,
} from "../../../utils/escapeKey"
import type { DateRange, DurationPreset } from "./utils"

const Root = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  min-height: 0;
`

const Search = styled.div`
  position: relative;
  display: flex;
  align-items: center;

  svg {
    position: absolute;
    left: 0.8rem;
    color: ${({ theme }) => theme.color.contentSecondary};
    pointer-events: none;
  }

  input {
    width: 100%;
    padding-left: 2.8rem;
    padding-right: 2.8rem;
  }
`

const ClearButton = styled(Button).attrs({ variant: "ghost", size: "sm" })`
  && {
    position: absolute;
    right: 0.2rem;
    padding: 0 0.6rem;
  }
`

const List = styled.ul`
  position: relative;
  list-style: none;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  min-height: 0;

  &:focus {
    outline: none;
  }
`

const PresetOption = styled.li<{
  $selected: boolean
  $active: boolean
  $disabled: boolean
}>`
  display: block;
  height: 3rem;
  line-height: 3rem;
  padding: 0 1rem;
  font-size: ${({ theme }) => theme.fontSize.sm};
  font-weight: 500;
  letter-spacing: 0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  user-select: none;
  cursor: ${({ $disabled }) => ($disabled ? "not-allowed" : "pointer")};
  opacity: ${({ $disabled }) => ($disabled ? 0.5 : 1)};
  background: ${({ $selected, $active, theme }) =>
    $selected || $active ? theme.color.interactionNeutral : "transparent"};
  color: ${({ $selected, $active, theme }) =>
    $selected || $active
      ? theme.color.contentPrimary
      : theme.color.contentSecondary};
  outline: none;
  transition:
    background-color 120ms ease,
    color 120ms ease;

  ${Root}:focus-within & {
    outline: ${({ $active, theme }) =>
      $active ? `1px solid ${theme.color.borderAccent}` : "none"};
    outline-offset: -1px;
  }

  &:hover {
    background: ${({ $disabled, $selected, $active, theme }) =>
      !$disabled || $selected || $active
        ? theme.color.interactionNeutral
        : "transparent"};
    color: ${({ $disabled, $selected, $active, theme }) =>
      !$disabled || $selected || $active
        ? theme.color.contentPrimary
        : theme.color.contentSecondary};
  }
`

const Empty = styled.div`
  padding: 1rem;
`

const MIN_PRESETS_FOR_SEARCH = 12

export type TimePresetListHandle = {
  clearSearch: (target: EventTarget | null) => boolean
}

type Props = {
  presets: DurationPreset[]
  selected: DateRange | null
  disabled: boolean
  onSelect: (preset: DurationPreset) => void
  dataHook: string
}

export const TimePresetList = forwardRef<TimePresetListHandle, Props>(
  ({ presets, selected, disabled, onSelect, dataHook }, ref) => {
    const listId = useId()
    const [query, setQuery] = useState("")
    const [activeLabel, setActiveLabel] = useState<string | null>(null)
    const rootRef = useRef<HTMLDivElement>(null)
    const searchInputRef = useRef<HTMLInputElement>(null)
    const listRef = useRef<HTMLUListElement>(null)
    const selectedRef = useRef<HTMLLIElement | null>(null)
    const optionRefs = useRef<Array<HTMLLIElement | null>>([])

    const isSearchable = presets.length >= MIN_PRESETS_FOR_SEARCH
    const needle = isSearchable ? query.trim().toLowerCase() : ""
    const visible = needle
      ? presets.filter((preset) => preset.label.toLowerCase().includes(needle))
      : presets
    const isSelected = (preset: DurationPreset) =>
      selected?.dateFrom === preset.dateFrom &&
      selected?.dateTo === preset.dateTo
    const navigatedIndex =
      activeLabel === null
        ? -1
        : visible.findIndex((preset) => preset.label === activeLabel)
    const activeIndex =
      navigatedIndex >= 0
        ? navigatedIndex
        : needle && visible.length > 0
          ? 0
          : -1
    const listboxId = `${listId}-listbox`
    const activeOptionId =
      activeIndex >= 0 ? `${listId}-option-${activeIndex}` : undefined

    const scrollOptionIntoView = (index: number) => {
      const list = listRef.current
      const item = optionRefs.current[index]
      if (!list || !item) return
      if (typeof item.scrollIntoView === "function") {
        item.scrollIntoView({ block: "nearest" })
        return
      }
      const itemTop = item.offsetTop
      const itemBottom = itemTop + item.offsetHeight
      if (itemTop < list.scrollTop) {
        list.scrollTop = itemTop
      } else if (itemBottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = itemBottom - list.clientHeight
      }
    }

    const activateIndex = (index: number) => {
      const preset = visible[index]
      if (!preset) return
      setActiveLabel(preset.label)
      scrollOptionIntoView(index)
    }

    const moveActive = (direction: "next" | "prev" | "first" | "last") => {
      if (visible.length === 0) return
      let nextIndex: number
      if (direction === "first") {
        nextIndex = 0
      } else if (direction === "last") {
        nextIndex = visible.length - 1
      } else if (direction === "next") {
        nextIndex =
          activeIndex < 0 ? 0 : Math.min(visible.length - 1, activeIndex + 1)
      } else {
        nextIndex =
          activeIndex < 0 ? visible.length - 1 : Math.max(0, activeIndex - 1)
      }
      activateIndex(nextIndex)
    }

    const selectPreset = (preset: DurationPreset) => {
      if (disabled) return
      setActiveLabel(preset.label)
      onSelect(preset)
    }

    const selectActive = () => {
      if (disabled) return
      const target = activeIndex >= 0 ? visible[activeIndex] : visible[0]
      if (!target) return
      selectPreset(target)
    }

    const handleQueryChange = (next: string) => {
      setQuery(next)
      setActiveLabel(null)
      if (listRef.current) listRef.current.scrollTop = 0
    }

    const clearSearch = (target: EventTarget | null) => {
      if (!isSearchable || query.length === 0) return false
      if (!(target instanceof Node) || !rootRef.current?.contains(target))
        return false
      handleQueryChange("")
      searchInputRef.current?.focus()
      return true
    }

    const handleNavigationKeyDown = (
      e: React.KeyboardEvent,
      allowSpace: boolean,
    ) => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
      if (isEscape(e) && !isEscapeClaimed(e) && clearSearch(e.target)) {
        claimEscape(e)
        return
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
      if (e.key === "ArrowDown") {
        if (visible.length === 0) return
        e.preventDefault()
        moveActive("next")
      } else if (e.key === "ArrowUp") {
        if (visible.length === 0) return
        e.preventDefault()
        moveActive("prev")
      } else if (e.key === "Home") {
        if (visible.length === 0 || (!allowSpace && query.length > 0)) return
        e.preventDefault()
        moveActive("first")
      } else if (e.key === "End") {
        if (visible.length === 0 || (!allowSpace && query.length > 0)) return
        e.preventDefault()
        moveActive("last")
      } else if (e.key === "Enter" || (allowSpace && e.key === " ")) {
        e.preventDefault()
        selectActive()
      }
    }

    const handleListFocus = () => {
      if (visible.length === 0 || activeIndex >= 0) return
      const selectedIndex = visible.findIndex(isSelected)
      activateIndex(selectedIndex >= 0 ? selectedIndex : 0)
    }

    const handleRootBlur = (e: React.FocusEvent<HTMLDivElement>) => {
      if (
        !(e.relatedTarget instanceof Node) ||
        !rootRef.current?.contains(e.relatedTarget)
      ) {
        setActiveLabel(null)
      }
    }

    useImperativeHandle(ref, () => ({ clearSearch }))

    useEffect(() => {
      const list = listRef.current
      const item = selectedRef.current
      if (!list || !item) return
      list.scrollTop =
        item.offsetTop - (list.clientHeight - item.offsetHeight) / 2
    }, [])

    return (
      <Root ref={rootRef} onBlur={handleRootBlur}>
        {isSearchable && (
          <Search>
            <MagnifyingGlassIcon size={14} aria-hidden="true" />
            <Input
              ref={searchInputRef}
              name="time-preset-search"
              aria-label="Search time presets"
              aria-controls={visible.length > 0 ? listboxId : undefined}
              aria-activedescendant={activeOptionId}
              placeholder="Search"
              autoComplete="off"
              value={query}
              onChange={(e) => handleQueryChange(e.target.value)}
              onKeyDown={(e) => handleNavigationKeyDown(e, false)}
              data-hook={`${dataHook}-search`}
            />
            {query && (
              <ClearButton
                type="button"
                aria-label="Clear search"
                onClick={(e) => clearSearch(e.currentTarget)}
              >
                <XIcon size={14} aria-hidden="true" />
              </ClearButton>
            )}
          </Search>
        )}
        {visible.length > 0 ? (
          <List
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label="Quick ranges"
            aria-disabled={disabled || undefined}
            aria-activedescendant={activeOptionId}
            tabIndex={disabled ? -1 : 0}
            onFocus={handleListFocus}
            onKeyDown={(e) => handleNavigationKeyDown(e, true)}
          >
            {visible.map((preset, index) => {
              const presetSelected = isSelected(preset)
              const isActive = index === activeIndex
              return (
                <PresetOption
                  key={preset.label}
                  ref={(el) => {
                    optionRefs.current[index] = el
                    if (presetSelected) selectedRef.current = el
                  }}
                  id={`${listId}-option-${index}`}
                  role="option"
                  aria-selected={presetSelected}
                  aria-disabled={disabled || undefined}
                  data-hook={dataHook}
                  data-highlighted={isActive ? "" : undefined}
                  $selected={presetSelected}
                  $active={isActive}
                  $disabled={disabled}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => selectPreset(preset)}
                  title={preset.label}
                >
                  {preset.label}
                </PresetOption>
              )
            })}
          </List>
        ) : (
          <Empty>
            <Text color="contentSecondary" size="sm">
              No quick ranges match
            </Text>
          </Empty>
        )}
      </Root>
    )
  },
)
