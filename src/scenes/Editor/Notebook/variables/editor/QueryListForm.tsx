import React, { useContext, useLayoutEffect, useRef, useState } from "react"
import styled from "styled-components"
import { PlayIcon } from "@phosphor-icons/react"
import { Button, SelectMenuControl, Text } from "../../../../../components"
import { Stop } from "../../../../../components/icons"
import { SqlInput } from "../../../../../components/SqlInput"
import { QuestContext } from "../../../../../providers/QuestProvider"
import type {
  DeclareEntry,
  ListSort,
  ListVariable,
  NotebookVariable,
  TimeRange,
} from "../../../../../store/notebook"
import type { VariableSuggestion } from "../../../Monaco/questdb-sql/variableCompletion"
import { fetchQueryRows, type QueryRowsResult } from "../options/fetchQueryRows"
import {
  variableOptionsContext,
  type QueryListVariable,
} from "../options/fetchVariableOptions"
import {
  normalizeQueryOptions,
  type NormalizeQueryOptionsResult,
} from "../options/normalizeQueryOptions"
import { queryPrecheck } from "../queryChecks"
import { prepareDraftInputs } from "./draftDeclareEntries"
import { requiredVariables, resolveStatementBindings } from "../references"
import { isTimeVariableName, timeRangeToDeclareEntries } from "../timeRange"
import type { DraftProblem } from "../variableDrafts"
import type { VariableOptionsState } from "../useVariableOptions"
import { Field, FieldRow, Fields, MonoInput } from "./Field"
import { Notice } from "./Notice"
import { OptionsPreview } from "./OptionsPreview"
import { SelectionOptions } from "./SelectionOptions"

const NONE_COLUMN = "__none__"
const REGEX_PREVIEW_DELAY_MS = 200
const TIME_RANGE_DESCRIPTION = "Time range"

const queryVariableSuggestions = (
  variablesAbove: NotebookVariable[],
  entriesAbove: DeclareEntry[],
  timeRange: TimeRange | undefined,
): VariableSuggestion[] => {
  const entries = timeRange
    ? [
        ...timeRangeToDeclareEntries(timeRange),
        ...entriesAbove.filter((entry) => !isTimeVariableName(entry.name)),
      ]
    : entriesAbove
  const values = new Map(
    entries.map(({ name, value }) => [name.toLowerCase(), value]),
  )
  const timeBuiltIns = timeRange
    ? entries
        .filter((entry) => isTimeVariableName(entry.name))
        .map((entry) => ({
          name: entry.name,
          value: entry.value,
          description: TIME_RANGE_DESCRIPTION,
        }))
    : []
  const user = new Map<string, VariableSuggestion>()
  for (const variable of variablesAbove) {
    if (!variable.name) continue
    const key = variable.name.toLowerCase()
    if (timeRange && isTimeVariableName(key)) continue
    user.delete(key)
    user.set(key, {
      name: variable.name,
      value: values.get(key),
      description: variable.description,
    })
  }
  return [...timeBuiltIns, ...user.values()]
}

const SORT_OPTIONS: { value: ListSort; label: string }[] = [
  { value: "none", label: "As returned" },
  { value: "alphaAsc", label: "Alphabetical (A to Z)" },
  { value: "alphaDesc", label: "Alphabetical (Z to A)" },
  { value: "numAsc", label: "Numeric (low to high)" },
  { value: "numDesc", label: "Numeric (high to low)" },
]

const RunRow = styled.div`
  display: flex;
  align-items: center;
  gap: 1.2rem;
`

