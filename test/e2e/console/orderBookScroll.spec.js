/// <reference types="cypress" />

// The test stubs the `/exec` answers of a refreshing order book, which carry
// the console's SQL only over HTTP.
Cypress.expose("sqlTransport", "http")

describe("order book scrolling", () => {
  it("centres the spread through depth changes until the user scrolls away", () => {
    // Given a refreshing book with 40 levels on each side
    const query =
      "select case when x <= 40 then 'buy' else 'sell' end as side, x as price, 10 as size from long_sequence(80)"
    let askCount = 40
    let bestBidSize = 10
    let priceShift = 0
    cy.intercept("GET", "**/exec?*", (request) => {
      if (new URL(request.url).searchParams.get("query") !== query) return
      const dataset = [
        ...Array.from({ length: askCount }, (_, i) => [
          "sell",
          101 + priceShift + i,
          i === 1 ? 0.01 : 10,
        ]),
        ...Array.from({ length: 40 }, (_, i) => [
          "buy",
          99 + priceShift - i,
          i === 0 ? bestBidSize : 10,
        ]),
      ]
      request.reply({
        query,
        columns: [
          { name: "side", type: "SYMBOL" },
          { name: "price", type: "DOUBLE" },
          { name: "size", type: "DOUBLE" },
        ],
        dataset,
        count: dataset.length,
        timestamp: -1,
      })
    })
    cy.loadConsoleWithAuth(
      false,
      {},
      {
        buffers: [
          {
            label: "Market depth",
            notebookViewState: {
              cells: [
                {
                  id: "book",
                  position: 0,
                  value: query,
                  mode: "draw",
                  paneView: "editor_result",
                  autoRefresh: "1s",
                  chartConfig: {
                    xColumn: null,
                    queries: [],
                    visual: {
                      type: "orderBook",
                      columns: { price: "price", size: "size" },
                      book: { side: "side" },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    )

    const mid = () => cy.getByDataHook("order-book-mid-price").parent()
    const expectCentred = () =>
      mid().should(([$mid]) => {
        const bar = $mid.getBoundingClientRect()
        const view = $mid.parentElement.getBoundingClientRect()
        expect(
          Math.abs(bar.top + bar.height / 2 - view.top - view.height / 2),
        ).to.be.at.most(1)
      })

    // When the book opens, resizes, and receives a different number of asks
    cy.getByDataHook("order-book-ask").should("have.length", 40)
    cy.getByDataHook("order-book-bid").should("have.length", 40)
    expectCentred()
    cy.getByDataHook("order-book").then(([$book]) => {
      $book.style.height = `${$book.clientHeight - 60}px`
    })
    expectCentred()
    const firstAskWidthAfter = (refresh) =>
      cy.getByDataHook("order-book").then(([$book]) => {
        const win = $book.ownerDocument.defaultView
        const firstWidth = new Cypress.Promise((resolve) => {
          const observer = new win.MutationObserver(() => {
            const asks = $book.querySelectorAll('[data-hook="order-book-ask"]')
            if (asks.length !== askCount) return
            observer.disconnect()
            win.requestAnimationFrame(() => {
              const ask = asks.item(asks.length - 1).getBoundingClientRect()
              const bar = $book
                .querySelector('[data-hook="order-book-ask-depth"]')
                .getBoundingClientRect()
              resolve({
                width: bar.width / ask.width,
                topOffset: bar.top - ask.top,
              })
            })
          })
          observer.observe($book, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["style"],
          })
        })
        refresh()
        return firstWidth
      })
    // The first frame of a decrease must already show the smaller depth.
    firstAskWidthAfter(() => {
      askCount = 24
      bestBidSize = 50
    }).then(({ width, topOffset }) => {
      expect(topOffset, "bar aligned with best ask").to.be.closeTo(0, 1)
      expect(width, "ask size 10 against maximum depth 50").to.be.closeTo(
        0.2,
        0.001,
      )
    })
    cy.getByDataHook("order-book-ask").should("have.length", 24)
    expectCentred()

    // Then a manual scroll is respected when the next snapshot arrives
    mid().parent().scrollTo(0, 80)
    firstAskWidthAfter(() => {
      askCount = 32
      bestBidSize = 20
      priceShift = 1
    }).then(({ width, topOffset }) => {
      expect(topOffset, "bar aligned after price moves").to.be.closeTo(0, 1)
      expect(width, "growing from 20% towards 50%").to.be.within(0.199, 0.499)
    })
    cy.getByDataHook("order-book-ask-depth")
      .first()
      .should(([$bar]) => {
        const width = $bar.getBoundingClientRect().width
        expect(
          width / $bar.parentElement.getBoundingClientRect().width,
        ).to.be.closeTo(0.5, 0.001)
      })
    cy.getByDataHook("order-book-ask").should("have.length", 32)
    mid()
      .parent()
      .should(($view) => expect($view[0].scrollTop).to.eq(80))
  })
})
