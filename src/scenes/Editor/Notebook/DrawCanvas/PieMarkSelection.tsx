import React, { useMemo } from "react"
import styled from "styled-components"
import type { EChartsOption } from "echarts"
import { SearchableSelect } from "../../../../components/SearchableSelect"
import { categoryLabelOfKey } from "../CellChart/categories"
import type { CellInteractions } from "../../../../store/notebook"
import {
  pickLiteral,
  pickOfItem,
  type Pick,
  type PickSources,
} from "../interactions/selection"

const Selector = styled.div`
  align-self: flex-start;
  max-width: 100%;
  padding: 0.4rem 0.8rem;
`

type ClickBinding = NonNullable<CellInteractions["click"]>

const choicesOf = (
  option: EChartsOption,
  column: ClickBinding["column"],
  statements: PickSources,
) => {
  const series = Array.isArray(option.series) ? option.series[0] : option.series
  if (series?.type !== "pie") return []
  const seen = new Set<string>()
  return (series.data ?? []).flatMap((item) => {
    const pick = pickOfItem(item)
    const literal = pickLiteral(pick, column, statements)
    if (!pick || literal === undefined || seen.has(literal)) return []
    seen.add(literal)
    const name =
      typeof item === "object" &&
      item !== null &&
      "name" in item &&
      typeof item.name === "string"
        ? categoryLabelOfKey(item.name)
        : undefined
    const drawnColumn =
      pick.column === undefined
        ? undefined
        : statements[pick.statement]?.columns[pick.column]?.name
    const label =
      name && (column === undefined || column === drawnColumn)
        ? name
        : `${name || "(blank)"} · ${literal}`
    return [{ label, value: literal, pick }]
  })
}

export const PieMarkSelection = ({
  option,
  click,
  statements,
  onSelect,
}: {
  option: EChartsOption
  click: ClickBinding
  statements: PickSources
  onSelect: (pick: Pick) => void
}) => {
  const options = useMemo(
    () => choicesOf(option, click.column, statements),
    [option, click.column, statements],
  )
  if (options.length === 0) return null
  const label = `Set ${click.variable} from pie`
  return (
    <Selector>
      <SearchableSelect
        value=""
        options={options}
        placeholder={label}
        ariaLabel={label}
        searchPlaceholder="Search slices"
        onSelect={(_value, option) => {
          if (option) onSelect(option.pick)
        }}
        onReset={() => undefined}
        allowCreate={false}
      />
    </Selector>
  )
}