const Notices = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
`

type Props = {
  variable: QueryListVariable
  problem: DraftProblem | null
  entriesAbove: DeclareEntry[]
  variablesAbove: NotebookVariable[]
  timeRange: TimeRange | undefined
  savedOptions: VariableOptionsState | undefined
  onChange: (variable: ListVariable) => void
}

export const QueryListForm = ({
  variable,
  problem,
  entriesAbove,
  variablesAbove,
  timeRange,
  savedOptions,
  onChange,
}: Props) => {
  const { quest } = useContext(QuestContext)
  const [result, setResult] = useState<QueryRowsResult | null>(null)
  const [normalized, setNormalized] =
    useState<NormalizeQueryOptionsResult | null>(null)
  const [savedColumns, setSavedColumns] = useState<string[] | null>(null)
  const [running, setRunning] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const { source } = variable
  const precheck = queryPrecheck(source.query, {
    declaredAbove: variablesAbove.map(({ name }) => name),
    hasTimeRange: !!timeRange,
  })
  const bindings = resolveStatementBindings(source.query, entriesAbove)
  const needed = bindings.missing.size
    ? requiredVariables(source.query, [], variablesAbove).all
    : null
  const dependencies = needed
    ? variablesAbove.filter(({ name }) => needed.has(name.toLowerCase()))
    : []
  const queryInputs = JSON.stringify([
    source.query,
    bindings.entries,
    dependencies,
    needed && timeRange,
    precheck,
  ])
  const rows = result?.kind === "rows" ? result.rows : null
  const runError = result?.kind === "error" ? result.error : null
  const previewError = normalized?.kind === "error" ? normalized.error : null
  const filtering = !!rows && !!source.regex && !normalized
  // Only values that were read have a context. An error on the variable, such
  // as nothing selected, does not make them another query's.
  const saved =
    !needed &&
    !precheck &&
    savedOptions?.context === variableOptionsContext(variable, entriesAbove)
      ? savedOptions
      : null
  const columns =
    rows?.columns.map((column) => column.name) ?? saved?.columns ?? savedColumns
  const hasLabelColumn =
    Boolean(source.labelColumn) &&
    columns?.some((name) => name === source.labelColumn) === true
  const missingLabelColumn =
    columns !== null && source.labelColumn && !hasLabelColumn
      ? source.labelColumn
      : undefined
  const showLabelColumn = columns !== null || Boolean(source.labelColumn)
  const labelColumnOptions = columns
    ? [
        { value: NONE_COLUMN, label: "(none)" },
        ...columns.map((name) => ({ value: name, label: name })),
        ...(missingLabelColumn && missingLabelColumn !== NONE_COLUMN
          ? [
              {
                value: missingLabelColumn,
                label: `${missingLabelColumn} (not in results)`,
              },
            ]
          : []),
      ]
    : source.labelColumn
      ? [
          { value: NONE_COLUMN, label: "(none)" },
          ...(source.labelColumn !== NONE_COLUMN
            ? [{ value: source.labelColumn, label: source.labelColumn }]
            : []),
        ]
      : []
  const preview = rows
    ? normalized?.kind === "ready"
      ? normalized
      : null
    : saved
  const showPreview = preview !== null && !runError && !previewError
  const returnedNoRows = rows !== null && rows.rows.length === 0

  const setSource = (patch: Partial<QueryListVariable["source"]>) =>
    onChange({ ...variable, source: { ...source, ...patch } })

  const stopQuery = () => {
    abortRef.current?.abort()
    abortRef.current = null
    setRunning(false)
  }

  const runQuery = async () => {
    if (precheck) {
      setResult({ kind: "error", error: precheck })
      return
    }
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setRunning(true)
    const { signal } = controller
    try {
      const entries = needed
        ? await prepareDraftInputs(
            quest,
            source.query,
            needed,
            variablesAbove,
            entriesAbove,
            timeRange,
            signal,
          )
        : entriesAbove
      if (signal.aborted) return
      const response = await fetchQueryRows(
        quest,
        source.query,
        entries,
        signal,
      )
      if (!signal.aborted) setResult(response)
    } catch (error) {
      if (!signal.aborted)
        setResult({
          kind: "error",
          error:
            error instanceof Error
              ? error.message
              : "Could not preview the query.",
        })
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      if (!signal.aborted) setRunning(false)
    }
  }

  // The editor stays mounted, but neither a pending request nor its result
  // belongs to the next SQL or set of values that it names.
  useLayoutEffect(() => {
    setRunning(false)
    setResult(null)
    setSavedColumns(null)
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [queryInputs])

  // Changing the filter, sort or label column can invalidate the saved chips,
  // but the column choices still belong to the same query.
  useLayoutEffect(() => {
    if (saved) setSavedColumns(saved.columns)
  }, [saved])

  useLayoutEffect(() => {
    setNormalized(null)
    if (!rows) return
    const controller = new AbortController()
    const timer = setTimeout(
      async () => {
        const result = await normalizeQueryOptions(
          rows,
          variable,
          controller.signal,
        )
        if (!controller.signal.aborted) setNormalized(result)
      },
      source.regex ? REGEX_PREVIEW_DELAY_MS : 0,
    )
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [rows, source.regex, source.labelColumn, variable.sort])

  return (
    <Fields>
      <Field
        label="Query"
        required
        hint="A single DQL to fetch options. The first column is the option value."
      >
        <SqlInput
          value={source.query}
          invalid={runError !== null || problem === "emptyQuery"}
          ariaLabel="Option query"
          dataHook="variable-query"
          getVariableSuggestions={() =>
            queryVariableSuggestions(variablesAbove, entriesAbove, timeRange)
          }
          onChange={(query) => setSource({ query })}
          onSubmit={runQuery}
        />
      </Field>
      <RunRow>
        <Button
          variant={running ? "dangerGhost" : "secondary"}
          prefixIcon={running ? <Stop size={14} /> : <PlayIcon size={14} />}
          onClick={running ? stopQuery : runQuery}
          data-hook={running ? "variable-stop-query" : "variable-run-query"}
        >
          {running ? "Stop" : "Run query"}
        </Button>
        {running ? (
          <Text size="sm" color="contentSecondary">
            Running...
          </Text>
        ) : filtering ? (
          <Text size="sm" color="contentSecondary">
            Filtering values...
          </Text>
        ) : (
          showPreview && (
            <Text size="sm" color="contentSecondary">
              {preview.options.length.toLocaleString()} value
              {preview.options.length === 1 ? "" : "s"}
            </Text>
          )
        )}
      </RunRow>
      {showPreview && <OptionsPreview options={preview.options} />}
      <Notices>
        {runError && (
          <Notice tone="danger" dataHook="variable-query-error">
            {runError}
          </Notice>
        )}
        {previewError && !runError && (
          <Notice tone="danger" dataHook="variable-regex-error">
            {previewError}
          </Notice>
        )}
        {missingLabelColumn && (
          <Notice tone="warning" dataHook="variable-missing-label-column">
            Label column <code>{missingLabelColumn}</code> is not in the query
            results.
            {columns && columns.length > 0 && (
              <>
                {" "}
                Values from <code>{columns[0]}</code> are shown instead.
              </>
            )}{" "}
            Pick another column or (none) below.
          </Notice>
        )}
        {columns &&
          columns.length > 1 &&
          !hasLabelColumn &&
          !missingLabelColumn && (
            <Notice tone="warning" dataHook="variable-query-columns">
              Only the first column (<code>{columns[0]}</code>) is used as the
              value. Pick a label column below to show another column instead.
            </Notice>
          )}
        {returnedNoRows && (
          <Notice tone="warning">The query returned no values.</Notice>
        )}
        {showPreview &&
          preview.warnings.map((warning) => (
            <Notice key={warning} tone="warning">
              {warning}
            </Notice>
          ))}
        {showPreview && !!preview.skippedNulls && (
          <Notice tone="warning">
            {`${preview.skippedNulls} null value${preview.skippedNulls === 1 ? "" : "s"} skipped.`}
          </Notice>
        )}
      </Notices>
      {showLabelColumn && (
        <FieldRow>
          <Field
            label="Label column"
            hint="Shown in the picker instead of the value."
          >
            <SelectMenuControl
              labelFontSize="1.4rem"
              name="label-column"
              value={source.labelColumn || NONE_COLUMN}
              options={labelColumnOptions}
              onValueChange={(labelColumn) =>
                setSource({
                  labelColumn:
                    labelColumn === NONE_COLUMN ? undefined : labelColumn,
                })
              }
            />
          </Field>
        </FieldRow>
      )}
      <FieldRow>
        <Field
          label="Regex filter"
          hint="Keep only matching values from the list."
        >
          <MonoInput
            aria-label="Regex filter"
            value={source.regex ?? ""}
            placeholder="^EUR"
            autoComplete="off"
            spellCheck={false}
            variant={problem === "invalidRegex" ? "error" : undefined}
            onChange={(e) => setSource({ regex: e.target.value || undefined })}
          />
        </Field>
        <Field label="Sort values">
          <SelectMenuControl
            labelFontSize="1.4rem"
            name="sort"
            value={variable.sort}
            options={SORT_OPTIONS}
            onValueChange={(sort) =>
              onChange({ ...variable, sort: sort as ListSort })
            }
          />
        </Field>
      </FieldRow>
      <SelectionOptions
        variable={variable}
        invalidAllValue={
          problem === "emptyAllValue" || problem === "invalidAllShape"
        }
        onChange={onChange}
      />
    </Fields>
  )
}
