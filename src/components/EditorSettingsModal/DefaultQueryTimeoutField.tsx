import React, { useState } from "react"
import styled from "styled-components"
import { SelectMenu, SelectMenuControl } from "../SelectMenu"
import { CustomTimeoutInput } from "../CustomTimeoutInput"
import {
  formatQueryTimeout,
  QUERY_TIMEOUT_PRESETS_MS,
  SERVER_DEFAULT_TIMEOUT,
} from "../../utils/queryTimeout"

const Field = styled.div`
  width: 16rem;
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
  const [open, setOpen] = useState(false)
  const timeouts =
    value === undefined || QUERY_TIMEOUT_PRESETS_MS.includes(value)
      ? QUERY_TIMEOUT_PRESETS_MS
      : [...QUERY_TIMEOUT_PRESETS_MS, value]

  return (
    <Field>
      <SelectMenuControl
        id={id}
        name="default-query-timeout"
        ariaLabel="Query timeout"
        ariaDescribedBy={descriptionId}
        dataHook={id}
        open={open}
        onOpenChange={setOpen}
        value={value === undefined ? SERVER_DEFAULT_TIMEOUT : String(value)}
        onValueChange={(choice) =>
          onChange(
            choice === SERVER_DEFAULT_TIMEOUT ? undefined : Number(choice),
          )
        }
        options={[
          {
            label: "Server default",
            value: SERVER_DEFAULT_TIMEOUT,
            dataHook: "default-query-timeout-server-default",
          },
          ...timeouts.map((ms) => ({
            label: formatQueryTimeout(ms),
            value: String(ms),
            dataHook: `default-query-timeout-${ms}`,
          })),
        ]}
        menuFooter={
          <>
            <SelectMenu.Divider />
            <CustomTimeoutInput
              action="Set"
              onApply={(ms) => {
                onChange(ms)
                setOpen(false)
              }}
            />
          </>
        }
      />
    </Field>
  )
}
