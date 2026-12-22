import { toast } from "../../components/Toast"

const SCRIPT_RUNNING_TOAST_ID = "script-running"

// The one notice of a user's action refused because a running script locks
// the tabs (an AI suggestion to apply, an agent's change to view): the action
// is left for the user to repeat once the script ends. The script runs in an
// SQL tab or as a notebook's batch, so the notice names no place.
export const toastScriptRunning = (retry: string): void => {
  toast.info(`A script is running. ${retry}`, {
    toastId: SCRIPT_RUNNING_TOAST_ID,
  })
}
