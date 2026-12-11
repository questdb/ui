import type { ValidateQueryResult } from "../../utils/questdb/types"

export type SharedSqlConfirmation = {
  sql: string
  statementCount: number
  writeQueryTypes: string[]
  unclassified?: boolean
}

export const validateSharedSql = async (
  statements: readonly string[],
  validate: (sql: string) => Promise<ValidateQueryResult>,
) => {
  const results = await Promise.all(statements.map((sql) => validate(sql)))
  return {
    writeQueryTypes: results.flatMap((result) =>
      "queryType" in result ? [result.queryType] : [],
    ),
  }
}
