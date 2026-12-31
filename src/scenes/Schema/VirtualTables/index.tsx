import React, {
  FC,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useContext,
  useRef,
} from "react"
import { Virtuoso, VirtuosoHandle, ListRange } from "react-virtuoso"
import styled from "styled-components"
import { Loader3, FileCopy, Restart } from "../../../components/icons"
import { MaterializedViewIcon } from "../table-icon"
import { InfoIcon, PlayIcon } from "@phosphor-icons/react"
import { spinAnimation, toast } from "../../../components"
import { trackEvent } from "../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../modules/ConsoleEventTracker/events"
import { color, ErrorResult } from "../../../utils"
import * as QuestDB from "../../../utils/questdb"
import { State, View } from ".."
import LoadingError from "../LoadingError"
import Row, { TreeNodeKind } from "../Row"
import {
  createTableNode,
  updateAndGetSchemaTree,
  getNodeFromSchemaTree,
  findRowIndexById,
  flattenTree,
  createSymbolDetailsNodes,
  createSymbolDetailsPlaceholderNodes,
} from "./utils"
import { useRetainLastFocus } from "./useRetainLastFocus"
import {
  getSectionExpanded,
  setSectionExpanded,
  TABLES_GROUP_KEY,
  MATVIEWS_GROUP_KEY,
  VIEWS_GROUP_KEY,
  LIVEVIEWS_GROUP_KEY,
} from "../localStorageUtils"
import { useSchema } from "../SchemaContext"
import { getLiveViewFailure } from "../TableDetailsDrawer/healthCheck"
import { QuestContext } from "../../../providers"
import {
  getTableKindLabel,
  PartitionBy,
  SymbolColumnDetails,
  TableKind,
} from "../../../utils/questdb/types"
import { useSelector, useDispatch } from "react-redux"
import { selectors, actions } from "../../../store"
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  MenuItem,
} from "../../../components/ContextMenu"
import { copyToClipboard } from "../../../utils/copyToClipboard"
import { useEditor } from "../../../providers/EditorProvider"
import { generateMatViewDDL } from "../../../utils/generateMatViewDDL"
import { SuspensionDialog } from "../SuspensionDialog"
import {
  useAIStatus,
  isBlockingAIStatus,
} from "../../../providers/AIStatusProvider"
import { AISparkle } from "../../../components/AISparkle"
import { useAIQuickActions } from "../../../hooks"

type VirtualTablesProps = {
  tables: QuestDB.Table[]
  materializedViews?: QuestDB.MaterializedView[]
  views?: QuestDB.View[]
  liveViews?: QuestDB.LiveView[]
  filterSuspendedOnly: boolean
  state: State
  loadingError: ErrorResult | null
}

type BaseTreeColumn = {
  column: string
  type: Exclude<string, "TIMESTAMP" | "SYMBOL">
}

type TimestampColumn = BaseTreeColumn & {
  designated: boolean
  type: "TIMESTAMP"
}

type SymbolColumn = BaseTreeColumn & {
  symbolCached: boolean
  symbolCapacity: number
  indexed: boolean
  type: "SYMBOL"
}

export type TreeColumn = TimestampColumn | SymbolColumn | BaseTreeColumn

export type FlattenedTreeItem = {
  id: string
  kind: TreeNodeKind
  name: string
  value?: string
  table?: QuestDB.Table
  column?: TreeColumn
  matViewData?: QuestDB.MaterializedView
  viewData?: QuestDB.View
  liveViewData?: QuestDB.LiveView
  walTableData?: QuestDB.WalTable
  parent?: string
  isExpanded?: boolean
  isLoading?: boolean
  designatedTimestamp?: string
  partitionBy?: PartitionBy
  walEnabled?: boolean
  type?: string
}

export type TreeNode = FlattenedTreeItem & {
  children: TreeNode[]
}

export type TreeNavigationOptions =
  | { to: "start" }
  | { to: "end" }
  | { to: "next"; id: string }
  | { to: "previous"; id: string }
  | { to: "parent"; id: string }
  | { to: "pageUp" }
  | { to: "pageDown" }

export type SchemaTree = {
  [key: string]: TreeNode
}

