import { paletteTokens } from "../../../../theme/chartPalette"
import { usePlanViewport } from "./usePlanViewport"
import type { ZoomScope } from "../cellVirtualization/chartZoomStore"
import { visualColumnsOf } from "./visualCatalog"
import React from "react"
import styled, { useTheme } from "styled-components"
import {
  ArrowsDownUpIcon,
  ArrowsMergeIcon,
  ColumnsIcon,
  CubeIcon,
  FrameCornersIcon,
  FunnelIcon,
  HashIcon,
  StackIcon,
  ListNumbersIcon,
  SigmaIcon,
  ClockCounterClockwiseIcon,
  TableIcon,
} from "@phosphor-icons/react"
import { withAlpha } from "../../../../theme"
import { columnIndex, toLabel, type StatementRows } from "./statementRows"
import type { VisualConfig } from "../CellChart/chartTypes"

// A query plan from EXPLAIN as a tree of operators: the result at the top,
// the scans at the bottom, data flowing up. EXPLAIN returns one row per line,
// indented by depth; a line such as "filter: price > 10" is an attribute of
// the operator above it, and "Async Group By workers: 14" carries one inline.

export type PlanNode = {
  id: string
  name: string
  attributes: { line: number; key: string; value: string }[]
  children: PlanNode[]
}

// TextPlanSink indents attributes by two spaces and child operators by four.
const ATTRIBUTE = /^([^:]+):(?:\s|$)(.*)$/
const INLINE = /^([\w -]+?) ([a-z][\w-]*):(?: |$)/
const NEXT_INLINE = /^([\w.+-]+) ([a-z][\w-]*):(?: |$)/

// Split consecutive scalar metadata (e.g. "vectorized: true workers: 4").
// Free-form text, including filter SQL and quoted identifiers, stays intact.
export const operatorFields = (text: string) => {
  const first = INLINE.exec(text)
  if (!first) return { title: text, fields: [] }
  const fields: { key: string; value: string }[] = []
  let key = first[2]
  let value = text.slice(first[0].length)
  while (!/^(?:filter|on)$/.test(key)) {
    const next = NEXT_INLINE.exec(value)
    if (!next) break
    fields.push({ key, value: next[1] })
    key = next[2]
    value = value.slice(next[0].length)
  }
  fields.push({ key, value })
  return { title: first[1], fields }
}

export const parsePlan = (lines: string[]): PlanNode[] => {
  const roots: PlanNode[] = []
  const stack: { indent: number; node: PlanNode }[] = []
  for (const [lineIndex, raw] of lines.entries()) {
    if (raw.trim() === "") continue
    const indent = raw.length - raw.trimStart().length
    const text = raw.trimStart()
    const attribute = ATTRIBUTE.exec(text)
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop()
    }
    const parentEntry = stack[stack.length - 1]
    const parent = parentEntry?.node
    if (attribute && parent && indent === parentEntry.indent + 2) {
      parent.attributes.push({
        line: lineIndex,
        key: attribute[1],
        value: attribute[2],
      })
      continue
    }
    const node: PlanNode = {
      id: String(lineIndex),
      name: text,
      attributes: [],
      children: [],
    }
    if (parent) parent.children.push(node)
    else roots.push(node)
    stack.push({ indent, node })
  }
  return roots
}

// Tints group related operations. The glyph and the engine's name identify
// the individual operation even when two families look alike.
const OPERATIONS = [
  {
    match: /\bjoin\b|^splice\b/i,
    icon: ArrowsMergeIcon,
    tint: paletteTokens.pink,
  },
  {
    match: /^(union|intersect|except)\b/i,
    icon: StackIcon,
    tint: paletteTokens.pink,
  },
  {
    match: /\b(group ?by|sample ?by|aggregate|distinct|count)/i,
    icon: SigmaIcon,
    tint: paletteTokens.pink,
  },
  {
    match: /^latest ?by/i,
    icon: ClockCounterClockwiseIcon,
    tint: paletteTokens.purple,
  },
  {
    match: /\bfilter|filterpageframe/i,
    icon: FunnelIcon,
    tint: paletteTokens.purple,
  },
  { match: /\blimit\b/i, icon: ListNumbersIcon, tint: paletteTokens.purple },
  {
    match: /\bsort\b|\btop k\b/i,
    icon: ArrowsDownUpIcon,
    tint: "contentSecondary",
  },
  {
    match: /^(cached)?window/i,
    icon: FrameCornersIcon,
    tint: "contentSecondary",
  },
  { match: /^hash\b/i, icon: HashIcon, tint: "contentSecondary" },
  {
    match:
      /\bscan\b|pageframe|^long_sequence\b|^empty table\b|^generate_series\b/i,
    icon: TableIcon,
    tint: paletteTokens.blue,
  },
  {
    match:
      /^(selected|virtual|generic|extranullcolumn)record|^recordasafield|\bproject/i,
    icon: ColumnsIcon,
    tint: "contentSecondary",
  },
] as const

const GENERIC = { icon: CubeIcon, tint: "contentSecondary" } as const

const Root = styled.div`
  height: 100%;
  position: relative;
  overflow: clip;
  touch-action: none;
  cursor: grab;
  user-select: none;
  &:active {
    cursor: grabbing;
  }
  font-size: 1.25rem;
`

