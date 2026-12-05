import type {
  QwpResultBatch,
  QwpResultColumn,
  QwpResultValue,
} from "@questdb/browser-client"
import type { ColumnDefinition, DatasetType } from "../types"
import {
  cellFormatter,
  columnDefinition,
  hasDimensionsInValues,
  sameAsExec,
  type CellFormatter,
} from "./format"

const firstArrayDimensions = (values: readonly QwpResultValue[]) => {
  for (const value of values) {
    if (value !== null && typeof value === "object" && "dimensions" in value) {
      return value.dimensions.length
    }
  }
  return undefined
}

/** Accumulates a query's result batches as `/exec` columns and dataset. */
export class QwpResultCollector {
  readonly dataset: DatasetType[] = []
  private schema?: readonly QwpResultColumn[]
  private formatters: CellFormatter[] = []
  private arrayDimensions: (number | undefined)[] = []

  add(batch: QwpResultBatch) {
    const { columns, rowCount } = batch
    if (!this.schema) {
      this.schema = columns
      this.formatters = columns.map(cellFormatter)
    }
    const start = this.dataset.length
    for (let row = 0; row < rowCount; row++) {
      this.dataset.push(new Array(columns.length) as DatasetType)
    }
    for (let index = 0; index < columns.length; index++) {
      const column = columns[index]
      const { values } = column
      // A QWP version 3 schema names the dimensions of most array columns, so
      // only the rest look for an array among their values.
      if (
        this.arrayDimensions[index] === undefined &&
        hasDimensionsInValues(column) &&
        rowCount > 0
      ) {
        this.arrayDimensions[index] = firstArrayDimensions(values)
      }
      const format = this.formatters[index]
      // ExecCell is what JSON.parse returns: DatasetType understates it.
      const cells = values as DatasetType
      if (format === sameAsExec) {
        for (let row = 0; row < rowCount; row++) {
          this.dataset[start + row][index] = cells[row]
        }
      } else {
        for (let row = 0; row < rowCount; row++) {
          this.dataset[start + row][index] = format(
            values[row],
          ) as DatasetType[0]
        }
      }
    }
  }

  get columns(): ColumnDefinition[] {
    return (this.schema ?? []).map((column, index) =>
      columnDefinition(column, this.arrayDimensions[index]),
    )
  }
}
