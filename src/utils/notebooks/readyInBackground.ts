// Why a ready notebook or monitoring dashboard stayed in the background
// instead of coming to the front: the user (or agent) moved to another tab, or
// running queries lock the tabs. Also its failure reason in telemetry.
export type ReadyInBackgroundCause = "tab_changed" | "editor_running"

// The lock may come from a notebook batch, not only the SQL editor, so the
// text never names the editor.
export const readyInBackgroundMessage = (
  label: string,
  cause: ReadyInBackgroundCause,
) =>
  cause === "tab_changed"
    ? `${label} is ready. Open its tab to see it.`
    : `${label} is ready. Open its tab once the running queries finish.`
