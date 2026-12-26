import "../../test/stubBrowserGlobals"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../store/db"
import type { ModelToolsClient } from "../ai/aiAssistant"
import { createUserActionDigestState } from "../../providers/AIConversationProvider/userActionDigest"
import {
  __resetNotebookAIBridgeForTests,
  getBufferActionSeq,
  signalUserEdit,
} from "../notebooks/notebookAIBridge"
import { createNotebookFreshness } from "../notebooks/notebookFreshness"
import type { Permissions } from "../tools/permissions"
import { dispatchTool } from "../tools/dispatch"
import { mcpTools } from "../tools/tools"
import { createPermissionsNoticeState, deferUntilSent } from "./deferUntilSent"
import { dispatchMCPTool } from "./dispatchMCPTool"
import { EXPECTED_MCP_VERSION } from "./protocolVersion"
import { textOf } from "./types"

// Every tool succeeds, and one that creates a notebook creates buffer 7.
vi.mock("../tools/dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/dispatch")>()),
  dispatchTool: vi.fn(() =>
    Promise.resolve({ content: JSON.stringify({ bufferId: 7 }) }),
  ),
}))

const WRITE: Permissions = { grantSchemaAccess: true, read: true, write: true }
const READ_ONLY: Permissions = { ...WRITE, write: false }
const NO_READ: Permissions = { ...WRITE, read: false, write: false }
const unlimited = (live: Permissions) => live
const NOTICE =
  /^\[Permissions updated since last call: grantSchemaAccess=true, read=true, write=true\./

beforeEach(async () => {
  __resetNotebookAIBridgeForTests()
  await db.buffers.clear()
  await db.buffers.put({
    id: 1,
    label: "Sample notebook",
    value: "",
    position: 0,
    notebookViewState: { cells: [], settings: { layoutMode: "list" } },
  })
})

afterEach(() => {
  __resetNotebookAIBridgeForTests()
})

// A call on notebook 1, which the agent has read, made after the user granted
// write and added a cell the agent was not told about.
const prepareCall = (name: string, isOriginalConnection = true) => {
  const freshness = createNotebookFreshness()
  freshness.recordRead(1, getBufferActionSeq(1))
  const recordRead = vi.spyOn(freshness, "recordRead")
  const permissionsNotice = createPermissionsNoticeState(READ_ONLY).of(
    undefined,
    unlimited,
  )
  const userActions = createUserActionDigestState()
  userActions.apply({ kind: "user_added_cell", bufferId: 1, cellId: "u1" })
  const deferred = deferUntilSent(
    {
      modelToolsClient: {} as ModelToolsClient,
      freshness,
      metaToolContext: {
        getActiveBufferId: () => 1,
        getWorkspace: () => ({
          tabs: [
            {
              buffer_id: 1,
              label: "Sample notebook",
              kind: "notebook",
              archived: false,
            },
          ],
          active: { buffer_id: 1, label: "Sample notebook", kind: "notebook" },
        }),
        getDigest: () => userActions.peek(),
      },
      getPermissions: () => WRITE,
      validateSql: () =>
        Promise.resolve({ query: "", columns: [], timestamp: 0 }),
    },
    {
      permissionsNotice,
      userActions,
      isOriginalConnection: () => isOriginalConnection,
    },
  )
  const dispatch = async () => {
    const result = await dispatchMCPTool(
      {
        v: EXPECTED_MCP_VERSION,
        type: "tool_call",
        requestId: `r-${name}`,
        name,
        arguments: { buffer_id: 1 },
        deadlineMs: null,
      },
      deferred.ctx,
    )
    return result.content.map(textOf).join("\n")
  }
  const pendingActions = () => userActions.capture()?.digest.added
  return {
    dispatch,
    settle: deferred.settle,
    freshness,
    recordRead,
    permissionsNotice,
    pendingActions,
  }
}

describe.each(mcpTools.map(({ name }) => name))("a %s result", (name) => {
  it("that is dropped tells the agent nothing", async () => {
    // Given
    const call = prepareCall(name)

    // When
    await call.dispatch()
    call.settle(false)

    // Then
    expect(call.recordRead).not.toHaveBeenCalled()
    expect(call.permissionsNotice.capture(WRITE).due).toBe(true)
    expect(call.pendingActions()).toEqual(new Set(["u1"]))
  })

  it("that is sent counts what it carries as told", async () => {
    // Given
    const call = prepareCall(name)

    // When
    const text = await call.dispatch()
    call.settle(true)

    // Then the notice and the actions it reported since the last check are
    // told
    expect(text).toMatch(NOTICE)
    expect(call.permissionsNotice.capture(WRITE).due).toBe(false)
    expect(call.pendingActions()).toEqual(
      /<since_last_check>[^]*added: \[u1\]/.test(text)
        ? undefined
        : new Set(["u1"]),
    )
  })
})

it("carries the permission notice behind the reason of a failed call", async () => {
  // Given the user granted write, and the agent's next call fails
  const call = prepareCall("run_query")
  vi.mocked(dispatchTool).mockResolvedValueOnce({
    content: "Invalid column: amount",
    is_error: true,
  })

  // When its result is sent
  const failed = await call.dispatch()
  call.settle(true)

  // Then it starts with the error, and the change is told
  expect(failed).toMatch(
    /^Invalid column: amount\n\n\[Permissions updated since last call: grantSchemaAccess=true, read=true, write=true\.\]/,
  )
  expect(call.permissionsNotice.capture(WRITE).due).toBe(false)
})

it("keeps the permission notice due after a result sent over a new connection", async () => {
  // Given a call whose bridge can have cancelled it while the console was
  // offline
  const call = prepareCall("run_query", false)

  // When its result, which carries the notice, is sent after the reconnect
  const text = await call.dispatch()
  call.settle(true)

  // Then the next result carries it too
  expect(text).toMatch(NOTICE)
  expect(call.permissionsNotice.capture(WRITE).due).toBe(true)
})

it.each([
  ["get_notebook_state", 1, "stale"],
  ["get_workspace_state", 1, "stale"],
  ["create_notebook", 7, "not_fetched"],
  ["duplicate_notebook", 7, "not_fetched"],
] as const)(
  "trusts the notebook a %s result shows only once the result is sent",
  async (name, bufferId, unread) => {
    // Given the user edited notebook 1 since the agent read it
    const dropped = prepareCall(name)
    const sent = prepareCall(name)
    if (unread === "stale") signalUserEdit(1)

    // When one result is dropped, and another is sent
    await dropped.dispatch()
    dropped.settle(false)
    await sent.dispatch()
    sent.settle(true)

    // Then only the sent one vouches for the notebook it shows
    expect(dropped.freshness.assertFresh(bufferId)).toBe(unread)
    expect(sent.freshness.assertFresh(bufferId)).toBe("fresh")
  },
)

it("keeps a permission change made while a result was in flight for the next one", () => {
  // Given a result that captured the notice of a write grant
  const notice = createPermissionsNoticeState(READ_ONLY).of(
    undefined,
    unlimited,
  )
  const inFlight = notice.capture(WRITE)

  // When the user changes the permissions again before that result is sent
  inFlight.finish(true)

  // Then the next result still carries a notice
  expect(inFlight.due).toBe(true)
  expect(notice.capture(NO_READ).due).toBe(true)
})

it("keeps the notice due after a change that may not have reached the agent was undone", () => {
  // Given a result that saw write taken away and was dropped, while an older
  // result of a call from before the change is still on its way
  const notice = createPermissionsNoticeState(WRITE).of(undefined, unlimited)
  const older = notice.capture(WRITE)
  notice.capture(READ_ONLY).finish(false)
  older.finish(true)

  // When the user grants write again
  const next = notice.capture(WRITE)
  next.finish(true)

  // Then the next result says so, once
  expect(next.due).toBe(true)
  expect(notice.capture(WRITE).due).toBe(false)
})

// A call's context, for a turn whose chat answer takes suggested queries
// when onSuggestedQuery is given.
const deferSuggestion = (onSuggestedQuery?: (sql: string) => void) =>
  deferUntilSent(
    {
      modelToolsClient: {} as ModelToolsClient,
      freshness: createNotebookFreshness(),
      metaToolContext: {
        getActiveBufferId: () => null,
        getWorkspace: () => null,
        getDigest: () => null,
      },
      getPermissions: () => WRITE,
      validateSql: () =>
        Promise.resolve({ query: "", columns: [], timestamp: 0 }),
      onSuggestedQuery,
    },
    {
      permissionsNotice: createPermissionsNoticeState(WRITE).of(
        undefined,
        unlimited,
      ),
      userActions: createUserActionDigestState(),
      isOriginalConnection: () => true,
    },
  )

it.each([
  ["sent", true, [["SELECT 1"]]],
  ["dropped", false, []],
] as const)(
  "shows a suggested query whose result is %s only if the agent got it",
  (_, sent, shown) => {
    // Given a call of a chat answer that takes a suggested query
    const onSuggestedQuery = vi.fn()
    const deferred = deferSuggestion(onSuggestedQuery)

    // When the call suggests a query, and its result is then sent or dropped
    deferred.ctx.onSuggestedQuery?.("SELECT 1")
    const shownBeforeResult = onSuggestedQuery.mock.calls.length
    deferred.settle(sent)

    // Then the answer shows the query only once the agent was told it does
    expect(shownBeforeResult).toBe(0)
    expect(onSuggestedQuery.mock.calls).toEqual(shown)
  },
)

it("offers no suggestion to a call whose turn takes none", () => {
  // Given a call that no chat answer takes, like one from the terminal
  const deferred = deferSuggestion()

  // Then its context has nowhere to show a suggestion
  expect(deferred.ctx.onSuggestedQuery).toBeUndefined()
})

it("tells each chat's agent of a Read grant with its first call that can read", async () => {
  // Given chat agents whose calls are sent, as the bridge makes them
  const notice = createPermissionsNoticeState(NO_READ)
  const send = async (
    conversationId: string,
    limit: (live: Permissions) => Permissions = unlimited,
  ) => {
    const deferred = deferUntilSent(
      {
        modelToolsClient: {} as ModelToolsClient,
        freshness: createNotebookFreshness(),
        metaToolContext: {
          getActiveBufferId: () => null,
          getWorkspace: () => null,
          getDigest: () => null,
        },
        getPermissions: () => limit(READ_ONLY),
        validateSql: () =>
          Promise.resolve({ query: "", columns: [], timestamp: 0 }),
      },
      {
        permissionsNotice: notice.of(conversationId, limit),
        userActions: createUserActionDigestState(),
        isOriginalConnection: () => true,
      },
    )
    const result = await dispatchMCPTool(
      {
        v: EXPECTED_MCP_VERSION,
        type: "tool_call",
        requestId: `r-${conversationId}`,
        name: "list_cells",
        arguments: { buffer_id: 1 },
        deadlineMs: null,
        conversationId,
      },
      deferred.ctx,
    )
    deferred.settle(true)
    return result.content.map(textOf).join("\n")
  }
  const withoutRead = (live: Permissions) => ({
    ...live,
    read: false,
    write: false,
  })

  // When the user grants Read while chat 1's turn started without it runs,
  // that turn makes a call, chat 2's next turn makes one, and then chat 1's
  const turnWithoutRead = await send("chat-1", withoutRead)
  const otherChat = await send("chat-2")
  const nextTurn = await send("chat-1")

  // Then each chat's agent hears of the grant once a call of its can read
  const granted =
    /^\[Permissions updated since last call: grantSchemaAccess=true, read=true, write=false\.\]/
  expect(turnWithoutRead).not.toContain("Permissions updated")
  expect(otherChat).toMatch(granted)
  expect(nextTurn).toMatch(granted)
})
