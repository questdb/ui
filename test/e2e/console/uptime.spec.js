/// <reference types="cypress" />

const { seedConsoleStorage } = require("../utils/consoleStorage")

describe("Uptime", () => {
  it("updates availability when a user classifies a previously unmapped state", () => {
    // Given a single service, equally spaced samples, and no state mappings
    const query = "select ts, status from uptime_samples"
    const columns = [
      { name: "ts", type: "TIMESTAMP" },
      { name: "status", type: "SYMBOL" },
    ]
    cy.intercept("GET", "**/settings", {
      config: { "release.type": "OSS" },
      preferences: {},
    })
    cy.intercept("GET", "**/api/v1/sql/validate*", { columns, timestamp: 0 })
    cy.intercept({ method: "GET", pathname: "/exec" }, (request) => {
      const dataset =
        request.query.query === query
          ? [
              ["2026-05-01T00:00:00.000000Z", "serving"],
              ["2026-05-01T01:00:00.000000Z", "paused"],
            ]
          : []
      request.reply({
        query: request.query.query,
        columns,
        dataset,
        count: dataset.length,
      })
    })
    cy.handleStorageAndVisit(Cypress.config("baseUrl"), true, {}, (win) =>
      seedConsoleStorage(win, {
        buffers: [
          {
            label: "Uptime",
            notebookViewState: {
              focusedCellId: "availability",
              cells: [
                {
                  id: "availability",
                  position: 0,
                  value: query,
                  mode: "draw",
                  paneView: "result",
                  chartConfig: {
                    xColumn: null,
                    queries: [],
                    visual: {
                      type: "uptime",
                      source: 0,
                      columns: { time: "ts", state: "status" },
                    },
                  },
                },
              ],
            },
          },
        ],
      }),
    )
    cy.getByDataHook("uptime-bars").should("contain", "— uptime")
    cy.get("[data-notebook-cell] button[aria-label='More actions']").click()
    cy.contains("[role='menuitem']", "Chart settings").click()

    // When the user gives each state its display label and classification
    const drawer = () => cy.getByDataHook("chart-settings-drawer")
    for (const [label, value, classification] of [
      ["Available", "serving", "Up"],
      ["Paused", "paused", "Down"],
    ]) {
      drawer().contains("button", "+ Add mapping").click()
      drawer()
        .find("label")
        .contains("span", /^Label$/)
        .should("exist")
      drawer()
        .find("label")
        .filter(':contains("State value")')
        .last()
        .find("input")
        .type(value)
      drawer()
        .find("label")
        .filter(':contains("Label")')
        .last()
        .find("input")
        .type(label)
      drawer().find('button[aria-label^="Counts as:"]').last().click()
      cy.contains('[role="menuitemradio"]', classification).click()
    }
    drawer()
      .find('button[aria-label^="State color:"]')
      .should(($swatches) => {
        expect($swatches).to.have.length(2)
        const [first, second] = [...$swatches].map((button) =>
          button.getBoundingClientRect(),
        )
        expect(first.left).to.be.closeTo(second.left, 1)
        const inputs = $swatches[0].closest("section").querySelectorAll("input")
        const label = inputs[0].getBoundingClientRect()
        expect(first.top + first.height / 2).to.be.closeTo(
          label.top + label.height / 2,
          1,
        )
      })
    drawer().contains("button", "Save").click()

    // Then the latest state and percentage survive reopening the dashboard
    cy.getByDataHook("uptime-bars")
      .should("contain", "Paused")
      .and("contain", "50.00 % uptime")
    cy.reload()
    cy.getByDataHook("uptime-bars")
      .should("contain", "Paused")
      .and("contain", "50.00 % uptime")
  })
})
