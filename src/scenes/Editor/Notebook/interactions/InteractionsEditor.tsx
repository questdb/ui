import { FieldError } from "../settingsDrawer/validationStyles"
import React from "react"
import styled from "styled-components"
import { Checkbox, Input, Text } from "../../../../components"
import type {
  CellInteractions,
  DeclareEntry,
  NotebookSettings,
  NotebookVariable,
} from "../../../../store/notebook"
import {
  CheckboxRow,
  Field,
  SettingsFields,
  FieldLabel,
  SettingsSelect,
} from "../CellChart/chartSettingsStyles"
import { isVariableName } from "../../../../store/notebookFormat"
import { sameVariableName } from "../variableName"
import { isReservedClick } from "./interactionsToSave"
import { referencedDeclareEntries } from "../variables/references"
import {
  findVariable,
  renderDeclareValidationQuery,
  validateVariableShape,
} from "../declareUtils"

const NEW = "\u0000new"

export type VariableSlot = "click"

const Row = styled.div`
  display: flex;
  gap: 0.8rem;
  & > * {
    flex: 1 1 0;
    min-width: 0;
  }
`

const Hint = styled(Text)`
  line-height: 1.45;
`

export type InteractionsDraft = {
  interactions?: CellInteractions
  // Variables created in this drawer, by the slot that uses them.
  created: Partial<Record<VariableSlot, DeclareEntry>>
}

const VALUE_SHAPE_ERROR =
  "Must be a single expression: wrap it in parentheses if it needs commas."

/** What blocks a save, by slot, or null. */
export const interactionErrors = (
  draft: InteractionsDraft,
  variables: NotebookVariable[],
  saved?: CellInteractions,
  settings?: NotebookSettings,
): Partial<Record<VariableSlot, string>> | null => {
  const click = draft.interactions?.click
  if (!click) return null

  const created = draft.created.click
  const { variable: name } = click
  if (!name)
    return { click: created ? "Name the variable." : "Choose a variable." }
  if (!isVariableName(name))
    return {
      click: "Letters, digits and _, starting with a letter or _ (at most 64).",
    }
  if (isReservedClick(click, created ? undefined : saved, settings))
    return { click: `@${name} is declared by the time range.` }
  if (!created) return null
  if (variables.some((v) => sameVariableName(v.name, name)))
    return { click: `@${name} already exists: pick it from the list.` }
  if (created.value.trim() === "")
    return { click: "Give the new variable a value to start with." }
  if (validateVariableShape({ name, value: created.value }))
    return { click: VALUE_SHAPE_ERROR }
  return null
}

/** The variable a save adds when the click still uses it. */
export const newVariablesInUse = (draft: InteractionsDraft): DeclareEntry[] => {
  const name = draft.interactions?.click?.variable
  const created = draft.created.click
  return name && created ? [{ name, value: created.value.trim() }] : []
}

const failureText = (e: unknown): string => {
  if (e instanceof Error) return e.message
  if (typeof e === "object" && e !== null && "status" in e) {
    const { status, statusText } = e as {
      status: unknown
      statusText?: unknown
    }
    return `${String(status)} ${typeof statusText === "string" ? statusText : ""}`.trim()
  }
  return "the database did not answer."
}

type ValidateQuery = (
  query: string,
) => Promise<{ error: string } | Record<string, unknown>>

/**
 * Asks the server whether the new variable declares cleanly after the ones it
 * reads, out of those the cell is sent with. The others do not concern it: one
 * can be broken, or too long for the request. Errors by slot.
 */
export const serverInteractionErrors = async (
  draft: InteractionsDraft,
  entries: DeclareEntry[],
  validateQuery: ValidateQuery,
): Promise<Partial<Record<VariableSlot, string>> | null> => {
  const [created] = newVariablesInUse(draft)
  if (!created) return null
  try {
    const result = await validateQuery(
      renderDeclareValidationQuery([
        ...referencedDeclareEntries(created.value, entries),
        created,
      ]),
    )
    return "error" in result && typeof result.error === "string"
      ? { click: result.error }
      : null
  } catch (e) {
    return { click: `Could not check it with the database: ${failureText(e)}` }
  }
}

const describeHeldValues = (variable: NotebookVariable): string =>
  variable.kind !== "list"
    ? variable.value
    : variable.selected === "all"
      ? "All"
      : variable.selected.map((option) => option.label).join(", ")

type VariableFieldProps = {
  draft: InteractionsDraft
  variables: NotebookVariable[]
  error?: string
  onPick: (name: string) => void
  onCreate: (created: DeclareEntry) => void
}

