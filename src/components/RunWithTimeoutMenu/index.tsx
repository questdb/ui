import React, { ReactNode } from "react"
import { TimerIcon } from "@phosphor-icons/react"
import { DropdownMenu } from "../DropdownMenu"
import { MenuItemIcon } from "../menuStyles"
import { CustomTimeoutInput } from "./CustomTimeoutInput"
import {
  formatQueryTimeout,
  QUERY_TIMEOUT_PRESETS_MS,
} from "../../utils/queryTimeout"

type Props = {
  label: ReactNode
  onRun: (timeoutMs: number) => void
  onRunWithServerDefault?: () => void
  dataHook: string
  disabled?: boolean
}

export const RunWithTimeoutMenu = ({
  label,
  onRun,
  onRunWithServerDefault,
  dataHook,
  disabled,
}: Props) => (
  <DropdownMenu.Sub>
    <DropdownMenu.SubTrigger data-hook={dataHook} disabled={disabled}>
      <MenuItemIcon>
        <TimerIcon size={16} />
      </MenuItemIcon>
      {label}
    </DropdownMenu.SubTrigger>
    <DropdownMenu.Portal>
      <DropdownMenu.SubContent data-hook={`${dataHook}-options`}>
        {onRunWithServerDefault && (
          <>
            <DropdownMenu.Item
              onSelect={onRunWithServerDefault}
              data-hook="run-with-timeout-server-default"
            >
              Server default
            </DropdownMenu.Item>
            <DropdownMenu.Divider />
          </>
        )}
        {QUERY_TIMEOUT_PRESETS_MS.map((timeoutMs) => (
          <DropdownMenu.Item
            key={timeoutMs}
            onSelect={() => onRun(timeoutMs)}
            data-hook={`run-with-timeout-${timeoutMs}`}
          >
            {formatQueryTimeout(timeoutMs)}
          </DropdownMenu.Item>
        ))}
        <DropdownMenu.Divider />
        <CustomTimeoutInput onRun={onRun} />
      </DropdownMenu.SubContent>
    </DropdownMenu.Portal>
  </DropdownMenu.Sub>
)
