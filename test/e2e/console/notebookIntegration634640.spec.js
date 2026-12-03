/// <reference types="cypress" />

const { ctrlOrCmd } = require("../utils")

const NOTEBOOK_CELL = "[data-notebook-cell]"
const GRID_ROW = '[data-hook="grid-row"]'
const GRID_CELL = '[data-hook="grid-cell"]'
const RESULT_PANE = '[data-hook="notebook-cell-result-pane"]'
const SOURCE = "Integration SQL"
const TRANSFER = `${SOURCE} – notebook`
const exec = { method: "GET", pathname: "/exec" }

const tab = (title) => cy.getEditorTabByTitle(title)
const expectGridRows = (scope, rows) =>
  scope()
    .find(GRID_ROW)
    .should(($rows) => {
      const rendered = Array.from($rows, (row) =>
        Array.from(row.querySelectorAll(GRID_CELL), (cell) =>
          cell.textContent.trim(),
        ),
      )
      expect(rendered, "rendered result grid rows").to.deep.equal(rows)
    })

const loadSql = (value) =>
  cy.loadConsoleWithAuth(false, {}, { buffers: [{ label: SOURCE, value }] })

// Hold an actual request at the HTTP boundary, not a UI timer. This gives the
// user actions a deterministic window, then lets the real server answer.
const holdFirstResponse = (query, alias, { holdRefreshes = false } = {}) => {
  let release
  const refreshes = []
  cy.intercept({ ...exec, query: { query } }, (req) => {
    req.alias = alias
    if (release && !holdRefreshes) return
    return new Cypress.Promise((resolve) => {
      const reply = () => {
        req.continue()
        resolve()
      }
      if (release) refreshes.push(reply)
      else release = reply
    })
  })
  return {
    waitForRequest: () =>
      cy
        .wrap(null)
        .should(() =>
          expect(release, `${alias} reached /exec`).to.be.a("function"),
        ),
    reply: () => cy.then(() => release()),
    replyToRefreshes: () =>
      cy.then(() => {
        holdRefreshes = false
        refreshes.forEach((reply) => reply())
      }),
  }
}

