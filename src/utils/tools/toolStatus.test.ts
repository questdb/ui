import { describe, expect, it } from "vitest"
import { AIOperationStatus } from "../../providers/AIStatusProvider"
import {
  STATE_NOT_FETCHED_MESSAGE,
  STATE_STALE_MESSAGE,
  applyStaleNotebookResult,
  notFetchedNotebookResult,
  notebookToolErrorResult,
  staleNotebookResult,
} from "../notebooks/notebookToolMessages"
import { NotebookToolError } from "../notebooks/notebookToolError"
import { toolErrorDetail, toolStatusOf } from "./toolStatus"
import { bridgeTools } from "./tools"

// A suggestion is part of the answer, and the bridge shows the step of the
// two workspace reads itself.
const TOOLS_WITHOUT_STATUS = [
  "suggest_query",
  "get_workspace_state",
  "get_recent_user_actions",
]

describe("toolStatusOf", () => {
  it("has a status for every tool the console offers, except the ones that show no step", () => {
    // When
    const withoutStatus = bridgeTools
      .map(({ name }) => name)
      .filter((name) => toolStatusOf(name) === null)

    // Then
    expect(withoutStatus.sort()).toEqual([...TOOLS_WITHOUT_STATUS].sort())
  })

  it.each([
    ["get_global_variables", AIOperationStatus.InspectingNotebook],
    ["apply_global_variables", AIOperationStatus.UpdatingGlobalVariables],
    ["set_cell_time_range", AIOperationStatus.UpdatingCell],
  ])("maps %s to %s", (toolName, expectedStatus) => {
    // Given a tool added for notebook time ranges or global variables
    // When its operation status is looked up
    const status = toolStatusOf(toolName)

    // Then it matches the status dispatched by that tool
    expect(status).toBe(expectedStatus)
  })
})

describe("toolErrorDetail", () => {
  const changed = "Not done: the notebook changed in the meantime."
  const unread = "Not done: the notebook had not been read first."

  it.each([
    ["an edit after the user's", staleNotebookResult().content, changed],
    ["the same, over the bridge", STATE_STALE_MESSAGE, changed],
    [
      "a rebuild after the user's",
      applyStaleNotebookResult(7).content,
      changed,
    ],
    ["an edit without a read", notFetchedNotebookResult().content, unread],
    ["the same, over the bridge", STATE_NOT_FETCHED_MESSAGE, unread],
    [
      "an edit of a closed notebook",
      notebookToolErrorResult(
        new NotebookToolError(
          "archived",
          "Notebook 7 was archived while this edit was in flight; nothing was changed. Call get_notebook_state to re-sync, then retry.",
        ),
      ).content,
      "Notebook 7 was archived while this edit was in flight; nothing was changed.",
    ],
    [
      "a query's error",
      "Invalid column: call get_x",
      "Invalid column: call get_x",
    ],
    [
      "a schema tool permission denial",
      "PERMISSION_DENIED: tool 'get_tables' requires the 'grantSchemaAccess' permission.",
      "Not allowed: Schema access permission is off.",
    ],
    [
      "a schema denial whose grant starts next turn",
      "PERMISSION_DENIED: tool 'get_tables' requires the 'grantSchemaAccess' permission. The 'grantSchemaAccess' permission is granted, but it starts with the user's next message.",
      "Not allowed in this turn: Schema access permission starts with your next message.",
    ],
    [
      "a read SQL permission denial",
      "PERMISSION_DENIED: this SQL needs the 'read' permission to execute.",
      "Not allowed: Read permission is off.",
    ],
    [
      "a chart image permission denial",
      "PERMISSION_DENIED: a picture of a chart shows query results, so get_cell_image needs the 'read' permission.",
      "Not allowed: Read permission is off.",
    ],
    [
      "a write SQL permission denial",
      "PERMISSION_DENIED: this SQL is 'INSERT' (write operation) and requires the 'write' permission.",
      "Not allowed: Write permission is off.",
    ],
  ])(
    "gives the user the reason for refusing %s, without what the agent has to do",
    (_, content, reason) => {
      expect(toolErrorDetail(content)).toBe(reason)
    },
  )

  it.each([
    [
      "stale global variables",
      JSON.stringify({
        error_code: "state_stale",
        message:
          "Global variables changed. Call get_global_variables and retry with its revision.",
      }),
      "Not done: global variables changed in the meantime.",
    ],
    [
      "unread global variables",
      JSON.stringify({
        error_code: "state_not_fetched",
        message:
          "Call get_global_variables and supply its revision as expected_revision before replacing globals.",
      }),
      "Not done: global variables had not been read first.",
    ],
    [
      "full browser storage while saving global variables",
      JSON.stringify({
        error_code: "persist_failed",
        message:
          "The shared variables could not be saved, and nothing was changed. The browser storage may be full. Tell the user to free up space (clear old query history or notebooks), then retry.",
      }),
      "The shared variables could not be saved, and nothing was changed. The browser storage may be full.",
    ],
    [
      "a browser storage error while saving global variables",
      JSON.stringify({
        error_code: "persist_failed",
        message:
          "The shared variables could not be saved due to a browser storage error, and nothing was changed.",
      }),
      "The shared variables could not be saved due to a browser storage error, and nothing was changed.",
    ],
  ])(
    "formats apply_global_variables failure for %s without agent instructions",
    (_, content, expected) => {
      // Given a structured error returned by apply_global_variables
      // When formatted for the user
      const detail = toolErrorDetail(content, "apply_global_variables")

      // Then the user sees clean global-variable copy
      expect(detail).toBe(expected)
    },
  )

  it("never applies global-variable copy to non-global tools", () => {
    // Given structured state_not_fetched and persist_failed payloads from notebook tools
    const notebookNotFetched = notFetchedNotebookResult().content
    const customNotFetched = JSON.stringify({
      error_code: "state_not_fetched",
      message: "Notebook state missing before edit.",
    })
    const notebookPersistFailed = notebookToolErrorResult(
      new NotebookToolError(
        "persist_failed",
        "The change could not be saved, and nothing was changed. The browser storage may be full.",
      ),
    ).content
    const customPersistFailed = JSON.stringify({
      error_code: "persist_failed",
      message:
        "Save failed. Tell the user to check storage space before retrying.",
    })

    // When formatted for other tools or with no tool name
    // Then notebook and generic messages stay intact without global-variable wording
    expect(toolErrorDetail(notebookNotFetched, "update_cell")).toBe(unread)
    expect(toolErrorDetail(customNotFetched, "update_cell")).toBe(
      "Notebook state missing before edit.",
    )
    expect(toolErrorDetail(customNotFetched)).toBe(
      "Notebook state missing before edit.",
    )
    expect(toolErrorDetail(notebookPersistFailed, "apply_notebook_state")).toBe(
      "The change could not be saved, and nothing was changed. The browser storage may be full.",
    )
    expect(toolErrorDetail(customPersistFailed, "update_cell")).toBe(
      "Save failed. Tell the user to check storage space before retrying.",
    )
    expect(toolErrorDetail(customPersistFailed)).toBe(
      "Save failed. Tell the user to check storage space before retrying.",
    )
  })
})
