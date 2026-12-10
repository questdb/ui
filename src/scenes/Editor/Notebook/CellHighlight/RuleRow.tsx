import React from "react"
import styled from "styled-components"
import {
  ArrowDownIcon,
  ArrowLineDownIcon,
  ArrowLineUpIcon,
  ArrowUpIcon,
  DotsThreeIcon,
  TrashIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react"
import { Checkbox, DropdownMenu, IconButton } from "../../../../components"
import type { ColumnDefinition } from "../../../../utils/questdb/types"
import type {
  BetweenFill,
  ColumnRange,
  HighlightAppliesTo,
  HighlightColorToken,
  HighlightDisplay,
  RuleTarget,
} from "../../../../components/ResultGrid/highlight"
import {
  FieldGroup,
  FieldLabel,
  SettingsSelect,
} from "../CellChart/chartSettingsStyles"
import { ExpandableSettingsItem } from "../settingsDrawer/ExpandableSettingsItem"
import { ColorSwatch } from "./ColorSwatch"
import { ConditionInputs } from "./ConditionInputs"
import { StepsEditor } from "./StepsEditor"
import {
  ruleColors,
  ruleDescription,
  ruleFillLabel,
  ruleSummary,
} from "./ruleSummary"
import {
  ALL_NUMERIC_TARGET,
  conditionOptionOf,
  conditionOptions,
  createRule,
  ruleTargetOf,
  targetFromValue,
  targetKind,
  targetToValue,
  withConditionOption,
  withTarget,
  type ConditionOption,
  type DraftRule,
  type RuleMove,
} from "./ruleDraft"
import type { RuleErrors } from "./ruleValidation"
import { FieldError } from "../settingsDrawer/validationStyles"
import {
  ColumnPicker,
  DisplayField,
  RuleAlert,
  RuleAppearance,
  RuleColors,
  RuleEditorFields,
  RuleField,
  RuleFields,
  RuleParameters,
  SectionHint,
  SummarySwatch,
  SummarySwatches,
} from "./highlightSettingsStyles"

type Props = {
  rule: DraftRule
  columns: ColumnDefinition[]
  columnRange: (column: string) => ColumnRange | null
  errors: RuleErrors | undefined
  index: number
  count: number
  expanded: boolean
  onToggle: () => void
  onChange: (rule: DraftRule) => void
  onMove?: (move: RuleMove) => void
  onRemove?: () => void
}

const FieldGroupCenter = styled(FieldGroup)<{ $multiple?: boolean }>`
  align-items: ${({ $multiple }) => ($multiple ? "flex-start" : "center")};
`

const DISPLAY_OPTIONS: { label: string; value: HighlightDisplay }[] = [
  { label: "Flash", value: "temporary" },
  { label: "Permanent", value: "always" },
]
const NEW_ROW_DISPLAY_OPTIONS: typeof DISPLAY_OPTIONS = [
  DISPLAY_OPTIONS[0],
  { label: "Until next refresh", value: "always" },
]

const APPLIES_TO_OPTIONS: { label: string; value: HighlightAppliesTo }[] = [
  { label: "Cell", value: "cell" },
  { label: "Row", value: "row" },
]

const ALL_NUMERIC_LABEL = "All numeric columns"

const FILL_OPTIONS: { label: string; value: BetweenFill["kind"] }[] = [
  { label: "Solid", value: "solid" },
  { label: "Gradient", value: "gradient" },
]

export const RuleRow: React.FC<Props> = ({
  rule,
  columns,
  columnRange,
  errors,
  index,
  count,
  expanded,
  onToggle,
  onChange,
  onMove,
  onRemove,
}) => {
  const target = ruleTargetOf(rule)
  const kind = target ? targetKind(target, columns) : null
  const currentOption = rule.kind === "unset" ? null : conditionOptionOf(rule)
  const conditionChoices = conditionOptions(kind, currentOption).map(
    (descriptor) => ({
      label: descriptor.label,
      value: descriptor.value,
      description:
        descriptor.group === "previous" ? "vs previous result" : "vs value",
    }),
  )
  const targetOptions = [
    { label: ALL_NUMERIC_LABEL, value: ALL_NUMERIC_TARGET },
    ...columns.map((column) => ({
      label: column.name,
      value: targetToValue({ kind: "column", name: column.name }),
    })),
  ]
  const targetLabel =
    target === null
      ? ""
      : target.kind === "allNumeric"
        ? ALL_NUMERIC_LABEL
        : target.name
  const isUnset = rule.kind === "unset"
  const isNewRow = rule.kind === "newRow"
  const rangeOf = (target: RuleTarget) =>
    target.kind === "column" ? columnRange(target.name) : null

  // A picked option carries a target value; a typed name is a column.
  const changeTarget = (value: string, option: { value: string } | null) => {
    if (rule.kind === "newRow") return
    const next: RuleTarget = option
      ? targetFromValue(value)
      : { kind: "column", name: value }
    onChange(withTarget(rule, next, columns))
  }

  const changeCondition = (option: string) => {
    if (rule.kind === "unset") {
      onChange(createRule(rule.id, rule.target, option as ConditionOption))
      return
    }
    onChange(withConditionOption(rule, option as ConditionOption))
  }

  const betweenFill =
    rule.kind === "value" && rule.condition.op === "between"
      ? rule.condition.fill
      : null

  const changeFill = (kind: string) => {
    if (rule.kind !== "value" || rule.condition.op !== "between") return
    const fill: BetweenFill =
      kind === "gradient"
        ? { kind: "gradient", highColor: "dataPositive" }
        : { kind: "solid" }
    onChange({ ...rule, condition: { ...rule.condition, fill } })
  }

  const changeHighColor = (highColor: HighlightColorToken) => {
    if (rule.kind !== "value" || rule.condition.op !== "between") return
    onChange({
      ...rule,
      condition: { ...rule.condition, fill: { kind: "gradient", highColor } },
    })
  }

  const summary = ruleSummary(rule)
  const toggleAction = expanded ? "Collapse" : "Edit"
  return (
    <ExpandableSettingsItem
      dataHook={isNewRow ? "mark-new-rows-rule" : "highlight-rule"}
      title={summary}
      expanded={expanded}
      onToggle={onToggle}
      toggleLabel={
        isNewRow
          ? `${toggleAction} ${summary}`
          : `${toggleAction} rule ${index + 1}: ${summary}`
      }
      muted={!rule.enabled}
      leading={
        <Checkbox
          compact
          aria-label={isNewRow ? summary : `Rule ${index + 1} enabled`}
          checked={rule.enabled}
          disabled={isUnset}
          onChange={(e) =>
            rule.kind !== "unset" &&
            onChange({ ...rule, enabled: e.target.checked })
          }
        />
      }
      details={
        <>
          <SectionHint>{ruleDescription(rule)}</SectionHint>
          {!isUnset && (
            <SummarySwatches aria-hidden="true">
              {[...new Set(ruleColors(rule))].slice(0, 3).map((color) => (
                <SummarySwatch key={color} $color={color} />
              ))}
            </SummarySwatches>
          )}
          {ruleFillLabel(rule) && (
            <SectionHint>{ruleFillLabel(rule)}</SectionHint>
          )}
        </>
      }
      actions={
        <>
          {errors && (
            <RuleAlert
              role="img"
              aria-label={`Rule ${index + 1} has errors`}
              data-hook="highlight-rule-alert"
            >
              <WarningCircleIcon size={16} />
            </RuleAlert>
          )}
          {onMove && onRemove && (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <IconButton label={`Rule ${index + 1} actions`} size="sm">
                  <DotsThreeIcon size={18} />
                </IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content align="end" sideOffset={4}>
                  <DropdownMenu.Item
                    disabled={index === 0}
                    onSelect={() => onMove("top")}
                    icon={<ArrowLineUpIcon size={14} />}
                  >
                    Move to top
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    disabled={index === 0}
                    onSelect={() => onMove(-1)}
                    icon={<ArrowUpIcon size={14} />}
                  >
                    Move up
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    disabled={index === count - 1}
                    onSelect={() => onMove(1)}
                    icon={<ArrowDownIcon size={14} />}
                  >
                    Move down
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    disabled={index === count - 1}
                    onSelect={() => onMove("bottom")}
                    icon={<ArrowLineDownIcon size={14} />}
                  >
                    Move to bottom
                  </DropdownMenu.Item>
                  <DropdownMenu.Divider />
                  <DropdownMenu.Item
                    tone="danger"
                    onSelect={onRemove}
                    icon={<TrashIcon size={14} />}
                  >
                    Remove rule
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          )}
        </>
      }
    >
      <RuleEditorFields>
        {!isNewRow && (
          <RuleFields>
            <RuleField>
              <FieldLabel>Column</FieldLabel>
              <ColumnPicker
                options={targetOptions}
                value={targetLabel}
                placeholder="Column"
                searchPlaceholder="Column name"
                emptyLabel="No columns yet, type a name"
                noMatchLabel="No columns matched"
                ariaLabel="Column"
                ariaInvalid={errors?.column !== undefined}
                dataHookBase="highlight-rule-column"
                onSelect={changeTarget}
                onReset={() =>
                  onChange(
                    rule.kind === "unset"
                      ? { ...rule, target: null }
                      : { ...rule, target: { kind: "column", name: "" } },
                  )
                }
              />
              {errors?.column && <FieldError>{errors.column}</FieldError>}
            </RuleField>
            <RuleField>
              <FieldLabel>Condition</FieldLabel>
              <SettingsSelect
                name={`rule-${rule.id}-condition`}
                ariaLabel="Condition"
                value={currentOption ?? ""}
                placeholder="Condition"
                options={conditionChoices}
                onValueChange={changeCondition}
              />
              {errors?.condition && <FieldError>{errors.condition}</FieldError>}
            </RuleField>
          </RuleFields>
        )}
        {rule.kind !== "unset" && (
          <>
            <RuleParameters>
              <ConditionInputs
                rule={rule}
                kind={kind}
                range={target ? rangeOf(target) : null}
                errors={errors ?? {}}
                onChange={onChange}
              />
            </RuleParameters>
            {rule.kind === "steps" && (
              <StepsEditor
                rule={rule}
                errors={errors ?? {}}
                onChange={onChange}
              />
            )}
            <RuleAppearance $standalone={isNewRow}>
              {betweenFill && (kind === null || kind === "numeric") && (
                <RuleField>
                  <FieldLabel>Fill</FieldLabel>
                  <SettingsSelect
                    name={`rule-${rule.id}-fill`}
                    ariaLabel="Fill"
                    value={betweenFill.kind}
                    options={FILL_OPTIONS}
                    onValueChange={changeFill}
                  />
                  {errors?.fill && <FieldError>{errors.fill}</FieldError>}
                </RuleField>
              )}
              {rule.kind !== "steps" && (
                <FieldGroupCenter $multiple={betweenFill?.kind === "gradient"}>
                  <FieldLabel>
                    {betweenFill?.kind === "gradient" ? "Colors" : "Color"}
                  </FieldLabel>
                  <RuleColors>
                    {betweenFill?.kind === "gradient" ? (
                      <>
                        <FieldGroupCenter>
                          <ColorSwatch
                            value={rule.color}
                            label="Low color"
                            onChange={(color) => onChange({ ...rule, color })}
                          />
                          <SectionHint>Low</SectionHint>
                        </FieldGroupCenter>
                        <FieldGroupCenter>
                          <ColorSwatch
                            value={betweenFill.highColor}
                            label="High color"
                            onChange={changeHighColor}
                          />
                          <SectionHint>High</SectionHint>
                        </FieldGroupCenter>
                      </>
                    ) : (
                      <ColorSwatch
                        value={rule.color}
                        label="Rule color"
                        onChange={(color) => onChange({ ...rule, color })}
                      />
                    )}
                  </RuleColors>
                </FieldGroupCenter>
              )}
              <DisplayField $wide={isNewRow}>
                <FieldLabel>Display</FieldLabel>
                <SettingsSelect
                  name={`rule-${rule.id}-display`}
                  ariaLabel="Display"
                  value={rule.display}
                  options={isNewRow ? NEW_ROW_DISPLAY_OPTIONS : DISPLAY_OPTIONS}
                  onValueChange={(display) =>
                    onChange({
                      ...rule,
                      display: display as HighlightDisplay,
                    })
                  }
                />
              </DisplayField>
              {rule.kind !== "newRow" && (
                <RuleField>
                  <FieldLabel>Applies to</FieldLabel>
                  <SettingsSelect
                    name={`rule-${rule.id}-applies-to`}
                    ariaLabel="Applies to"
                    value={rule.appliesTo}
                    options={APPLIES_TO_OPTIONS}
                    onValueChange={(appliesTo) =>
                      onChange({
                        ...rule,
                        appliesTo: appliesTo as HighlightAppliesTo,
                      })
                    }
                  />
                </RuleField>
              )}
            </RuleAppearance>
          </>
        )}
      </RuleEditorFields>
    </ExpandableSettingsItem>
  )
}
