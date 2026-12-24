import React, {
  useRef,
  useCallback,
  forwardRef,
  useImperativeHandle,
} from "react"
import { Virtuoso, VirtuosoHandle, ListRange } from "react-virtuoso"
import styled from "styled-components"
import { getTreePageIndex } from "../../utils/treeKeyboard"

export type VirtualizedTreeItem = {
  id: string
  [key: string]: unknown
}

export type NavigationOptions =
  | { to: "start" }
  | { to: "end" }
  | { to: "next"; id: string }
  | { to: "previous"; id: string }
  | { to: "parent"; id: string }
  | { to: "pageUp" }
  | { to: "pageDown" }

export type VirtualizedTreeHandle = {
  navigateInTree: (options: NavigationOptions) => void
  scrollToIndex: (index: number) => void
  focus: () => void
}

type VirtualizedTreeProps<T extends VirtualizedTreeItem> = {
  items: T[]
  renderItem: (item: T, index: number, isFocused: boolean) => React.ReactNode
  onItemClick?: (item: T, index: number) => void
  onBlur?: () => void
  onItemDoubleClick?: (item: T, index: number) => void
  onItemKeyDown?: (item: T, index: number, event: React.KeyboardEvent) => void
  focusedIndex: number | null
  setFocusedIndex: (index: number | null) => void
  className?: string
  style?: React.CSSProperties
  initialTopMostItemIndex?: number
  navigateWithTab?: boolean
  accessibilityProps?: Pick<
    React.HTMLAttributes<HTMLDivElement>,
    "role" | "aria-label" | "aria-activedescendant" | "aria-multiselectable"
  >
}

const Wrapper = styled.div`
  height: 100%;
  width: 100%;

  &:focus {
    outline: none;
  }
`

