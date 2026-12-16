/// <reference types="cypress" />

const { seedConsoleStorage } = require("../utils/consoleStorage")

const start = Date.UTC(2026, 2, 15, 12, 30)

const loadChartConsole = (count, valueColumn) => {
  const query = `SELECT timestamp_sequence(${start * 1000}, 1000000) ts, x ${valueColumn} FROM long_sequence(${count})`
  const columns = [
    { name: "ts", type: "TIMESTAMP" },
    { name: valueColumn, type: "LONG" },
  ]
  // The `/exec` stub below sees the console's SQL only over HTTP, not QWP.
  cy.useSqlOverHttp()
  cy.intercept("GET", "**/settings", {
    config: {
      "release.type": "OSS",
      "release.version": "9.3.1",
      "acl.enabled": false,
      "telemetry.enabled": false,
    },
  })
  cy.intercept("GET", "**/warnings*", [])
  cy.intercept("GET", "**/api/v1/sql/validate*", {
    query,
    columns,
    timestamp: 0,
  })
  cy.intercept({ method: "GET", pathname: "/exec" }, (req) => {
    const sql = String(req.query.query)
    if (sql.trim().replace(/;$/, "") !== query) {
      req.reply({ query: sql, columns: [], dataset: [], count: 0 })
      return
    }
    req.alias = "executedQuery"
    req.reply({
      query: sql,
      columns,
      dataset: Array.from({ length: count }, (_, i) => [
        new Date(start + i * 1000).toISOString(),
        i + 1,
      ]),
      count,
      timestamp: 0,
    })
  })
  let seeded
  cy.handleStorageAndVisit("/", true, {}, (win) => {
    seeded = seedConsoleStorage(win, { buffers: [{ value: query }] })
  })
  cy.then(() => seeded)
  cy.getEditor().should("be.visible")
}

const chartCanvas = () => cy.getByDataHook("draw-canvas").find("canvas")
const resetZoom = () =>
  cy.get('[data-notebook-cell] button[aria-label="Reset zoom"]')
// A cell widened past the expanded tier swaps in the labelled toolbar, Reset
// zoom included, one debounce after the chart itself resized.
const expandedCellToolbar = () =>
  cy
    .get('[data-notebook-cell] button[aria-label="View chart"]')
    .should("contain.text", "Chart")

describe("questdb charts", () => {
  it("should render the chart after a successful query invocation", () => {
    loadChartConsole(10, "value")
    cy.clickRunIconInLine(1)
    cy.wait("@executedQuery").then(({ response }) => {
      expect(response.statusCode).to.equal(200)
    })
    cy.getByDataHook("chart-panel-button").should("be.visible").click()
    chartCanvas().should("be.visible")
    cy.get('[data-notebook-cell] button[aria-label="More actions"]').click()
    cy.contains('[role="menuitem"]', "Chart settings").click()

    cy.getByDataHook("chart-settings-drawer").within(() => {
      cy.get('button[aria-label^="X-axis"]').should("contain.text", "ts")
      cy.get('button[aria-label^="Chart type"]').should("contain.text", "Line")
      cy.get('button[aria-label^="Series"]').should("contain.text", "All (1)")
    })

    cy.getByDataHook("chart-settings-drawer")
      .find('button[aria-label^="Series"]')
      .click()
    cy.contains('[role="option"]', "value").should(
      "have.attr",
      "aria-selected",
      "true",
    )
    cy.getByDataHook("chart-series-input").type("{esc}")

    cy.getByDataHook("chart-settings-drawer")
      .find('button[aria-label^="Chart type"]')
      .click()
    cy.contains('[role="menuitemradio"]', "Bar").click()
    cy.getByDataHook("chart-settings-drawer")
      .find('button[aria-label^="Chart type"]')
      .should("contain.text", "Bar")
    cy.getByDataHook("chart-settings-drawer").contains("button", "Save").click()

    chartCanvas().should("be.visible").invoke("width").should("be.gt", 0)
    chartCanvas().invoke("height").should("be.gt", 0)
  })
})

const chartPointValue = (fraction) => {
  chartCanvas().then(($canvas) => {
    const { width, height } = $canvas[0].getBoundingClientRect()
    cy.wrap($canvas).realMouseMove(60 + (width - 96) * fraction, height * 0.4, {
      position: "topLeft",
    })
  })
  return cy
    .contains("span", /^probe_value$/)
    .should("be.visible")
    .parent()
    .find("span")
    .last()
    .invoke("text")
    .then(Number)
}

describe("chart zoom across viewport changes", () => {
  it("keeps the visible data range after resizing and restores excluded points with Reset", () => {
    // Given
    cy.viewport(760, 900)
    loadChartConsole(500, "probe_value")
    cy.clickRunIconInLine(1)
    cy.getByDataHook("chart-panel-button").click()
    chartCanvas().should("be.visible")
    chartPointValue(0.1).should("be.lt", 90)

    // When
    chartCanvas().then(($canvas) => {
      const y = $canvas[0].getBoundingClientRect().height - 44
      cy.wrap($canvas).realMouseDown({ x: 54, y })
      cy.wrap($canvas).realMouseMove(130, y)
      cy.wrap($canvas).realMouseUp({ x: 130, y })
    })

    // Then
    resetZoom().should("be.visible")
    chartPointValue(0.1).then((zoomedStart) => {
      expect(zoomedStart).to.be.greaterThan(100)
      chartPointValue(0.8).then((zoomedEnd) => {
        // When
        cy.viewport(1280, 900)
        chartCanvas().should(($canvas) => {
          expect($canvas[0].getBoundingClientRect().width).to.be.within(
            650,
            1500,
          )
        })
        expandedCellToolbar()

        // Then
        chartPointValue(0.1).should("be.closeTo", zoomedStart, 15)
        chartPointValue(0.8).should("be.closeTo", zoomedEnd, 15)
        resetZoom().should("be.visible").click()
        resetZoom().should("not.exist")
        chartPointValue(0.1).should("be.lt", 90)
        chartPointValue(0.8).should("be.within", 380, 420)
      })
    })
  })
})
