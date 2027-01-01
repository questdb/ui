import { FooterMessage } from "../../../components/FooterMessage"
import React, { useState, useRef, useEffect } from "react"
import styled from "styled-components"
import {
  Box,
  Button,
  Form,
  Popover,
  Text,
  LoadingSpinner,
} from "../../../components"
import { Stop, Time } from "../../../components/icons"
import { claimEscape } from "../../../utils/escapeKey"
import { EditorRefreshIntervalTriggerButton } from "../ToolbarRefreshControls"
import { DateBoundField } from "./DateBoundField"
import { timeRangeSchema, toStoredBound } from "./rangeSchema"
import { RangeZoneNote } from "./RangeZoneNote"
import { TimePresetList, type TimePresetListHandle } from "./TimePresetList"
import {
  durationToHumanReadable,
  type DateRange,
  type DurationPreset,
  type RangeZone,
} from "./utils"

const Root = styled(Box).attrs({
  gap: "1rem",
  flexDirection: "column",
  align: "flex-start",
})`
  color: ${({ theme }) => theme.color.contentSecondary};
  width: min(58rem, calc(100vw - 1.6rem));
  max-width: 100%;
  max-height: calc(100vh - 1.6rem);
  overflow-y: auto;
  padding: 1rem 1rem 0 1rem;
`

const Cols = styled(Box).attrs({ gap: 0, align: "flex-start" })`
  width: 100%;
  min-width: 0;

  @media (max-width: 520px) {
    flex-direction: column;
    gap: 1rem;
  }
`

const DatePickers = styled(Box).attrs({
  flexDirection: "column",
  gap: "1rem",
  align: "flex-start",
})`
  width: 64%;
  flex: 1 1 64%;
  min-width: 0;
  align-self: stretch;
  padding-right: 1rem;
  padding-left: 1rem;

  form {
    width: 100%;
  }

  @media (max-width: 520px) {
    width: 100%;
    flex: 0 0 auto;
    padding-left: 0;
    padding-right: 0;
  }
`

const Preview = styled.div`
  margin-top: auto;
  width: 100%;
  min-width: 0;
  overflow-x: auto;
`

const ActionRow = styled(Box).attrs({
  flexDirection: "row",
  align: "center",
  gap: "1rem",
})`
  width: 100%;
  min-width: 0;
`

const Status = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
`

const Presets = styled.div`
  width: 36%;
  flex: 1 1 36%;
  min-width: 0;
  align-self: stretch;
  display: flex;
  flex-direction: column;
  padding: 0 0 0 1rem;
  border-left: 1px solid ${({ theme }) => theme.color.interactionNeutral};
  max-height: 36rem;

  @media (max-width: 520px) {
    width: 100%;
    flex: 0 0 auto;
    padding: 1rem 0 0 0;
    border-left: none;
    border-top: 1px solid ${({ theme }) => theme.color.interactionNeutral};
    max-height: 20rem;
  }
`

const Footer = styled(Box).attrs({
  gap: "1rem",
  align: "center",
  justifyContent: "space-between",
})`
  width: 100%;
  min-width: 0;
  flex-wrap: wrap;
  padding: 1rem 0;
  border-top: 1px solid ${({ theme }) => theme.color.interactionNeutral};
