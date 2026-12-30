import React, { ReactNode, useRef, useState } from "react"
import { TimerIcon } from "@phosphor-icons/react"
import styled, { css } from "styled-components"
import { DropdownMenu } from "../DropdownMenu"
import { MenuItemIcon } from "../menuStyles"
import { CustomTimeoutInput } from "../CustomTimeoutInput"
import {
  formatQueryTimeout,
  QUERY_TIMEOUT_PRESETS_MS,
  SERVER_DEFAULT_TIMEOUT,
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

const PresetItem = styled(DropdownMenu.Item)<{ $hovered?: boolean }>`
  ${({ $hovered, theme }) =>
    $hovered &&
    css`
      background: ${theme.color.interactionHover};
    `}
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
  const [hoveredPreset, setHoveredPreset] = useState<string | null>(null)
  const firstItemRef = useRef<HTMLDivElement | null>(null)
  const lastItemRef = useRef<HTMLDivElement | null>(null)
  const customInputRef = useRef<HTMLInputElement>(null)
  const customButtonRef = useRef<HTMLButtonElement>(null)

  const isCustomFocused = () =>
    document.activeElement === customInputRef.current ||
    document.activeElement === customButtonRef.current

  const handlePresetPointerMove =
    (presetKey: string) => (event: React.PointerEvent<HTMLDivElement>) => {
      if (!isCustomFocused()) return
      event.preventDefault()
      if (event.pointerType !== "touch" && hoveredPreset !== presetKey) {
        setHoveredPreset(presetKey)
      }
    }

  const handlePresetPointerLeave =
    (presetKey: string) => (event: React.PointerEvent<HTMLDivElement>) => {
      if (!isCustomFocused()) return
      event.preventDefault()
      if (hoveredPreset === presetKey) {
        setHoveredPreset(null)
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
    <DropdownMenu.Sub
      onOpenChange={(open) => {
        if (!open) setHoveredPreset(null)
      }}
    >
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
                <PresetItem
                  ref={bindEdgeRefs(true, false)}
                  $hovered={hoveredPreset === SERVER_DEFAULT_TIMEOUT}
                  onSelect={onRunWithServerDefault}
                  onFocus={() => setHoveredPreset(null)}
                  onPointerMove={handlePresetPointerMove(
                    SERVER_DEFAULT_TIMEOUT,
                  )}
                  onPointerLeave={handlePresetPointerLeave(
                    SERVER_DEFAULT_TIMEOUT,
                  )}
                  onKeyDown={handlePresetKeyDown(false)}
                  data-hook="run-with-timeout-server-default"
                >
                  Server default
                </PresetItem>
                <DropdownMenu.Divider aria-hidden="true" />
              </>
            )}
            {QUERY_TIMEOUT_PRESETS_MS.map((timeoutMs, index) => {
              const presetKey = String(timeoutMs)
              const isFirst = !onRunWithServerDefault && index === 0
              const isLast = index === QUERY_TIMEOUT_PRESETS_MS.length - 1
              return (
                <PresetItem
                  key={timeoutMs}
                  ref={
                    isFirst || isLast
                      ? bindEdgeRefs(isFirst, isLast)
                      : undefined
                  }
                  $hovered={hoveredPreset === presetKey}
                  onSelect={() => onRun(timeoutMs)}
                  onFocus={() => setHoveredPreset(null)}
                  onPointerMove={handlePresetPointerMove(presetKey)}
                  onPointerLeave={handlePresetPointerLeave(presetKey)}
                  onKeyDown={handlePresetKeyDown(isLast)}
                  data-hook={`run-with-timeout-${timeoutMs}`}
                >
                  {formatQueryTimeout(timeoutMs)}
                </PresetItem>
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
