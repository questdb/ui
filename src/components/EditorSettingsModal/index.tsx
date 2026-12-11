import React, { ReactNode, useRef, useState } from "react"
import styled from "styled-components"
import { Dialog } from "../Dialog"
import { Overlay } from "../Overlay"
import { ForwardRef } from "../ForwardRef"
import { Text } from "../Text"
import { Button } from "../Button"
import { SelectMenuControl } from "../SelectMenu"
import { Input } from "../Input"
import { Switch } from "../Switch"
import { useLocalStorage } from "../../providers/LocalStorageProvider"
import type { RunWithSelectionMode } from "../../providers/LocalStorageProvider/types"
import {
  isMaxColumnWidthDraftValid,
  parseMaxColumnWidth,
} from "../../providers/LocalStorageProvider/utils"
import { MAX_COLUMN_WIDTH_BOUNDS } from "../ResultGrid/dimensions"
import { StoreKey } from "../../utils/localStorage/types"
import {
  getDefaultQueryTimeoutMs,
  setDefaultQueryTimeoutMs,
} from "../../utils/queryTimeout"
import { DefaultQueryTimeoutField } from "./DefaultQueryTimeoutField"
import {
  draftFromDefaultQueryTimeout,
  resolveDefaultQueryTimeoutDraft,
} from "./defaultQueryTimeoutDraft"

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const StyledContent = styled(Dialog.Content).attrs({
  maxwidth: "48rem",
})`
  display: flex;
  flex-direction: column;
`

const Form = styled.form`
  display: contents;
`

const Body = styled.div`
  display: flex;
  flex-direction: column;
  gap: 2rem;
  padding: 2rem;
`

const ItemRow = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 2rem;
`

const ItemText = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
`

const ItemControl = styled.div`
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-shrink: 0;
`

const WidthField = styled.div`
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.4rem;
`

const WidthInputRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.6rem;
`

const WidthInput = styled(Input)`
  width: 9rem;
  flex: 0 0 auto;
  text-align: right;
`

const ModeSelectField = styled.div`
  width: 16rem;
