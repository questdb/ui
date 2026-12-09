// Why a ready notebook or monitoring dashboard stayed in the background
// instead of coming to the front: the user (or agent) moved to another tab, or
// the editor was busy. Its failure reason in telemetry; the user gets one
// "ready" notice whatever the cause (useReadyInBackgroundToast).
export type ReadyInBackgroundCause = "tab_changed" | "editor_running"

// Whether the user (or agent) moved on from the tab active at the click. Only
// a switch to another tab counts: one to the ready notebook itself shows it
// already, as bringing it to the front would.
export const movedToAnotherTab = (
  activeBufferId: number | undefined,
  activeAtClick: number | undefined,
  readyBufferId: number | undefined,
) => activeBufferId !== activeAtClick && activeBufferId !== readyBufferId
