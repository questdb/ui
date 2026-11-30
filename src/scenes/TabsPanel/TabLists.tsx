import React from "react"
import styled from "styled-components"
import { Text } from "../../components"
import { useEditor, useSettings } from "../../providers"
import type { Buffer } from "../../store/buffers"
import { hasExampleDashboards } from "../../utils/examples/hasExampleDashboards"
import {
  sortClosedBuffers,
  sortPinnedBuffers,
} from "../../utils/buffers/tabOrder"
import { TabSection, type SectionExpansion } from "./TabSection"
import { TabGroupList } from "./TabGroupList"
import { OpenTabList } from "./OpenTabList"
import { ExampleList } from "./ExampleList"
import {
  buildTabGroups,
  groupCountLabel,
  matchesFilter,
  noTabsMessage,
} from "./tabGroups"

export type ViewMode = "groups" | "list"
export type SortOrder = "name" | "name-desc" | "newest" | "oldest" | "tabBar"

type Props = {
  filter: string
  includeClosed: boolean
  viewMode: ViewMode
  sortOrder: SortOrder
  expansion: SectionExpansion
}

const Lists = styled.div`
  padding: 1rem 0;
`

const Empty = styled.div`
  padding: 0.6rem 1rem 0.6rem 2.5rem;
`

const tabNames = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
})

// Dexie assigns tab IDs in creation order, independent of tab-bar moves.
const compareOpenTabs = {
  name: (a: Buffer, b: Buffer) => tabNames.compare(a.label, b.label),
  "name-desc": (a: Buffer, b: Buffer) => tabNames.compare(b.label, a.label),
  newest: (a: Buffer, b: Buffer) => (b.id ?? 0) - (a.id ?? 0),
  oldest: (a: Buffer, b: Buffer) => (a.id ?? 0) - (b.id ?? 0),
}

export const TabLists = ({
  filter,
  includeClosed,
  viewMode,
  sortOrder,
  expansion,
}: Props) => {
  const { buffers, activeBuffer } = useEditor()
  // Read the link from the live rows: a rename detaches the notebook from its
  // example at once, and the cached activeBuffer would lag behind.
  const activeTemplateId = buffers.find(
    (buffer) => buffer.id === activeBuffer.id,
  )?.templateId
  const { consoleConfig } = useSettings()

  const hasExamples = hasExampleDashboards(consoleConfig)
  const examples = hasExamples
    ? consoleConfig.exampleDashboards.filter((example) =>
        matchesFilter(example.title, filter),
      )
    : []
  const groups = buildTabGroups(buffers, { includeClosed, filter })

  // List mode includes examples once they have an open tab. Closed tabs
  // always keep their history order.
  const userTabs = buffers.filter(
    (buffer) => !buffer.isPreviewBuffer && matchesFilter(buffer.label, filter),
  )
  const openTabs = sortPinnedBuffers(userTabs)
  if (sortOrder !== "tabBar") {
    openTabs.sort(compareOpenTabs[sortOrder])
  }
  const closedTabs = sortClosedBuffers(userTabs)

  // A section gets the active tab's id only when it lists that tab.
  const activeIdIn = (rows: Buffer[]) =>
    rows.some((buffer) => buffer.id === activeBuffer.id)
      ? activeBuffer.id
      : undefined

  return (
    <Lists>
      {viewMode === "groups" ? (
        <React.Fragment key="groups">
          {hasExamples && (
            <TabSection
              expansion={expansion}
              title="Example dashboards"
              count={String(examples.length)}
              hasRows={examples.length > 0}
              activeTabId={
                examples.some((example) => example.id === activeTemplateId)
                  ? activeBuffer.id
                  : undefined
              }
              data-hook="tabs-panel-examples"
            >
              {examples.length === 0 ? (
                <Empty>
                  <Text color="contentSecondary">No examples match</Text>
                </Empty>
              ) : (
                <ExampleList
                  examples={examples}
                  activeTemplateId={activeTemplateId}
                />
              )}
            </TabSection>
          )}
          {groups.map((group) => (
            <TabSection
              key={group.type}
              expansion={expansion}
              title={group.title}
              count={groupCountLabel(group, includeClosed)}
              activeTabId={activeIdIn(group.rows)}
              // With examples configured the panel is a showcase: keep
              // the visitor's eye on the examples and fold the rest.
              defaultExpanded={!hasExamples}
              data-hook={`tabs-panel-group-${group.type.toLowerCase()}`}
            >
              <TabGroupList rows={group.rows} />
            </TabSection>
          ))}
          {groups.length === 0 && !hasExamples && (
            <Empty data-hook="tabs-panel-empty">
              <Text color="contentSecondary">
                {noTabsMessage(includeClosed ? "tabs" : "open tabs", filter)}
              </Text>
            </Empty>
          )}
        </React.Fragment>
      ) : (
        <React.Fragment key="list">
          <TabSection
            expansion={expansion}
            title="Open"
            count={String(openTabs.length)}
            hasRows={openTabs.length > 0}
            activeTabId={activeIdIn(openTabs)}
            data-hook="tabs-panel-open"
          >
            {openTabs.length === 0 ? (
              <Empty>
                <Text color="contentSecondary">
                  {noTabsMessage("open tabs", filter)}
                </Text>
              </Empty>
            ) : (
              <OpenTabList
                key={sortOrder}
                buffers={openTabs}
                reorderable={sortOrder === "tabBar" && filter.trim() === ""}
              />
            )}
          </TabSection>
          <TabSection
            expansion={expansion}
            title="Closed"
            count={String(closedTabs.length)}
            hasRows={closedTabs.length > 0}
            activeTabId={activeIdIn(closedTabs)}
            data-hook="tabs-panel-closed"
          >
            {closedTabs.length === 0 ? (
              <Empty>
                <Text color="contentSecondary">
                  {noTabsMessage("closed tabs", filter)}
                </Text>
              </Empty>
            ) : (
              <TabGroupList rows={closedTabs} />
            )}
          </TabSection>
        </React.Fragment>
      )}
    </Lists>
  )
}
