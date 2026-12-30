import React, { ReactNode, useRef } from "react"
import { TimerIcon } from "@phosphor-icons/react"
import styled from "styled-components"
import { DropdownMenu } from "../DropdownMenu"
import { MenuItemIcon } from "../menuStyles"
import { CustomTimeoutInput } from "../CustomTimeoutInput"
import {
  formatQueryTimeout,
  QUERY_TIMEOUT_PRESETS_MS,
} from "../../utils/queryTimeout"

const SubContent = styled(DropdownMenu.SubContent)`
  max-height: var(--radix-dropdown-menu-content-available-height);
  overflow-y: auto;
`

const PresetList = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
`

type Props = {
  label: ReactNode
  onRun: (timeoutMs: number) => void
  onRunWithServerDefault?: () => void
  dataHook: string
}

export const RunWithTimeoutMenu = ({
  label,
  onRun,
  onRunWithServerDefault,
  dataHook,
}: Props) => {
  const firstItemRef = useRef<HTMLDivElement | null>(null)
  const lastItemRef = useRef<HTMLDivElement | null>(null)
  const customInputRef = useRef<HTMLInputElement>(null)
  const customButtonRef = useRef<HTMLButtonElement>(null)

  const isCustomFocused = () =>
    document.activeElement === customInputRef.current ||
    document.activeElement === customButtonRef.current

  const handlePresetPointerEvent = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (isCustomFocused()) {
      event.preventDefault()
    }
  }

  const handleContentKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.key !== "Tab") return
    event.preventDefault()
    event.stopPropagation()
    if (event.shiftKey) {
      customButtonRef.current?.focus()
    } else {
      customInputRef.current?.focus()
    }
  }

  const handlePresetKeyDown =
    (isLast: boolean) => (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowDown" && isLast) {
        event.preventDefault()
        event.stopPropagation()
        customInputRef.current?.focus()
        return
      }
      if (event.key === "Tab") {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) {
          customButtonRef.current?.focus()
        } else {
          customInputRef.current?.focus()
        }
      }
    }

  const bindEdgeRefs =
    (isFirst: boolean, isLast: boolean) => (node: HTMLDivElement | null) => {
      if (isFirst) firstItemRef.current = node
      if (isLast) lastItemRef.current = node
    }

  return (
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger aria-haspopup="dialog" data-hook={dataHook}>
        <MenuItemIcon>
          <TimerIcon size={16} />
        </MenuItemIcon>
        {label}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.Portal>
        {/* Clear the parent surface and align the first preset with its trigger. */}
        <SubContent
          role="dialog"
          aria-orientation={undefined}
          data-hook={`${dataHook}-options`}
          sideOffset={8}
          alignOffset={-9}
          collisionPadding={8}
          onKeyDown={handleContentKeyDown}
        >
          <PresetList role="menu" aria-label="Timeout presets">
            {onRunWithServerDefault && (
              <>
                <DropdownMenu.Item
                  ref={bindEdgeRefs(true, false)}
                  onSelect={onRunWithServerDefault}
                  onPointerMove={handlePresetPointerEvent}
                  onPointerLeave={handlePresetPointerEvent}
                  onKeyDown={handlePresetKeyDown(false)}
                  data-hook="run-with-timeout-server-default"
                >
                  Server default
                </DropdownMenu.Item>
                <DropdownMenu.Divider aria-hidden="true" />
              </>
            )}
            {QUERY_TIMEOUT_PRESETS_MS.map((timeoutMs, index) => {
              const isFirst = !onRunWithServerDefault && index === 0
              const isLast = index === QUERY_TIMEOUT_PRESETS_MS.length - 1
              return (
                <DropdownMenu.Item
                  key={timeoutMs}
                  ref={
                    isFirst || isLast
                      ? bindEdgeRefs(isFirst, isLast)
                      : undefined
                  }
                  onSelect={() => onRun(timeoutMs)}
                  onPointerMove={handlePresetPointerEvent}
                  onPointerLeave={handlePresetPointerEvent}
                  onKeyDown={handlePresetKeyDown(isLast)}
                  data-hook={`run-with-timeout-${timeoutMs}`}
                >
                  {formatQueryTimeout(timeoutMs)}
                </DropdownMenu.Item>
              )
            })}
          </PresetList>
          <DropdownMenu.Divider aria-hidden="true" />
          <CustomTimeoutInput
            action="Run"
            inputRef={customInputRef}
            actionButtonRef={customButtonRef}
            onApply={onRun}
            onArrowUp={() => lastItemRef.current?.focus()}
            onHome={() => firstItemRef.current?.focus()}
          />
        </SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  )
}