function VirtualizedTreeComponent<T extends VirtualizedTreeItem>(
  props: VirtualizedTreeProps<T>,
  ref: React.Ref<VirtualizedTreeHandle>,
) {
  const {
    items,
    renderItem,
    onItemClick,
    onItemDoubleClick,
    onItemKeyDown,
    onBlur,
    focusedIndex,
    setFocusedIndex,
    className,
    style,
    initialTopMostItemIndex,
    navigateWithTab = true,
    accessibilityProps,
  } = props

  const virtuosoRef = useRef<VirtuosoHandle>(null)
  const rangeRef = useRef<ListRange | null>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)

  const findItemIndex = useCallback(
    (id: string) => {
      return items.findIndex((item) => item.id === id)
    },
    [items],
  )

  const navigateInTree = useCallback(
    (options: NavigationOptions) => {
      if (!virtuosoRef.current || items.length === 0) {
        return
      }
      const { to } = options

      switch (to) {
        // Focused before the scroll settles, which takes a while on a long
        // list: an Enter right after Home or End acts on the item it went to.
        case "start":
          setFocusedIndex(0)
          virtuosoRef.current.scrollIntoView({ index: 0, align: "start" })
          break
        case "end":
          setFocusedIndex(items.length - 1)
          virtuosoRef.current.scrollIntoView({
            index: items.length - 1,
            align: "end",
          })
          break
        case "next": {
          const { id: elementId } = options
          const nextIndex = Math.min(
            items.length - 1,
            findItemIndex(elementId) + 1,
          )
          virtuosoRef.current.scrollIntoView({
            index: nextIndex,
            done: () => setFocusedIndex(nextIndex),
          })
          break
        }
        case "previous": {
          const { id } = options
          const prevIndex = Math.max(0, findItemIndex(id) - 1)
          virtuosoRef.current.scrollIntoView({
            index: prevIndex,
            done: () => setFocusedIndex(prevIndex),
          })
          break
        }
        case "parent": {
          const { id: childId } = options
          const parentIndex = Math.max(0, findItemIndex(childId) - 1)
          virtuosoRef.current.scrollIntoView({
            index: parentIndex,
            done: () => setFocusedIndex(parentIndex),
          })
          break
        }
        case "pageUp":
        case "pageDown": {
          const range = rangeRef.current
          if (!range) return
          const direction = to === "pageUp" ? "up" : "down"
          const index = getTreePageIndex(
            direction,
            focusedIndex,
            range,
            items.length,
          )
          virtuosoRef.current.scrollIntoView({
            index,
            align: direction === "up" ? "start" : "end",
            done: () => setFocusedIndex(index),
          })
          break
        }
        default:
          break
      }
    },
    [items, focusedIndex, setFocusedIndex, findItemIndex],
  )

  const scrollToIndex = useCallback(
    (index: number) => {
      if (virtuosoRef.current) {
        virtuosoRef.current.scrollIntoView({
          index,
          done: () => setFocusedIndex(index),
        })
      }
    },
    [setFocusedIndex],
  )

  useImperativeHandle(
    ref,
    () => ({
      navigateInTree,
      scrollToIndex,
      focus: () => wrapperRef.current?.focus(),
    }),
    [navigateInTree, scrollToIndex],
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Tab" && !navigateWithTab) return
      if (focusedIndex === null && items.length > 0) {
        if (
          [
            "ArrowDown",
            "ArrowUp",
            "Tab",
            "Enter",
            "Home",
            "End",
            "PageUp",
            "PageDown",
          ].includes(e.key)
        ) {
          e.preventDefault()
          setFocusedIndex(0)
          return
        }
        return
      }

      if (focusedIndex === null) return

      const item = items[focusedIndex]
      if (!item) return

      if (onItemKeyDown) {
        onItemKeyDown(item, focusedIndex, e)
        if (e.defaultPrevented) return
      }

      switch (e.key) {
        case "ArrowDown":
          e.preventDefault()
          navigateInTree({ to: "next", id: item.id })
          break
        case "Tab":
          if (e.shiftKey) {
            e.preventDefault()
            navigateInTree({ to: "previous", id: item.id })
          } else {
            e.preventDefault()
            navigateInTree({ to: "next", id: item.id })
          }
          break
        case "ArrowUp":
          e.preventDefault()
          navigateInTree({ to: "previous", id: item.id })
          break
        case "Home":
          e.preventDefault()
          navigateInTree({ to: "start" })
          break
        case "End":
          e.preventDefault()
          navigateInTree({ to: "end" })
          break
        case "PageUp":
          e.preventDefault()
          navigateInTree({ to: "pageUp" })
          break
        case "PageDown":
          e.preventDefault()
          navigateInTree({ to: "pageDown" })
          break
      }
    },
    [focusedIndex, items, onItemKeyDown, navigateInTree, navigateWithTab],
  )

  return (
    <Wrapper
      {...accessibilityProps}
      ref={wrapperRef}
      className={className}
      style={style}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onBlur={(e) => {
        onBlur?.()
        if (!wrapperRef.current?.contains(e.relatedTarget as Node)) {
          setFocusedIndex(null)
        }
      }}
    >
      <Virtuoso
        totalCount={items.length}
        {...(initialTopMostItemIndex !== undefined && {
          initialTopMostItemIndex,
        })}
        ref={virtuosoRef}
        rangeChanged={(newRange) => {
          rangeRef.current = newRange
        }}
        data={items}
        itemContent={(index) => {
          const item = items[index]
          const isFocused = focusedIndex === index

          return (
            <div
              role="presentation"
              onClick={(e) => {
                e.stopPropagation()
                setFocusedIndex(index)
                onItemClick?.(item, index)
              }}
              onDoubleClick={() => onItemDoubleClick?.(item, index)}
              data-index={index}
              data-id={item.id}
            >
              {renderItem(item, index, isFocused)}
            </div>
          )
        }}
        style={{ height: "100%" }}
      />
    </Wrapper>
  )
}

export const VirtualizedTree = forwardRef(VirtualizedTreeComponent) as <
  T extends VirtualizedTreeItem,
>(
  props: VirtualizedTreeProps<T> & { ref?: React.Ref<VirtualizedTreeHandle> },
) => React.ReactElement
