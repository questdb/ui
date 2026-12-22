import { useEffect } from "react"
import {
  runImportRunRequest,
  type RunImportedCells,
} from "../../../utils/notebooks/importRunRequests"

// The first live open of an imported notebook runs the cells its import asked
// for. A closed tab's preview runs nothing and leaves the request in place.
// Call it after the notebook's controller is registered.
export const useImportRunsOnOpen = (
  bufferId: number,
  preview: boolean,
  run: RunImportedCells,
) => {
  useEffect(() => {
    if (preview) return
    void runImportRunRequest(bufferId, run)
  }, [bufferId, preview, run])
}
