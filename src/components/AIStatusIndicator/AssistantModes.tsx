import React, { useMemo, useRef, useEffect } from "react"
import styled, { css, useTheme } from "styled-components"
import { CircleDashedIcon, XIcon } from "@phosphor-icons/react"
import { CheckboxCircle, CloseCircle } from "../icons"
import { CircleNotchSpinner } from "../../scenes/Editor/Monaco/icons"
import {
  AIOperationStatus,
  type OperationHistory,
  type StatusEntry,
} from "../../providers/AIStatusProvider"
import { color } from "../../utils"
import { maxOf } from "../../utils/values"
import { Box } from "../Box"

const Container = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.8rem;
  align-items: flex-start;
  width: 100%;
  min-height: 0;
`

const ModeHeader = styled.div<{ $abort: boolean }>`
  border: 1px solid ${color("interactionNeutral")};
  border-radius: 0.4rem;
  display: flex;
  align-items: center;
  padding: 1rem 1.2rem;
  gap: 0.8rem;
  ${({ $abort }) =>
    $abort &&
    css`
      border-color: ${color("statusDanger")};
    `}
  width: 100%;
`

const ModeTitle = styled.div`
  font-weight: 500;
  font-size: 1.4rem;
  color: ${color("contentPrimary")};
  text-align: center;
  margin-right: auto;
`

const ReasoningIcon = styled.div`
  width: 1.6rem;
  height: 1.6rem;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: ${color("contentPrimary")};
`

export type SectionState =
  | "active"
  // A plan with items left that the agent still works on.
  | "ongoing"
  // The answer ended before this call did, was cut off in this step, or left
  // items of this plan.
  | "unfinished"
  // The step that marks a stopped answer.
  | "aborted"
  // A step that ended with a reason for its cancellation.
  | "cancelled"
  | "failed"
  | "completed"

export type OperationSection = {
  id: string
  type: AIOperationStatus
  state: SectionState
  operations: OperationHistory
  startTimestamp: number
}

export const SECTION_STATE_LABELS = {
  unfinished: "Not finished",
  aborted: "Cancelled",
  cancelled: "Cancelled",
  failed: "Failed",
  completed: "Completed",
}

export const SectionIcon = ({
  state,
  size,
}: {
  state: SectionState
  size: number
}) => {
  const { color } = useTheme()
  if (state === "active" || state === "ongoing")
    return <CircleNotchSpinner size={size} />
  const props = {
    size,
    role: "img",
    style: { flexShrink: 0 },
    "aria-label": SECTION_STATE_LABELS[state],
  }
  switch (state) {
    case "aborted":
      return <CloseCircle {...props} color={color.statusDanger} />
    case "failed":
      return <XIcon {...props} color={color.statusDanger} />
    case "cancelled":
    case "unfinished":
      return <CircleDashedIcon {...props} color={color.contentMuted} />
    case "completed":
      return <CheckboxCircle {...props} color={color.aiPinkStart} />
  }
}

const hasEnded = (op: StatusEntry) =>
  op.endedAt !== undefined ||
  op.args?.failed !== undefined ||
  op.args?.cancelled !== undefined

export const isOpenTool = (op: StatusEntry) =>
  op.args?.callId !== undefined && !hasEnded(op)

// Only a tool call reports its own end: any other step ends when the next one
// starts. What says that the reply was cut off is no step and ends none: the
// entry of a Stop, or the notice with the agent's reason. Splitting a history
// into blocks hides the next step, so apply this first.
export const endPrecedingSteps = (
  history: OperationHistory,
): OperationHistory => {
  const lastStep = history.findLastIndex(
    (op) =>
      op.type !== AIOperationStatus.Aborted &&
      op.transcriptBlock?.kind !== "notice",
  )
  return history.map((op, index) =>
    index >= lastStep || op.endedAt !== undefined || isOpenTool(op)
      ? op
      : { ...op, endedAt: history[index + 1].timestamp },
  )
}

export const hasFailedStep = (section: OperationSection) =>
  section.operations.some((op) => op.args?.failed !== undefined)

export const getIsExpandableSection = (section: OperationSection) => {
  if (
    hasFailedStep(section) ||
    section.operations.some((op) => op.args?.cancelled !== undefined)
  )
    return true
  return [
    AIOperationStatus.InvestigatingTable,
    AIOperationStatus.InvestigatingDocs,
    AIOperationStatus.Thinking,
    AIOperationStatus.RunningQuery,
    AIOperationStatus.ValidatingQuery,
    AIOperationStatus.UsingAgentTools,
    AIOperationStatus.Planning,
  ].includes(section.type)
}

// Tool calls run in parallel and end in any order, so a section's state comes
// from all of its steps, never from the one that started last.
const getSectionState = (
  type: AIOperationStatus,
  operations: OperationHistory,
  turn: {
    status?: AIOperationStatus | null
    isLive?: boolean
    interrupted?: boolean
    failed: boolean
  },
): SectionState => {
  if (type === AIOperationStatus.Aborted) return "aborted"
  const latest = operations[operations.length - 1]
  const openSteps = operations.filter((op) => !hasEnded(op))
  const isRunning = turn.isLive && !turn.interrupted
  if (
    isRunning &&
    openSteps.some((op) => isOpenTool(op) || type === turn.status)
  )
    return "active"

  // Only a tool call reports its own end. Without one its outcome is unknown,
  // however the answer ended.
  if (openSteps.some(isOpenTool)) return "unfinished"
  if (openSteps.length > 0 && turn.failed) return "failed"
  if (openSteps.length > 0 && turn.interrupted) return "unfinished"

  // A step that starts after another one ended supersedes it, as a retry
  // does. Parallel steps each keep their outcome.
  const outcomes = operations
    .filter(
      (op) => op === latest || (op.endedAt ?? op.timestamp) > latest.timestamp,
    )
    .map((op) => op.args)
  if (outcomes.some((args) => args?.failed !== undefined)) return "failed"
  if (outcomes.some((args) => args?.cancelled !== undefined)) return "cancelled"
  if (latest.args?.plan?.some((entry) => entry.status !== "completed"))
    return isRunning ? "ongoing" : "unfinished"
  return "completed"
}

export const buildOperationSections = (
  operationHistory: OperationHistory,
  currentStatus?: AIOperationStatus | null,
  isLive?: boolean,
  // The turn was stopped, or ended before it was done.
  interrupted = false,
  // The turn ended with an error: a step still open then did not complete.
  turnFailed = false,
): OperationSection[] => {
  const groups: OperationHistory[] = []
  for (const op of endPrecedingSteps(operationHistory)) {
    // A saved step can lack its type: an earlier build saved a failed call
    // to a tool named after an Object member, like "constructor", with the
    // inherited function as its type, which saving dropped.
    if (typeof op.type !== "string") continue
    const group = groups[groups.length - 1]
    if (group?.[0].type === op.type) group.push(op)
    else groups.push([op])
  }

  return groups.map((operations, index) => {
    const { type, timestamp } = operations[0]
    return {
      id: `section-${index}-${type}`,
      type,
      state: getSectionState(type, operations, {
        status: currentStatus,
        isLive,
        interrupted,
        failed: turnFailed,
      }),
      operations,
      startTimestamp: timestamp,
    }
  })
}

export const formatDurationMs = (ms: number): string | null => {
  if (ms <= 0) return null
  if (ms < 1000) return `${ms}ms`
  return `${Math.round(ms / 1000)}s`
}

export const getSectionDuration = (
  section: OperationSection,
  nextSection: OperationSection | undefined,
  fallbackEndTimestamp?: number,
): string | null => {
  if (
    section.state === "active" ||
    section.state === "aborted" ||
    // A plan is a list, not work that takes time.
    section.type === AIOperationStatus.Planning ||
    // When a tool that never reported its end stopped is unknown.
    section.operations.some(isOpenTool)
  )
    return null
  // Steps that reported their ends show their own time; the time until the
  // next step is the model's, not the tool's.
  const ends = section.operations.map((op) => op.endedAt)
  const endTimestamp = ends.every((end): end is number => end !== undefined)
    ? maxOf(ends)
    : (nextSection?.startTimestamp ?? fallbackEndTimestamp)
  if (!endTimestamp) return null
  return formatDurationMs(endTimestamp - section.startTimestamp)
}

const DurationText = styled.span`
  font-size: 1.2rem;
  font-family: ${({ theme }) => theme.fontMonospace};
  color: ${color("contentMuted")};
  font-weight: 400;
  flex-shrink: 0;
