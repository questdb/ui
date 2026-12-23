import React, { useContext, useLayoutEffect, useRef, useState } from "react"
import styled from "styled-components"
import { PlayIcon } from "@phosphor-icons/react"
import { Button, SelectMenuControl, Text } from "../../../../../components"
import { SqlInput } from "../../../../../components/SqlInput"
import { QuestContext } from "../../../../../providers/QuestProvider"
import type {
  DeclareEntry,
  ListSort,
  ListVariable,
} from "../../../../../store/notebook"
import { fetchQueryRows, type QueryRowsResult } from "../options/fetchQueryRows"
import {
  variableOptionsContext,
  type FetchedVariableOptions,
  type QueryListVariable,
} from "../options/fetchVariableOptions"
import {
  normalizeQueryOptions,
  type NormalizeQueryOptionsResult,
} from "../options/normalizeQueryOptions"
import { queryPrecheck } from "../queryChecks"
import { referencedDeclareEntries } from "../references"
import type { DraftProblem } from "../variableDrafts"
import type { VariableOptionsState } from "../useVariableOptions"
import { Field, FieldRow, Fields, MonoInput } from "./Field"
import { Notice } from "./Notice"
import { OptionsPreview } from "./OptionsPreview"
import { SelectionOptions } from "./SelectionOptions"

const NONE_COLUMN = "__none__"
const REGEX_PREVIEW_DELAY_MS = 200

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
  declaredAbove: string[]
  hasTimeRange: boolean
  savedOptions:
    | (VariableOptionsState & Pick<FetchedVariableOptions, "context">)
    | undefined
  onChange: (variable: ListVariable) => void
}

export const QueryListForm = ({
  variable,
  problem,
  entriesAbove,
  declaredAbove,
  hasTimeRange,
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
  const precheck = queryPrecheck(source.query, { declaredAbove, hasTimeRange })
  const queryInputs = JSON.stringify([
    source.query,
    referencedDeclareEntries(source.query, entriesAbove),
    precheck,
  ])
  const rows = result?.kind === "rows" ? result.rows : null
  const runError = result?.kind === "error" ? result.error : null
  const previewError = normalized?.kind === "error" ? normalized.error : null
  const filtering = !!rows && !!source.regex && !normalized
  const saved =
    !precheck &&
    savedOptions?.status === "ready" &&
    savedOptions.context === variableOptionsContext(variable, entriesAbove)
      ? savedOptions
      : null
  const columns = rows?.columns.map((column) => column.name) ?? savedColumns
  const preview = rows
    ? normalized?.kind === "ready"
      ? normalized
      : null
    : saved
  const showPreview = preview !== null && !runError && !previewError
  const returnedNoRows = rows !== null && rows.rows.length === 0

  const setSource = (patch: Partial<QueryListVariable["source"]>) =>
    onChange({ ...variable, source: { ...source, ...patch } })

  const runQuery = async () => {
    if (precheck) {
      setResult({ kind: "error", error: precheck })
      return
    }
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setRunning(true)
    const response = await fetchQueryRows(
      quest,
      source.query,
      entriesAbove,
      controller.signal,
    )
    if (controller.signal.aborted) return
    setRunning(false)
    setResult(response)
  }

  // The editor stays mounted, but neither a pending request nor its result
  // belongs to the next SQL or set of bound values.
  useLayoutEffect(() => {
    setRunning(false)
    setResult(null)
    setSavedColumns(null)
    return () => abortRef.current?.abort()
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
          onChange={(query) => setSource({ query })}
          onSubmit={runQuery}
        />
      </Field>
      <RunRow>
        <Button
          variant="secondary"
          prefixIcon={<PlayIcon size={14} />}
          onClick={runQuery}
          disabled={running}
          data-hook="variable-run-query"
        >
          {running ? "Running..." : "Run query"}
        </Button>
        {filtering ? (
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
        {columns && columns.length > 1 && (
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
      </Notices>
      {columns && (
        <>
          <FieldRow>
            <Field
              label="Label column"
              hint="Shown in the picker instead of the value."
            >
              <SelectMenuControl
                labelFontSize="1.4rem"
                name="label-column"
                value={source.labelColumn ?? NONE_COLUMN}
                options={[
                  { value: NONE_COLUMN, label: "(none)" },
                  ...columns.map((name) => ({ value: name, label: name })),
                ]}
                onValueChange={(labelColumn) =>
                  setSource({
                    labelColumn:
                      labelColumn === NONE_COLUMN ? undefined : labelColumn,
                  })
                }
              />
            </Field>
          </FieldRow>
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
                onChange={(e) =>
                  setSource({ regex: e.target.value || undefined })
                }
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
          <SelectionOptions variable={variable} onChange={onChange} />
        </>
      )}
    </Fields>
  )
}
