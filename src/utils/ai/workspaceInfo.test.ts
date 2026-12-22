import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { Buffer } from "../../store/buffers"
import { buildWorkspaceInfo, type WorkspaceInfo } from "./workspaceInfo"

const buffer = (id: number, overrides: Partial<Buffer> = {}): Buffer =>
  ({ id, label: `tab-${id}`, value: "", position: id, ...overrides }) as Buffer

type ActiveTab = NonNullable<WorkspaceInfo["active"]>

// Every field of the active tab but its buffer_id, with a change of the tab's
// stored row that the editor's activeBuffer misses: activeBuffer is the row as
// it was when the tab was activated, and only another activation refreshes it.
// buffer_id names the tab on screen, so it is activeBuffer's own.
const STORED_ROW_CHANGES: Record<
  Exclude<keyof ActiveTab, "buffer_id">,
  { change: string; row: Partial<Buffer>; expected: Partial<ActiveTab> }
> = {
  label: {
    change: "renamed by rename_tab, the tab bar or the notebook toolbar",
    row: { label: "Renamed" },
    expected: { label: "Renamed" },
  },
  archived: {
    change: "closed in another console window",
    row: { archived: true, position: -1 },
    expected: { archived: true },
  },
  kind: {
    change: "stored with another view state",
    row: { metricsViewState: { metrics: [] } as never },
    expected: { kind: "metrics" },
  },
}

// Every module that builds the agent's view of the workspace, and where the
// agent reads it.
const WORKSPACE_STATE_BUILDERS: Record<string, string> = {
  "src/scenes/Editor/AIChatWindow/index.tsx": "the AI chat's <workspace>",
  "src/providers/MCPBridgeProvider/useBridgeToolRunner.ts":
    "MCP get_workspace_state and <since_last_check>",
}
const WORKSPACE_INFO_MODULE = "src/utils/ai/workspaceInfo.ts"

const sourceModules = () =>
  readdirSync("src", { encoding: "utf8", recursive: true })
    .map((path) => `src/${path}`)
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))

describe("buildWorkspaceInfo", () => {
  it("lists every tab kind, open and closed, and marks the bound notebook", () => {
    // Given one tab of each kind, one of them closed
    const sql = buffer(1, { label: "Query", editorViewState: {} as never })
    const metrics = buffer(2, {
      label: "CPU",
      metricsViewState: { metrics: [] } as never,
    })
    const notebook = buffer(3, {
      label: "Trades",
      notebookViewState: {} as never,
      archived: true,
      position: -1,
    })

    // When the workspace is built for a chat bound to the notebook
    const ws = buildWorkspaceInfo([sql, metrics, notebook], sql, 3)

    // Then all tabs appear with their kind and state
    expect(ws?.tabs).toEqual([
      { buffer_id: 1, label: "Query", kind: "sql", archived: false },
      { buffer_id: 2, label: "CPU", kind: "metrics", archived: false },
      {
        buffer_id: 3,
        label: "Trades",
        kind: "notebook",
        archived: true,
        bound_to_this_chat: true,
      },
    ])
    expect(ws?.active).toEqual({
      buffer_id: 1,
      label: "Query",
      kind: "sql",
      archived: false,
    })
  })

  it("leaves out AI preview buffers", () => {
    // Given a diff preview buffer next to a real tab
    const preview = buffer(9, { isPreviewBuffer: true })
    const sql = buffer(1)

    // When the workspace is built
    const ws = buildWorkspaceInfo([preview, sql], sql)

    // Then only the real tab is listed
    expect(ws?.tabs.map((tab) => tab.buffer_id)).toEqual([1])
  })

  it("does not report the AI preview buffer as the active tab", () => {
    // Given the diff preview buffer is the active tab
    const preview = buffer(9, { isPreviewBuffer: true })
    const sql = buffer(1)

    // When the workspace is built
    const ws = buildWorkspaceInfo([preview, sql], preview)

    // Then no active tab is reported, so the agent never learns its id
    expect(ws?.active).toBeUndefined()
    expect(ws?.tabs.map((tab) => tab.buffer_id)).toEqual([1])
  })

  it("returns nothing when there are no tabs and no active buffer", () => {
    expect(buildWorkspaceInfo([], {} as Buffer)).toBeUndefined()
  })

  it.each(Object.entries(STORED_ROW_CHANGES))(
    "reads the active tab's %s from its stored row",
    (_field, { change, row, expected }) => {
      // Given the SQL tab "Alpha" on screen, whose stored row has since been
      // changed
      const activeBuffer = buffer(2, { label: "Alpha" })
      const stored = { ...activeBuffer, ...row }

      // When the workspace is built
      const ws = buildWorkspaceInfo([buffer(1), stored], activeBuffer, 2)

      // Then the active tab is described by its stored row, as in tabs[]
      expect(ws?.active, change).toEqual({
        buffer_id: 2,
        label: "Alpha",
        kind: "sql",
        archived: false,
        ...expected,
      })
      expect(ws?.tabs.find((tab) => tab.buffer_id === 2)).toEqual({
        ...ws?.active,
        bound_to_this_chat: true,
      })
    },
  )

  it("has a stored-row change above for every field of the active tab", () => {
    // Given a workspace with a tab on screen
    const ws = buildWorkspaceInfo([buffer(1)], buffer(1))

    // When its active tab's fields are listed
    const fields = Object.keys(ws?.active ?? {})

    // Then each one but buffer_id has a case in STORED_ROW_CHANGES
    expect(fields.sort()).toEqual(
      ["buffer_id", ...Object.keys(STORED_ROW_CHANGES)].sort(),
    )
  })

  it("describes a tab activated before the tab list holds it by the editor's row", () => {
    // Given a notebook just added and activated, not yet in the tab list
    const added = buffer(5, { label: "New", notebookViewState: {} as never })

    // When the workspace is built
    const ws = buildWorkspaceInfo([buffer(1)], added)

    // Then the notebook is still reported as the active tab
    expect(ws?.active).toEqual({
      buffer_id: 5,
      label: "New",
      kind: "notebook",
      archived: false,
    })
    expect(ws?.tabs.map((tab) => tab.buffer_id)).toEqual([1])
  })

  it("is the one builder of the agent's workspace, which takes only the id of the tab on screen", () => {
    // Given every source module
    const modules = sourceModules()

    // When the modules building the agent's workspace are listed, with the
    // fields they read of the editor's activeBuffer
    const builders = modules.filter(
      (path) =>
        path !== WORKSPACE_INFO_MODULE &&
        /\bbuildWorkspaceInfo\(/.test(readFileSync(path, "utf8")),
    )
    const activeBufferFields = Object.fromEntries(
      [WORKSPACE_INFO_MODULE, ...builders].map((path) => [
        path,
        [
          ...new Set(
            [
              ...readFileSync(path, "utf8").matchAll(
                /\bactiveBuffer\??\.(\w+)/g,
              ),
            ].map(([, field]) => field),
          ),
        ].filter((field) => field !== "id"),
      ]),
    )

    // Then they are the listed ones, and every field of the tab on screen
    // comes from its stored row
    expect(builders.sort()).toEqual(
      Object.keys(WORKSPACE_STATE_BUILDERS).sort(),
    )
    expect(activeBufferFields).toEqual(
      Object.fromEntries(
        [WORKSPACE_INFO_MODULE, ...builders].map((path) => [path, []]),
      ),
    )
  })
})