const Tree = styled.ul`
  display: flex;
  width: max-content;
  position: absolute;
  top: 0;
  left: 0;
  transform-origin: 0 0;
  justify-content: center;
  margin: 0;
  padding: 0;
  list-style: none;
`

// A branching operator draws one horizontal rail across its children's centers.
// A single child uses only the parent's vertical stem.
const Branch = styled.li<{ $root: boolean }>`
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 0.8rem;
  list-style: none;

  ${({ $root, theme }) =>
    !$root &&
    `
    &:not(:only-child) {
      padding-top: 2.4rem;
    }
    &:not(:only-child)::before, &:not(:only-child)::after {
      content: "";
      position: absolute;
      top: 0;
    }
    &::before {
      left: 0;
      right: 0;
      border-top: 1px solid ${theme.color.contentMuted};
    }
    &:first-child::before { left: 50%; }
    &:last-child::before { right: 50%; }
    &::after {
      left: 50%;
      height: 2.4rem;
      border-left: 1px solid ${theme.color.contentMuted};
    }
  `}
`

const Children = styled.ul`
  --stem-height: 2.4rem;
  &:has(> :only-child) {
    --stem-height: 4.8rem;
  }
  position: relative;
  display: flex;
  justify-content: center;
  margin: 0;
  padding: var(--stem-height) 0 0;

  &::before {
    content: "";
    position: absolute;
    top: 0;
    left: 50%;
    height: var(--stem-height);
    border-left: 1px solid ${({ theme }) => theme.color.contentMuted};
  }
`

const Card = styled.div`
  display: flex;
  gap: 1rem;
  min-width: 18rem;
  max-width: 34rem;
  padding: 1rem 1.2rem;
  border-radius: 0.8rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  background: ${({ theme }) => theme.color.surfaceRaised};
  box-shadow: 0 1px 2px ${({ theme }) => theme.color.shadowMedium};
`

const Icon = styled.span<{ $tint: string }>`
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.8rem;
  height: 2.8rem;
  border-radius: 0.6rem;
  color: color-mix(
    in srgb,
    ${({ $tint }) => $tint} 78%,
    ${({ theme }) => theme.color.contentPrimary}
  );
  background: ${({ $tint }) => withAlpha($tint, 0.14)};
`

const Body = styled.div`
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  min-width: 0;
`

const Title = styled.div`
  overflow-wrap: anywhere;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
`

const Attributes = styled.dl`
  display: grid;
  grid-template-columns: fit-content(11rem) minmax(0, 1fr);
  gap: 0.4rem 0.8rem;
  margin: 0.2rem 0 0;
  font-size: 1.15rem;

  dt {
    overflow-wrap: anywhere;
    color: ${({ theme }) => theme.color.contentMuted};
  }

  dd {
    margin: 0;
    font-family: ${({ theme }) => theme.fontMonospace};
    font-size: 1.1rem;
    color: ${({ theme }) => theme.color.contentSecondary};
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
`

const Operator = ({ node }: { node: PlanNode }) => {
  const { title, fields } = operatorFields(node.name)
  const { icon: KindIcon, tint } =
    OPERATIONS.find(({ match }) => match.test(title)) ?? GENERIC
  const theme = useTheme()
  const attributes: { key: string; value: string; line?: number }[] = [
    ...fields,
    ...node.attributes,
  ]
  return (
    <Card>
      <Icon aria-hidden="true" $tint={theme.color[tint]}>
        <KindIcon size={16} weight="bold" />
      </Icon>
      <Body>
        <Title>{title}</Title>
        {attributes.length > 0 && (
          <Attributes>
            {attributes.map(({ key, value, line }) => (
              <React.Fragment key={line ?? key}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </React.Fragment>
            ))}
          </Attributes>
        )}
      </Body>
    </Card>
  )
}

const NodeView = ({ node, root }: { node: PlanNode; root: boolean }) => (
  <Branch $root={root}>
    <Operator node={node} />
    {node.children.length > 0 && (
      <Children>
        {node.children.map((child) => (
          <NodeView key={child.id} node={child} root={false} />
        ))}
      </Children>
    )}
  </Branch>
)

export const planLines = (
  visual: VisualConfig,
  rows: StatementRows | null,
): string[] => {
  if (!rows) return []
  const textIdx = columnIndex(rows, visualColumnsOf(visual, rows.columns).text)
  return textIdx < 0 ? [] : rows.rows.map((r) => toLabel(r[textIdx]))
}

/** A parsed plan (parsePlan), read by the visual's outcome. */
export const PlanTree = ({
  tree,
  scope,
  isFocused,
}: {
  tree: PlanNode[]
  scope: ZoomScope
  isFocused: boolean
}) => {
  const { viewportRef, treeRef } = usePlanViewport(scope, isFocused)
  return (
    <Root
      data-hook="plan-tree"
      ref={viewportRef}
      tabIndex={0}
      role="region"
      aria-label="Query plan"
      onPointerDown={(e) => e.currentTarget.focus({ preventScroll: true })}
    >
      <Tree ref={treeRef}>
        {tree.map((node) => (
          <NodeView key={node.id} node={node} root />
        ))}
      </Tree>
    </Root>
  )
}
