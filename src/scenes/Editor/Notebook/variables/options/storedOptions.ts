import type { StoredVariableOptions } from "../../../../../store/notebookOptions"
import type { PrefetchedVariableOptions } from "./fetchVariableOptions"

export const fetchedFromStored = (
  rows: StoredVariableOptions[],
): PrefetchedVariableOptions =>
  Object.fromEntries(
    rows.map(({ owner: _, name, ...row }) => [
      name,
      {
        ...row,
        columns: row.columns ?? [],
        truncated: row.truncated ?? false,
        warnings: row.warnings ?? [],
      },
    ]),
  )
