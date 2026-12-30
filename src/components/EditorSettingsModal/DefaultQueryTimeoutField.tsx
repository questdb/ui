import React, { useRef, useState } from "react"
import * as RadixPopover from "@radix-ui/react-popover"
import { CheckIcon } from "@phosphor-icons/react"
import styled from "styled-components"
import { SelectMenuTriggerButton } from "../SelectMenu"
import { CustomTimeoutInput } from "../CustomTimeoutInput"
import { useIsInModalLayer } from "../ModalLayer"
import { menuContainerStyles, menuItemStyles } from "../menuStyles"
import {
  formatQueryTimeout,
  QUERY_TIMEOUT_PRESETS_MS,
  SERVER_DEFAULT_TIMEOUT,
} from "../../utils/queryTimeout"

const Field = styled.div`
  width: 16rem;
`

const FieldTrigger = styled(SelectMenuTriggerButton)`
  &&,
  &&:hover:not(:disabled):not([aria-disabled="true"]),
  &&[aria-expanded="true"] {
    background: ${({ theme }) => theme.color.surfaceInput};
  }
`

const Content = styled(RadixPopover.Content)`
  ${menuContainerStyles}
  min-width: var(--radix-popover-trigger-width);
  max-width: min(42rem, calc(100vw - 2rem));
  max-height: min(50vh, 42rem, var(--radix-popover-content-available-height));
  overflow-y: auto;
`

const OptionList = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
`

const OptionItem = styled.div`
  ${menuItemStyles}
  display: grid;
  grid-template-columns: minmax(0, 1fr) 1.8rem;
  gap: 0.8rem;
  padding: 0.7rem 0.8rem;
`

const OptionLabel = styled.span`
  color: inherit;
  font-size: 1.3rem;
  font-weight: 500;
  line-height: 1.35;
`

const OptionCheck = styled.span`
  display: inline-flex;
  width: 1.8rem;
  height: 1.8rem;
  align-items: center;
  justify-content: center;
  color: ${({ theme }) => theme.color.contentAccent};
`

const Divider = styled.div`
  height: 1px;
  background: ${({ theme }) => theme.color.interactionNeutral};
  margin: 0.5rem 0.4rem;