const VariableField: React.FC<VariableFieldProps> = ({
  draft,
  variables,
  error,
  onPick,
  onCreate,
}) => {
  // A variable of the notebook comes before a shared one of its name, which
  // cells do not read.
  const offered = variables.filter(
    (variable) => variable === findVariable(variables, variable.name),
  )
  const created = draft.created.click
  const name = draft.interactions?.click?.variable ?? ""
  const declared = findVariable(offered, name)
  const undeclared = !created && name !== "" && !declared
  return (
    <SettingsFields>
      <Field as="div">
        <FieldLabel>Variable</FieldLabel>
        <SettingsSelect
          name="click-variable"
          ariaLabel="Variable"
          value={created ? NEW : (declared?.name ?? name)}
          placeholder="Choose a variable"
          onValueChange={(next) => {
            if (next === NEW) onCreate({ name: "", value: "" })
            else onPick(next)
          }}
          options={[
            ...offered.map((v) => ({
              label: `@${v.name}`,
              value: v.name,
              description: describeHeldValues(v),
            })),
            ...(undeclared
              ? [
                  {
                    label: `@${name}`,
                    value: name,
                    description: "Created on the first click",
                  },
                ]
              : []),
            { label: "New variable…", value: NEW },
          ]}
        />
      </Field>
      {created && (
        <Row>
          <Field>
            <FieldLabel>Name</FieldLabel>
            <Input
              name="click-new-name"
              placeholder="e.g. symbol"
              value={name}
              aria-invalid={error !== undefined}
              onChange={(e) =>
                onCreate({
                  name: e.target.value.replace(/^@/, ""),
                  value: created.value,
                })
              }
            />
          </Field>
          <Field>
            <FieldLabel>Starts as (SQL)</FieldLabel>
            <Input
              name="click-new-value"
              placeholder="e.g. 'BTC'"
              value={created.value}
              onChange={(e) => onCreate({ name, value: e.target.value })}
            />
          </Field>
        </Row>
      )}
      {error && <FieldError role="alert">{error}</FieldError>}
    </SettingsFields>
  )
}

type Props = {
  draft: InteractionsDraft
  onChange: (draft: InteractionsDraft) => void
  variables: NotebookVariable[]
  columns: { name: string }[]
  clickColumnProblem?: { message: string; invalid: boolean }
  // Grids can use the clicked cell directly.
  clickTarget: "item" | "cell"
  errors: Partial<Record<VariableSlot, string>> | null
}

/** The variable a cell updates on click. */
export const InteractionsEditor: React.FC<Props> = ({
  draft,
  onChange,
  variables,
  columns,
  clickColumnProblem,
  clickTarget,
  errors,
}) => {
  const click = draft.interactions?.click
  const clickColumnProblemId = React.useId()

  const setClick = (next: CellInteractions["click"], created = draft.created) =>
    onChange({ interactions: next ? { click: next } : undefined, created })

  return (
    <SettingsFields>
      <CheckboxRow>
        <Checkbox
          checked={click !== undefined}
          onChange={(e) =>
            setClick(e.target.checked ? { variable: "" } : undefined, {})
          }
        />
        Set a variable on click
      </CheckboxRow>
      {click && (
        <>
          <VariableField
            draft={draft}
            variables={variables}
            error={errors?.click}
            onPick={(variable) => setClick({ ...click, variable }, {})}
            onCreate={(created) =>
              setClick({ ...click, variable: created.name }, { click: created })
            }
          />
          <Field as="div">
            <FieldLabel>Set it to</FieldLabel>
            <SettingsSelect
              name="click-column"
              ariaLabel="Set it to"
              ariaInvalid={clickColumnProblem?.invalid || undefined}
              ariaDescribedBy={
                clickColumnProblem ? clickColumnProblemId : undefined
              }
              value={click.column ?? ""}
              placeholder={click.column ?? "Choose a column"}
              disabled={clickTarget === "item" && columns.length === 0}
              onValueChange={(column) =>
                setClick({
                  variable: click.variable,
                  ...(column ? { column } : {}),
                })
              }
              options={[
                ...(clickTarget === "cell"
                  ? [{ label: "The clicked cell's value", value: "" }]
                  : []),
                ...columns.map((c) => ({
                  label: c.name,
                  value: c.name,
                })),
              ]}
            />
          </Field>
          {clickColumnProblem &&
            (clickColumnProblem.invalid ? (
              <FieldError id={clickColumnProblemId} role="alert">
                {clickColumnProblem.message}
              </FieldError>
            ) : (
              <div id={clickColumnProblemId} role="status">
                <Hint color="statusWarning" size="xs">
                  {clickColumnProblem.message}
                </Hint>
              </div>
            ))}
          {clickTarget === "cell" && (
            <Hint color="contentSecondary" size="xs">
              {click.column
                ? "The row whose value the variable holds stays highlighted."
                : "Choose a column to keep the selected row highlighted."}
            </Hint>
          )}
        </>
      )}
    </SettingsFields>
  )
}
