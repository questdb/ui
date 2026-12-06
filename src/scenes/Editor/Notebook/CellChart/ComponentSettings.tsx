import { FieldError } from "../settingsDrawer/validationStyles"
import React, { useMemo } from "react"
import styled from "styled-components"
import { ArrowRightIcon } from "@phosphor-icons/react"
import { Checkbox, Input, Text, TextButton } from "../../../../components"
import type {
  VisualColumns,
  VisualConfig,
  OrderBookConfig,
  OrderBookSide,
} from "./chartTypes"
import { StateMappingSettings } from "./StateMappingSettings"
import { HierarchyGroups } from "./HierarchyGroups"
import { CountryDirectory, CountryFieldHelp } from "./CountryFieldHelp"
import { SourceSelect } from "./SourceSelect"
import { CategoryColorSettings } from "./CategoryColorSettings"
import {
  isNodeVisual,
  visualCategoryColors,
  visualCategoryKey,
  type VisualCategoryBinding,
} from "./categoryColors"
import { visualCategoryPreviews } from "../visuals/visualCategoryPreviews"
import { SeriesColorSwatch } from "./SeriesColorSwatch"
import { ColorScaleSelect } from "./ColorScaleSelect"
import {
  CANDLE_ROLES,
  hasVisualBaseColor,
  hasStateMappings,
  STAT_CALCULATIONS,
  isStatCalculation,
} from "./chartTypes"
import { classifyColumn } from "./inferChartConfig"
import {
  CheckboxRow,
  Field,
  SettingsSection,
  SectionTitle,
  FieldLabel,
  SettingsSelect,
} from "./chartSettingsStyles"
import type { StatementRows } from "../visuals/statementRows"
import {
  mapModeOf,
  specForVisual,
  visualColumnsOf,
  type RoleKind,
  type RoleSpec,
} from "../visuals/visualCatalog"
import { parseNumberInput as parseNumber } from "../../../../utils/values"

const Row = styled.div`
  display: flex;
  gap: 0.8rem;
  & > * {
    flex: 1 1 0;
    min-width: 0;
  }
`

const CountryFieldHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.2rem 0.8rem;
`

const Shape = styled(Text)`
  line-height: 1.4;
`

const BaseColorRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1.2rem;
`

const ColorRulesButton = styled(TextButton)`
  align-self: flex-start;
  margin-left: -0.4rem;
  gap: 0.5rem;
`

const accepts = (kind: RoleKind, type: string) => {
  if (kind === "timestamp")
    return ["TIMESTAMP", "TIMESTAMP_NS"].includes(type.toUpperCase())
  if (kind === "any") return true
  if (kind === "array") return type.toUpperCase() === "ARRAY"
  const role = classifyColumn({ name: "", type })
  return kind === "categorical"
    ? role === "categorical" || role === "other"
    : role === kind
}

type Props = {
  visual: VisualConfig
  queries: string[]
  statements: (StatementRows | null)[]
  onChange: (next: VisualConfig) => void
  colorRulesColumn?: string
  onEditColorRules: (column: string) => void
}

/** The settings of a component: its type, the columns it reads, its options. */

