import type { DeclareEntry } from "../../../../../store/notebook"
import type { ValidateQueryResult } from "../../../../../utils/questdb/types"
import { getQueriesFromText } from "../../../Monaco/utils"
import { mapVariablesError, renderVariablesParameter } from "../../declareUtils"
import { referencedDeclareEntries } from "../references"

export type OptionQueryVerdict = { ok: true } | { ok: false; error: string }

export const classifyOptionQuery = async (
  query: string,
  entriesAbove: DeclareEntry[],
  validate: (sql: string, variables?: string) => Promise<ValidateQueryResult>,
): Promise<OptionQueryVerdict> => {
  if (getQueriesFromText(query).length !== 1) {
    return { ok: false, error: "The query must be a single statement." }
  }
  const variables = renderVariablesParameter(
    referencedDeclareEntries(query, entriesAbove),
  )
  const result = await validate(query, variables?.text)
  if ("error" in result) {
    return { ok: false, error: mapVariablesError(variables, result).error }
  }
  if (!("columns" in result)) {
    return {
      ok: false,
      error: `The option query must be a SELECT, not ${result.queryType}.`,
    }
  }
  return { ok: true }
}
