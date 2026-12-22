import { BufferType } from "../../store/buffers"
import { getValue, setValue } from "../../utils/localStorage"
import { StoreKey } from "../../utils/localStorage/types"

// Every folder the Tabs panel can show, by its data-hook: the example
// dashboards and one folder per tab kind in Groups view, Open and Closed in
// List view.
export const EXAMPLES_FOLDER = "tabs-panel-examples"
export const OPEN_FOLDER = "tabs-panel-open"
export const CLOSED_FOLDER = "tabs-panel-closed"

type GroupFolder = `tabs-panel-group-${Lowercase<BufferType>}`

export const groupFolder = (type: BufferType): GroupFolder =>
  `tabs-panel-group-${type.toLowerCase() as Lowercase<BufferType>}`

const GROUP_FOLDERS: readonly string[] =
  Object.values(BufferType).map(groupFolder)

export type TabsPanelFolder =
  | typeof EXAMPLES_FOLDER
  | GroupFolder
  | typeof OPEN_FOLDER
  | typeof CLOSED_FOLDER

export const TABS_PANEL_FOLDERS: readonly TabsPanelFolder[] = [
  EXAMPLES_FOLDER,
  ...Object.values(BufferType).map(groupFolder),
  OPEN_FOLDER,
  CLOSED_FOLDER,
]

const isTabsPanelFolder = (key: string): key is TabsPanelFolder =>
  (TABS_PANEL_FOLDERS as readonly string[]).includes(key)

type FolderExpansion = Partial<Record<TabsPanelFolder, boolean>>

export type FolderState = {
  // Folders set so far: read from storage, changed by the user, or opened to
  // show the active tab. A folder without an entry is in its default state.
  expanded: FolderExpansion
  // Whether the user has changed a folder, now or on an earlier visit. Only
  // then is the state stored, and the showcase folding stops applying.
  stored: boolean
}

// Why a folder changes: the user toggled it, or the panel opens the folder
// that holds the active tab.
export type FolderChangeCause = "user" | "activeTab"

// The stored folders: a JSON object of folder to expanded. Anything without
// one usable entry is no folder state at all, so the defaults apply.
export const parseStoredFolders = (value: string): FolderExpansion | null => {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const entries = Object.entries(parsed).filter(
    (entry): entry is [TabsPanelFolder, boolean] =>
      isTabsPanelFolder(entry[0]) && typeof entry[1] === "boolean",
  )
  return entries.length > 0 ? Object.fromEntries(entries) : null
}

export const readFolderState = (): FolderState => {
  const expanded = parseStoredFolders(
    getValue(StoreKey.TABS_PANEL_EXPANDED_FOLDERS),
  )
  return expanded ? { expanded, stored: true } : { expanded: {}, stored: false }
}

export const storeFolderState = ({ expanded }: FolderState) =>
  setValue(StoreKey.TABS_PANEL_EXPANDED_FOLDERS, JSON.stringify(expanded))

// Every folder starts expanded, except on a showcase console (one with
// example dashboards) where the user has no folder state yet: there the tab
// groups are folded to keep the eye on the examples.
export const isFolderExpanded = (
  state: FolderState,
  folder: TabsPanelFolder,
  showcase: boolean,
): boolean =>
  state.expanded[folder] ??
  !(showcase && !state.stored && GROUP_FOLDERS.includes(folder))

// A change the user makes stores every folder as shown, so a folder whose
// state came from the showcase folding keeps it when the folding stops. Until
// then, opening a folder for the active tab is not stored; after it, storage
// follows every change.
export const changeFolder = (
  state: FolderState,
  folder: TabsPanelFolder,
  expanded: boolean,
  cause: FolderChangeCause,
  showcase: boolean,
): FolderState => {
  if (isFolderExpanded(state, folder, showcase) === expanded) return state
  if (cause === "activeTab" && !state.stored) {
    return {
      stored: false,
      expanded: { ...state.expanded, [folder]: expanded },
    }
  }
  return {
    stored: true,
    expanded: Object.fromEntries(
      TABS_PANEL_FOLDERS.map((each) => [
        each,
        each === folder ? expanded : isFolderExpanded(state, each, showcase),
      ]),
    ),
  }
}
