import React, { useMemo, useRef, useEffect } from "react"
import styled, { css, useTheme } from "styled-components"
import { CircleDashedIcon, XIcon } from "@phosphor-icons/react"
import { CheckboxCircle, CloseCircle } from "../icons"
import { CircleNotchSpinner } from "../../scenes/Editor/Monaco/icons"
import {
  AIOperationStatus,
  type StatusArgs,
  type OperationHistory,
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

export type OperationSection = {
  id: string
  type: AIOperationStatus
  active: boolean
  operations: Array<{
    type: AIOperationStatus
    args?: StatusArgs
    content?: string
    endedAt?: number
  }>
  abort: boolean
  // The section's latest step failed.
  failed: boolean
  interrupted: boolean
  // A plan is done once every item is: until then it spins while the agent
  // works, and shows open if the answer ended before it.
  planState?: "done" | "running" | "open"
  startTimestamp: number
  // When the last of its steps' tools finished, once all of them have.
  endedAt?: number
}

export const SectionIcon = ({
  section,
  size,
}: {
  section: OperationSection
  size: number
}) => {
  const { color } = useTheme()
  const props = { size, role: "img", style: { flexShrink: 0 } }
  if (section.active || section.planState === "running")
    return <CircleNotchSpinner size={size} />
  if (section.abort)
    return (
      <CloseCircle
        {...props}
        color={color.statusDanger}
        aria-label="Cancelled"
      />
    )
  if (section.failed)
    return <XIcon {...props} color={color.statusDanger} aria-label="Failed" />
  if (section.interrupted || section.planState === "open")
    return (
      <CircleDashedIcon
        {...props}
        color={color.contentMuted}
        aria-label={section.interrupted ? "Interrupted" : "Not finished"}
      />
    )
  return (
    <CheckboxCircle
      {...props}
      color={color.aiPinkStart}
      aria-label="Completed"
    />
  )
}

export const isOpenTool = (op: OperationSection["operations"][number]) =>
  op.args?.callId !== undefined &&
  op.endedAt === undefined &&
  op.args.failed === undefined &&
  op.args.cancelled === undefined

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

export const buildOperationSections = (
  operationHistory: OperationHistory,
  currentStatus?: AIOperationStatus | null,
  isLive?: boolean,
  interrupted = isLive && currentStatus === AIOperationStatus.Aborted,
  // The turn ended with an error: the step it was in did not complete.
  turnFailed = false,
): OperationSection[] => {
  const sections: OperationSection[] = []
  let currentSection: OperationSection | null = null

  for (const op of operationHistory) {
    // A saved step can lack its type: an earlier build saved a failed call
    // to a tool named after an Object member, like "constructor", with the
    // inherited function as its type, which saving dropped.
    if (typeof op.type !== "string") continue
    const sectionType = op.type
    if (!currentSection || currentSection.type !== sectionType) {
      currentSection = {
        id: `section-${sections.length}-${sectionType}`,
        type: sectionType,
        active: false,
        abort: sectionType === AIOperationStatus.Aborted,
        failed: false,
        interrupted: false,
        operations: [op],
        startTimestamp: op.timestamp,
      }
      sections.push(currentSection)
    } else {
      currentSection.operations.push(op)
    }
  }

  for (const section of sections) {
    const latest = section.operations.at(-1)
    section.failed = latest?.args?.failed !== undefined
    section.interrupted =
      latest?.args?.cancelled !== undefined ||
      (!!interrupted && section.operations.some(isOpenTool))
    const ends = section.operations.map((op) => op.endedAt)
    if (ends.every((end): end is number => end !== undefined)) {
      section.endedAt = maxOf(ends)
    }
    if (section.type === AIOperationStatus.Planning) {
      section.planState = (latest?.args?.plan ?? []).every(
        (entry) => entry.status === "completed",
      )
        ? "done"
        : isLive && !interrupted
          ? "running"
          : "open"
    }
  }

  // A failed or finished step has ended, even while its status is still the
  // latest.
  const lastSection = sections[sections.length - 1]
  if (
    isLive &&
    lastSection &&
    lastSection.type === currentStatus &&
    !lastSection.failed &&
    !lastSection.interrupted &&
    lastSection.endedAt === undefined
  ) {
    lastSection.active = true
  }
  if (turnFailed && lastSection && lastSection.endedAt === undefined) {
    lastSection.failed = true
  }
  if (lastSection && lastSection.type === AIOperationStatus.Aborted) {
    lastSection.active = false
  }

  return sections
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
    section.active ||
    section.abort ||
    (section.interrupted && section.endedAt === undefined)
  )
    return null
  // A plan is a list, not work that takes time.
  if (section.type === AIOperationStatus.Planning) return null
  // A step that reported its end shows its own time; the time until the next
  // step is the model's, not the tool's.
  const endTimestamp =
    section.endedAt ?? nextSection?.startTimestamp ?? fallbackEndTimestamp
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
  turnFailed?: boolean
  onScrollNeeded?: () => void
}

export const AssistantModes: React.FC<AssistantModesProps> = ({
  operationHistory,
  status,
  isLive = false,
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
        undefined,
        turnFailed,
      ),
    [operationHistory, status, isLive, turnFailed],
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
            $abort={section.abort}
            data-hook={`assistant-mode-${section.type.toLowerCase().replace(/\s+/g, "-")}`}
          >
            <ReasoningIcon>
              <SectionIcon section={section} size={16} />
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
