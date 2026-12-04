/// <reference types="cypress" />
const { seedConsoleStorage } = require("../utils/consoleStorage")

describe("World map", () => {
  for (const theme of ["light", "dark"])
    it(`checks refreshed country values and searches countries outside the query in the ${theme} theme`, () => {
      // Given a live map with one unsupported country value
      const query = "select country, rainfall from weather"
      const columns = [
        { name: "country", type: "SYMBOL" },
        { name: "rainfall", type: "DOUBLE" },
      ]
      let country = "EMEA"
      cy.intercept("GET", "**/settings", {
        config: { "release.type": "OSS" },
        preferences: {},
      })
      cy.intercept("GET", "**/api/v1/sql/validate*", { columns })
      cy.intercept({ method: "GET", pathname: "/exec" }, (req) => {
        const dataset =
          req.query.query === query
            ? [
                ["DEU", 45],
                [country, 20],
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
        { "appearance.themePreference": theme },
        (win) =>
          seedConsoleStorage(win, {
            buffers: [
              {
                label: "Countries",
                notebookViewState: {
                  focusedCellId: "world",
                  cells: [
                    {
                      id: "world",
                      position: 0,
                      value: query,
                      mode: "draw",
                      paneView: "result",
                      autoRefresh: "1s",
                      chartConfig: {
                        xColumn: null,
                        queries: [],
                        visual: {
                          type: "map",
                          mapMode: "countries",
                          source: 0,
                          columns: { region: "country", value: "rainfall" },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
      )
      const cell = '[data-cell-id="world"]'
      cy.contains(cell + " [role=status]", "EMEA").should("be.visible")
      cy.get(cell + ' button[aria-label="More actions"]').click()
      cy.contains('[role="menuitem"]', "Chart settings").click()
      cy.contains("button", "View supported countries").click()
      cy.get('input[aria-label="Search by country name or code"]').type(
        "Turkey",
      )
      cy.contains(
        'table[aria-label="Supported countries"] tr',
        "Türkiye",
      ).should("contain", "TUR")
      // When the next result contains a supported country instead
      cy.get('input[aria-label="Search by country name or code"]').type("{esc}")
      cy.then(() => {
        country = "US"
      })
      // Then the open settings reflect the refresh and the chart continues to draw
      cy.contains(
        '[role="dialog"] [role="status"]',
        "All 2 distinct values matched.",
      ).should("be.visible")
      cy.contains("button", "Save").click()
      cy.get(cell + " canvas").should("be.visible")
      cy.contains(cell + " [role=status]", "EMEA").should("not.exist")
    })
})

function visitCountryMap(theme, autoRefresh, unmatched) {
  const query = "select country, v from measurements"
  const columns = [
    { name: "country", type: "SYMBOL" },
    { name: "v", type: "INT" },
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
            ["US", 10],
            ["Canada", 1],
            [unmatched(), 0],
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
    { "appearance.themePreference": theme },
    (win) =>
      seedConsoleStorage(win, {
        buffers: [
          {
            label: "Countries",
            notebookViewState: {
              focusedCellId: "world",
              cells: [
                {
                  id: "world",
                  position: 0,
                  value: query,
                  mode: "draw",
                  paneView: "result",
                  autoRefresh,
                  bottomHeight: 350,
                  bottomResized: true,
                  chartConfig: {
                    xColumn: null,
                    queries: [],
                    visual: {
                      type: "map",
                      source: 0,
                      mapMode: "countries",
                      columns: { region: "country", value: "v" },
                    },
                  },
                },
              ],
            },
          },
        ],
      }),
  )
}

const darkMapMaxFill = [255, 121, 198]

for (const { theme, water, land, normal, hover } of [
  {
    theme: "light",
    water: [243, 247, 250],
    land: [186, 199, 209],
    normal: [204, 20, 126],
    hover: [77, 65, 145],
  },
  {
    theme: "dark",
    water: [18, 19, 23],
    land: [59, 74, 88],
    normal: darkMapMaxFill,
    hover: [181, 168, 240],
  },
])
  it(`distinguishes land from water and keeps hover across a live refresh in the ${theme} theme`, () => {
    let unknown = "before-refresh"
    visitCountryMap(theme, "1s", () => unknown)
    // Given a point well inside the highest-value country, away from the legend
    let x, y
    const canvas = '[data-cell-id="world"] canvas'
    cy.get(canvas)
      .first()
      .should(($canvas) => {
        const c = $canvas[0],
          { width: w, height: h } = c
        const pixels = c.getContext("2d").getImageData(0, 0, w, h).data
        const count = (rgb) => {
          let matches = 0
          for (let i = 0; i < pixels.length; i += 16) {
            if (rgb.every((v, k) => pixels[i + k] === v)) matches++
          }
          return matches
        }
        expect(count(water), "water pixels").to.be.greaterThan(100)
        expect(count(land), "land pixels").to.be.greaterThan(100)
        let longest = 0
        for (let row = 12; row < h - 12; row += 5) {
          let run = 0
          for (let col = Math.floor(w * 0.15); col < w; col++) {
            if (normal.every((v, i) => pixels[4 * (w * row + col) + i] === v)) {
              run++
              if (run > longest) {
                longest = run
                x = col - Math.floor(run / 2)
                y = row
              }
            } else run = 0
          }
        }
        expect(longest).to.be.greaterThan(20)
      })
      .then(($canvas) => {
        const c = $canvas[0],
          r = c.getBoundingClientRect()
        cy.wrap($canvas).realMouseMove(
          (x * r.width) / c.width,
          (y * r.height) / c.height,
          { position: "topLeft" },
        )
      })
    const expectPixel = (rgb) =>
      cy
        .get(canvas)
        .first()
        .should(($canvas) => {
          const pixel = $canvas[0]
            .getContext("2d")
            .getImageData(x, y, 1, 1).data
          expect(Array.from(pixel).slice(0, 3)).to.deep.equal(rgb)
        })
    expectPixel(hover)
    // When a fresh frame replaces the region under the stationary pointer
    cy.then(() => {
      unknown = "after-refresh"
    })
    cy.contains(
      '[data-cell-id="world"] [role="status"]',
      "after-refresh",
    ).should("be.visible")
    // Then hover survives the redraw and clears on a real pointer exit
    expectPixel(hover)
    cy.get("body").realMouseMove(1, 1, { position: "topLeft" })
    expectPixel(normal)
  })

it("returns to the fitted map on every reset before the next refresh", () => {
  // Given a map whose next refresh is a minute away
  visitCountryMap("dark", "1m", () => "unmatched")
  const canvas = '[data-cell-id="world"] canvas'
  const usaArea = (c) => {
    // Exclude the bottom color scale; its hover indicator uses the same pink.
    const pixels = c
      .getContext("2d")
      .getImageData(0, 0, c.width, Math.floor(c.height * 0.85)).data
    let count = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (darkMapMaxFill.every((channel, j) => pixels[i + j] === channel))
        count++
    }
    return count
  }
  let fittedArea
  cy.get(canvas)
    .first()
    .should(($canvas) => {
      fittedArea = usaArea($canvas[0])
      expect(fittedArea).to.be.greaterThan(100)
    })
  for (let i = 0; i < 2; i++) {
    // When the user zooms and clicks Reset without another query result
    cy.get(canvas).first().realMouseWheel({ deltaY: -120, position: "center" })
    cy.get('[data-cell-id="world"] button[aria-label="Reset zoom"]').should(
      "be.visible",
    )
    cy.get(canvas)
      .first()
      .should(($canvas) => {
        expect(usaArea($canvas[0])).to.be.greaterThan(fittedArea * 1.1)
      })
    cy.get('[data-cell-id="world"] button[aria-label="Reset zoom"]').click()
    // Then the painted country immediately occupies its original area
    cy.get(canvas)
      .first()
      .should(($canvas) => {
        expect(usaArea($canvas[0])).to.be.closeTo(fittedArea, fittedArea * 0.01)
      })
  }
})
