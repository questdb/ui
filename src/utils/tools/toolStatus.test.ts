import { describe, expect, it } from "vitest"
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
      "Not allowed: Schema access permission is off. Schema access permission starts with your next message.",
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
})
