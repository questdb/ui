/// <reference types="cypress" />
const { seedConsoleStorage } = require("../utils/consoleStorage")

it("stacks traded volumes on the same price interval", () => {
  // Given raw trades, including one exactly at the boundary
  const query = "select alice, bob, side from trades"
  const columns = [
    { name: "alice", type: "DOUBLE" },
    { name: "bob", type: "INT" },
    { name: "side", type: "SYMBOL" },
  ]
  cy.intercept("GET", "**/settings", {
    config: { "release.type": "OSS" },
    preferences: {},
  })
  cy.intercept("GET", "**/api/v1/sql/validate*", { columns })
  cy.intercept({ method: "GET", pathname: "/exec" }, (req) => {
    const dataset =
      req.query.query === query
        ? [
            [100.01, 7, "Buy"],
            [100.04, 8, "Sell"],
            [100.1, 10, "Buy"],
            [100.04, 2, "Sell"],
            [99.99, 3, "Sell"],
          ]
        : []
    req.reply({
      query: req.query.query,
      columns,
      dataset,
      count: dataset.length,
    })
  })
  cy.handleStorageAndVisit(
    Cypress.config("baseUrl"),
    true,
    { "appearance.themePreference": "dark" },
    (win) =>
      seedConsoleStorage(win, {
        buffers: [
          {
            label: "Trades",
            notebookViewState: {
              focusedCellId: "profile",
              cells: [
                {
                  id: "profile",
                  position: 0,
                  value: query,
                  mode: "draw",
                  paneView: "result",
                  bottomHeight: 340,
                  bottomResized: true,
                  chartConfig: {
                    xColumn: null,
                    queries: [],
                    visual: {
                      type: "volumeProfile",
                      source: 0,
                      columns: { price: "alice", buy: "alice", sell: "bob" },
                    },
                  },
                },
              ],
            },
          },
        ],
      }),
  )
  // When the user groups prices by 0.10 and splits the volume by side
  cy.get('[data-cell-id="profile"] button[aria-label="More actions"]').click()
  cy.contains('[role="menuitem"]', "Chart settings").click()
  cy.get('button[aria-label="Volume: Choose column"]').click()
  cy.get('[role="menuitemradio"]').should(($items) => {
    expect([...$items].map((item) => item.textContent)).to.deep.equal([
      "alice",
      "bob",
    ])
  })
  cy.contains('[role="menuitemradio"]', "bob").click()
  cy.get('input[placeholder="Exact prices"]').type("0.1")
  cy.contains("button", "None").filter('[aria-label^="Split by:"]').click()
  cy.contains('[role="menuitemradio"]', "side").click()
  cy.contains("button", "Save").click()
  // Then just the middle bar contains adjacent Buy and Sell segments in a 7:10 ratio.
  cy.get('[data-cell-id="profile"] canvas')
    .first()
    .should(($canvas) => {
      const { width, height } = $canvas[0]
      const { data } = $canvas[0]
        .getContext("2d")
        .getImageData(0, 0, width, height)
      const bars = []
      let previous = ""
      for (let y = 0; y < height * 0.8; y += 2) {
        let buy = 0,
          sell = 0
        for (let x = 0; x < width; x++) {
          const i = 4 * (y * width + x)
          if (data[i] === 139 && data[i + 1] === 233 && data[i + 2] === 253)
            buy++
          if (data[i] === 209 && data[i + 1] === 70 && data[i + 2] === 113)
            sell++
        }
        if (buy + sell < 25) continue
        const parts = buy && sell ? "both" : buy ? "buy" : "sell"
        if (parts !== previous) bars.push(parts)
        previous = parts
        if (parts === "both") expect(buy / sell).to.be.closeTo(0.7, 0.08)
      }
      expect(bars).to.deep.equal(["buy", "both", "sell"])
    })
})
