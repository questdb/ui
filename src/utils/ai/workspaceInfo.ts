import { type Buffer, BufferType, bufferTypeOf } from "../../store/buffers"

export type TabKind = "notebook" | "sql" | "metrics"

export type WorkspaceTab = {
  buffer_id: number
  label: string
  kind: TabKind
  archived: boolean
  bound_to_this_chat?: boolean
}

export type WorkspaceInfo = {
  tabs: WorkspaceTab[]
  active?: {
    buffer_id: number
    label: string
    kind: TabKind
    archived?: boolean
  }
}

const KIND_BY_TYPE: Record<BufferType, TabKind> = {
  [BufferType.NOTEBOOK]: "notebook",
  [BufferType.METRICS]: "metrics",
  [BufferType.SQL]: "sql",
}

export const tabKindOf = (buffer: Buffer): TabKind =>
  KIND_BY_TYPE[bufferTypeOf(buffer)]

// The AI suggestion tab is not in the workspace: tab tools cannot target it.
const isWorkspaceTab = (buffer: Buffer) =>
  typeof buffer.id === "number" && !buffer.isPreviewBuffer

const describeTab = (buffer: Buffer) => ({
  buffer_id: buffer.id as number,
  label: buffer.label,
  kind: tabKindOf(buffer),
  archived: buffer.archived === true,
})

// `buffers` are the stored rows. `activeBuffer` only names the tab on screen:
// it is the row as it was when the tab was activated, and a later rename or
// close (rename_tab, the tab bar, the notebook toolbar, another console
// window) does not refresh it. The active tab is described by its stored row,
// like its entry in tabs[]; activeBuffer stands in only for a tab activated
// before the rows include it.
export const buildWorkspaceInfo = (
  buffers: Buffer[],
  activeBuffer: Buffer,
  boundBufferId?: number,
): WorkspaceInfo | undefined => {
  const tabs = buffers.filter(isWorkspaceTab).map((b) => ({
    ...describeTab(b),
    ...(b.id === boundBufferId ? { bound_to_this_chat: true } : {}),
  }))
  const activeRow =
    buffers.find((b) => b.id === activeBuffer.id) ?? activeBuffer
  const hasActive = isWorkspaceTab(activeRow)
  if (tabs.length === 0 && !hasActive) return undefined
  return {
    tabs,
    ...(hasActive ? { active: describeTab(activeRow) } : {}),
  }
}
