// @vitest-environment jsdom
import { capturing } from "../../../../test/capturedExecution"
import React from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { VirtuosoMockContext } from "react-virtuoso"
import { ThemeProvider } from "styled-components"
import { Button } from "../../../../components"
import { darkTheme, lightTheme } from "../../../../theme"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../../test/component"
import type { CellValue } from "../../../../components/ResultGrid/types"
import type {
  CellResult,
  DqlQueryResult,
  NotebookCell,
} from "../../../../store/notebook"
import {
  ResultGrid,
  inMemoryDataSource,
} from "../../../../components/ResultGrid"
import type { HighlightConfig } from "../../../../components/ResultGrid/highlight"
import { ResultGridPanel } from "./ResultGridPanel"
import { ResultTrendProvider } from "./ResultTrendContext"
import { createResultTrendStore } from "./resultTrendStore"
import { createResultGridViewportStore } from "./resultGridViewportStore"
import { CellRefreshEngine } from "../cellRefresh/cellRefreshEngine"
import { deriveStatementFrame, statementKeysFor } from "../statementIdentity"
import { InlineResultTable } from "./InlineResultTable"
import { captureResultTrends } from "./resultTrendCapture"
import { buildStatementSlotViews } from "./statementSlotView"
import * as motionPreference from "../../../../utils/prefersReducedMotion"
import { eventBus } from "../../../../modules/EventBus"
import { EventType } from "../../../../modules/EventBus/types"
import { cellColumnsOf } from "./highlightConfig"
import { useCellWrapperInteractions } from "../cells/useCellWrapperInteractions"

const notebook = vi.hoisted(() => ({
  actions: {} as Record<string, unknown>,
  state: { settings: {} } as { settings: Record<string, unknown> },
}))
vi.mock("../NotebookProvider", () => ({
  useNotebookBufferId: () => 0,
  useNotebookActions: () => ({
    getVariables: () => notebook.state.settings.variables,
    ...notebook.actions,
  }),
  useNotebookMode: () => "edit",
  useNotebookSettings: () => notebook.state.settings,
}))

vi.mock("../persistCellSnapshot", () => ({
  persistCellSnapshot: vi.fn().mockResolvedValue(true),
}))

vi.hoisted(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  })
})

beforeEach(() => {
  // Supply a nonzero viewport so the real virtualizer mounts this tiny frame.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  )
})

const columns = [
  { name: "symbol", type: "SYMBOL" },
  { name: "price", type: "DOUBLE" },
]
const frame = (dataset: DqlQueryResult["dataset"]): DqlQueryResult => ({
  type: "dql",
  query: "select symbol, price from trades order by price",
  columns,
  dataset,
  count: dataset.length,
})

const highlightConfig: HighlightConfig = {
  identityColumns: ["symbol"],
  rules: [
    {
      id: "up",
      kind: "previous",
      target: { kind: "column", name: "price" },
      appliesTo: "cell",
      condition: { op: "gt" },
      enabled: true,
      display: "always",
      color: "dataPositive",
    },
  ],
}

const tradesPanel = () => {
  const store = createResultTrendStore()
  const viewportStore = createResultGridViewportStore()
  return (data: DqlQueryResult, config: HighlightConfig, bound = false) => (
    <ResultTrendProvider value={store}>
      <ResultGridPanel
        data={data}
        statementKey="trades"
        runToken={1}
        cellId="trades"
        bufferId={1}
        isFocused
        isRunning={false}
        onReRun={vi.fn()}
        onYieldFocus={vi.fn()}
        cellColumns={columns}
        viewportStore={viewportStore}
        highlightConfig={config}
        interactions={
          bound ? { click: { variable: "sel", column: "symbol" } } : undefined
        }
        refreshIntervalMs={1000}
      />
    </ResultTrendProvider>
  )
}

