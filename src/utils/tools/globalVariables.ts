import { prepareVariables } from "../../scenes/Editor/Notebook/variables/prepareVariables"
import { commitVariables } from "../../scenes/Editor/Notebook/variables/commitVariables"
import { GLOBAL_OPTIONS_OWNER } from "../../store/notebookOptions"
import {
  getNotebookGlobals,
  GlobalsChangedError,
  replaceNotebookGlobals,
  whenGlobalsRead,
} from "../../store/notebookGlobals"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import {
  describeGlobalNameConflict,
  globalNameConflicts,
} from "../../scenes/Editor/Notebook/variables/globals/globalNameConflict"
import {
  draftProblem,
  isBlockingDraftProblem,
  draftsFromVariables,
  PROBLEM_MESSAGES,
} from "../../scenes/Editor/Notebook/variables/variableDrafts"
import { isValidTimeRange } from "../../scenes/Editor/Notebook/variables/timeRange"
import { fetchedValuesEntry } from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import { getAgentQuest } from "../notebooks/notebookAIBridge"
import type { ValidateQueryResult } from "../questdb/types"
import type { NotebookVariable } from "../../store/notebook"
import { NotebookToolError } from "../notebooks/notebookToolError"
import {
  READ_DETAILS_WITHHELD,
  readNotice,
  readResult,
} from "./agentReadPolicy"
import type { Permissions } from "./permissions"
import {
  describeWireVariableError,
  hiddenVariableValues,
  resolveVariableWrites,
  storedVariableToWire,
  type VariableWrite,
} from "./variablesWire"

const failure = (error_code: string, message: string) => ({
  is_error: true,
  content: JSON.stringify({ error_code, message }),
})

const globalVariablesForAgent = (
  revision: number,
  variables: NotebookVariable[],
  canRead: boolean,
) => ({
  revision,
  variables: variables.map(storedVariableToWire),
  ...readNotice(canRead),
  ...readResult(canRead, () => ({
    current_variable_values: hiddenVariableValues(variables),
  })),
})

export const readGlobalVariables = async (canRead: boolean) => {
  const stored = await getNotebookGlobals()
  return globalVariablesForAgent(
    stored?.revision ?? 0,
    normalizeVariables(stored?.variables),
    canRead,
  )
}

export const dispatchApplyGlobalVariables = async (
  input: unknown,
  validateSql: ((sql: string) => Promise<ValidateQueryResult>) | undefined,
  resolvePermissions: () => Permissions,
  signal?: AbortSignal,
): Promise<{ content: string; is_error?: boolean }> => {
  const { variables, expected_revision, time_range } = (input ?? {}) as Record<
    string,
    unknown
  >
  const canRead = resolvePermissions().read
  if (variables === null) {
    return {
      content: JSON.stringify({
        applied: false,
        ...(await readGlobalVariables(canRead)),
      }),
    }
  }
  if (!Array.isArray(variables)) {
    return failure(
      "validation",
      "variables must be the complete ordered array, or null to preserve all globals.",
    )
  }
  if (
    typeof expected_revision !== "number" ||
    !Number.isSafeInteger(expected_revision) ||
    expected_revision < 0
  ) {
    return failure(
      "state_not_fetched",
      "Call get_global_variables and supply its revision as expected_revision before replacing globals.",
    )
  }
  const before = await getNotebookGlobals()
  if ((before?.revision ?? 0) !== expected_revision) {
    return failure("state_stale", new GlobalsChangedError().message)
  }
  if (time_range != null && !isValidTimeRange(time_range)) {
    return failure(
      "validation",
      "time_range must be null or valid {from, to} bounds for validating time-dependent globals.",
    )
  }
  const saved = normalizeVariables(before?.variables)
  for (const [index, variable] of variables.entries()) {
    const error = describeWireVariableError(variable, saved)
    if (error) return failure("validation", `variables[${index}] ${error}.`)
  }
  const next = resolveVariableWrites(variables as VariableWrite[], saved)
  const drafts = draftsFromVariables(next, "global")
  for (const [index, { variable }] of drafts.entries()) {
    const problem = draftProblem(drafts, index)
    if (problem && isBlockingDraftProblem(problem))
      return failure(
        "validation",
        `Variable ${variable.name}: ${PROBLEM_MESSAGES[problem]}`,
      )
  }
  const [conflict] = await globalNameConflicts(next)
  if (conflict) {
    return failure(
      "validation",
      `Variable ${conflict.name}: ${describeGlobalNameConflict(conflict)}`,
    )
  }
  const quest = getAgentQuest()
  const validateWithQuest = quest
    ? (sql: string) => quest.validateQuery(sql, signal)
    : undefined
  // Without Read, the saved values stay out of the agent's own validation.
  const validate = canRead
    ? (validateSql ?? validateWithQuest)
    : (validateWithQuest ?? validateSql)
  if (next.length > 0 && !validate) {
    return failure(
      "workspace_unavailable",
      "SQL validation is unavailable; globals have not been changed.",
    )
  }
  const timeRange = isValidTimeRange(time_range) ? time_range : undefined
  const prepared = await prepareVariables({
    quest,
    settings: { variables: next, timeRange },
    prefixEntries: [],
    options: {},
    errors: {},
    changed: next.map((variable) => variable.name),
    refresh: next.map((variable) => variable.name),
    signal: signal ?? new AbortController().signal,
    validateSql: validate,
  })
  try {
    let revision = expected_revision
    await commitVariables(
      GLOBAL_OPTIONS_OWNER,
      prepared,
      async () => {
        if (canRead && !resolvePermissions().read)
          throw new NotebookToolError("validation", READ_DETAILS_WITHHELD)
        revision = await replaceNotebookGlobals(next, expected_revision, signal)
      },
      signal ?? new AbortController().signal,
    )
    // The provider refreshes changed lists and notifies mounted notebooks.
    // Headless runs resolve their own context.
    await whenGlobalsRead()
    return {
      content: JSON.stringify({
        applied: true,
        ...globalVariablesForAgent(revision, next, canRead),
        ...readResult(canRead, () => ({
          variable_errors: prepared.errors,
          validated_variable_values: Object.entries(prepared.options).map(
            ([name, fetched]) => fetchedValuesEntry(name, fetched),
          ),
        })),
      }),
    }
  } catch (error) {
    if (error instanceof GlobalsChangedError)
      return failure("state_stale", error.message)
    throw error
  }
}
