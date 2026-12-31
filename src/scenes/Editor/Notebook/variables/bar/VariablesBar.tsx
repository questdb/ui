import React from "react"
import styled from "styled-components"
import { trackEvent } from "../../../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../../../modules/ConsoleEventTracker/events"
import type {
  ListVariable,
  NotebookVariable,
} from "../../../../../store/notebook"
import { findVariable } from "../../declareUtils"
import {
  useNotebookActions,
  useNotebookVariablesState,
} from "../../NotebookProvider"
import {
  useGlobalVariablesActions,
  useGlobalVariablesState,
} from "../globals/GlobalVariablesProvider"
import { customListOptions } from "../listOptions"
import { effectiveVariables, type VariableScope } from "../scope"
import { isQueryList } from "../options/fetchVariableOptions"
import { ownRecord } from "../prepareVariables"
import { withSelection, withValueMark } from "../variableSelection"
import { listOptionsState } from "../declareEntries"
import { isWaitingListSelection } from "../variableDrafts"
import type { VariableOptionsState } from "../useVariableOptions"
import { ListPicker } from "./ListPicker"
import { TextPicker } from "./TextPicker"

const Bar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.8rem 2rem;
  padding: 0.8rem 2rem;
  background: ${({ theme }) => theme.color.surfaceBase};
  border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
  flex-shrink: 0;
`

const NO_OPTIONS = {
  options: [],
  columns: [],
  truncated: false,
  warnings: [],
}

const Picker = styled.div`
  display: flex;
  align-items: center;
  gap: 0.8rem;
`

export const VariablesBar: React.FC = () => {
  const {
    settings,
    listOptions,
    variableErrors,
    waiting: waitingVariables = [],
    variablesPending,
  } = useNotebookVariablesState()
  const { updateVariable, refreshVariableOptions } = useNotebookActions()
  const {
    variables: globalVariables,
    listOptions: globalListOptions,
    errors: globalErrors,
    waiting: waitingGlobals,
  } = useGlobalVariablesState()
  const globals = useGlobalVariablesActions()
  const own = settings.variables ?? []
  // Cells do not read a shared variable whose name the notebook has itself.
  const pickers = effectiveVariables(
    globalVariables.filter(({ name }) => !findVariable(own, name)),
    own,
  ).filter(({ variable }) => variable.kind !== "expression")

  if (pickers.length === 0) return null

  const errorOf = (scope: VariableScope, name: string) =>
    ownRecord(scope === "global" ? globalErrors : variableErrors)[name]

  const update = (
    scope: VariableScope,
    name: string,
    updater: (current: NotebookVariable) => NotebookVariable,
  ) =>
    scope === "global"
      ? globals.updateVariable(name, updater)
      : updateVariable(name, updater)

  const selectList = (
    scope: VariableScope,
    variable: ListVariable,
    selected: ListVariable["selected"],
  ) => {
    void trackEvent(ConsoleEvent.NOTEBOOK_VARIABLE_SELECT, {
      kind: "list",
      multi: variable.multi,
      scope,
    })
    void update(scope, variable.name, (current) =>
      current.kind === "list" ? withSelection(current, selected) : current,
    )
  }

  const setText = (scope: VariableScope, name: string, value: string) => {
    void trackEvent(ConsoleEvent.NOTEBOOK_VARIABLE_SELECT, {
      kind: "text",
      scope,
    })
    return update(scope, name, (current) =>
      current.kind === "text"
        ? withValueMark({ ...current, value }, current)
        : current,
    )
  }

  const renderList = (scope: VariableScope, variable: ListVariable) => {
    const waits =
      scope === "global"
        ? waitingGlobals.includes(variable.name)
        : isWaitingListSelection(
            variable,
            errorOf("notebook", variable.name),
            waitingVariables,
          )
    if (isQueryList(variable)) {
      const options = scope === "global" ? globalListOptions : listOptions
      // A list has a state once the variables above it are known.
      const status: VariableOptionsState | undefined =
        listOptionsState(options, variable.name) ??
        (variablesPending ? { ...NO_OPTIONS, status: "loading" } : undefined)
      return (
        <ListPicker
          variable={variable}
          options={status?.options ?? []}
          status={status}
          waits={waits}
          onChange={(selected) => selectList(scope, variable, selected)}
          onRefresh={() =>
            scope === "global"
              ? globals.refreshOptions(variable.name)
              : refreshVariableOptions(variable.name)
          }
        />
      )
    }
    const error = errorOf(scope, variable.name)
    return (
      <ListPicker
        variable={variable}
        options={customListOptions(variable)}
        status={error ? { ...NO_OPTIONS, status: "error", error } : undefined}
        waits={waits}
        onChange={(selected) => selectList(scope, variable, selected)}
      />
    )
  }

  return (
    <Bar data-hook="notebook-variables-bar">
      {pickers.map(({ variable, scope }) => (
        <Picker key={`${scope}:${variable.name}`} data-scope={scope}>
          {variable.kind === "text" && (
            <TextPicker
              variable={variable}
              error={errorOf(scope, variable.name)}
              onChange={(value) => setText(scope, variable.name, value)}
            />
          )}
          {variable.kind === "list" && renderList(scope, variable)}
        </Picker>
      ))}
    </Bar>
  )
}