describe("dashboard grid", () => {
  it.each([false, true])(
    "marks rows across different result identities when the key is automatic (explicit: %s)",
    async (explicit) => {
      // Given two statement results with different matching columns
      const result = (alias: string, symbols: string[]) => ({
        ...frame(symbols.map((symbol, i) => [symbol, i])),
        query: `select symbol as ${alias}, price from trades`,
        columns: [{ name: alias, type: "SYMBOL" }, columns[1]],
      })
      const first = result("first_symbol", ["A"])
      const second = result("second_symbol", ["B"])
      const queries = [first.query, second.query]
      let cell: NotebookCell = {
        id: "arrivals",
        value: queries.join("; "),
        position: 0,
        result: {
          timestamp: 0,
          activeResultIndex: 0,
          results: [first, second],
        },
      }
      const store = createResultTrendStore()
      const restored = new WeakSet<CellResult>()
      captureResultTrends(store, restored, [], [cell])
      const update = (patch: Partial<NotebookCell>) => {
        const next = { ...cell, ...patch }
        captureResultTrends(store, restored, [cell], [next])
        cell = next
      }
      const setCellSettings = vi.fn((_: string, patch: Partial<NotebookCell>) =>
        update(patch),
      )
      notebook.actions = { setCellSettings }
      const viewportStore = createResultGridViewportStore()
      const noop = () => undefined
      let activeSlotIndex = 0
      const panel = () => {
        const slots = buildStatementSlotViews(
          deriveStatementFrame(queries, cell.result)!,
          undefined,
        )
        return (
          <VirtuosoMockContext.Provider
            value={{ viewportHeight: 256, itemHeight: 32 }}
          >
            <ResultTrendProvider value={store}>
              <InlineResultTable
                slots={slots}
                activeSlotIndex={activeSlotIndex}
                runToken={1}
                isFocused
                cellId={cell.id}
                bufferId={1}
                isRunning={false}
                onCancelQuery={noop}
                onReRun={noop}
                onYieldFocus={noop}
                onTabChange={(key) => {
                  activeSlotIndex = slots.findIndex((slot) => slot.key === key)
                }}
                viewportStore={viewportStore}
                highlightConfig={cell.highlightConfig}
                cellColumns={cellColumnsOf([first, second])}
                refreshIntervalMs={1000}
              />
            </ResultTrendProvider>
          </VirtuosoMockContext.Provider>
        )
      }
      const motion = vi
        .spyOn(motionPreference, "prefersReducedMotion")
        .mockReturnValue(false)
      try {
        // When marking is enabled in the first tab, optionally choosing a fixed key
        const { rerender } = renderComponent(panel())
        act(() =>
          eventBus.publish(EventType.NOTEBOOK_CELL_OPEN_HIGHLIGHT_SETTINGS, {
            cellId: cell.id,
            mode: "open",
            focus: { section: "highlights" },
          }),
        )
        fireEvent.click(
          await screen.findByRole("checkbox", { name: "Mark new rows" }),
        )
        if (explicit) {
          await userEvent.click(
            screen.getByRole("button", {
              name: "Match rows using: first_symbol",
            }),
          )
          await userEvent.click(
            screen.getByRole("option", { name: "price", selected: false }),
          )
          await userEvent.keyboard("{Escape}")
        }
        fireEvent.click(screen.getByRole("button", { name: "Save" }))
        await waitFor(() => expect(setCellSettings).toHaveBeenCalledOnce())

        // Then only automatic matching can use the sibling's own identity
        fireEvent.click(screen.getByRole("tab", { name: /second_symbol/ }))
        rerender(panel())
        update({
          result: {
            timestamp: 1,
            activeResultIndex: 1,
            results: [first, result("second_symbol", ["B", "C"])],
          },
        })
        rerender(panel())
        expect(screen.getByRole("gridcell", { name: "B" })).not.toHaveAttribute(
          "data-highlight",
        )
        expect(
          screen
            .getByRole("gridcell", { name: "C" })
            .getAttribute("data-highlight"),
        ).toBe(explicit ? null : "temporary")
        expect(cell.highlightConfig?.identityColumns).toEqual(
          explicit ? ["price", "first_symbol"] : null,
        )
      } finally {
        notebook.actions = {}
        motion.mockRestore()
      }
    },
  )

  it("does not use a sibling's numeric format for a text identifier", () => {
    const grid = (type: string, value: CellValue) => (
      <ResultGrid
        dataSource={inMemoryDataSource([{ name: "code", type }], [[value]], -1)}
        maxColumnWidth="auto"
        columnFormats={{ code: { kind: "percent", decimals: 2 } }}
      />
    )
    const { rerender } = renderComponent(grid("DOUBLE", 0.25))
    expect(screen.getByText("25.00%")).toBeVisible()
    rerender(grid("VARCHAR", "0012"))
    expect(screen.getByText("0012")).toBeVisible()
  })

  it("uses the readable light-theme text tone for positive thresholds", () => {
    renderComponent(
      <ThemeProvider theme={lightTheme}>
        <ResultGrid
          dataSource={inMemoryDataSource(columns, [["desk", 17]], -1)}
          maxColumnWidth="auto"
          columnFormats={{
            price: { thresholds: [{ value: 0, tone: "positive" }] },
          }}
        />
      </ThemeProvider>,
    )
    const expected = document.createElement("span")
    expected.style.color = lightTheme.color.dataPositive
    expect(getComputedStyle(screen.getByText(/^17(?:\.0+)?$/)).color).toBe(
      expected.style.color,
    )
  })

  it("highlights and binds the correct row after server rows reorder", () => {
    // Given a grid whose price highlights and click binding follow the symbol
    const setVariableValues = vi.fn()
    const store = createResultTrendStore()
    const viewportStore = createResultGridViewportStore()
    const panel = (data: DqlQueryResult) => (
      <ResultTrendProvider value={store}>
        <ResultGridPanel
          data={data}
          statementKey="prices"
          runToken={1}
          cellId="trades"
          bufferId={1}
          isFocused
          isRunning={false}
          onReRun={vi.fn()}
          onYieldFocus={vi.fn()}
          cellColumns={columns}
          viewportStore={viewportStore}
          highlightConfig={highlightConfig}
          interactions={{ click: { variable: "sel", column: "symbol" } }}
          refreshIntervalMs={undefined}
        />
      </ResultTrendProvider>
    )
    notebook.actions = { setVariableValues }
    try {
      const first = frame([
        ["BTC", 1],
        ["ETH", 2],
      ])
      store.capture("trades", "prices", first, ["symbol"], {
        at: 0,
        restored: false,
      })
      const { rerender } = renderComponent(panel(first))

      // When a refresh returns the same symbols in reverse order
      const next = frame([
        ["ETH", 2],
        ["BTC", 10],
      ])
      store.capture("trades", "prices", next, ["symbol"], {
        at: 1,
        restored: false,
      })
      rerender(panel(next))

      // Then the grid follows SQL order and BTC shows the price increase
      expect(
        screen.getAllByRole("gridcell").map((cell) => cell.textContent),
      ).toEqual(["ETH", "2.0", "BTC", "10.0▲"])
      expect(
        screen.getByText("10.0").closest('[role="gridcell"]'),
      ).toHaveAttribute("data-highlight-color", "dataPositive")
      expect(
        screen.getByText("2.0").closest('[role="gridcell"]'),
      ).not.toHaveAttribute("data-highlight-color")

      // When the user clicks BTC's updated price
      fireEvent.click(screen.getByRole("gridcell", { name: "10.0" }))

      // Then the binding writes the displayed row's symbol
      expect(setVariableValues.mock.calls).toEqual([[{ sel: "'BTC'" }]])
    } finally {
      notebook.actions = {}
    }
  })

  it.each(["temporary", "always"] as const)(
    "marks only new keys in SQL order with %s display",
    (display) => {
      // Given a marked event grid that has already displayed X
      vi.stubGlobal("matchMedia", () => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }))
      try {
        const eventColumns = [
          { name: "id", type: "LONG" },
          { name: "symbol", type: "SYMBOL" },
        ]
        const store = createResultTrendStore()
        const viewportStore = createResultGridViewportStore()
        const config: HighlightConfig = {
          identityColumns: ["symbol"],
          rules: [
            {
              id: "new",
              kind: "newRow",
              enabled: true,
              color: "dataSeries9",
              display,
            },
          ],
        }
        const capture = (dataset: DqlQueryResult["dataset"]) => {
          const data: DqlQueryResult = {
            type: "dql",
            query: "select id, symbol from events order by id desc",
            columns: eventColumns,
            dataset,
            count: dataset.length,
          }
          store.capture("events", "events", data, ["symbol"], {
            at: Date.now(),
            restored: false,
          })
          return data
        }
        const panel = (data: DqlQueryResult) => (
          <VirtuosoMockContext.Provider
            value={{ viewportHeight: 256, itemHeight: 32 }}
          >
            <ResultTrendProvider value={store}>
              <ResultGridPanel
                data={data}
                statementKey="events"
                runToken={1}
                cellId="events"
                bufferId={1}
                isFocused
                isRunning={false}
                onReRun={vi.fn()}
                onYieldFocus={vi.fn()}
                cellColumns={eventColumns}
                viewportStore={viewportStore}
                highlightConfig={config}
                refreshIntervalMs={1000}
              />
            </ResultTrendProvider>
          </VirtuosoMockContext.Provider>
        )
        const { rerender } = renderComponent(panel(capture([["1", "X"]])))
        // When SQL returns a new key before two events with the old key
        const dataset = [
          ["3", "Y"],
          ["2", "X"],
          ["1", "X"],
        ]
        rerender(panel(capture(dataset)))

        // Then only Y is marked, and the SQL order is kept
        const y = screen.getByRole("gridcell", { name: "3" })
        expect(y).toHaveAttribute("data-highlight", display)
        expect(y).toHaveAttribute("data-highlight-color", "dataSeries9")
        expect(screen.getByRole("gridcell", { name: "2" })).not.toHaveAttribute(
          "data-highlight",
        )
        expect(
          screen.getAllByRole("gridcell").map((cell) => cell.textContent),
        ).toEqual(["3", "Y", "2", "X", "1", "X"])

        // And the same successful refresh clears Y's mark
        rerender(panel(capture(dataset)))
        expect(screen.getByRole("gridcell", { name: "3" })).not.toHaveAttribute(
          "data-highlight",
        )
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it.each([false, true])(
    "keeps a permanent threshold with a new-row flash (reduced motion: %s)",
    (reducedMotion) => {
      // Given a new-row flash and a permanent price rule
      vi.useFakeTimers({ toFake: ["Date"] })
      const motion = vi
        .spyOn(motionPreference, "prefersReducedMotion")
        .mockReturnValue(reducedMotion)
      try {
        const store = createResultTrendStore()
        const viewportStore = createResultGridViewportStore()
        const config: HighlightConfig = {
          identityColumns: ["symbol"],
          rules: [
            {
              id: "new",
              kind: "newRow",
              enabled: true,
              color: "dataSeries9",
              display: "temporary",
            },
            {
              id: "over",
              kind: "value",
              target: { kind: "column", name: "price" },
              condition: { op: "gt", value: 10 },
              appliesTo: "cell",
              enabled: true,
              color: "dataNegative",
              display: "always",
            },
          ],
        }
        const first = frame([["A", 1]])
        const next = frame([
          ["A", 1],
          ["B", 20],
        ])
        store.capture("grid", "trades", first, ["symbol"], {
          at: 0,
          restored: false,
        })
        store.capture("grid", "trades", next, ["symbol"], {
          at: 1000,
          restored: false,
        })

        // When the row mounts after its flash has already faded
        vi.setSystemTime(2000)
        renderComponent(
          <ThemeProvider theme={lightTheme}>
            <ResultTrendProvider value={store}>
              <ResultGridPanel
                data={next}
                statementKey="trades"
                runToken={1}
                cellId="grid"
                bufferId={1}
                isFocused={false}
                isRunning={false}
                onReRun={() => undefined}
                onYieldFocus={() => undefined}
                cellColumns={columns}
                viewportStore={viewportStore}
                highlightConfig={config}
                refreshIntervalMs={1000}
              />
            </ResultTrendProvider>
          </ThemeProvider>,
        )

        // Then the threshold tint is under the flash layer on the price alone
        const backgroundOf = (cell: HTMLElement) =>
          Array.from(document.styleSheets)
            .flatMap((sheet) => Array.from(sheet.cssRules))
            .find(
              (rule) =>
                rule instanceof CSSStyleRule &&
                rule.style
                  .getPropertyValue("background")
                  .includes("var(--grid-flash)") &&
                cell.matches(rule.selectorText),
            )?.cssText
        const price = screen.getByRole("gridcell", { name: "20.0" })
        if (reducedMotion) {
          expect(price).toHaveAttribute("data-highlight", "always")
          expect(price).toHaveAttribute("data-highlight-color", "dataNegative")
          return
        }
        expect(price).toHaveAttribute("data-highlight-color", "dataSeries9")
        expect(price.style.animationDelay).toBe("-1000ms")
        expect(backgroundOf(price)).toContain(
          `${lightTheme.color.dataNegative} 30%`,
        )
        expect(
          backgroundOf(screen.getByRole("gridcell", { name: "B" })),
        ).not.toContain(`${lightTheme.color.dataNegative} 30%`)
      } finally {
        vi.useRealTimers()
        motion.mockRestore()
      }
    },
  )

  it("clears a new-row mark after an unchanged successful poll without replacing the result", async () => {
    // Given a polling grid configured to mark rows until the next refresh
    vi.useFakeTimers()
    vi.setSystemTime(5000)
    vi.spyOn(document, "hidden", "get").mockReturnValue(false)
    const initial = frame([["A", 1]])
    const arrived = frame([
      ["A", 1],
      ["B", 20],
    ])
    const later = frame([...arrived.dataset, ["C", 30]])
    const executeSingle = vi
      .fn()
      .mockResolvedValueOnce(arrived)
      .mockResolvedValueOnce({
        ...arrived,
        type: "error",
        error: "Query failed",
      })
      .mockResolvedValueOnce(arrived)
      .mockResolvedValue(later)
    const key = statementKeysFor([initial.query])[0]
    const config: HighlightConfig = {
      identityColumns: ["symbol"],
      rules: [
        {
          id: "new",
          kind: "newRow",
          enabled: true,
          color: "dataSeries9",
          display: "always",
        },
      ],
    }
    let cell: NotebookCell = {
      id: "grid",
      position: 0,
      value: initial.query,
      autoRefresh: "1s",
      highlightConfig: config,
      result: { timestamp: 0, activeResultIndex: 0, results: [initial] },
    }
    const store = createResultTrendStore()
    const restored = new WeakSet<CellResult>()
    captureResultTrends(store, restored, [], [cell])
    const setCellResult = vi.fn((_: string, result: CellResult | undefined) => {
      const next = { ...cell, result }
      captureResultTrends(store, restored, [cell], [next])
      cell = next
    })
    const engine = new CellRefreshEngine(
      1,
      () => ({
        captureExecution: capturing({
          executeSingle,
          validateWithGlobals: () =>
            Promise.resolve({
              query: initial.query,
              columns: [],
              timestamp: 0,
            }),
        }),
        getCellResult: () => cell.result,
        setCellResult,
        onUnchangedGridResult: store.expireNewRows,
        isDrawCell: () => false,
        isCellRunning: () => false,
        resultLoadStatus: () => "loaded",
        subscribeResultLoad: () => () => undefined,
        requestResultLoad: () => undefined,
        noteResultMissing: () => undefined,
        reviveResultLoad: () => undefined,
        onSnapshotPersisted: () => undefined,
      }),
      { initialFetchJitterMs: 0 },
    )
    const viewportStore = createResultGridViewportStore()
    const noop = () => undefined
    const panel = () => (
      <ResultTrendProvider value={store}>
        <InlineResultTable
          slots={buildStatementSlotViews(
            deriveStatementFrame([initial.query], cell.result)!,
            engine.getState("grid"),
          )}
          activeSlotIndex={0}
          runToken={0}
          cellId="grid"
          bufferId={1}
          isFocused={false}
          isRunning={false}
          onTabChange={noop}
          onCancelQuery={noop}
          onReRun={noop}
          onYieldFocus={noop}
          viewportStore={viewportStore}
          highlightConfig={config}
          cellColumns={columns}
          refreshIntervalMs={1000}
        />
      </ResultTrendProvider>
    )
    try {
      engine.attach()
      engine.setVisible("grid", true)
      engine.sync([cell])
      await vi.advanceTimersByTimeAsync(0)
      const { rerender } = renderComponent(panel())
      expect(screen.getByRole("gridcell", { name: "B" })).toHaveAttribute(
        "data-highlight",
        "always",
      )
      const displayed = cell.result

      // A failed poll neither confirms the displayed rows nor removes their mark
      await vi.advanceTimersByTimeAsync(1000)
      rerender(panel())
      expect(engine.getState("grid")?.slotErrors.get(key)).toBe("Query failed")
      expect(screen.getByRole("gridcell", { name: "B" })).toHaveAttribute(
        "data-highlight",
        "always",
      )

      // When a successful poll verifies the same rows
      await vi.advanceTimersByTimeAsync(1000)
      rerender(panel())

      // Then it removes the mark and keeps the existing grid result
      expect(engine.getState("grid")?.slotVerifiedAt.get(key)).toBe(7000)
      expect(cell.result).toBe(displayed)
      expect(setCellResult).toHaveBeenCalledOnce()
      expect(screen.getByRole("gridcell", { name: "B" })).not.toHaveAttribute(
        "data-highlight",
      )

      // A later result can still mark its own newly arrived rows
      await vi.advanceTimersByTimeAsync(1000)
      rerender(panel())
      expect(screen.getByRole("gridcell", { name: "C" })).toHaveAttribute(
        "data-highlight",
        "always",
      )
    } finally {
      engine.destroy()
      vi.useRealTimers()
    }
  })

  it("does not replay the grid's last flash when its released result is read back", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    try {
      const store = createResultTrendStore()
      const flashConfig: HighlightConfig = {
        identityColumns: ["symbol"],
        rules: [
          {
            id: "changed",
            kind: "previous",
            target: { kind: "column", name: "price" },
            appliesTo: "cell",
            condition: { op: "changed" },
            enabled: true,
            display: "temporary",
            color: "dataPositive",
          },
        ],
      }
      const panel = (data: DqlQueryResult) => (
        <ResultTrendProvider value={store}>
          <ResultGridPanel
            data={data}
            statementKey="prices"
            runToken={1}
            cellId="trades"
            bufferId={1}
            isFocused={false}
            isRunning={false}
            onReRun={vi.fn()}
            onYieldFocus={vi.fn()}
            cellColumns={columns}
            viewportStore={createResultGridViewportStore()}
            highlightConfig={flashConfig}
            refreshIntervalMs={undefined}
          />
        </ResultTrendProvider>
      )
      const priceCell = () =>
        screen.getByText("10.0").closest('[role="gridcell"]') as HTMLElement

      // Given a refresh that changed BTC's price and flashed it
      vi.setSystemTime(1_000_000)
      const first = frame([
        ["BTC", 1],
        ["ETH", 2],
      ])
      store.capture("trades", "prices", first, ["symbol"], {
        at: 1_000_000,
        restored: false,
      })
      const live = renderComponent(panel(first))
      vi.setSystemTime(1_005_000)
      const next = frame([
        ["BTC", 10],
        ["ETH", 2],
      ])
      store.capture("trades", "prices", next, ["symbol"], {
        at: 1_005_000,
        restored: false,
      })
      live.rerender(panel(next))
      expect(priceCell().style.animationDelay).toBe("0ms")

      // When the offscreen result is released and read back a minute later
      live.unmount()
      store.releaseCell("trades")
      vi.setSystemTime(1_065_000)
      const readBack = structuredClone(next)
      store.capture("trades", "prices", readBack, ["symbol"], {
        at: 1_005_000,
        restored: true,
      })
      renderComponent(panel(readBack))

      // Then the flash stays timed from the refresh that changed the price
      expect(priceCell()).toHaveAttribute("data-highlight", "temporary")
      expect(priceCell().style.animationDelay).toBe("-60000ms")
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("only focuses the grid when clicking cannot change the variable", async () => {
    // Given a grid whose click sets the id of the row, a LONG sent as text
    const setVariableValues = vi.fn()
    const setFocusedCell = vi.fn()
    notebook.actions = { setVariableValues, setFocusedCell }
    const user = userEvent.setup()
    const Host = ({ children }: React.PropsWithChildren) => {
      const { wrapperRef, wrapperHandlers } = useCellWrapperInteractions({
        cellId: "desks",
        layoutMode: "list",
        isMaximized: false,
        isFocused: false,
      })
      return (
        <>
          <Button>Previous control</Button>
          <div ref={wrapperRef} tabIndex={-1} {...wrapperHandlers}>
            {children}
          </div>
        </>
      )
    }
    const ids = [
      { name: "id", type: "LONG" },
      { name: "desk", type: "SYMBOL" },
    ]
    const panel = (column = "id") => (
      <Host>
        <ResultTrendProvider value={createResultTrendStore()}>
          <ResultGridPanel
            data={{
              type: "dql",
              query: "select id, desk from desks",
              columns: ids,
              dataset: [
                ["41", "east"],
                ["42", "west"],
              ],
              count: 2,
            }}
            statementKey="desks"
            runToken={1}
            cellId="desks"
            bufferId={1}
            isFocused={false}
            isRunning={false}
            onReRun={vi.fn()}
            onYieldFocus={vi.fn()}
            cellColumns={ids}
            viewportStore={createResultGridViewportStore()}
            highlightConfig={{ identityColumns: [], rules: [] }}
            interactions={{ click: { variable: "sel", column } }}
            refreshIntervalMs={undefined}
          />
        </ResultTrendProvider>
      </Host>
    )
    try {
      const { rerender } = renderComponent(panel())

      // When the user clicks the second row with focus outside the notebook cell
      await user.tab()
      const previous = screen.getByRole("button", { name: "Previous control" })
      expect(previous).toHaveFocus()
      await user.click(screen.getByText("west"))

      // Then the variable changes without focusing the cell or the grid
      expect(setVariableValues).toHaveBeenCalledWith({ sel: "42" })
      expect(setFocusedCell).not.toHaveBeenCalled()
      expect(previous).toHaveFocus()
      const grid = screen.getByRole("grid")
      expect(grid).not.toHaveAttribute("aria-activedescendant")

      // When the row's value already matches (including a case-only rename)
      notebook.state = {
        settings: { variables: [{ name: "Sel", value: "42" }] },
      }
      rerender(panel())
      expect(screen.getByRole("gridcell", { name: "42" })).toHaveStyle({
        borderBottomColor: darkTheme.color.borderSubtle,
      })
      await user.click(screen.getByText("west"))

      // Then the repeat click reaches the stale refresh path and focuses the row
      expect(setVariableValues.mock.calls).toEqual([
        [{ sel: "42" }],
        [{ sel: "42" }],
      ])
      expect(setFocusedCell).toHaveBeenCalledWith("desks")
      expect(grid).toHaveFocus()
      expect(screen.getByRole("gridcell", { name: "west" })).toHaveAttribute(
        "aria-selected",
        "true",
      )

      // A binding that cannot resolve a value also falls back to grid focus
      await user.click(previous)
      setFocusedCell.mockClear()
      rerender(panel("missing"))
      await user.click(screen.getByText("east"))
      expect(setVariableValues).toHaveBeenCalledTimes(2)
      expect(setFocusedCell).toHaveBeenCalledWith("desks")
      expect(screen.getByRole("grid")).toHaveFocus()
    } finally {
      notebook.actions = {}
      notebook.state = { settings: {} }
    }
  })

  it("writes the clicked cell's own column when the click is unbound", () => {
    // Given a grid whose click sets a variable from the clicked cell
    const setVariableValues = vi.fn()
    notebook.actions = { setVariableValues }
    const ids = [
      { name: "id", type: "LONG" },
      { name: "desk", type: "SYMBOL" },
    ]
    try {
      renderComponent(
        <ResultTrendProvider value={createResultTrendStore()}>
          <ResultGridPanel
            data={{
              type: "dql",
              query: "select id, desk from desks",
              columns: ids,
              dataset: [
                ["9007199254740993", "east"],
                ["42", "west"],
              ],
              count: 2,
            }}
            statementKey="desks"
            runToken={1}
            cellId="desks"
            bufferId={1}
            isFocused={false}
            isRunning={false}
            onReRun={vi.fn()}
            onYieldFocus={vi.fn()}
            cellColumns={ids}
            viewportStore={createResultGridViewportStore()}
            highlightConfig={{ identityColumns: [], rules: [] }}
            interactions={{ click: { variable: "sel" } }}
            refreshIntervalMs={undefined}
          />
        </ResultTrendProvider>,
      )

      // When the user clicks a desk, then an exact LONG id
      fireEvent.click(screen.getByText("east"))
      fireEvent.click(screen.getByText("9007199254740993"))

      // Then each writes its own column's value, typed by that column
      expect(setVariableValues.mock.calls).toEqual([
        [{ sel: "'east'" }],
        [{ sel: "9007199254740993" }],
      ])
    } finally {
      notebook.actions = {}
    }
  })

  it.each([darkTheme, lightTheme])(
    "shows the click-selected row alongside row and cell rules in $mode mode",
    (theme) => {
      // Given two rows with the same rule colors and a click bound to symbol
      const setVariableValues = vi.fn()
      notebook.actions = { setVariableValues }
      const data = frame([
        ["BTC", 110],
        ["ETH", 120],
      ])
      const config: HighlightConfig = {
        identityColumns: ["symbol"],
        rules: (["cell", "row"] as const).map((appliesTo, i) => ({
          id: appliesTo,
          kind: "value",
          target: { kind: "column", name: "price" },
          condition: { op: "gt", value: "100" },
          appliesTo,
          enabled: true,
          display: "always",
          color: i === 0 ? "dataSeries9" : "dataSeries3",
        })),
      }
      const renderTrades = tradesPanel()
      const panel = () => (
        <ThemeProvider theme={theme}>
          {renderTrades(data, config, true)}
        </ThemeProvider>
      )
      try {
        const { rerender } = renderComponent(panel())

        // When the user chooses BTC and moves the keyboard cursor to ETH
        fireEvent.click(screen.getByRole("gridcell", { name: "BTC" }))
        expect(setVariableValues).toHaveBeenCalledWith({ sel: "'BTC'" })
        notebook.state = {
          settings: { variables: [{ name: "sel", value: "'BTC'" }] },
        }
        rerender(panel())
        const grid = screen.getByRole("grid")
        fireEvent.keyDown(grid, { key: "ArrowDown" })
        fireEvent.keyDown(grid, { key: "ArrowDown" })

        // Then the selection adds no colored border and both rows keep their rule colors
        const [btc, btcPrice, eth, ethPrice] = screen.getAllByRole("gridcell")
        expect(btc).toHaveStyle({ borderBottomColor: theme.color.borderSubtle })
        expect(btcPrice).toHaveStyle({
          borderBottomColor: theme.color.borderSubtle,
        })
        expect(ethPrice).toHaveStyle({
          borderBottomColor: theme.color.borderSubtle,
        })
        expect(btc).toHaveAttribute("data-highlight-color", "dataSeries3")
        expect(eth).toHaveAttribute("data-highlight-color", "dataSeries3")
        expect(btcPrice).toHaveAttribute("data-highlight-color", "dataSeries9")
        expect(ethPrice).toHaveAttribute("data-highlight-color", "dataSeries9")
      } finally {
        notebook.actions = {}
        notebook.state = { settings: {} }
      }
    },
  )

  it.each(["Enter", " "])(
    "activates the focused row with %s when clicks are bound",
    (key) => {
      // Given a grid with a row activation handler
      const activate = vi.fn()
      renderComponent(
        <ResultGrid
          dataSource={inMemoryDataSource(
            columns,
            [
              ["BTC", 1],
              ["ETH", 2],
            ],
            -1,
          )}
          maxColumnWidth="auto"
          cellAction={activate}
        />,
      )
      const grid = screen.getByRole("grid")
      grid.focus()

      // When keyboard navigation enters the first cell and activates it
      fireEvent.keyDown(grid, { key: "ArrowDown" })
      fireEvent.keyDown(grid, { key })

      // Then it uses the same row and column as a click
      expect(activate).toHaveBeenCalledOnce()
      expect(activate).toHaveBeenCalledWith(["BTC", 1], 0)
    },
  )

  it.each<{
    name: string
    identity: string[]
    rows: DqlQueryResult["dataset"]
    nextActive: string
  }>([
    {
      name: "an empty identity",
      identity: [],
      rows: [
        ["B", 2],
        ["C", 3],
        ["A", 4],
      ],
      nextActive: "3.0",
    },
    {
      name: "ambiguous keys",
      identity: ["symbol"],
      rows: [
        ["B", 2],
        ["B", 3],
        ["C", 4],
      ],
      nextActive: "3.0",
    },
    {
      name: "a result above the identity index limit",
      identity: ["symbol"],
      rows: Array.from({ length: 10_001 }, (_, i) => [`symbol${i}`, i + 2]),
      nextActive: "3.0",
    },
    {
      name: "a unique key in a new position",
      identity: ["symbol"],
      rows: [
        ["B", 2],
        ["C", 3],
        ["A", 1],
      ],
      nextActive: "2.0",
    },
  ])(
    "preserves keyboard navigation in an unbound grid with $name",
    ({ identity, rows, nextActive }) => {
      // Given focus on the price of symbol B in a grid without a click binding
      const setVariableValues = vi.fn()
      notebook.actions = { setVariableValues }
      const renderTrades = tradesPanel()
      const config = { identityColumns: identity, rules: [] }
      const panel = (data: DqlQueryResult, bound = false) =>
        renderTrades(data, config, bound)
      try {
        const { rerender } = renderComponent(
          panel(
            frame([
              ["A", 1],
              ["B", 2],
              ["C", 3],
            ]),
          ),
        )
        const grid = screen.getByRole("grid")
        grid.focus()
        fireEvent.click(screen.getByRole("gridcell", { name: "2.0" }))

        // When new data appears and the user moves the cursor down
        const refreshed = frame(rows)
        rerender(panel(refreshed))
        expect(grid).toHaveAttribute(
          "aria-activedescendant",
          screen.getByRole("gridcell", { name: nextActive }).id,
        )
        fireEvent.keyDown(grid, { key: "ArrowDown" })

        // Then the cursor moves from its reconciled position
        const active = screen.getByRole("gridcell", {
          name: `${Number(nextActive) + 1}.0`,
        })
        expect(grid).toHaveAttribute("aria-activedescendant", active.id)

        // When a later refresh replaces the rows and a binding is enabled
        const latest = frame([
          ["D", 5],
          ["E", 6],
          ["F", 7],
        ])
        rerender(panel(latest))
        expect(grid).toHaveAttribute("aria-activedescendant")
        rerender(panel(latest, true))
        fireEvent.keyDown(grid, { key: "Enter" })
        fireEvent.keyDown(grid, { key: " " })

        // Then the stale cursor cannot activate an unrelated row
        expect(grid).not.toHaveAttribute("aria-activedescendant")
        expect(setVariableValues).not.toHaveBeenCalled()
      } finally {
        notebook.actions = {}
      }
    },
  )

  it.each<{
    name: string
    identity: string[]
    rows: DqlQueryResult["dataset"]
    selected: string | null
  }>([
    {
      name: "the row moved",
      identity: ["symbol"],
      rows: [
        ["B", 2],
        ["A", 3],
      ],
      selected: "A",
    },
    {
      name: "the row disappeared",
      identity: ["symbol"],
      rows: [["B", 2]],
      selected: null,
    },
    {
      name: "the identity became ambiguous",
      identity: ["symbol"],
      rows: [
        ["B", 2],
        ["A", 3],
        ["A", 4],
      ],
      selected: null,
    },
    {
      name: "no identity is configured",
      identity: [],
      rows: [
        ["B", 2],
        ["A", 3],
      ],
      selected: null,
    },
  ])(
    "keeps keyboard activation on the intended record when $name",
    ({ identity, rows, selected }) => {
      // Given a bound notebook grid with keyboard focus on symbol A
      const setVariableValues = vi.fn()
      notebook.actions = { setVariableValues }
      const renderTrades = tradesPanel()
      const config = { identityColumns: identity, rules: [] }
      const panel = (data: DqlQueryResult) => renderTrades(data, config, true)
      try {
        const { rerender } = renderComponent(
          panel(
            frame([
              ["A", 1],
              ["B", 2],
            ]),
          ),
        )
        const grid = screen.getByRole("grid")
        grid.focus()
        fireEvent.keyDown(grid, { key: "ArrowDown" })

        // When a refresh changes the rows without starting a new run
        rerender(panel(frame(rows)))
        fireEvent.keyDown(grid, { key: "Enter" })

        // Then SQL order is unchanged and only an unambiguous match can activate
        expect(
          screen.getAllByRole("gridcell").map((cell) => cell.textContent),
        ).toEqual(rows.flatMap(([symbol, price]) => [symbol, `${price}.0`]))
        expect(grid).toHaveFocus()
        expect(setVariableValues.mock.calls).toEqual(
          selected ? [[{ sel: `'${selected}'` }]] : [],
        )
      } finally {
        notebook.actions = {}
      }
    },
  )

  it("points each grid's active descendant to its own mounted cell", () => {
    const activate = vi.fn()
    renderComponent(
      <>
        <ResultGrid
          dataSource={inMemoryDataSource(columns, [["east", 1]], -1)}
          maxColumnWidth="auto"
          cellAction={vi.fn()}
        />
        <ResultGrid
          dataSource={inMemoryDataSource(columns, [["west", 2]], -1)}
          maxColumnWidth="auto"
          cellAction={activate}
        />
      </>,
    )
    const grid = screen.getAllByRole("grid")[1]
    grid.focus()
    fireEvent.keyDown(grid, { key: "ArrowDown" })
    const activeId = grid.getAttribute("aria-activedescendant")
    const active = activeId ? document.getElementById(activeId) : null
    expect(active).toHaveTextContent("west")
    expect(grid).toContainElement(active)
    fireEvent.keyDown(grid, { key: "Enter" })
    expect(activate).toHaveBeenCalledWith(["west", 2], 0)
  })

  it("preserves the digits of a formatted LONG value from the database", () => {
    renderComponent(
      <ResultGrid
        dataSource={inMemoryDataSource(
          [{ name: "volume", type: "LONG" }],
          [["9007199254740993"]],
          -1,
        )}
        maxColumnWidth="auto"
        columnFormats={{ volume: { kind: "number" } }}
      />,
    )

    expect(screen.getByRole("gridcell")).toHaveTextContent(
      "9,007,199,254,740,993",
    )
  })

  it("keeps a single sample visible and draws a line when there are two samples, however wide their range", () => {
    renderComponent(
      <ResultGrid
        dataSource={inMemoryDataSource(
          [{ name: "history", type: "ARRAY", dim: 1, elemType: "DOUBLE" }],
          // The wire supports QuestDB ARRAYs beyond the scalar CellValue type.
          [
            [[7] as unknown as CellValue],
            [[8, 9] as unknown as CellValue],
            [[-1e308, 1e308] as unknown as CellValue],
          ],
          -1,
        )}
        maxColumnWidth="auto"
        columnFormats={{ history: { visual: "sparkline" } }}
      />,
    )

    const [single, multiple, extreme] = screen.getAllByRole("gridcell")
    expect(single).toHaveTextContent("7")
    expect(single.querySelector("polyline")).toBeNull()
    expect(multiple.querySelector("polyline")).not.toBeNull()
    expect(multiple).toHaveAccessibleName(/8.*9/)
    // A range too wide for a double still draws, scaled down
    expect(extreme.querySelector("polyline")).toHaveAttribute(
      "points",
      "0,19 100,1",
    )
  })
})