export const ComponentSettings: React.FC<Props> = ({
  visual,
  queries,
  statements,
  onChange,
  colorRulesColumn,
  onEditColorRules,
}) => {
  const trades = visual.footprintTrades
  const footprintInput = trades ? "trades" : "levels"
  const series = visual.statSeries
  const main = visual.source ?? 0
  const result = statements[main]
  const columns = result?.columns ?? []

  const mappedColumns = visualColumnsOf(visual, columns)

  const mapMode =
    visual.type === "map" ? mapModeOf(visual, mappedColumns) : undefined
  const spec = specForVisual(mapMode ? { ...visual, mapMode } : visual)
  const scaleKind =
    visual.type === "liquidityHeatmap"
      ? "liquidityHeatmap"
      : mapMode === "countries"
        ? "countries"
        : undefined

  const book: OrderBookConfig | undefined =
    visual.type === "orderBook"
      ? (visual.book ?? {
          side: columns.find((c) => c.name === "side")?.name,
          total: columns.find((c) => c.name === "total")?.name,
        })
      : undefined
  const editable: VisualConfig = {
    ...visual,
    ...(mapMode && { mapMode }),
    source: main,
    ...(Object.keys(mappedColumns).length ? { columns: mappedColumns } : {}),
    ...(book ? { book } : {}),
  }

  const setColumns = (patch: Partial<VisualColumns>) => {
    const next: VisualColumns = { ...mappedColumns, ...patch }
    for (const key of Object.keys(next) as (keyof VisualColumns)[])
      if (next[key] === undefined) delete next[key]
    const updated: VisualConfig = { ...editable, columns: next }
    if (Object.keys(next).length === 0) delete updated.columns
    onChange(updated)
  }

  const set = <K extends keyof VisualConfig>(
    key: K,
    value: VisualConfig[K] | undefined,
  ) => {
    const next = { ...editable }
    if (value === undefined) delete next[key]
    else next[key] = value
    onChange(next)
  }

  const roleOptions = (role: RoleSpec) => {
    const current = mappedColumns[role.role]
    const fitting = columns.filter((c) => accepts(role.accepts, c.type))
    const choices = fitting.map((c) => ({ label: c.name, value: c.name }))
    if (visual.type === "volumeProfile" && !role.optional) return choices
    const options = [
      { label: role.optional ? "None" : "Choose column", value: "" },
      ...choices,
    ]
    if (current && !fitting.some((c) => c.name === current))
      options.push({ label: `${current} (not in the result)`, value: current })
    return options
  }

  const levels = mappedColumns.path ?? []
  const hasColumn = (name: string | undefined) =>
    columns.some((column) => column.name === name)
  const { price, value, group, from, to } = mappedColumns
  const volume =
    visual.type === "volumeProfile" && hasColumn(price) && hasColumn(value)
  let categoryBinding: VisualCategoryBinding | undefined
  if (volume && group && hasColumn(group))
    categoryBinding = { source: main, column: group }
  else if (
    spec.path &&
    levels.length &&
    levels.every(hasColumn) &&
    hasColumn(value)
  )
    categoryBinding = { source: main, column: levels[0] }
  else if (
    isNodeVisual(visual.type) &&
    from &&
    to &&
    hasColumn(from) &&
    hasColumn(to)
  )
    categoryBinding = { source: main, column: from, to }
  const binding = categoryBinding
  const categoryPreviews =
    result && binding
      ? visualCategoryPreviews(result, binding, volume ? price : undefined)
      : undefined
  const categoryPins = binding
    ? visualCategoryColors(visual.categoryColors, binding)
    : []
  const barColor = (visual.barColors ?? []).find(
    ({ source }) => source === main,
  )?.color
  const pathOptions = columns
    .filter((c) => accepts("categorical", c.type))
    .map((c) => ({ label: c.name, value: c.name }))

  const sideList = React.useId()
  const colorHeading = React.useId()
  const hasBaseColor = hasVisualBaseColor(visual.type)
  const sideName = book?.side
  const sideValues = useMemo(() => {
    const result = statements[main]
    const index = sideName
      ? (result?.columns.findIndex((c) => c.name === sideName) ?? -1)
      : -1
    const values = new Set<string>()
    if (result && index >= 0)
      for (const row of result.rows) {
        if (row[index] != null) values.add(String(row[index]))
        if (values.size === 50) break
      }
    return [...values]
  }, [statements, main, sideName])
  const updateBook = (patch: Partial<OrderBookConfig>) =>
    onChange({ ...editable, book: { ...book!, ...patch } })
  // A side value that is one of the result's suggestions is result data.
  const setSideValue = (side: OrderBookSide, value: string) => {
    const fromResult = (["askValue", "bidValue"] as const).filter((s) =>
      s === side ? sideValues.includes(value) : book?.fromResult?.includes(s),
    )
    const { fromResult: _previous, ...rest } = book!
    onChange({
      ...editable,
      book: {
        ...rest,
        [side]: value,
        ...(fromResult.length && { fromResult }),
      },
    })
  }
  const field = (
    label: string,
    value: string | undefined,
    options: string[],
    fallback: string,
    change: (name: string | undefined) => void,
  ) => (
    <Field as="div" key={label}>
      <FieldLabel>{label}</FieldLabel>
      <SettingsSelect
        ariaLabel={label}
        name={label}
        value={value ?? ""}
        onValueChange={(v) => change(v || undefined)}
        options={[
          { label: fallback, value: "" },
          ...options.map((v) => ({ label: v, value: v })),
          ...(value && !options.includes(value)
            ? [{ label: `${value} (missing)`, value }]
            : []),
        ]}
      />
    </Field>
  )
  const renderRole = (role: RoleSpec) => (
    <Field as="div" key={role.role}>
      {mapMode === "countries" && role.role === "region" ? (
        <CountryFieldHeader>
          <FieldLabel>{role.label}</FieldLabel>
          <CountryDirectory />
        </CountryFieldHeader>
      ) : (
        <FieldLabel>{role.label}</FieldLabel>
      )}
      <SettingsSelect
        name={`role-${role.role}`}
        placeholder="Choose column"
        ariaLabel={role.label}
        value={mappedColumns[role.role] ?? ""}
        onValueChange={(name) => setColumns({ [role.role]: name || undefined })}
        options={roleOptions(role)}
      />
      {mapMode === "countries" && role.role === "region" && (
        <CountryFieldHelp
          result={statements[main]}
          column={mappedColumns.region}
        />
      )}
      {scaleKind &&
        role.role === "value" &&
        columns.some(
          (column) =>
            column.name === mappedColumns.value &&
            accepts("numeric", column.type),
        ) && (
          <ColorScaleSelect
            kind={scaleKind}
            value={visual.colorScale}
            onChange={(value) => {
              const next = { ...visual }
              if (value) next.colorScale = value
              else delete next.colorScale
              onChange(next)
            }}
          />
        )}
    </Field>
  )
  return (
    <>
      <SourceSelect
        queries={queries}
        label="Source"
        value={main}
        onChange={(source) => set("source", source)}
      />
      {visual.type === "footprint" && (
        <Field as="div">
          <FieldLabel>Query returns</FieldLabel>
          <SettingsSelect
            name="footprint-input"
            ariaLabel="Query returns"
            value={footprintInput}
            options={[
              { value: "trades", label: "Individual trades" },
              { value: "levels", label: "Aggregated price levels" },
            ]}
            onValueChange={(mode) => {
              if (mode === footprintInput) return
              const { time, price } = mappedColumns
              onChange({
                type: "footprint",
                source: main,
                columns: { time, price },
                ...(mode === "trades" && { footprintTrades: {} }),
              })
            }}
          />
        </Field>
      )}
      {visual.type === "stat" && (
        <Field as="div">
          <FieldLabel>Tiles</FieldLabel>
          <SettingsSelect
            name="stat-mode"
            ariaLabel="Tiles"
            value={series ? "series" : "rows"}
            options={[
              { value: "series", label: "One per series" },
              { value: "rows", label: "One per row" },
            ]}
            onValueChange={(mode) => {
              const shared: VisualColumns = {}
              if (mappedColumns.value) shared.value = mappedColumns.value
              if (mappedColumns.label) shared.label = mappedColumns.label
              const next = { ...editable, columns: shared }
              if (mode === "series") {
                next.statSeries = { calculation: "latest" }
                const { time } = visualColumnsOf(
                  { type: "stat", statSeries: next.statSeries },
                  columns,
                )
                if (time) shared.time = time
              } else {
                delete next.statSeries
              }
              onChange(next)
            }}
          />
        </Field>
      )}
      {mapMode && (
        <Field as="div">
          <FieldLabel>Show</FieldLabel>
          <SettingsSelect
            name="map-mode"
            ariaLabel="Show"
            value={mapMode}
            options={[
              { value: "countries", label: "Countries" },
              { value: "points", label: "Points" },
            ]}
            onValueChange={(value) => {
              if (value !== "countries" && value !== "points") return
              if (value === mapMode) return
              const next = { type: visual.type, mapMode: value } as const
              const mapped = visualColumnsOf(next, columns)
              onChange({ ...editable, ...next, columns: mapped })
            }}
          />
        </Field>
      )}
      {spec.shape && (
        <Shape color="contentSecondary" size="xs">
          {spec.shape}
        </Shape>
      )}
      {book && (
        <SettingsSection>
          <SectionTitle>Book sides</SectionTitle>
          {field(
            "Side column",
            sideName,
            columns.map((c) => c.name),
            "Choose column",
            (side) => updateBook({ side }),
          )}
          <datalist id={sideList}>
            {sideValues.map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
          {(["askValue", "bidValue"] as const).map((key) => (
            <Field key={key}>
              <FieldLabel>
                {key === "askValue" ? "Ask side value" : "Bid side value"}
              </FieldLabel>
              <Input
                list={sideList}
                value={book[key] ?? (key === "askValue" ? "sell" : "buy")}
                onChange={(e) => setSideValue(key, e.target.value)}
              />
            </Field>
          ))}
        </SettingsSection>
      )}
      {hasStateMappings(visual.type) &&
        spec.roles
          .filter((role) => role.role === "time" || role.role === "end")
          .map(renderRole)}
      <SettingsSection>
        <SectionTitle>{spec.columnsTitle}</SectionTitle>
        {columns.length === 0 && (
          <Text color="contentSecondary" size="xs">
            Run the cell to choose from its columns.
          </Text>
        )}
        {spec.path && (
          <HierarchyGroups
            key={main}
            levels={levels}
            options={pathOptions}
            onChange={(path) =>
              setColumns({ path: path.length ? path : undefined })
            }
          />
        )}
        {spec.roles
          .filter(
            (role) =>
              !spec.details?.roles.includes(role.role) &&
              !(
                hasStateMappings(visual.type) &&
                (role.role === "time" || role.role === "end")
              ),
          )
          .map((role) =>
            visual.type === "volumeProfile" && role.role === "price" ? (
              <React.Fragment key="price">
                {renderRole(role)}
                <Field>
                  <FieldLabel>Price interval</FieldLabel>
                  <Input
                    type="number"
                    step="any"
                    value={visual.priceInterval ?? ""}
                    placeholder="Exact prices"
                    onChange={(event) =>
                      set("priceInterval", parseNumber(event.target.value))
                    }
                  />
                </Field>
              </React.Fragment>
            ) : (
              renderRole(role)
            ),
          )}
        {mapMode === "points" &&
          [mappedColumns.lat, mappedColumns.lon].every((mapped) =>
            columns.some(
              (column) =>
                column.name === mapped && accepts("numeric", column.type),
            ),
          ) && (
            <CheckboxRow as="div">
              <SeriesColorSwatch
                label="Point color"
                defaultColor="pink"
                value={visual.pointColor}
                onChange={(hue) => set("pointColor", hue)}
              />
              Point color
            </CheckboxRow>
          )}
        {trades && (
          <Row>
            {(["buyValue", "sellValue"] as const).map((key) => (
              <Field key={key}>
                <FieldLabel>
                  {key === "buyValue" ? "Buy side value" : "Sell side value"}
                </FieldLabel>
                <Input
                  value={trades[key] ?? (key === "buyValue" ? "buy" : "sell")}
                  onChange={(e) =>
                    set("footprintTrades", { ...trades, [key]: e.target.value })
                  }
                />
              </Field>
            ))}
          </Row>
        )}
        {book &&
          field(
            "Total",
            book.total,
            columns
              .filter((c) => accepts("numeric", c.type))
              .map((c) => c.name),
            "None",
            (total) => updateBook({ total }),
          )}
        {series && (
          <Field as="div">
            <FieldLabel>Calculation</FieldLabel>
            <SettingsSelect
              name="stat-calculation"
              ariaLabel="Calculation"
              value={series.calculation}
              options={STAT_CALCULATIONS.map((value) => ({
                value,
                label: {
                  latest: "Latest",
                  mean: "Mean",
                  min: "Minimum",
                  max: "Maximum",
                }[value],
              }))}
              onValueChange={(value) => {
                if (isStatCalculation(value))
                  set("statSeries", { ...series, calculation: value })
              }}
            />
          </Field>
        )}
      </SettingsSection>

      {binding && (
        <CategoryColorSettings
          key={visualCategoryKey(binding)}
          entries={categoryPins}
          separateNull={volume}
          defaultColor={(category) => categoryPreviews?.get(category)}
          onChange={(value, _metric, hue) => {
            const next = (visual.categoryColors ?? []).filter(
              (entry) => !categoryPins.includes(entry) || entry.value !== value,
            )
            if (hue) next.push({ ...binding, value, color: hue })
            set("categoryColors", next.length ? next : undefined)
          }}
        />
      )}

      {hasStateMappings(visual.type) && (
        <StateMappingSettings
          uptime={visual.type === "uptime"}
          mappings={visual.stateMappings ?? []}
          onChange={(entries) =>
            set("stateMappings", entries.length ? entries : undefined)
          }
        />
      )}
      {spec.details && (
        <SettingsSection>
          <SectionTitle>{spec.details.title}</SectionTitle>
          {spec.roles
            .filter((role) => spec.details?.roles.includes(role.role))
            .map(renderRole)}
        </SettingsSection>
      )}
      {spec.options.includes("range") && (
        <SettingsSection>
          <SectionTitle>Scale</SectionTitle>
          <Row>
            <Field>
              <FieldLabel>Min</FieldLabel>
              <Input
                name="component-min"
                type="number"
                placeholder="0"
                value={visual.min ?? ""}
                onChange={(e) => set("min", parseNumber(e.target.value))}
              />
            </Field>
            <Field>
              <FieldLabel>Max</FieldLabel>
              <Input
                name="component-max"
                type="number"
                placeholder="Automatic"
                value={visual.max ?? ""}
                onChange={(e) => set("max", parseNumber(e.target.value))}
              />
            </Field>
          </Row>
          {visual.min !== undefined &&
            visual.max !== undefined &&
            visual.min >= visual.max && (
              <FieldError role="alert">
                The minimum must be below the maximum.
              </FieldError>
            )}
        </SettingsSection>
      )}

      {visual.type !== "stat" && colorRulesColumn !== undefined && (
        <SettingsSection aria-labelledby={colorHeading}>
          <SectionTitle id={colorHeading}>Value color</SectionTitle>
          {hasBaseColor && (
            <Field as="div">
              <BaseColorRow>
                <FieldLabel>Base color</FieldLabel>
                <SeriesColorSwatch
                  label="Base color"
                  defaultColor="blue"
                  value={visual.baseColor}
                  onChange={(hue) => set("baseColor", hue)}
                />
              </BaseColorRow>
              <Text color="contentSecondary" size="xs">
                Used when no color rule matches.
              </Text>
            </Field>
          )}
          <ColorRulesButton
            type="button"
            aria-label={`Edit color rules for ${colorRulesColumn}`}
            onClick={() => onEditColorRules(colorRulesColumn)}
          >
            Edit color rules <ArrowRightIcon size={12} aria-hidden />
          </ColorRulesButton>
        </SettingsSection>
      )}

      {trades && (
        <SettingsSection>
          <SectionTitle>Bars</SectionTitle>
          <Field>
            <FieldLabel>Bar interval (seconds)</FieldLabel>
            <Input
              type="number"
              min="1"
              step="1"
              placeholder="300"
              value={trades.barSeconds ?? ""}
              onChange={(e) =>
                set("footprintTrades", {
                  ...trades,
                  barSeconds: parseNumber(e.target.value),
                })
              }
            />
          </Field>
          <Field>
            <FieldLabel>Price interval</FieldLabel>
            <Input
              type="number"
              step="any"
              placeholder="Exact prices"
              value={visual.priceInterval ?? ""}
              onChange={(e) =>
                set("priceInterval", parseNumber(e.target.value))
              }
            />
          </Field>
          <CheckboxRow>
            <Checkbox
              checked={trades.showCandle !== false}
              onChange={(e) =>
                set("footprintTrades", {
                  ...trades,
                  showCandle: e.target.checked,
                })
              }
            />
            Show candle
          </CheckboxRow>
        </SettingsSection>
      )}
      {visual.type === "footprint" &&
        !trades &&
        CANDLE_ROLES.some((role) => mappedColumns[role]) && (
          <SettingsSection>
            <SectionTitle>Candles (optional)</SectionTitle>
            {CANDLE_ROLES.map((role) =>
              field(
                role[0].toUpperCase() + role.slice(1),
                mappedColumns[role],
                columns
                  .filter((c) => accepts("numeric", c.type))
                  .map((c) => c.name),
                "None",
                (name) => setColumns({ [role]: name }),
              ),
            )}
          </SettingsSection>
        )}

      {visual.type === "volumeProfile" && (
        <SettingsSection>
          <SectionTitle>Display</SectionTitle>
          {volume && !group && (
            <CheckboxRow as="div">
              <SeriesColorSwatch
                label="Bar color"
                defaultColor="blue"
                value={barColor}
                onChange={(hue) => {
                  const next = (visual.barColors ?? []).filter(
                    ({ source }) => source !== main,
                  )
                  if (hue) next.push({ source: main, color: hue })
                  set("barColors", next.length ? next : undefined)
                }}
              />
              Bar color
            </CheckboxRow>
          )}
          <CheckboxRow>
            <Checkbox
              checked={visual.highlightHighest !== false}
              onChange={(e) => set("highlightHighest", e.target.checked)}
            />
            Highlight highest-volume bar
          </CheckboxRow>
        </SettingsSection>
      )}
      {spec.options.includes("animateDigits") && (
        <SettingsSection>
          <SectionTitle>Display</SectionTitle>
          {series && (
            <>
              <CheckboxRow>
                <Checkbox
                  checked={series.showSparkline !== false}
                  onChange={(event) =>
                    set("statSeries", {
                      ...series,
                      showSparkline: event.target.checked,
                    })
                  }
                />
                Show sparkline
              </CheckboxRow>
              <CheckboxRow>
                <Checkbox
                  checked={series.showChange === true}
                  onChange={(event) =>
                    set("statSeries", {
                      ...series,
                      showChange: event.target.checked,
                    })
                  }
                />
                Show percentage change
              </CheckboxRow>
            </>
          )}
          {spec.options.includes("animateDigits") && (
            <CheckboxRow>
              <Checkbox
                checked={visual.animateDigits === true}
                onChange={(event) => set("animateDigits", event.target.checked)}
              />
              {visual.type === "orderBook"
                ? "Animate mid-price digits"
                : "Animate value digits"}
            </CheckboxRow>
          )}
        </SettingsSection>
      )}
    </>
  )
}
