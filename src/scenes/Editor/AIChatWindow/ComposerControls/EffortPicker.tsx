import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import styled from "styled-components"
import * as RadixDropdownMenu from "@radix-ui/react-dropdown-menu"
import { SelectMenu } from "../../../../components/SelectMenu"
import { ComposerTrigger } from "./ComposerTrigger"
import { EFFORT_PENDING_TEXT, type EffortControl } from "./modelOptions"

const Prefix = styled.span`
  color: ${({ theme }) => theme.color.contentMuted};
`

type EffortPickerProps = {
  control: EffortControl
  disabled: boolean
  onChange: (value: string) => void
  // Each new value opens the picker, as /effort does.
  openSignal?: number | null
  // Takes focus once a level is chosen, or the picker /effort opened closes.
  onDone?: () => void
}

export const EffortPicker = ({
  control,
  disabled,
  onChange,
  openSignal = null,
  onDone,
}: EffortPickerProps) => {
  const [open, setOpen] = useState(false)
  // Whether closing hands focus to onDone rather than back to the trigger.
  const handsOff = useRef(false)
  const changeOpen = (next: boolean) => {
    if (next && disabled) return
    if (next) handsOff.current = false
    setOpen(next)
  }
  useLayoutEffect(() => {
    if (!disabled) return
    // A reply closing the menu must not redirect focus back to the composer.
    handsOff.current = false
    setOpen(false)
  }, [disabled])
  useEffect(() => {
    if (openSignal === null || disabled) return
    changeOpen(true)
    handsOff.current = true
    // Only a new request opens it.
  }, [openSignal])
  const isOpen = open && !disabled
  if (control.onRequest && !isOpen) return null
  const { choices } = control
  const current =
    control.current === null
      ? undefined
      : (choices.find((choice) => choice.value === control.current) ??
        choices.at(0))
  const label = current?.label ?? "Pending"
  return (
    <SelectMenu.Root open={isOpen} onOpenChange={changeOpen}>
      <RadixDropdownMenu.Trigger asChild>
        <ComposerTrigger
          label={
            <>
              <Prefix>Effort</Prefix> {label}
            </>
          }
          aria-label={`Effort: ${label}`}
          disabled={disabled}
          data-hook="chat-effort-picker"
        />
      </RadixDropdownMenu.Trigger>
      <SelectMenu.Portal>
        <SelectMenu.Content
          side="top"
          align="start"
          sideOffset={6}
          minWidth="16rem"
          data-hook="chat-effort-picker-menu"
          onInteractOutside={() => {
            // Leave focus on the outside control, even for a slash-opened menu.
            handsOff.current = false
          }}
          onCloseAutoFocus={(event) => {
            if (!handsOff.current || !onDone) return
            event.preventDefault()
            onDone()
          }}
        >
          <SelectMenu.RadioGroup
            value={current?.value ?? ""}
            onValueChange={(value) => {
              if (disabled) return
              handsOff.current = true
              onChange(value)
            }}
          >
            {choices.length === 0 && (
              <SelectMenu.Item value="pending" disabled>
                {control.pendingText ?? EFFORT_PENDING_TEXT}
              </SelectMenu.Item>
            )}
            {choices.map((choice) => (
              <SelectMenu.Item key={choice.value} value={choice.value}>
                {choice.label}
              </SelectMenu.Item>
            ))}
          </SelectMenu.RadioGroup>
        </SelectMenu.Content>
      </SelectMenu.Portal>
    </SelectMenu.Root>
  )
}
