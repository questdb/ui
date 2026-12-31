import { keepListValues } from "../../scenes/Editor/Notebook/variables/keepListValues"
import {
  prepareSharedVariables,
  storedSharedListValues,
} from "../notebooks/notebookVariableOptions"
import {
  fetchedValuesEntry,
  isQueryList,
} from "../../scenes/Editor/Notebook/variables/options/fetchVariableOptions"
import { changedVariableNames } from "../../scenes/Editor/Notebook/variables/variableChanges"
import { GLOBAL_OPTIONS_OWNER } from "../../store/notebookOptions"
import {
  clearLocalGlobalRevision,
  getNotebookGlobals,
  noteLocalGlobalRevision,
  replaceNotebookGlobals,
  whenGlobalsRead,
} from "../../store/notebookGlobals"
import { signalGlobalVariablesMutation } from "../notebooks/notebookFreshness"
import { normalizeVariables } from "../../scenes/Editor/Notebook/variables/normalizeVariables"
import {
  describeGlobalNameConflict,
  globalNameConflicts,
} from "../../scenes/Editor/Notebook/variables/globals/globalNameConflict"
import {
  isValidNewTimeRange,
  NEW_TIME_RANGE_ERROR,
} from "../../scenes/Editor/Notebook/variables/timeRange"
import { getAgentQuest } from "../notebooks/notebookAIBridge"
import type { ValidateQueryResult } from "../questdb/types"
import type { NotebookVariable } from "../../store/notebook"
import { refuse, refuseIfStopped, storeChange } from "../../store/storeChange"
import { NotebookToolError } from "../notebooks/notebookToolError"
import {
  READ_DETAILS_WITHHELD,
  readNotice,
  readResult,
} from "./agentReadPolicy"
import type { Permissions } from "./permissions"
import {
  hiddenVariableValues,
  readVariableWrites,
  storedVariableToWire,
  undeclaredForAgent,
  type VariableWrite,
  type VariableWrites,
} from "./variablesWire"

const failure = (error_code: string, message: string, hint?: string) => ({
  is_error: true,
  content: JSON.stringify({
    error_code,
    message,
    ...(hint !== undefined && { hint }),
  }),
})

const staleGlobals = () =>
  failure(
    "state_stale",
    "Global variables changed. Call get_global_variables and retry with its revision.",
  )

const globalNameConflict = async (variables: NotebookVariable[]) => {
  const [conflict] = await globalNameConflicts(variables)
  if (!conflict) return undefined
  const scope =
    conflict.notebooks.length === 1 ? "that notebook" : "those notebooks"
  return failure(
    "validation",
    `Variable ${conflict.name}: ${describeGlobalNameConflict(conflict)}`,
    `Choose another name, or remove or rename the local variable in ${scope} via apply_notebook_state, then retry.`,
  )
}

export const readGlobalVariables = async (canRead: boolean) => {
  const stored = await getNotebookGlobals()
  const variables = normalizeVariables(stored?.variables)
  const values = canRead ? await storedSharedListValues(variables) : {}
  return {
    revision: stored?.revision ?? 0,
    variables: variables.map(storedVariableToWire),
    ...readNotice(canRead),
    ...readResult(canRead, () => ({
      current_variable_values: hiddenVariableValues(variables),
      variable_values: variables
        .filter(isQueryList)
        .map(({ name }) => fetchedValuesEntry(name, values[name])),
    })),
  }
}

export const dispatchApplyGlobalVariables = async (
  input: unknown,
  validateSql: ((sql: string) => Promise<ValidateQueryResult>) | undefined,
  resolvePermissions: () => Permissions,
  signal?: AbortSignal,
  localConversationId?: string,
): Promise<{ content: string; is_error?: boolean }> => {
  const { variables, expected_revision, time_range } = (input ?? {}) as Record<
    string,
    unknown
  >
  const canRead = resolvePermissions().read
  if (variables === null) return { content: JSON.stringify({ applied: false }) }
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
    return staleGlobals()
  }
  if (time_range != null && !isValidNewTimeRange(time_range)) {
    return failure("validation", `time_range ${NEW_TIME_RANGE_ERROR}`)
  }
  const saved = normalizeVariables(before?.variables)
  let writes: VariableWrites
  try {
    writes = readVariableWrites(variables as VariableWrite[], saved, {
      scope: "global",
    })
  } catch (error) {
    if (error instanceof NotebookToolError)
      return failure("validation", error.message)
    throw error
  }
  const { variables: next, given, added } = writes
  // An import can bring a notebook variable that hides a global. Only a name
  // that this call adds makes a new conflict.
  const conflict = await globalNameConflict(added)
  if (conflict) return conflict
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
  const timeRange = time_range ?? undefined
  const changedNames = changedVariableNames(saved, next)
  const prepared = await prepareSharedVariables(
    {
      quest,
      signal: signal ?? new AbortController().signal,
      validateSql: validate,
      validateAll: true,
      changed: changedNames,
      force: new Set(),
    },
    next,
    timeRange,
  )
  let revision = expected_revision
  let lateConflict: ReturnType<typeof failure> | undefined
  const outcome = await storeChange(async () => {
    // Local saves during validation do not advance the global revision.
    // Recheck while the transaction holds both buffers and globals.
    lateConflict = await globalNameConflict(added)
    if (lateConflict) refuse({ kind: "stopped" })
    if (canRead && !resolvePermissions().read)
      throw new NotebookToolError("validation", READ_DETAILS_WITHHELD)
    refuseIfStopped(signal)
    revision = await replaceNotebookGlobals(next, expected_revision, signal)
  }, signal)
  if (lateConflict) return lateConflict
  if (outcome.kind === "globals_changed") return staleGlobals()
  if (outcome.kind === "full")
    return failure(
      "persist_failed",
      "The shared variables could not be saved, and nothing was changed. The browser storage may be full. Tell the user to free up space (clear old query history or notebooks), then retry.",
    )
  if (outcome.kind === "storage_error")
    return failure(
      "persist_failed",
      "The shared variables could not be saved due to a browser storage error, and nothing was changed.",
    )
  if (outcome.kind !== "stored") throw new DOMException("Aborted", "AbortError")
  noteLocalGlobalRevision(revision)
  try {
    if (changedNames.length > 0) {
      signalGlobalVariablesMutation(localConversationId)
    }
    await keepListValues(GLOBAL_OPTIONS_OWNER, prepared, false, {
      expectedGlobalsRevision: revision,
    })
    // The provider adopts the prepared values and notifies mounted notebooks.
    // Headless runs resolve their own context.
    await whenGlobalsRead(prepared, revision)
  } finally {
    clearLocalGlobalRevision(revision)
  }
  return {
    content: JSON.stringify({
      applied: true,
      revision,
      ...readNotice(canRead),
      ...(canRead
        ? { variable_values: prepared.report }
        : {
            variables_not_validated: given.map(({ name }) => name),
            variable_values: undeclaredForAgent(
              { variables: next, timeRange },
              given,
            ),
          }),
    }),
  }
}
