import React from "react"
import styled from "styled-components"
import { InfoIcon } from "@phosphor-icons/react"
import {
  Input,
  SegmentedControl,
  SegmentedControlButton,
  SelectMenuControl,
  Text,
  TextArea,
} from "../../../../../components"
import type {
  DeclareEntry,
  ListVariable,
  NotebookVariable,
  TimeRange,
} from "../../../../../store/notebook"
import { stripLeadingAt } from "../../declareUtils"
import type { VariableScope } from "../scope"
import { isQueryList } from "../options/fetchVariableOptions"
import type { VariableOptionsState } from "../useVariableOptions"
import {
  NAME_PROBLEMS,
  PROBLEM_MESSAGES,
  type DraftProblem,
  type VariableDraft,
} from "../variableDrafts"
import { CustomListForm } from "./CustomListForm"
import { ExpressionForm } from "./ExpressionForm"
import { Field, FieldRow, Fields, MonoInput } from "./Field"
import { QueryListForm } from "./QueryListForm"
import { TextForm } from "./TextForm"
import {
  SCOPE_OPTIONS,
  TYPE_OPTIONS,
  variableTypeOf,
  withListSource,
  withVariableType,
  type ListSourceType,
  type VariableType,
} from "./variableTypes"

const NameRow = styled.div`
  position: relative;
`

const At = styled.span`
  position: absolute;
  left: 1rem;
  top: 50%;
  transform: translateY(-50%);
  font-family: ${({ theme }) => theme.fontMonospace};
  color: ${({ theme }) => theme.color.editorSyntaxConstant};
  font-size: 1.4rem;
  font-style: italic;
  line-height: 1;
  pointer-events: none;
  user-select: none;
`

const NameInput = styled(MonoInput)`
  width: 100%;
  padding-left: 1.8rem;
  color: ${({ theme }) => theme.color.editorSyntaxConstant};
  font-style: italic;
`

const DescriptionArea = styled(TextArea)`
  height: 3.4rem;
  min-height: 3.4rem;
  padding: 0.7rem 1rem;
  line-height: 1.4;
`

const Problem = styled(Text).attrs({ size: "sm", color: "statusDanger" })``

const InfoNotice = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 0.8rem;
  padding: 1rem 1.2rem;
  border-radius: 0.4rem;
  background: ${({ theme }) => theme.color.statusInfoSurface};
  color: ${({ theme }) => theme.color.contentPrimary};
  font-size: 1.3rem;
  line-height: 1.45;

  & > svg {
    flex-shrink: 0;
    margin-top: 0.15rem;
    color: ${({ theme }) => theme.color.statusInfo};
  }
`

const Divider = styled.div`
  height: 1px;
  background: ${({ theme }) => theme.color.borderSubtle};
`

const SourceToggle = styled(SegmentedControl)`
  background: ${({ theme }) => theme.color.controlTrack};
  align-self: flex-start;