describe("notebook integration: copied and generated results", () => {
  beforeEach(() => cy.viewport(1500, 900))

  it("keeps the transferred grid values through Preview, Edit and reload without sending again", () => {
    // Given a read in the SQL editor whose arithmetic result is not SQL text
    const sent = []
    const rows = [["517"], ["534"]]
    cy.intercept({ ...exec, query: { query: /copied_amount/ } }, (req) => {
      sent.push(String(req.query.query))
      req.alias = "copyRead"
    })
    loadSql("select x * 17 + 500 as copied_amount from long_sequence(2);")
    cy.clickRunIconInLine(1)
    cy.wait("@copyRead").its("response.statusCode").should("eq", 200)
    expectGridRows(() => cy.getGridViewport(), rows)

    // When the displayed result (not merely the SQL) is sent into a notebook
    cy.getByDataHook("result-add-notebook").should("be.enabled").click()
    tab(TRANSFER).should("have.attr", "active")
    const result = () => cy.get(NOTEBOOK_CELL).find(RESULT_PANE)
    expectGridRows(result, rows)
    cy.getByDataHook("notebook-preview").click()

    // Then the same values are visible in read-only Preview, then back in Edit
    cy.getByDataHook("notebook-edit").should("be.visible")
    cy.get(NOTEBOOK_CELL).find(".monaco-editor").should("not.exist")
    cy.get(NOTEBOOK_CELL)
      .find('button[aria-label="Run cell"]')
      .should("not.exist")
    expectGridRows(result, rows)
    cy.getByDataHook("notebook-edit").click()
    cy.getByDataHook("notebook-preview").should("be.visible")
    expectGridRows(result, rows)
    cy.reload()
    tab(TRANSFER).should("have.attr", "active")
    cy.getByDataHook("notebook-preview").should("be.visible")
    expectGridRows(result, rows)
    cy.then(() => expect(sent, "original editor read only").to.have.length(1))
  })

  it("preserves the active tab when Table Details closes and View opens the populated dashboard in Preview", () => {
    // Given a disposable WAL table and a first health read held in the background
    const table = "integration_wal_preview"
    const dashboard = `${table} · monitoring`
    const healthQuery = /Suspend reason[\s\S]*integration_wal_preview/
    cy.execAdminQuery(
      `CREATE TABLE ${table} AS (
        SELECT timestamp_sequence(1773577800000000, 1000000) ts, x amount
        FROM long_sequence(3)
      ) TIMESTAMP(ts) PARTITION BY DAY WAL`,
    )
    // Hold later health reads too: the displayed row must come from the
    // initial result, not from some refresh that happens after View.
    const health = holdFirstResponse(healthQuery, "initialHealth", {
      holdRefreshes: true,
    })
    loadSql("select 1;")
    cy.ensureDataSourcesPanel()
    cy.expandTables()
    cy.openDetailsDrawer(table, "table")
    cy.getByDataHook("table-details-monitoring-dashboard")
      .should("be.enabled")
      .click()
    cy.getByDataHook("table-details-monitoring-dashboard-progress").should(
      "exist",
    )
    health.waitForRequest()
    tab(dashboard).should("not.have.attr", "active")

    // When the initiating drawer closes before the result is returned
    cy.getByDataHook("sidebar-close-button").click()
    cy.getByDataHook("table-details-drawer").should("not.exist")
    tab(SOURCE).should("have.attr", "active")
    health.reply()
    cy.wait("@initialHealth")
      .its("response.body.dataset.0")
      .should((row) => {
        // The console client can request quoted LONGs from QuestDB.
        expect(
          row.slice(0, 3).map(String),
          "database health row",
        ).to.deep.equal([table, "3", "Running"])
      })

    // Then exactly one ready toast offers View without stealing focus
    const ready = `Monitoring dashboard for ${table} is ready.`
    cy.get(".Toastify", { timeout: 6000 }).should(($toasts) => {
      const matches = $toasts
        .find('[role="alert"]')
        .filter((_, alert) => alert.textContent.includes(ready))
      expect(matches, "one background dashboard ready toast").to.have.length(1)
    })
    tab(SOURCE).should("have.attr", "active")
    cy.get("@initialHealth.all").should("have.length", 1)
    cy.contains('[role="alert"]', ready)
      .contains("button", /^View$/)
      .click()
    tab(dashboard).should("have.attr", "active")
    cy.getByDataHook("notebook-edit").should("be.visible")
    cy.contains(NOTEBOOK_CELL, "Live table health")
      .find(`${RESULT_PANE} ${GRID_ROW}`)
      .should(($rows) => {
        expect($rows).to.have.length(1)
        const values = Array.from(
          $rows[0].querySelectorAll(GRID_CELL),
          (cell) => cell.textContent.trim(),
        )
        expect(values.slice(0, 3), "restored health grid").to.deep.equal([
          table,
          "3",
          "Running",
        ])
      })
    health.replyToRefreshes()
  })

  it("keeps Run All ordered and attributed while Preview and Fullscreen change the notebook geometry", () => {
    // Given a two-read script with its first reply held
    const first = "select 731 as batch_first"
    const second = "select 842 as batch_second"
    const sent = []
    cy.intercept(
      { ...exec, middleware: true, query: { query: /batch_(first|second)/ } },
      (req) => {
        sent.push(String(req.query.query).replace(/;$/, ""))
      },
    )
    const firstRead = holdFirstResponse(/batch_first/, "firstRead")
    loadSql(`${first};\n${second};`)
    cy.ensureDataSourcesPanel()
    cy.clickRunScript()
    tab(TRANSFER).should("have.attr", "active")
    firstRead.waitForRequest()
    const firstPane = () => cy.get(NOTEBOOK_CELL).first().find(RESULT_PANE)
    let windowedWidth

    // When Preview enters Fullscreen while the first statement is in flight
    cy.getByDataHook("notebook-preview").click()
    cy.getByDataHook("notebook-edit").should("be.visible")
    firstPane()
      .should("be.visible")
      .then(($pane) => {
        windowedWidth = $pane[0].getBoundingClientRect().width
      })
    cy.getByDataHook("notebook-fullscreen").click()
    cy.get("#footer").should("not.be.visible")
    firstPane().should(($pane) =>
      expect(
        $pane[0].getBoundingClientRect().width,
        "expanded notebook pane",
      ).to.be.greaterThan(windowedWidth + 100),
    )
    cy.getByDataHook("notebook-batch-status").should(
      "have.text",
      "0/2 queries completed",
    )
    cy.then(() =>
      expect(sent, "no second request until the first completes").to.deep.equal(
        [first],
      ),
    )

    // Then letting the batch finish in Fullscreen shows the distinct results in order
    firstRead.reply()
    cy.getByDataHook("stop-notebook-batch").should("not.exist")
    const result = (n) => () =>
      cy.get(NOTEBOOK_CELL).eq(n).scrollIntoView().find(RESULT_PANE)
    expectGridRows(result(0), [["731"]])
    expectGridRows(result(1), [["842"]])

    // Opening a panel exits Fullscreen without changing the notebook or its mode
    cy.get("body").type(`${ctrlOrCmd}{shift}f`)
    cy.getByDataHook("search-input").should("be.visible")
    cy.get("#footer").should("be.visible")
    tab(TRANSFER).should("have.attr", "active")
    cy.getByDataHook("notebook-edit").should("be.visible")
    cy.ensureDataSourcesPanel()
    firstPane().should(($pane) =>
      expect(
        $pane[0].getBoundingClientRect().width,
        "restored notebook pane",
      ).to.be.closeTo(windowedWidth, 2),
    )
    cy.then(() =>
      expect(sent, "one request per statement in source order").to.deep.equal([
        first,
        second,
      ]),
    )
  })
})