`

type AssistantModesProps = {
  operationHistory: OperationHistory
  status?: AIOperationStatus | null
  isLive?: boolean
  interrupted?: boolean
  turnFailed?: boolean
  onScrollNeeded?: () => void
}

export const AssistantModes: React.FC<AssistantModesProps> = ({
  operationHistory,
  status,
  isLive = false,
  interrupted = false,
  turnFailed = false,
  onScrollNeeded,
}) => {
  const prevSectionCountRef = useRef(0)

  const operationSections = useMemo(
    () =>
      buildOperationSections(
        operationHistory,
        status,
        isLive,
        interrupted,
        turnFailed,
      ),
    [operationHistory, status, isLive, interrupted, turnFailed],
  )

  useEffect(() => {
    if (isLive && operationSections.length > prevSectionCountRef.current) {
      onScrollNeeded?.()
    }
    prevSectionCountRef.current = operationSections.length
  }, [operationSections, isLive, onScrollNeeded])

  if (operationHistory.length === 0) {
    return null
  }

  return (
    <Container data-hook="assistant-modes-container">
      {operationSections.map((section, index) => {
        const nextSection: OperationSection | undefined =
          operationSections[index + 1]
        const sectionDuration = getSectionDuration(section, nextSection)

        return (
          <ModeHeader
            key={section.id}
            $abort={section.state === "aborted"}
            data-hook={`assistant-mode-${section.type.toLowerCase().replace(/\s+/g, "-")}`}
          >
            <ReasoningIcon>
              <SectionIcon state={section.state} size={16} />
            </ReasoningIcon>

            <Box align="flex-end" gap="0.3rem">
              <ModeTitle>{section.type}</ModeTitle>
              {sectionDuration && (
                <DurationText>({sectionDuration})</DurationText>
              )}
            </Box>
          </ModeHeader>
        )
      })}
    </Container>
  )
}