`

type Props = {
  id: string
  descriptionId: string
  value: number | undefined
  onChange: (timeoutMs: number | undefined) => void
}

export const DefaultQueryTimeoutField = ({
  id,
  descriptionId,
  value,
  onChange,
}: Props) => {
  const isInModalLayer = useIsInModalLayer()
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<Array<HTMLDivElement | null>>([])
  const customInputRef = useRef<HTMLInputElement>(null)
  const customButtonRef = useRef<HTMLButtonElement>(null)
  const openedByKeyboardRef = useRef(false)

  const timeouts =
    value === undefined || QUERY_TIMEOUT_PRESETS_MS.includes(value)
      ? QUERY_TIMEOUT_PRESETS_MS
      : [...QUERY_TIMEOUT_PRESETS_MS, value]
  const options = [
    {
      label: "Server default",
      value: SERVER_DEFAULT_TIMEOUT,
      timeoutMs: undefined as number | undefined,
      dataHook: "default-query-timeout-server-default",
    },
    ...timeouts.map((ms) => ({
      label: formatQueryTimeout(ms),
      value: String(ms),
      timeoutMs: ms,
      dataHook: `default-query-timeout-${ms}`,
    })),
  ]
  const selectedValue =
    value === undefined ? SERVER_DEFAULT_TIMEOUT : String(value)
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.value === selectedValue),
  )
  const selectedLabel = options[selectedIndex].label

  const isCustomFocused = () =>
    document.activeElement === customInputRef.current ||
    document.activeElement === customButtonRef.current

  const focusOption = (index: number) => {
    setActiveIndex(index)
    setHighlightedIndex(index)
    optionRefs.current[index]?.focus()
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setActiveIndex(selectedIndex)
      setHighlightedIndex(openedByKeyboardRef.current ? selectedIndex : null)
    } else {
      openedByKeyboardRef.current = false
      setHighlightedIndex(null)
    }
    setOpen(nextOpen)
  }

  const selectOption = (timeoutMs: number | undefined) => {
    onChange(timeoutMs)
    setOpen(false)
  }

  const handleTriggerKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
  ) => {
    if (open) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      openedByKeyboardRef.current = true
      handleOpenChange(true)
      return
    }
    if (event.key === "Enter" || event.key === " ") {
      openedByKeyboardRef.current = true
    }
  }

  const handleContentKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      focusOption(selectedIndex)
      return
    }
    if (event.key === "Home" || event.key === "PageUp") {
      event.preventDefault()
      focusOption(0)
      return
    }
    if (event.key === "End" || event.key === "PageDown") {
      event.preventDefault()
      focusOption(options.length - 1)
      return
    }
    if (event.key === "Tab") {
      event.preventDefault()
      if (event.shiftKey) {
        customButtonRef.current?.focus()
      } else {
        customInputRef.current?.focus()
      }
    }
  }

  const handleOptionKeyDown =
    (index: number) => (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowDown") {
        event.preventDefault()
        if (index === options.length - 1) {
          setHighlightedIndex(null)
          customInputRef.current?.focus()
        } else {
          focusOption(index + 1)
        }
        return
      }
      if (event.key === "ArrowUp") {
        event.preventDefault()
        if (index > 0) {
          focusOption(index - 1)
        }
        return
      }
      if (event.key === "Home" || event.key === "PageUp") {
        event.preventDefault()
        focusOption(0)
        return
      }
      if (event.key === "End" || event.key === "PageDown") {
        event.preventDefault()
        focusOption(options.length - 1)
        return
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault()
        selectOption(options[index].timeoutMs)
        return
      }
      if (event.key === "Tab") {
        event.preventDefault()
        setHighlightedIndex(null)
        if (event.shiftKey) {
          customButtonRef.current?.focus()
        } else {
          customInputRef.current?.focus()
        }
      }
    }

  const handleOptionPointerMove =
    (index: number) => (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "touch") return
      if (isCustomFocused()) {
        if (highlightedIndex !== index) setHighlightedIndex(index)
        return
      }
      if (
        highlightedIndex === index &&
        document.activeElement === optionRefs.current[index]
      ) {
        return
      }
      focusOption(index)
    }

  const handleOptionPointerLeave =
    (index: number) => (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "touch" || highlightedIndex !== index) return
      setHighlightedIndex(null)
      if (!isCustomFocused()) {
        contentRef.current?.focus()
      }
    }

  return (
    <Field>
      <RadixPopover.Root
        open={open}
        onOpenChange={handleOpenChange}
        modal={isInModalLayer}
      >
        <RadixPopover.Trigger asChild>
          <FieldTrigger
            id={id}
            dataHook={id}
            label={selectedLabel}
            labelFontSize="1.3rem"
            fullWidth
            aria-label={`Query timeout: ${selectedLabel}`}
            aria-describedby={descriptionId}
            title={selectedLabel}
            onPointerDown={() => {
              openedByKeyboardRef.current = false
            }}
            onKeyDown={handleTriggerKeyDown}
          />
        </RadixPopover.Trigger>
        <RadixPopover.Portal>
          <Content
            ref={contentRef}
            align="start"
            sideOffset={4}
            collisionPadding={8}
            aria-label="Query timeout"
            tabIndex={-1}
            style={{ outline: "none" }}
            onKeyDown={handleContentKeyDown}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              const openedByKeyboard = openedByKeyboardRef.current
              openedByKeyboardRef.current = false
              if (openedByKeyboard) {
                focusOption(selectedIndex)
              } else {
                setHighlightedIndex(null)
                contentRef.current?.focus()
              }
            }}
          >
            <OptionList role="listbox" aria-label="Query timeout">
              {options.map((option, index) => {
                const isSelected = option.value === selectedValue
                return (
                  <OptionItem
                    key={option.value}
                    ref={(node) => {
                      optionRefs.current[index] = node
                    }}
                    role="option"
                    aria-selected={isSelected}
                    data-highlighted={
                      highlightedIndex === index ? "" : undefined
                    }
                    tabIndex={index === activeIndex ? 0 : -1}
                    data-hook={option.dataHook}
                    onClick={() => selectOption(option.timeoutMs)}
                    onFocus={() => {
                      setActiveIndex(index)
                      setHighlightedIndex(index)
                    }}
                    onPointerMove={handleOptionPointerMove(index)}
                    onPointerLeave={handleOptionPointerLeave(index)}
                    onKeyDown={handleOptionKeyDown(index)}
                  >
                    <OptionLabel>{option.label}</OptionLabel>
                    <OptionCheck aria-hidden="true">
                      {isSelected && <CheckIcon size={16} weight="bold" />}
                    </OptionCheck>
                  </OptionItem>
                )
              })}
            </OptionList>
            <Divider aria-hidden="true" />
            <div onFocusCapture={() => setHighlightedIndex(null)}>
              <CustomTimeoutInput
                action="Set"
                inputRef={customInputRef}
                actionButtonRef={customButtonRef}
                onApply={(ms) => selectOption(ms)}
                onArrowUp={() => focusOption(options.length - 1)}
                onHome={() => focusOption(0)}
              />
            </div>
          </Content>
        </RadixPopover.Portal>
      </RadixPopover.Root>
    </Field>
  )
}