`

const RUN_WITH_SELECTION_OPTIONS: {
  label: string
  value: RunWithSelectionMode
  description: string
  dataHook: string
}[] = [
  {
    label: "Partial queries",
    value: "partial",
    description: "Selecting part of a query runs only that part.",
    dataHook: "run-with-selection-partial",
  },
  {
    label: "Complete queries",
    value: "complete",
    description: "Selecting part of a query runs the whole query.",
    dataHook: "run-with-selection-complete",
  },
  {
    label: "Off",
    value: "off",
    description: "The selection is ignored. The query at the cursor runs.",
    dataHook: "run-with-selection-off",
  },
]

type SettingRowProps = {
  label: string
  description: string
  controlId: string
  children: ReactNode
}

const settingDescriptionId = (controlId: string) => `${controlId}-description`

const SettingRow = ({
  label,
  description,
  controlId,
  children,
}: SettingRowProps) => (
  <ItemRow>
    <ItemText>
      <Text
        color="contentPrimary"
        lineHeight="1"
        type="label"
        htmlFor={controlId}
      >
        {label}
      </Text>
      <div id={settingDescriptionId(controlId)}>
        <Text color="contentSecondary" size="xs">
          {description}
        </Text>
      </div>
    </ItemText>
    <ItemControl>{children}</ItemControl>
  </ItemRow>
)

const RUN_WITH_SELECTION_ID = "editor-settings-run-with-selection"
const DEFAULT_QUERY_TIMEOUT_ID = "editor-settings-default-query-timeout"
const CAPITALIZE_KEYWORDS_ID = "editor-settings-capitalize-keywords"
const MAX_COLUMN_WIDTH_ID = "editor-settings-max-column-width"
const MAX_COLUMN_WIDTH_ERROR_ID = `${MAX_COLUMN_WIDTH_ID}-error`

const EditorSettingsForm = ({ onClose }: { onClose: () => void }) => {
  const {
    runWithSelectionMode,
    capitalizeKeywordsOnFormat,
    maxColumnWidth,
    updateSettings,
  } = useLocalStorage()
  const [runWithSelectionModeDraft, setRunWithSelectionModeDraft] =
    useState(runWithSelectionMode)
  const [capitalizeKeywordsDraft, setCapitalizeKeywordsDraft] = useState(
    capitalizeKeywordsOnFormat,
  )
  const [maxColumnWidthDraft, setMaxColumnWidthDraft] = useState(
    maxColumnWidth === "auto" ? "" : String(maxColumnWidth),
  )
  const [maxColumnWidthError, setMaxColumnWidthError] = useState(false)
  const [queryTimeoutDraft, setQueryTimeoutDraft] = useState(() =>
    draftFromDefaultQueryTimeout(getDefaultQueryTimeoutMs()),
  )
  const [queryTimeoutError, setQueryTimeoutError] = useState(false)
  const widthInputRef = useRef<HTMLInputElement>(null)
  const queryTimeoutInputRef = useRef<HTMLInputElement>(null)

  const handleSave = () => {
    const queryTimeout = resolveDefaultQueryTimeoutDraft(queryTimeoutDraft)
    if (!queryTimeout.valid) {
      setQueryTimeoutError(true)
      queryTimeoutInputRef.current?.focus()
      return
    }
    if (!isMaxColumnWidthDraftValid(maxColumnWidthDraft)) {
      setMaxColumnWidthError(true)
      widthInputRef.current?.focus()
      return
    }
    setDefaultQueryTimeoutMs(queryTimeout.timeoutMs)
    updateSettings(StoreKey.RUN_WITH_SELECTION, runWithSelectionModeDraft)
    updateSettings(
      StoreKey.CAPITALIZE_KEYWORDS_ON_FORMAT,
      capitalizeKeywordsDraft,
    )
    updateSettings(
      StoreKey.MAX_COLUMN_WIDTH,
      parseMaxColumnWidth(maxColumnWidthDraft),
    )
    onClose()
  }

  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault()
        handleSave()
      }}
    >
      <Body>
        <SettingRow
          label="Run with selection"
          description="Controls how run actions apply your text selection."
          controlId={RUN_WITH_SELECTION_ID}
        >
          <ModeSelectField>
            <SelectMenuControl
              id={RUN_WITH_SELECTION_ID}
              name="run-with-selection-mode"
              ariaLabel="Run with selection"
              ariaDescribedBy={settingDescriptionId(RUN_WITH_SELECTION_ID)}
              dataHook={RUN_WITH_SELECTION_ID}
              value={runWithSelectionModeDraft}
              onValueChange={(value) =>
                setRunWithSelectionModeDraft(value as RunWithSelectionMode)
              }
              options={RUN_WITH_SELECTION_OPTIONS}
            />
          </ModeSelectField>
        </SettingRow>
        <SettingRow
          label="Default query timeout"
          description="Applies to queries you run from the editor. Resets when you reload the page."
          controlId={DEFAULT_QUERY_TIMEOUT_ID}
        >
          <DefaultQueryTimeoutField
            id={DEFAULT_QUERY_TIMEOUT_ID}
            descriptionId={settingDescriptionId(DEFAULT_QUERY_TIMEOUT_ID)}
            draft={queryTimeoutDraft}
            invalid={queryTimeoutError}
            customInputRef={queryTimeoutInputRef}
            onChange={(draft) => {
              setQueryTimeoutDraft(draft)
              setQueryTimeoutError(false)
            }}
          />
        </SettingRow>
        <SettingRow
          label="Capitalize keywords on format"
          description="Formatting SQL writes keywords in uppercase."
          controlId={CAPITALIZE_KEYWORDS_ID}
        >
          <Switch
            id={CAPITALIZE_KEYWORDS_ID}
            checked={capitalizeKeywordsDraft}
            onChange={setCapitalizeKeywordsDraft}
            dataHook={CAPITALIZE_KEYWORDS_ID}
            ariaDescribedBy={settingDescriptionId(CAPITALIZE_KEYWORDS_ID)}
          />
        </SettingRow>
        <SettingRow
          label="Maximum column width (px)"
          description="Leave empty to size fully automatically. Drag to resize any time."
          controlId={MAX_COLUMN_WIDTH_ID}
        >
          <WidthField>
            <WidthInputRow>
              <WidthInput
                ref={widthInputRef}
                id={MAX_COLUMN_WIDTH_ID}
                value={maxColumnWidthDraft}
                onChange={(event) => {
                  setMaxColumnWidthDraft(event.target.value)
                  setMaxColumnWidthError(false)
                }}
                placeholder="Auto"
                inputMode="numeric"
                variant={maxColumnWidthError ? "error" : undefined}
                aria-invalid={maxColumnWidthError}
                aria-describedby={
                  maxColumnWidthError
                    ? `${settingDescriptionId(
                        MAX_COLUMN_WIDTH_ID,
                      )} ${MAX_COLUMN_WIDTH_ERROR_ID}`
                    : settingDescriptionId(MAX_COLUMN_WIDTH_ID)
                }
                data-hook={MAX_COLUMN_WIDTH_ID}
              />
              <Text color="contentSecondary" size="sm">
                px
              </Text>
            </WidthInputRow>
            {maxColumnWidthError && (
              <div
                id={MAX_COLUMN_WIDTH_ERROR_ID}
                role="alert"
                data-hook={MAX_COLUMN_WIDTH_ERROR_ID}
              >
                <Text color="statusDanger" size="sm">
                  Must be a number between {MAX_COLUMN_WIDTH_BOUNDS.min} and{" "}
                  {MAX_COLUMN_WIDTH_BOUNDS.max}
                </Text>
              </div>
            )}
          </WidthField>
        </SettingRow>
      </Body>
      <Dialog.ActionButtons>
        <Button
          variant="secondary"
          type="button"
          onClick={onClose}
          dataHook="editor-settings-cancel"
        >
          Cancel
        </Button>
        <Button variant="primary" type="submit" dataHook="editor-settings-save">
          Save
        </Button>
      </Dialog.ActionButtons>
    </Form>
  )
}

export const EditorSettingsModal = ({ open, onOpenChange }: Props) => (
  <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <ForwardRef>
        <Overlay primitive={Dialog.Overlay} />
      </ForwardRef>
      <StyledContent
        data-hook="editor-settings-modal"
        aria-describedby={undefined}
      >
        <Dialog.Title>Editor settings</Dialog.Title>
        <EditorSettingsForm onClose={() => onOpenChange(false)} />
      </StyledContent>
    </Dialog.Portal>
  </Dialog.Root>
)