const SectionHeader = styled(Row)<{ $disabled: boolean }>`
  cursor: ${({ $disabled }) => ($disabled ? "not-allowed" : "default")};
  pointer-events: ${({ $disabled }) => ($disabled ? "none" : "auto")};

  ${({ $disabled }) =>
    $disabled &&
    `
    opacity: 0.5;
  `}
`

const TableRow = styled(Row)<{ $contextMenuOpen: boolean }>`
  ${({ $contextMenuOpen, theme }) =>
    $contextMenuOpen &&
    `
    background: ${theme.color.interactionNeutral};
    box-shadow: inset 0 0 0 1px ${theme.color.borderDefault};
  `}
`

const FlexSpacer = styled.div`
  flex: 1;
`

const Loader = styled(Loader3)`
  margin-left: 1rem;
  align-self: center;
  color: ${color("contentPrimary")};
  ${spinAnimation};
`

const Loading = () => {
  const [loaderShown, setLoaderShown] = useState(false)
  // Show the loader only for delayed fetching process
  useEffect(() => {
    const timeout = setTimeout(() => setLoaderShown(true), 1000)
    return () => clearTimeout(timeout)
  }, [])

  return loaderShown ? <Loader size="22px" /> : null
}

const VirtualTables: FC<VirtualTablesProps> = ({
  tables,
  materializedViews,
  views,
  liveViews,
  filterSuspendedOnly,
  state,
  loadingError,
}) => {
  const { query, focusedIndex, setFocusedIndex } = useSchema()
  const { quest } = useContext(QuestContext)
  const allColumns = useSelector(selectors.query.getColumns)
  const activeSidebar = useSelector(selectors.console.getActiveSidebar)
  const tableDetailsTarget = useSelector(
    selectors.console.getTableDetailsTarget,
  )
  const {
    status: aiStatus,
    canUse,
    isConfigured,
    hasSchemaAccess,
  } = useAIStatus()

  const { handleExplainSchema } = useAIQuickActions()
  const explainSchemaRef = useRef(handleExplainSchema)
  explainSchemaRef.current = handleExplainSchema
  const { appendQuery, openTableNotebook, tabsDisabled } = useEditor()
  // renderRow is memoized on schema state only; read the provider callback
  // through a ref so a row never calls a stale openTableNotebook (and with it a
  // stale tab list for the new tab's position and the tab limit).
  const openTableNotebookRef = useRef(openTableNotebook)
  openTableNotebookRef.current = openTableNotebook

  const [schemaTree, setSchemaTree] = useState<SchemaTree>({})
  const [openedContextMenu, setOpenedContextMenu] = useState<string | null>(
    null,
  )
  // Lives outside the rows: a status update can clear the suspension or
  // filter the row out while the dialog is open, and it must stay open.
  // The target is kept after closing, so the dialog stays mounted and its
  // close animation can play.
  const [suspensionDialogState, setSuspensionDialogState] = useState<{
    tableName: string
    kind: Exclude<TableKind, "view">
    open: boolean
  } | null>(null)
  const dispatch = useDispatch()

  const symbolColumnDetailsRef = useRef<Map<string, SymbolColumnDetails>>(
    new Map(),
  )
  const fetchedSymbolsRef = useRef<Set<string>>(new Set())
  const schemaTreeRef = useRef<SchemaTree>(schemaTree)
  const virtuosoRef = useRef<VirtuosoHandle>(null)
  const rangeRef = useRef<ListRange | null>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)
  useRetainLastFocus({ virtuosoRef, focusedIndex, setFocusedIndex, wrapperRef })

  const [regularTables, matViewTables, viewTables, liveViewTables] =
    useMemo(() => {
      return tables
        .reduce(
          (acc, table: QuestDB.Table) => {
            const normalizedTableName = table.table_name.toLowerCase()
            const normalizedQuery = query.toLowerCase()
            const tableNameMatches =
              normalizedTableName.includes(normalizedQuery)
            const columnMatches =
              !!query &&
              !!allColumns[table.table_name]?.some((col) =>
                col.column_name.toLowerCase().includes(normalizedQuery),
              )
            const shownIfFilteredSuspendedOnly = filterSuspendedOnly
              ? table.walEnabled && table.table_suspended
              : true
            const shownIfFilteredWithQuery = tableNameMatches || columnMatches

            if (shownIfFilteredSuspendedOnly && shownIfFilteredWithQuery) {
              // Use table_type to categorize: 'T' = table, 'M' = matview, 'V' = view, 'L' = live view
              // Default to 'T' (table) for backward compatibility with older servers
              const tableType = table.table_type ?? "T"
              const categoryIndex =
                tableType === "M"
                  ? 1
                  : tableType === "V"
                    ? 2
                    : tableType === "L"
                      ? 3
                      : 0
              acc[categoryIndex].push({
                ...table,
                hasColumnMatches: columnMatches,
              })
              return acc
            }
            return acc
          },
          [[], [], [], []] as (QuestDB.Table & {
            hasColumnMatches: boolean
          })[][],
        )
        .map((tables) =>
          tables.sort((a, b) =>
            a.table_name
              .toLowerCase()
              .localeCompare(b.table_name.toLowerCase()),
          ),
        )
    }, [tables, query, filterSuspendedOnly, allColumns])

  const flattenedItems = useMemo(() => {
    return Object.values(schemaTree).reduce((acc, node) => {
      acc.push(...flattenTree(node))
      return acc
    }, [] as FlattenedTreeItem[])
  }, [schemaTree])

  const getTableSchema = async (
    tableName: string,
    kind: TableKind,
  ): Promise<string | null> => {
    try {
      const response = await quest.showDDL(tableName, kind)

      if (response?.type === QuestDB.Type.DQL && response.data?.[0]?.ddl) {
        return response.data[0].ddl
      }
    } catch (_error) {
      toast.error(
        `Cannot fetch schema for ${getTableKindLabel(kind).toLowerCase()} '${tableName}'`,
      )
    }
    return null
  }

  const handleCopyQuery = async (tableName: string, kind: TableKind) => {
    void trackEvent(ConsoleEvent.SCHEMA_CONTEXT_COPY_DDL, { kind })
    const schema = await getTableSchema(tableName, kind)
    if (schema) {
      await copyToClipboard(schema)
      toast.success("Schema copied to clipboard")
    }
  }

  const fetchSymbolColumnDetails = useCallback(
    async (
      tableName: string,
      columnName: string,
    ): Promise<SymbolColumnDetails | null> => {
      try {
        const response = await quest.showSymbolColumnDetails(
          tableName,
          columnName,
        )
        if (
          response &&
          response.type === QuestDB.Type.DQL &&
          response.data.length > 0
        ) {
          return response.data[0]
        }
      } catch (error) {
        toast.error(
          `Cannot fetch column details from table '${tableName}' for column ${columnName}`,
        )
      }
      return null
    },
    [quest],
  )

  const getOrFetchSymbolDetails = useCallback(
    async (
      id: string,
      tableName: string,
      columnName: string,
    ): Promise<TreeNode[]> => {
      fetchedSymbolsRef.current.add(id)
      const cached = symbolColumnDetailsRef.current.get(id)
      if (cached) {
        return createSymbolDetailsNodes(cached, id)
      }

      const details = await fetchSymbolColumnDetails(tableName, columnName)
      if (details) {
        symbolColumnDetailsRef.current.set(id, details)
        return createSymbolDetailsNodes(details, id)
      }

      return []
    },
    [fetchSymbolColumnDetails],
  )

  const toggleNodeExpansion = useCallback(
    (id: string) => {
      const isExpanded = getSectionExpanded(id)
      const willBeExpanded = !isExpanded

      let newTree = { ...schemaTree }
      const modifiedKeys = setSectionExpanded(id, willBeExpanded)
      modifiedKeys.forEach((key) => {
        newTree = updateAndGetSchemaTree(newTree, key, (node) => ({
          ...node,
          isExpanded: willBeExpanded,
        }))
      })

      const splittedId = id.split(":")
      const isColumnDetail =
        splittedId.length > 2 && splittedId.slice(-2)[0] === "columns"

      if (isColumnDetail) {
        let children: TreeNode[]
        if (!willBeExpanded) {
          fetchedSymbolsRef.current.delete(id)
          children = []
        } else {
          children = createSymbolDetailsPlaceholderNodes(id)
        }
        newTree = updateAndGetSchemaTree(newTree, id, (node) => ({
          ...node,
          children,
        }))
      }
      setSchemaTree(newTree)
    },
    [schemaTree],
  )

  const navigateInTree = useCallback(
    (options: TreeNavigationOptions) => {
      if (!virtuosoRef.current) {
        return
      }
      const { to } = options

      switch (to) {
        case "start":
          virtuosoRef.current.scrollIntoView({
            index: 0,
            align: "start",
            done: () => setFocusedIndex(0),
          })
          break
        case "end":
          virtuosoRef.current.scrollIntoView({
            index: flattenedItems.length - 1,
            align: "end",
            done: () => setFocusedIndex(flattenedItems.length - 1),
          })
          break
        case "next": {
          const { id: elementId } = options
          const nextIndex = Math.min(
            flattenedItems.length - 1,
            findRowIndexById(flattenedItems, elementId) + 1,
          )
          virtuosoRef.current.scrollIntoView({
            index: nextIndex,
            done: () => setFocusedIndex(nextIndex),
          })
          break
        }
        case "previous": {
          const { id } = options
          const prevIndex = Math.max(
            0,
            findRowIndexById(flattenedItems, id) - 1,
          )
          virtuosoRef.current.scrollIntoView({
            index: prevIndex,
            done: () => setFocusedIndex(prevIndex),
          })
          break
        }
        case "parent": {
          const { id: childId } = options
          const parentId = childId.split(":").slice(0, -1).join(":")
          const parentIndex = findRowIndexById(flattenedItems, parentId)
          if (parentIndex !== -1) {
            virtuosoRef.current.scrollIntoView({
              index: parentIndex,
              done: () => setFocusedIndex(parentIndex),
            })
          }
          break
        }
        case "pageUp": {
          if (!rangeRef.current) return
          const { startIndex: upStart, endIndex: upEnd } = rangeRef.current
          const upRangeLength = upEnd - upStart
          const upIndex =
            focusedIndex !== -1 && focusedIndex !== upStart
              ? upStart
              : Math.max(0, upStart - upRangeLength)
          virtuosoRef.current.scrollIntoView({
            index: upIndex,
            align: "start",
            done: () => setFocusedIndex(upIndex),
          })
          break
        }
        case "pageDown": {
          if (!rangeRef.current) return
          const { startIndex: downStart, endIndex: downEnd } = rangeRef.current
          const downRangeLength = downEnd - downStart
          const downIndex =
            focusedIndex !== -1 && focusedIndex !== downEnd
              ? downEnd
              : Math.min(flattenedItems.length - 1, downEnd + downRangeLength)
          virtuosoRef.current.scrollIntoView({
            index: downIndex,
            align: "end",
            done: () => setFocusedIndex(downIndex),
          })
          break
        }
        default:
          break
      }
    },
    [flattenedItems, virtuosoRef, rangeRef, focusedIndex, setFocusedIndex],
  )

  const renderRow = useCallback(
    (index: number) => {
      const item = flattenedItems[index]

      if (
        item.kind === "column" &&
        item.isExpanded &&
        item.type === "SYMBOL" &&
        !fetchedSymbolsRef.current.has(item.id)
      ) {
        const result = getNodeFromSchemaTree(schemaTreeRef.current, item.id)
        if (result) {
          const isLoading = result.node.children.some(
            (child) => child.isLoading,
          )
          if (isLoading) {
            const splittedId = item.id.split(":")
            const columnName = splittedId.slice(-1)[0]
            const tableName = splittedId.slice(-3)[0]

            void getOrFetchSymbolDetails(item.id, tableName, columnName).then(
              (children) => {
                setSchemaTree((currentTree) =>
                  updateAndGetSchemaTree(currentTree, item.id, (node) => ({
                    ...node,
                    children,
                  })),
                )
              },
            )
          }
        }
      }

      if (item.kind === "detail") {
        return (
          <Row
            kind="detail"
            index={index}
            name={item.value ? `${item.name}:` : item.name}
            value={item.value}
            isLoading={item.isLoading}
            id={item.id}
            onExpandCollapse={() => {}}
            navigateInTree={navigateInTree}
          />
        )
      }

      if (
        item.id === TABLES_GROUP_KEY ||
        item.id === MATVIEWS_GROUP_KEY ||
        item.id === VIEWS_GROUP_KEY ||
        item.id === LIVEVIEWS_GROUP_KEY
      ) {
        const groupTables = {
          [TABLES_GROUP_KEY]: regularTables,
          [MATVIEWS_GROUP_KEY]: matViewTables,
          [VIEWS_GROUP_KEY]: viewTables,
          [LIVEVIEWS_GROUP_KEY]: liveViewTables,
        }[item.id]
        const isEmpty = groupTables.length === 0
        const hookLabel = {
          [TABLES_GROUP_KEY]: "tables",
          [MATVIEWS_GROUP_KEY]: "materialized-views",
          [VIEWS_GROUP_KEY]: "views",
          [LIVEVIEWS_GROUP_KEY]: "live-views",
        }[item.id]
        return (
          <SectionHeader
            $disabled={isEmpty}
            name={item.name}
            kind="folder"
            index={index}
            expanded={item.isExpanded}
            data-hook={`${item.isExpanded ? "collapse" : "expand"}-${hookLabel}`}
            onExpandCollapse={() => toggleNodeExpansion(item.id)}
            id={item.id}
            navigateInTree={navigateInTree}
          />
        )
      }

      if (item.kind === "folder") {
        return (
          <Row
            kind="folder"
            index={index}
            name={item.name}
            expanded={item.isExpanded}
            onExpandCollapse={() => toggleNodeExpansion(item.id)}
            id={item.id}
            navigateInTree={navigateInTree}
          />
        )
      }

      if (
        item.kind === "table" ||
        item.kind === "matview" ||
        item.kind === "view" ||
        item.kind === "liveview"
      ) {
        const queryTable = () => {
          void trackEvent(ConsoleEvent.SCHEMA_QUERY_TABLE, {
            kind: item.kind,
          })
          void openTableNotebookRef.current({
            name: item.name,
            designatedTimestamp: item.designatedTimestamp,
          })
        }
        // A view's WAL can suspend (its ALTER VIEW ... AS definition change is
        // a WAL transaction), but no ALTER grammar can resume it
        const suspendableKind = item.kind === "view" ? null : item.kind
        const canSuspend = suspendableKind !== null
        const liveViewFailure = item.liveViewData
          ? getLiveViewFailure(item.liveViewData)
          : null
        const handleOpenDetailsDrawer = () => {
          if (
            activeSidebar?.type === "tableDetails" &&
            tableDetailsTarget?.tableName === item.name
          ) {
            dispatch(actions.console.closeSidebar())
            return
          }
          void trackEvent(ConsoleEvent.TABLE_DETAILS_OPEN, {
            kind: item.kind,
          })
          dispatch(
            actions.console.pushSidebarHistory({
              type: "tableDetails",
              payload: { tableName: item.name, kind: item.kind as TableKind },
            }),
          )
          setTimeout(() => setFocusedIndex(index))
        }
        return (
          <>
            <ContextMenu
              onOpenChange={(open) => {
                if (open) {
                  void trackEvent(ConsoleEvent.SCHEMA_CONTEXT_MENU_OPEN, {
                    kind: item.kind,
                  })
                }
                setOpenedContextMenu(open ? item.id : null)
              }}
            >
              <ContextMenuTrigger>
                <>
                  <TableRow
                    $contextMenuOpen={openedContextMenu === item.id}
                    kind={item.kind}
                    name={item.name}
                    index={index}
                    expanded={item.isExpanded}
                    onExpandCollapse={() => toggleNodeExpansion(item.id)}
                    onOpenDetailsDrawer={handleOpenDetailsDrawer}
                    onQuery={queryTable}
                    queryDisabled={tabsDisabled}
                    navigateInTree={navigateInTree}
                    partitionBy={item.partitionBy}
                    walEnabled={item.walEnabled}
                    designatedTimestamp={item.designatedTimestamp}
                    id={item.id}
                    errors={[
                      ...(item.matViewData?.view_status === "invalid"
                        ? [
                            `Materialized view is invalid${item.matViewData.invalidation_reason ? `: ${item.matViewData.invalidation_reason}` : ""}`,
                          ]
                        : []),
                      ...(item.viewData?.view_status === "invalid"
                        ? [
                            `View is invalid${item.viewData.invalidation_reason ? `: ${item.viewData.invalidation_reason}` : ""}`,
                          ]
                        : []),
                      ...(liveViewFailure ? [liveViewFailure.message] : []),
                      ...(item.table?.table_suspended ? [`Suspended`] : []),
                    ]}
                  />
                </>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <MenuItem
                  data-hook="table-context-menu-view-details"
                  onClick={handleOpenDetailsDrawer}
                  icon={<InfoIcon size={16} />}
                >
                  View details
                </MenuItem>
                <MenuItem
                  data-hook="table-context-menu-copy-schema"
                  onClick={async () =>
                    await handleCopyQuery(item.name, item.kind as TableKind)
                  }
                  icon={<FileCopy size={16} />}
                >
                  Copy schema
                </MenuItem>
                <MenuItem
                  data-hook="table-context-menu-query"
                  disabled={tabsDisabled}
                  onClick={queryTable}
                  icon={<PlayIcon size={16} />}
                >
                  Query in a notebook
                </MenuItem>
                {(item.kind === "table" || item.kind === "matview") && (
                  <span
                    title={
                      item.kind === "table" &&
                      (!item.table?.designatedTimestamp ||
                        !item.table?.walEnabled)
                        ? "Only WAL tables with a designated timestamp can be used as a materialized view base"
                        : undefined
                    }
                  >
                    <MenuItem
                      data-hook="table-context-menu-create-matview"
                      onClick={async () => {
                        void trackEvent(
                          ConsoleEvent.SCHEMA_CONTEXT_CREATE_MATVIEW,
                          { kind: item.kind },
                        )
                        const sourceDDL = await getTableSchema(
                          item.name,
                          item.kind as "table" | "matview",
                        )
                        if (!sourceDDL) return
                        try {
                          const existingNames = tables.map((t) => t.table_name)
                          const ddl = generateMatViewDDL(
                            sourceDDL,
                            existingNames,
                          )
                          appendQuery(ddl)
                        } catch (e) {
                          console.error(e)
                          toast.error(
                            e instanceof Error
                              ? `Failed to generate materialized view DDL: ${e.message}`
                              : "Failed to generate materialized view DDL",
                          )
                        }
                      }}
                      icon={<MaterializedViewIcon size="16px" />}
                      disabled={
                        item.kind === "table" &&
                        (!item.table?.designatedTimestamp ||
                          !item.table?.walEnabled)
                      }
                    >
                      Create materialized view
                    </MenuItem>
                  </span>
                )}
                {isConfigured && (
                  <MenuItem
                    data-hook="table-context-menu-explain-schema"
                    onClick={async () => {
                      if (item.table?.id == null) {
                        toast.error("Cannot find table ID")
                        return
                      }
                      void trackEvent(ConsoleEvent.SCHEMA_CONTEXT_EXPLAIN, {
                        kind: item.kind,
                      })
                      await explainSchemaRef.current(
                        item.table.id,
                        item.name,
                        item.kind as TableKind,
                        {
                          partitionBy: item.partitionBy,
                          walEnabled: item.walEnabled,
                          designatedTimestamp: item.designatedTimestamp,
                        },
                      )
                    }}
                    icon={<AISparkle size={16} variant="filled" />}
                    disabled={
                      !canUse ||
                      !hasSchemaAccess ||
                      isBlockingAIStatus(aiStatus)
                    }
                  >
                    Explain schema with AI
                  </MenuItem>
                )}
                {canSuspend && (
                  <MenuItem
                    data-hook="table-context-menu-resume-wal"
                    onClick={() => {
                      void trackEvent(ConsoleEvent.SCHEMA_CONTEXT_RESUME_WAL)
                      if (item.table?.table_suspended && suspendableKind) {
                        setTimeout(() =>
                          setSuspensionDialogState({
                            tableName: item.name,
                            kind: suspendableKind,
                            open: true,
                          }),
                        )
                      }
                    }}
                    icon={<Restart size={16} />}
                    disabled={!item.table?.table_suspended}
                  >
                    Resume WAL
                  </MenuItem>
                )}
              </ContextMenuContent>
            </ContextMenu>
          </>
        )
      }

      if (item.kind === "column") {
        return (
          <Row
            kind="column"
            name={item.name}
            index={index}
            expanded={item.isExpanded}
            onExpandCollapse={() => toggleNodeExpansion(item.id)}
            designatedTimestamp={item.designatedTimestamp}
            type={item.type}
            isLoading={item.isLoading}
            id={item.id}
            navigateInTree={navigateInTree}
          />
        )
      }

      return null
    },
    [
      activeSidebar,
      tableDetailsTarget,
      flattenedItems,
      regularTables,
      matViewTables,
      viewTables,
      liveViewTables,
      toggleNodeExpansion,
      openedContextMenu,
      navigateInTree,
      getOrFetchSymbolDetails,
      aiStatus,
      canUse,
      isConfigured,
      hasSchemaAccess,
      tabsDisabled,
    ],
  )

  useEffect(() => {
    if (state.view === View.ready) {
      const createGroupNode = (
        groupKey: string,
        groupName: string,
        groupTables: (QuestDB.Table & { hasColumnMatches: boolean })[],
        kind: TableKind,
      ): TreeNode => ({
        id: groupKey,
        kind: "folder",
        name: `${groupName} (${groupTables.length})`,
        isExpanded:
          groupTables.length === 0 ? false : getSectionExpanded(groupKey),
        children: groupTables.map((table) => {
          const node = createTableNode(
            table,
            groupKey,
            kind,
            materializedViews,
            views,
            liveViews,
            allColumns[table.table_name] ?? [],
          )
          if (table.hasColumnMatches) {
            node.isExpanded = true
            // Also mark the columns folder as expanded (but not persisted)
            const columnsFolder = node.children.find((child) =>
              child.id.endsWith(":columns"),
            )
            if (columnsFolder) {
              columnsFolder.isExpanded = true
            }
          }
          return node
        }),
      })

      const newTree: SchemaTree = {
        [TABLES_GROUP_KEY]: createGroupNode(
          TABLES_GROUP_KEY,
          "Tables",
          regularTables,
          "table",
        ),
        [MATVIEWS_GROUP_KEY]: createGroupNode(
          MATVIEWS_GROUP_KEY,
          "Materialized views",
          matViewTables,
          "matview",
        ),
        [LIVEVIEWS_GROUP_KEY]: createGroupNode(
          LIVEVIEWS_GROUP_KEY,
          "Live views",
          liveViewTables,
          "liveview",
        ),
        [VIEWS_GROUP_KEY]: createGroupNode(
          VIEWS_GROUP_KEY,
          "Views",
          viewTables,
          "view",
        ),
      }

      fetchedSymbolsRef.current.clear()
      setSchemaTree(newTree)
    }
  }, [
    state.view,
    regularTables,
    matViewTables,
    viewTables,
    liveViewTables,
    materializedViews,
    views,
    liveViews,
    allColumns,
  ])

  useEffect(() => {
    symbolColumnDetailsRef.current.clear()
    fetchedSymbolsRef.current.clear()
  }, [allColumns])

  useEffect(() => {
    schemaTreeRef.current = schemaTree
  }, [schemaTree])

  const suspensionDialog = suspensionDialogState && (
    <SuspensionDialog
      key={`${suspensionDialogState.kind}:${suspensionDialogState.tableName}`}
      tableName={suspensionDialogState.tableName}
      kind={suspensionDialogState.kind}
      open={suspensionDialogState.open}
      onOpenChange={(open) => {
        setSuspensionDialogState((prev) => prev && { ...prev, open })
      }}
    />
  )

  // One tree position for the dialog in every view state, so a schema reload
  // cannot remount it and reset its state
  return (
    <>
      {state.view === View.loading ? (
        <Loading />
      ) : state.view === View.error ? (
        loadingError ? (
          <LoadingError error={loadingError} />
        ) : (
          <FlexSpacer />
        )
      ) : (
        <div ref={wrapperRef} style={{ height: "100%" }}>
          <Virtuoso
            totalCount={flattenedItems.length}
            ref={virtuosoRef}
            data-hook="schema-tree"
            rangeChanged={(newRange) => {
              rangeRef.current = newRange
            }}
            data={flattenedItems}
            itemContent={(index) => renderRow(index)}
            style={{ height: "100%" }}
          />
        </div>
      )}
      {suspensionDialog}
    </>
  )
}

export default VirtualTables
