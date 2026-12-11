import React, { type Ref } from "react"
import styled from "styled-components"
import { SelectMenuControl } from "../SelectMenu"
import { Input } from "../Input"
import { Text } from "../Text"
import {
  formatQueryTimeout,
  MAX_QUERY_TIMEOUT_MS,
  MIN_QUERY_TIMEOUT_MS,
  QUERY_TIMEOUT_PRESETS_MS,
  SERVER_DEFAULT_TIMEOUT,
} from "../../utils/queryTimeout"
import {
  CUSTOM_TIMEOUT,
  type DefaultQueryTimeoutDraft,
} from "./defaultQueryTimeoutDraft"

const Field = styled.div`
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.6rem;
  width: 16rem;
`

const CustomRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.6rem;
`

const CustomInput = styled(Input)`
  width: 13rem;
  flex: 0 0 auto;
  text-align: right;
`

const TIMEOUT_OPTIONS = [
  {
    label: "Server default",
    value: SERVER_DEFAULT_TIMEOUT,
    dataHook: "default-query-timeout-server-default",
  },
  ...QUERY_TIMEOUT_PRESETS_MS.map((timeoutMs) => ({
    label: formatQueryTimeout(timeoutMs),
    value: String(timeoutMs),
    dataHook: `default-query-timeout-${timeoutMs}`,
  })),
  {
    label: "Custom",
    value: CUSTOM_TIMEOUT,
    dataHook: "default-query-timeout-custom",
  },
]

type Props = {
  id: string
  descriptionId: string
  draft: DefaultQueryTimeoutDraft
  invalid: boolean
  customInputRef: Ref<HTMLInputElement>
  onChange: (draft: DefaultQueryTimeoutDraft) => void
}

export const DefaultQueryTimeoutField = ({
  id,
  descriptionId,
  draft,
  invalid,
  customInputRef,
  onChange,
}: Props) => {
  const errorId = `${id}-error`
  return (
    <Field>
      <SelectMenuControl
        id={id}
        name="default-query-timeout"
        ariaLabel="Default query timeout"
        ariaDescribedBy={descriptionId}
        dataHook={id}
        value={draft.choice}
        onValueChange={(choice) => onChange({ ...draft, choice })}
        options={TIMEOUT_OPTIONS}
      />
      {draft.choice === CUSTOM_TIMEOUT && (
        <CustomRow>
          <CustomInput
            ref={customInputRef}
            value={draft.customText}
            onChange={(event) =>
              onChange({ ...draft, customText: event.target.value })
            }
            placeholder="Milliseconds"
            aria-label="Custom default query timeout in milliseconds"
            inputMode="numeric"
            variant={invalid ? "error" : undefined}
            aria-invalid={invalid}
            aria-describedby={invalid ? errorId : descriptionId}
            data-hook={`${id}-custom-input`}
          />
          <Text color="contentSecondary" size="sm">
            ms
          </Text>
        </CustomRow>
      )}
      {invalid && (
        <div id={errorId} role="alert" data-hook={errorId}>
          <Text color="statusDanger" size="sm">
            Must be a whole number between {MIN_QUERY_TIMEOUT_MS} and{" "}
            {MAX_QUERY_TIMEOUT_MS}
          </Text>
        </div>
      )}
    </Field>
  )
}
