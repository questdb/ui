/// <reference types="cypress" />

const { seedConsoleStorage } = require("../utils/consoleStorage")

describe("Treemap and Sunburst", () => {
  for (const theme of ["light", "dark"])
    it(`tints city tiles from temperature thresholds in the ${theme} theme`, () => {
      // Given two equal-size cities with temperatures either side of a positive threshold
      const query = "select country, city, population, temperature from cities"
      const columns = [
        { name: "country", type: "SYMBOL" },
        { name: "city", type: "SYMBOL" },
        { name: "population", type: "LONG" },
        { name: "temperature", type: "DOUBLE" },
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
                ["Türkiye", "Ankara", 100, 20],
                ["Türkiye", "İstanbul", 100, 30],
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
                label: "Cities",
                notebookViewState: {
                  focusedCellId: "cities",
                  cells: [
                    {
                      id: "cities",
                      position: 0,
                      value: query,
                      mode: "draw",
                      paneView: "result",
                      formats: {
                        temperature: {
                          baseTone: "negative",
                          thresholds: [{ value: 30, tone: "positive" }],
                        },
                      },
                      chartConfig: {
                        xColumn: null,
                        queries: [],
                        visual: {
                          type: "treemap",
                          source: 0,
                          columns: { path: ["country"], value: "population" },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
      )
      // When the user adds a subgroup and chooses its color metric
      cy.get('[data-notebook-cell] button[aria-label="More actions"]').click()
      cy.contains('[role="menuitem"]', "Chart settings").click()
      cy.contains("button", "+ Add subgroup").click()
      cy.get('[role="menu"]').should("not.exist")
      cy.get('button[aria-label="Subgroup: Choose column"]').click()
      cy.contains('[role="menuitemradio"]', "city").click()
      cy.get('button[aria-label^="Color by"]').click()
      cy.contains('[role="menuitemradio"]', "temperature").click()
      cy.contains("button", "Save").click()
      // Then both red and green occupy substantial areas of the rendered canvas
      const checkFills = (areaFraction) =>
        cy
          .get('[data-cell-id="cities"] [data-hook="draw-canvas"] canvas')
          .first()
          .should(($canvas) => {
            const canvas = $canvas[0]
            const { width, height } = canvas
            const { data } = canvas
              .getContext("2d")
              .getImageData(0, 0, width, height)
            // Expected 20% mixes of the negative and positive theme colors over surfaceInset.
            const [below, above] =
              theme === "dark"
                ? [
                    [64, 29, 36],
                    [24, 53, 45],
                  ]
                : [
                    [242, 209, 214],
                    [201, 230, 224],
                  ]
            const matches = (index, expected) =>
              data[index + 3] === 255 &&
              expected.every((v, i) => Math.abs(v - data[index + i]) <= 2)
            let red = 0,
              green = 0
            for (let y = 0; y < height; y += 8) {
              for (let x = 0; x < width; x += 8) {
                const index = (width * y + x) * 4
                if (matches(index, below)) red++
                if (matches(index, above)) green++
              }
            }
            const minimum = ((width * height) / 64) * areaFraction
            expect(red, "area below 30").to.be.greaterThan(minimum)
            expect(green, "area at or above 30").to.be.greaterThan(minimum)
          })
      checkFills(0.15)
      cy.get('[data-notebook-cell] button[aria-label="More actions"]').click()
      cy.contains('[role="menuitem"]', "Chart settings").click()
      cy.get('button[aria-label^="Chart type:"]').click()
      cy.contains('[role="menuitemradio"]', "Sunburst").click()
      cy.get('button[aria-label="Subgroup: city"]').should("be.visible")
      cy.contains("button", "Save").click()
      // The outer ring keeps the same two tones after switching chart type.
      checkFills(0.025)
      cy.get('[data-cell-id="cities"] [data-hook="draw-canvas"] canvas')
        .first()
        .should(($canvas) => {
          const canvas = $canvas[0]
          const ctx = canvas.getContext("2d")
          const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data)
          const center = pixel(canvas.width / 2, canvas.height / 2)
          expect(center, "the hole in the Sunburst").to.deep.equal(pixel(0, 0))
          expect(
            pixel(canvas.width / 2 + canvas.height / 6, canvas.height / 2),
            "the inner ring",
          ).not.to.deep.equal(center)
        })
    })
})