`

type Props = {
  draft: VariableDraft
  problem: DraftProblem | null
  serverError: string | undefined
  waitingNotice: string | null
  entriesAbove: DeclareEntry[]
  variablesAbove: NotebookVariable[]
  timeRange: TimeRange | undefined
  savedOptions: VariableOptionsState | undefined
  onChange: (variable: NotebookVariable) => void
  onScopeChange: (scope: VariableScope) => void
}

type TypeFormProps = Omit<
  Props,
  "draft" | "serverError" | "waitingNotice" | "onScopeChange"
> & {
  variable: NotebookVariable
}

const ListSourceField = ({
  variable,
  onChange,
}: {
  variable: ListVariable
  onChange: (variable: ListVariable) => void
}) => {
  const current = variable.source.type
  const segment = (source: ListSourceType, label: string) => (
    <SegmentedControlButton
      type="button"
      $size="md"
      $active={current === source}
      $activeTone="neutral"
      aria-pressed={current === source}
      onClick={() => onChange(withListSource(variable, source))}
      data-hook={`variable-source-${source}`}
    >
      {label}
    </SegmentedControlButton>
  )
  return (
    <Field label="Values from">
      <SourceToggle role="group" aria-label="Values from">
        {segment("query", "Query")}
        {segment("custom", "Custom values")}
      </SourceToggle>
    </Field>
  )
}

const TypeForm = ({
  variable,
  problem,
  entriesAbove,
  variablesAbove,
  timeRange,
  savedOptions,
  onChange,
}: TypeFormProps) => {
  switch (variable.kind) {
    case "expression":
      return (
        <ExpressionForm
          variable={variable}
          invalid={problem === "emptyValue" || problem === "invalidShape"}
          onChange={onChange}
        />
      )
    case "text":
      return (
        <TextForm
          variable={variable}
          invalid={problem === "invalidShape"}
          onChange={onChange}
        />
      )
    case "list":
      return (
        <Fields>
          <ListSourceField variable={variable} onChange={onChange} />
          {isQueryList(variable) ? (
            <QueryListForm
              variable={variable}
              problem={problem}
              entriesAbove={entriesAbove}
              variablesAbove={variablesAbove}
              timeRange={timeRange}
              savedOptions={savedOptions}
              onChange={onChange}
            />
          ) : (
            variable.source.type === "custom" && (
              <CustomListForm
                variable={{ ...variable, source: variable.source }}
                problem={problem}
                onChange={onChange}
              />
            )
          )}
        </Fields>
      )
  }
}

export const VariableForm = ({
  draft,
  problem,
  serverError,
  waitingNotice,
  entriesAbove,
  variablesAbove,
  timeRange,
  savedOptions,
  onChange,
  onScopeChange,
}: Props) => {
  const { variable } = draft
  const message = serverError ?? (problem ? PROBLEM_MESSAGES[problem] : null)

  return (
    <Fields>
      {message && <Problem data-hook="variable-problem">{message}</Problem>}
      {!message && waitingNotice && (
        <InfoNotice role="status" data-hook="variable-waiting-notice">
          <InfoIcon size={16} aria-hidden="true" />
          <span>{waitingNotice}</span>
        </InfoNotice>
      )}
      <FieldRow>
        <Field label="Scope">
          <SelectMenuControl
            labelFontSize="1.4rem"
            name="variable-scope"
            value={draft.scope}
            options={SCOPE_OPTIONS.map((option) => ({
              ...option,
              dataHook: `variable-scope-${option.value}`,
            }))}
            onValueChange={(scope) => onScopeChange(scope as VariableScope)}
            dataHook="variable-scope"
          />
        </Field>
        <Field label="Type">
          <SelectMenuControl
            labelFontSize="1.4rem"
            name="variable-type"
            value={variableTypeOf(variable)}
            options={TYPE_OPTIONS.map((option) => ({
              ...option,
              dataHook: `variable-type-${option.value}`,
            }))}
            onValueChange={(type) =>
              onChange(withVariableType(variable, type as VariableType))
            }
            dataHook="variable-type"
          />
        </Field>
      </FieldRow>
      <FieldRow>
        <Field label="Name" required>
          <NameRow>
            <At>@</At>
            <NameInput
              aria-label="Name"
              value={variable.name}
              placeholder="symbol"
              autoComplete="off"
              spellCheck={false}
              variant={
                problem && NAME_PROBLEMS.includes(problem) ? "error" : undefined
              }
              onChange={(e) =>
                onChange({ ...variable, name: stripLeadingAt(e.target.value) })
              }
              data-hook="variable-name"
            />
          </NameRow>
        </Field>
        {variable.kind !== "expression" && (
          <Field label="Label">
            <Input
              aria-label="Label"
              value={variable.label ?? ""}
              onChange={(e) =>
                onChange({ ...variable, label: e.target.value || undefined })
              }
            />
          </Field>
        )}
      </FieldRow>
      <Field label="Description">
        <DescriptionArea
          aria-label="Description"
          rows={1}
          resize="vertical"
          value={variable.description ?? ""}
          onChange={(e) =>
            onChange({
              ...variable,
              description: e.target.value || undefined,
            })
          }
        />
      </Field>
      <Divider />
      <TypeForm
        variable={variable}
        problem={problem}
        entriesAbove={entriesAbove}
        variablesAbove={variablesAbove}
        timeRange={timeRange}
        savedOptions={savedOptions}
        onChange={onChange}
      />
    </Fields>
  )
}
