import type { RunCellGate } from "../tools/permissions"
import { runCellsAfterApply, type CellRunOutcome } from "./runCellsAfterApply"

const wasOpenedMidRun = (run: CellRunOutcome): boolean =>
  "summary" in run && run.summary.interruption === "mounted"

// A new notebook's first runs, while the user may open its tab at any moment.
// Once the tab is open, a background run's result is refused at commit (the
// open notebook owns the cell now), and nothing else would ever run the cell:
// its auto-refresh only starts once the cell has a result. Those cells run
// again; the run now goes to the open notebook.
export const runCellsRetryingOpened = async (
  bufferId: number,
  cells: Array<{ cellId: string; sql?: string }>,
  signal: AbortSignal | undefined,
  gate: RunCellGate,
): Promise<CellRunOutcome[]> => {
  const runs = await runCellsAfterApply(bufferId, cells, signal, gate)
  const interrupted = new Set(
    runs.filter(wasOpenedMidRun).map((run) => run.cellId),
  )
  if (interrupted.size === 0) return runs
  const retried = await runCellsAfterApply(
    bufferId,
    cells.filter((cell) => interrupted.has(cell.cellId)),
    signal,
    gate,
  )
  const byCell = new Map(retried.map((run) => [run.cellId, run]))
  return runs.map((run) => byCell.get(run.cellId) ?? run)
}