`

const FooterActions = styled(Box).attrs({ gap: "1rem", align: "center" })``

type FormValues = DateRange

type OnProgress = (message: string, committing: boolean) => void

type ApplyAction =
  | { kind: "range"; dateFrom: string; dateTo: string }
  | { kind: "clear" }

type Props = {
  dateFrom?: string
  dateTo?: string
  presets: DurationPreset[]
  zone?: RangeZone
  maxRangeSeconds?: number
  min?: Date
  renderPreview?: (dateFrom: string, dateTo: string) => React.ReactNode
  onApply: (
    dateFrom: string,
    dateTo: string,
    signal: AbortSignal,
    onProgress: OnProgress,
  ) => Promise<void> | void
  onClear?: (
    signal: AbortSignal,
    onProgress: OnProgress,
  ) => Promise<void> | void
  dataHook?: string
}

export const TimeRangePicker = ({
  dateFrom,
  dateTo,
  presets,
  zone = "browser",
  maxRangeSeconds,
  min,
  renderPreview,
  onApply,
  onClear,
  dataHook,
}: Props) => {
  const appliedRange = { dateFrom: dateFrom ?? "", dateTo: dateTo ?? "" }
  const [mainOpen, setMainOpen] = useState(false)
  const [draft, setDraft] = useState<DateRange>(appliedRange)
  const [progress, setProgress] = useState<string | null>(null)
  const [committing, setCommitting] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const operationRef = useRef<{
    controller: AbortController
    committing: boolean
    edited: boolean
  } | null>(null)
  const presetListRef = useRef<TimePresetListHandle>(null)
  const hasRange = dateFrom !== undefined && dateTo !== undefined
  const emptyDraft = draft.dateFrom === "" && draft.dateTo === ""

  const cancelApply = () => {
    operationRef.current?.controller.abort()
    operationRef.current = null
    setProgress(null)
    setCommitting(false)
  }

  const handleOpenChange = (next: boolean) => {
    if (operationRef.current?.committing) return
    if (next) {
      setDraft(appliedRange)
      setApplyError(null)
    } else {
      cancelApply()
    }
    setMainOpen(next)
  }

  const run = (
    action: ApplyAction,
    signal: AbortSignal,
    onProgress: OnProgress,
  ) => {
    switch (action.kind) {
      case "range":
        return onApply(action.dateFrom, action.dateTo, signal, onProgress)
      case "clear":
        return onClear?.(signal, onProgress)
    }
  }

  const apply = async (action: ApplyAction) => {
    if (operationRef.current) return
    const operation = {
      controller: new AbortController(),
      committing: false,
      edited: false,
    }
    operationRef.current = operation
    setApplyError(null)
    setCommitting(false)
    setProgress("Applying...")
    const onProgress = (message: string, isCommitting: boolean) => {
      if (operationRef.current !== operation) return
      operation.committing = isCommitting
      setCommitting(isCommitting)
      setProgress(message)
    }
    try {
      await run(action, operation.controller.signal, onProgress)
      if (
        !operation.controller.signal.aborted &&
        operationRef.current === operation &&
        !operation.edited
      )
        setMainOpen(false)
    } catch (error) {
      if (!operation.controller.signal.aborted)
        setApplyError(
          error instanceof Error
            ? error.message
            : "Could not update time range",
        )
    } finally {
      if (operationRef.current === operation) {
        operationRef.current = null
        setProgress(null)
        setCommitting(false)
      }
    }
  }

  const handleSubmit = async (values: FormValues) => {
    if (!values.dateFrom || !values.dateTo) return
    await apply({
      kind: "range",
      dateFrom: toStoredBound(values.dateFrom, zone),
      dateTo: toStoredBound(values.dateTo, zone),
    })
  }
  const handleClear = () => void apply({ kind: "clear" })

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) {
      claimEscape(event)
      return
    }
    if (presetListRef.current?.clearSearch(event.target)) {
      claimEscape(event)
    }
  }

  useEffect(
    () => () => {
      operationRef.current?.controller.abort()
    },
    [],
  )

  const max = new Date()
  const schema = timeRangeSchema({ maxRangeSeconds, zone })

  const datePickerProps = { min, max, zone, ...draft }
  const label = hasRange
    ? durationToHumanReadable(dateFrom, dateTo, presets, zone)
    : "Time range"

  return (
    <Popover
      open={mainOpen}
      onOpenChange={handleOpenChange}
      onEscapeKeyDown={handleEscapeKeyDown}
      trigger={
        <EditorRefreshIntervalTriggerButton
          label={label}
          title={label}
          leadingIcon={<Time size="18px" />}
          type="button"
          aria-label="Time range"
          aria-expanded={mainOpen}
          data-hook={dataHook}
        />
      }
    >
      <Root data-hook="time-range-picker">
        <Cols>
          <DatePickers>
            <Text weight={600} color="contentPrimary" size="lg">
              Absolute time range
            </Text>
            <Form
              name="dateRanges"
              onSubmit={handleSubmit}
              onChange={(values) => {
                if (operationRef.current) {
                  if (operationRef.current.committing) {
                    operationRef.current.edited = true
                  } else {
                    cancelApply()
                  }
                }
                setApplyError(null)
                setDraft({
                  dateFrom: values.dateFrom ?? "",
                  dateTo: values.dateTo ?? "",
                })
              }}
              defaultValues={appliedRange}
              validationSchema={schema}
            >
              <Box flexDirection="column" gap="1rem" align="flex-start">
                <DateBoundField
                  name="dateFrom"
                  label="From"
                  placeholder="now-1h"
                  {...datePickerProps}
                />
                <DateBoundField
                  name="dateTo"
                  label="To"
                  placeholder="now"
                  {...datePickerProps}
                />
                <ActionRow>
                  {progress !== null && !committing ? (
                    <Button
                      type="button"
                      variant="dangerGhost"
                      prefixIcon={<Stop size={14} />}
                      onClick={cancelApply}
                      data-hook="time-range-stop"
                    >
                      Stop
                    </Button>
                  ) : (
                    <Form.Submit
                      disabled={progress !== null || emptyDraft}
                      data-hook="time-range-apply"
                    >
                      Apply
                    </Form.Submit>
                  )}
                  {progress && <LoadingSpinner />}
                  <Status role="status" data-hook="time-range-status">
                    <FooterMessage
                      message={applyError ?? progress}
                      color={applyError ? "statusDanger" : "contentSecondary"}
                    />
                  </Status>
                </ActionRow>
              </Box>
            </Form>
            <Preview>{renderPreview?.(draft.dateFrom, draft.dateTo)}</Preview>
          </DatePickers>
          <Presets>
            <TimePresetList
              ref={presetListRef}
              presets={presets}
              selected={hasRange ? { dateFrom, dateTo } : null}
              disabled={progress !== null}
              onSelect={(preset) =>
                void apply({
                  kind: "range",
                  dateFrom: preset.dateFrom,
                  dateTo: preset.dateTo,
                })
              }
              dataHook="time-range-preset"
            />
          </Presets>
        </Cols>
        <Footer>
          <RangeZoneNote zone={zone} />
          <FooterActions>
            {onClear && hasRange && (
              <Button
                variant="dangerGhost"
                disabled={progress !== null}
                onClick={handleClear}
                data-hook="time-range-clear"
              >
                Clear
              </Button>
            )}
          </FooterActions>
        </Footer>
      </Root>
    </Popover>
  )
}
