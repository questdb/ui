// @vitest-environment jsdom
import { renderComponent } from "../../../../test/component"
import React from "react"
import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { ThemeProvider } from "styled-components"
import { darkTheme, lightTheme } from "../../../../theme"
import { Bullets, bulletRows } from "./Bullets"
import type { VisualConfig } from "../CellChart/chartTypes"
import {
  MAX_ORDER_BOOK_LEVELS,
  OrderBook,
  orderBookDrawn,
  orderBookRead,
} from "./OrderBook"
import { StatTiles, statTiles } from "./StatTiles"
import type { StatementRows } from "./statementRows"
import { pickLiteral, type Pick } from "../interactions/selection"

// What a click on an item writes, as the visual canvas resolves it.
const literalOf =
  (statements: StatementRows[], column?: string) => (pick: Pick) =>
    pickLiteral(pick, column, statements)

const bookRows = (
  columns: StatementRows["columns"],
  asks: StatementRows["rows"],
  bids: StatementRows["rows"],
): StatementRows => ({
  columns: [...columns, { name: "side", type: "SYMBOL" }],
  rows: [
    ...asks.map((row) => [...row, "sell"]),
    ...bids.map((row) => [...row, "buy"]),
  ],
})

describe("dashboard visuals", () => {
  it.each([lightTheme, darkTheme])(
    "uses base and sign hues for Bullet fills while keeping targets independent",
    (theme) => {
      // Given three rows on either side of zero with a shared target
      const visual: VisualConfig = {
        type: "bullet",
        min: -10,
        max: 10,
        baseColor: "purple",
      }
      const read = bulletRows(visual, {
        columns: [
          { name: "label", type: "SYMBOL" },
          { name: "value", type: "DOUBLE" },
          { name: "target", type: "DOUBLE" },
        ],
        rows: [
          ["East", -2, 5],
          ["North", 0, 5],
          ["West", 2, 5],
        ],
      })
      if ("error" in read) throw new Error(read.error)

      // When the bars draw using the value column's sign rule
      const { container } = renderComponent(
        <ThemeProvider theme={theme}>
          <Bullets
            read={read}
            visual={visual}
            formats={{ value: { signTone: true } }}
          />
        </ThemeProvider>,
      )

      // Then the neutral row uses the base hue, and every target has its own hue and position
      const fills = container.querySelectorAll('i[style*="width"]')
      expect(fills).toHaveLength(3)
      expect(fills[0]).toHaveStyle({ background: theme.color.dataNegative })
      expect(fills[1]).toHaveStyle({ background: theme.color.dataSeries6 })
      expect(fills[2]).toHaveStyle({ background: theme.color.dataPositive })
      const targets = container.querySelectorAll('i[style="left: 75%;"]')
      expect(targets).toHaveLength(3)
      targets.forEach((target) => {
        expect(target).toHaveStyle({ background: theme.color.contentPrimary })
      })
    },
  )

  it("reads named book columns in either order and refuses anonymous columns", () => {
    const columns = [
      { name: "size", type: "LONG" },
      { name: "price", type: "DOUBLE" },
    ]
    const read = orderBookRead([bookRows(columns, [[4, 101]], [])])
    expect(read.asks.levels).toMatchObject([{ price: 101, size: 4 }])
    const unknown = columns.map((col, i) => ({ ...col, name: String(i) }))
    expect(
      orderBookRead([bookRows(unknown, [[4, 101]], [])]).asks.levels,
    ).toEqual([])
  })

  it("shows the current notebook selection and supports keyboard selection", async () => {
    // Given stat tiles bound to the notebook's symbol variable
    const statements: StatementRows[] = [
      {
        columns: [
          { name: "symbol", type: "SYMBOL" },
          { name: "price", type: "DOUBLE" },
        ],
        rows: [
          ["BTC", 100],
          ["ETH", 20],
        ],
      },
    ]
    const onSelect = vi.fn()
    const tiles = (selectedValue: string) => (
      <StatTiles
        visual={{ type: "stat" }}
        formats={{}}
        read={statTiles({ type: "stat" }, statements)}
        pickLiteral={literalOf(statements)}
        onSelect={onSelect}
        selectedValues={[selectedValue]}
      />
    )
    const { rerender } = renderComponent(tiles("'BTC'"))
    const btc = screen.getByRole("button", { name: /BTC/, pressed: true })
    const eth = screen.getByRole("button", { name: /ETH/, pressed: false })

    // When the user selects ETH and the notebook variable updates
    eth.focus()
    await userEvent.keyboard("{Enter}")
    rerender(tiles("'ETH'"))

    // Then the selected state follows the variable and focus stays on the tile
    expect(onSelect).toHaveBeenCalledWith({
      statement: 0,
      rows: [1],
      column: 0,
    })
    expect(btc).toHaveAttribute("aria-pressed", "false")
    expect(eth).toHaveAttribute("aria-pressed", "true")
    expect(eth).toHaveFocus()
  })

  it.each([
    [
      "LONG",
      "min",
      ["-9007199254740992", "-9007199254740993"],
      "-9,007,199,254,740,993",
    ],
    [
      "LONG",
      "max",
      ["9007199254740992", "9007199254740993"],
      "9,007,199,254,740,993",
    ],
    [
      "DECIMAL(19,2)",
      "min",
      ["9007199254740993.22", "9007199254740993.20"],
      "9,007,199,254,740,993.20",
    ],
    [
      "DECIMAL(19,2)",
      "max",
      ["9007199254740993.22", "9007199254740993.24"],
      "9,007,199,254,740,993.24",
    ],
    ["BOOLEAN", "min", [true, null, false], "0"],
    ["BOOLEAN", "max", [false, null, true], "1"],
    ["DOUBLE", "min", [0, -0], "-0"],
    ["DOUBLE", "max", [-0, 0], "0"],
  ] as const)(
    "shows the %s series %s at the reading's precision",
    (type, calculation, values, expected) => {
      // Given readings that return to their starting value after an extreme
      const data = {
        columns: [{ name: "reading", type }],
        rows: [...values, values[0]].map((value) => [value]),
      }
      const visual: VisualConfig = {
        type: "stat",
        columns: { value: "reading" },
        statSeries: { calculation },
      }

      // When the tile calculates the selected extreme
      renderComponent(
        <StatTiles
          visual={visual}
          formats={{}}
          read={statTiles(visual, [data])}
        />,
      )

      // Then its headline shows the winning reading with the column's formatting
      expect(screen.getByText(expected)).toBeVisible()
    },
  )

  it("marks the tile of a LONG id the variable holds as a number", () => {
    // Given tiles that select their LONG id, which arrives as text
    const statements = [
      {
        columns: [
          { name: "desk", type: "SYMBOL" },
          { name: "pnl", type: "DOUBLE" },
          { name: "id", type: "LONG" },
        ],
        rows: [
          ["east", 1, "41"],
          ["west", 2, "42"],
        ],
      },
    ]
    renderComponent(
      <StatTiles
        visual={{ type: "stat" }}
        formats={{}}
        read={statTiles(
          { type: "stat", columns: { value: "pnl", label: "desk" } },
          statements,
        )}
        pickLiteral={literalOf(statements, "id")}
        onSelect={vi.fn()}
        selectedValues={["42"]}
      />,
    )
    // Then the tile with that id is the pressed one
    expect(screen.getByRole("button", { name: /west/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(screen.getByRole("button", { name: /east/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    )
  })

  it("keeps exact LONG prices distinct when calculating spread and midpoint", async () => {
    // Given adjacent LONGs that collapse to the same double
    const columns = [
      { name: "price", type: "LONG" },
      { name: "size", type: "INT" },
    ]
    const onSelect = vi.fn()
    const statements = [
      bookRows(columns, [["9007199254740993", 2]], [["9007199254740992", 10]]),
    ]
    const { container } = renderComponent(
      <OrderBook
        formats={{}}
        pickLiteral={literalOf(statements)}
        onSelect={onSelect}
        read={orderBookRead(statements)}
      />,
    )
    const ask = screen.getByRole("button", { name: /9,007,199,254,740,993/ })
    expect(
      screen.getByRole("button", { name: /9,007,199,254,740,992/ }),
    ).toBeVisible()
    expect(
      container.querySelector('[data-hook="order-book-mid-price"]'),
    ).toHaveTextContent("9,007,199,254,740,992.5")
    expect(screen.getByText(/^Spread/).querySelector("b")).toHaveTextContent(
      /^1$/,
    )

    // When selecting the ask, it selects its exact price, typed by its column
    await userEvent.click(ask)
    const [pick] = onSelect.mock.calls[0] as [Pick]
    expect(pick).toEqual({ statement: 0, rows: [0], column: 0 })
    expect(literalOf(statements)(pick)).toBe("9007199254740993")
  })

  it("sorts a shared source by mapped side and retains original rows for clicks", () => {
    // Given a partial Q2 with nonstandard names, column order and interleaved sides
    const rows: StatementRows = {
      columns: [
        { name: "qty", type: "INT" },
        { name: "direction", type: "SYMBOL" },
        { name: "quote", type: "LONG" },
      ],
      rows: [
        [3, "S", "9007199254740997"],
        [4, "B", "9007199254740992"],
        [5, "S", "9007199254740995"],
        [6, "B", "9007199254740993"],
      ],
      partial: true,
    }
    // When the same query supplies both sides
    const read = orderBookRead(
      [null, rows],
      { price: "quote", size: "qty" },
      { side: "direction", askValue: "S", bidValue: "B" },
      1,
    )
    // Then best prices compare exactly and each level still points to its SQL row
    expect(read.partial).toBe(true)
    expect(read.asks.levels.map((l) => l.rawPrice)).toEqual([
      "9007199254740995",
      "9007199254740997",
    ])
    expect(read.bids.levels.map((l) => l.rawPrice)).toEqual([
      "9007199254740993",
      "9007199254740992",
    ])
    expect(read.asks.levels[0].pick).toEqual({
      statement: 1,
      rows: [2],
      column: 2,
    })
    expect(read.bids.levels[0].pick).toEqual({
      statement: 1,
      rows: [3],
      column: 2,
    })
  })

  it("ignores bids in another query and keeps picks tied to the selected result", () => {
    const cols = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "INT" },
    ]
    const selected = bookRows(cols, [[102, 5]], [])
    const read = orderBookRead(
      [bookRows(cols, [], [[101, 3]]), null, selected],
      undefined,
      undefined,
      2,
    )
    expect(read.asks.levels[0].pick).toEqual({
      statement: 2,
      rows: [0],
      column: 0,
    })
    expect(read.bids.levels).toEqual([])
    expect(orderBookDrawn(read).problems).toEqual([])
  })

  it("reads a tile and its ordered sparkline array from the selected source", () => {
    // Given Q1 history in reverse time order and Q3 current value
    const history = {
      columns: [
        { name: "ignore", type: "INT" },
        { name: "symbol", type: "SYMBOL" },
        { name: "v", type: "DOUBLE" },
        { name: "ts", type: "TIMESTAMP" },
      ],
      rows: [
        [92, "X", 8, "2026-04-02"],
        [91, "X", 4, "2026-04-01"],
      ],
    }
    const main = {
      columns: [
        { name: "label", type: "SYMBOL" },
        { name: "latest", type: "DOUBLE" },
        { name: "history", type: "ARRAY" },
      ],
      rows: [["X", 12, [4, 8]]],
    }
    // When the tile and its history are mapped by name
    const read = statTiles(
      {
        type: "stat",
        columns: { label: "label", value: "latest", sparkline: "history" },
        source: 2,
      },
      [history, null, main],
    )
    // Then the line matches the tile label and its click reads the current value's source
    expect(read.tiles[0]).toMatchObject({
      value: 12,
      label: "X",
      spark: [4, 8],
      pick: { statement: 2, rows: [0], column: 0 },
    })
  })

  it.each([0, 1])("warns while order book source %i is partial", (source) => {
    // Given one result with both sides and an unrelated statement
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "INT" },
    ]
    const book = (partialSource: number) => {
      const statements = [0, 1, 2].map((_, i) => ({
        ...bookRows(columns, [[102, 4]], [[100, 4]]),
        ...(i === partialSource ? { partial: true as const } : {}),
      }))
      return (
        <OrderBook
          formats={{}}
          read={orderBookRead(statements, undefined, undefined, source)}
        />
      )
    }

    // When the console has received only part of a side
    const { rerender } = renderComponent(book(source))

    // Then the quotes remain visible with an explanation of their scope
    expect(screen.getByRole("status")).toHaveTextContent(
      "Partial data. Best bid, best ask and spread are based on the rows received.",
    )
    expect(screen.getByText("102")).toBeVisible()
    expect(screen.getByText("100")).toBeVisible()
    expect(screen.getByText(/^Spread/).querySelector("b")).toHaveTextContent(
      /^2$/,
    )

    // When both sides refresh in full, even if an unrelated query is partial
    rerender(book(2))
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("renders the exact size of a LONG without compact formatting", () => {
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "LONG" },
    ]
    renderComponent(
      <OrderBook
        formats={{ size: { decimals: 0 } }}
        read={orderBookRead([
          bookRows(
            columns,
            [[102, "9007199254740993"]],
            [[100, "9007199254740992"]],
          ),
        ])}
      />,
    )
    expect(screen.getByText("9,007,199,254,740,993")).toBeVisible()
    expect(screen.getByText("9,007,199,254,740,992")).toBeVisible()
  })

  it("rolls only changed mid-price digits and resets for a different query", () => {
    // Given a book with a mid price of 100.10 at two decimal places
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "DOUBLE" },
    ]
    const book = (mid: number, queriesKey = "BTC") => (
      <OrderBook
        animateDigits
        queriesKey={queriesKey}
        formats={{ price: { kind: "price", decimals: 2 } }}
        read={orderBookRead([
          bookRows(columns, [[mid + 1, 2]], [[mid - 1, 10]]),
        ])}
      />
    )
    const { container, rerender } = renderComponent(book(100.1))
    const selector = '[data-hook="rolling-digit"]'
    const digit = () => container.querySelector(selector)
    expect(digit()).toBeNull()

    // When a refresh changes the last displayed digit and the next rounds away
    rerender(book(100.12))
    const rollingDigit = digit()
    rerender(book(100.121))

    // Then only that digit rolls, and the rounded update does not restart it
    expect(container.querySelectorAll(selector)).toHaveLength(1)
    expect(rollingDigit).toHaveTextContent("02")
    expect(digit()).toBe(rollingDigit)

    // When the price falls and then the selected symbol changes
    rerender(book(100.11))
    expect(digit()).toHaveTextContent("21")
    expect(
      container.querySelector('[data-hook="order-book-mid-price"]'),
    ).toHaveTextContent("↓")
    rerender(book(100.15, "ETH"))

    // Then the new book's first price is static
    expect(digit()).toBeNull()
  })

  it("rolls stat tile values only when enabled", () => {
    // Given a stat tile with the default motion setting
    const columns = [{ name: "price", type: "DOUBLE" }]
    const tile = (price: number, animateDigits?: boolean) => (
      <StatTiles
        visual={{ type: "stat", animateDigits }}
        formats={{ price: { kind: "price", decimals: 2 } }}
        read={statTiles({ type: "stat", animateDigits }, [
          { columns, rows: [[price]] },
        ])}
      />
    )
    const { container, rerender } = renderComponent(tile(12.1))
    const digit = () => container.querySelector('[data-hook="rolling-digit"]')

    // When it refreshes with no setting, then with motion enabled
    rerender(tile(12.11))
    expect(digit()).toBeNull()
    rerender(tile(12.11, true))
    rerender(tile(12.12, true))

    // Then only the new last digit rolls, and turning it off removes the motion
    expect(digit()).toHaveTextContent("12")
    rerender(tile(12.12, false))
    expect(digit()).toBeNull()
  })

  it("shows every row of a price repeated in an unaggregated book", () => {
    // Given asks that repeat a price, as a query without GROUP BY returns
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "DOUBLE" },
    ]
    const book = (asks: [number, number][]) => (
      <OrderBook
        formats={{}}
        read={orderBookRead([bookRows(columns, asks, [[99, 10]])])}
      />
    )
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const { container, rerender } = renderComponent(
      book([
        [101, 2],
        [101, 3],
        [102, 1],
      ]),
    )

    // When a refresh changes how often the price repeats
    rerender(
      book([
        [101, 4],
        [102, 1],
      ]),
    )
    rerender(
      book([
        [101, 5],
        [101, 6],
        [101, 7],
        [102, 1],
      ]),
    )

    // Then each ask row of the latest result is drawn, once
    const sizes = Array.from(
      container.querySelectorAll<HTMLElement>('[data-hook="order-book-ask"]'),
      (row) => row.querySelectorAll("span")[1]?.textContent,
    )
    expect(sizes.sort()).toEqual(["1", "5", "6", "7"])
    // without React losing track of rows that share a key
    expect(
      errors.mock.calls.some((args) => String(args[0]).includes("same key")),
    ).toBe(false)
  })

  it("keeps a price level mounted while its depth changes", () => {
    // Given an order book with a smaller ask than bid
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "DOUBLE" },
    ]
    const book = (size: number) => (
      <OrderBook
        formats={{}}
        read={orderBookRead([bookRows(columns, [[101, size]], [[99, 10]])])}
      />
    )
    const { container, rerender } = renderComponent(book(2))
    const ask = container.querySelector('[data-hook="order-book-ask"]')
    const bar = container.querySelector('[data-hook="order-book-ask-depth"]')
    expect(bar).toHaveStyle({ width: "20%" })

    // When the size changes at the same price
    rerender(book(4))

    // Then the same bar receives the new width instead of remounting to flash
    expect(container.querySelector('[data-hook="order-book-ask"]')).toBe(ask)
    expect(container.querySelector('[data-hook="order-book-ask-depth"]')).toBe(
      bar,
    )
    expect(bar).toHaveStyle({ width: "40%" })
  })
  it.each([
    ["top", "ask", [0, 36], [10, 32], -26],
    ["bottom", "bid", [264, 300], [270, 292], 28],
  ] as const)(
    "scrolls a focused level out from under the mid bar stuck to the %s",
    (_edge, side, [barTop, barBottom], [rowTop, rowBottom], scrolled) => {
      // Given a clickable ladder that scrolled the mid bar to one of its edges
      const columns = [
        { name: "price", type: "DOUBLE" },
        { name: "size", type: "DOUBLE" },
      ]
      const statements = [bookRows(columns, [[101, 1]], [[99, 1]])]
      const { container } = renderComponent(
        <OrderBook
          formats={{}}
          pickLiteral={literalOf(statements)}
          onSelect={vi.fn()}
          read={orderBookRead(statements)}
        />,
      )
      const level = container.querySelector<HTMLElement>(
        `[data-hook="order-book-${side}"]`,
      )
      const bar = screen.getByText("Spread", { exact: false }).parentElement
      const ladder = bar?.parentElement
      if (!level || !bar || !ladder) throw new Error("order book not rendered")
      let scrollTop = 500
      Object.defineProperty(ladder, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (next: number) => {
          scrollTop = next
        },
      })
      const rect = (top: number, bottom: number) =>
        new DOMRect(0, top, 300, bottom - top)
      vi.spyOn(ladder, "getBoundingClientRect").mockReturnValue(rect(0, 300))
      vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(
        rect(barTop, barBottom),
      )
      vi.spyOn(level, "getBoundingClientRect").mockReturnValue(
        rect(rowTop, rowBottom),
      )

      // When keyboard focus lands on a level the bar covers
      level.focus()

      // Then the ladder scrolls just far enough to show that level
      expect(level).toHaveFocus()
      expect(scrollTop).toBe(500 + scrolled)
    },
  )

  it("names each clickable level with its side", () => {
    // Given a locked book: the best ask and best bid share price and size
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "DOUBLE" },
    ]
    const statements = [bookRows(columns, [[100, 2]], [[100, 2]])]
    renderComponent(
      <OrderBook
        formats={{}}
        pickLiteral={literalOf(statements)}
        onSelect={vi.fn()}
        read={orderBookRead(statements)}
      />,
    )

    // Then a screen reader tells the two levels apart
    expect(
      screen.getByRole("button", { name: "Ask 100, size 2" }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Bid 100, size 2" }),
    ).toBeInTheDocument()
  })

  it("keeps the ladder where it is when the ladder itself takes focus", () => {
    // Given an order book whose mid bar overlaps the ladder's own box
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "DOUBLE" },
    ]
    renderComponent(
      <OrderBook
        formats={{}}
        read={orderBookRead([bookRows(columns, [[101, 1]], [[99, 1]])])}
      />,
    )
    const bar = screen.getByText("Spread", { exact: false }).parentElement
    const ladder = bar?.parentElement
    if (!bar || !ladder) throw new Error("order book not rendered")
    let scrollTop = 500
    Object.defineProperty(ladder, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (next: number) => {
        scrollTop = next
      },
    })
    const rect = (top: number, bottom: number) =>
      new DOMRect(0, top, 300, bottom - top)
    vi.spyOn(ladder, "getBoundingClientRect").mockReturnValue(rect(0, 300))
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect(132, 168))
    ladder.tabIndex = 0

    // When Tab lands on the scrollable ladder (Firefox, or rows without a click)
    ladder.focus()

    // Then the ladder does not scroll away from the centred mid price
    expect(ladder).toHaveFocus()
    expect(scrollTop).toBe(500)
  })

  it("lists the levels nearest the spread of a deep book and says how many", () => {
    const columns = [
      { name: "price", type: "DOUBLE" },
      { name: "size", type: "DOUBLE" },
    ]
    const depth = MAX_ORDER_BOOK_LEVELS + 300
    const statements = [
      bookRows(
        columns,
        Array.from({ length: depth }, (_, i) => [101 + i, 1]),
        Array.from({ length: 3 }, (_, i) => [99 - i, 1]),
      ),
    ]
    const { container } = renderComponent(
      <OrderBook formats={{}} read={orderBookRead(statements)} />,
    )
    const asks = container.querySelectorAll('[data-hook="order-book-ask"]')
    expect(asks).toHaveLength(MAX_ORDER_BOOK_LEVELS)
    // The best ask sits next to the mid price; the deepest shown is the cap.
    expect(asks[asks.length - 1]).toHaveTextContent("101")
    expect(asks[0]).toHaveTextContent(String(100 + MAX_ORDER_BOOK_LEVELS))
    expect(
      container.querySelectorAll('[data-hook="order-book-bid"]'),
    ).toHaveLength(3)
    const notice = `Showing the first ${MAX_ORDER_BOOK_LEVELS} of ${depth} asks.`
    expect(screen.getByText(notice)).toBeVisible()
    expect(orderBookDrawn(orderBookRead(statements))).toMatchObject({
      drawn: { asks: MAX_ORDER_BOOK_LEVELS, bids: 3 },
      problems: [{ message: notice, severity: "warning" }],
    })
  })
})
