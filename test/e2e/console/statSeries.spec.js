/// <reference types="cypress" />

const { seedConsoleStorage } = require("../utils/consoleStorage")

describe("Stat tiles", () => {
  it("shows each station's latest measurement and history in a saved dashboard", () => {
    const query = "select timestamp, station, measurement from weather"
    const columns = [
      { name: "timestamp", type: "TIMESTAMP" },
      { name: "station", type: "SYMBOL" },
      { name: "measurement", type: "DOUBLE" },
    ]
    cy.intercept("GET", "**/api/v1/sql/validate*", (request) => {
      if (request.query.query === query)
        request.reply({ columns, timestamp: 0 })
    })
    cy.intercept("GET", "**/settings", {
      config: { "release.type": "OSS" },
      preferences: {},
    })
    cy.intercept("GET", "**/exec?*", (request) => {
      if (new URL(request.url).searchParams.get("query") !== query) return
      request.reply({
        query,
        columns,
        dataset: [
          ["2026-05-02T00:00:00.000000Z", "North", 15],
          ["2026-05-01T00:00:00.000000Z", "South", 20],
          ["2026-05-01T00:00:00.000000Z", "North", 12],
          ["2026-05-02T00:00:00.000000Z", "South", 18],
        ],
        count: 4,
      })
    })
    cy.handleStorageAndVisit(Cypress.config("baseUrl"), true, {}, (win) =>
      seedConsoleStorage(win, {
        buffers: [
          {
            label: "Weather",
            notebookViewState: {
              focusedCellId: "stations",
              cells: [
                {
                  id: "stations",
                  position: 0,
                  value: query,
                  mode: "draw",
                  paneView: "result",
                  chartConfig: {
                    xColumn: null,
                    queries: [],
                    visual: {
                      type: "stat",
                      source: 0,
                      columns: {
                        value: "measurement",
                        label: "station",
                        time: "timestamp",
                      },
                      statSeries: { calculation: "latest", showChange: true },
                    },
                  },
                },
              ],
            },
          },
        ],
      }),
    )
    const tile = '[data-cell-id="stations"] [data-hook="stat-tile"]'
    cy.get(tile).should("have.length", 2)
    cy.contains(tile, "North")
      .should("contain", "15")
      .and("contain", "▲ 25.00%")
      .find("polyline")
      .should("exist")
    cy.contains(tile, "South")
      .should("contain", "18")
      .and("contain", "▼ 10.00%")
      .find("polyline")
      .should("exist")
  })
})
