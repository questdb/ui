/// <reference types="cypress" />

// An exported notebook carries which cells were showing a result, but not
// the rows. On import, read-only cells that were showing a result run again
// when the user first opens the notebook; cells with DDL/DML are held and the
// note after the import's toast says so. Nothing runs before the notebook is
// opened, so an import never takes the saved-results room of the user's
// other notebooks.

// The stored notebook cell and the number of saved results of the tab.
const readStoredCell = (label, cellId) =>
  cy.window().then(
    (win) =>
      new Cypress.Promise((resolve, reject) => {
        const request = win.indexedDB.open("web-console")
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const database = request.result
          const transaction = database.transaction(
            ["buffers", "notebook_results"],
            "readonly",
          )
          const buffers = transaction.objectStore("buffers").getAll()
          const results = transaction.objectStore("notebook_results").getAll()
          transaction.onerror = () => {
            database.close()
            reject(transaction.error)
          }
          transaction.oncomplete = () => {
            database.close()
            const buffer = buffers.result.find((row) => row.label === label)
            resolve({
              bufferId: buffer?.id,
              cell: buffer?.notebookViewState?.cells.find(
                (candidate) => candidate.id === cellId,
              ),
              savedResults: results.result.filter(
                (row) => row.bufferId === buffer?.id,
              ).length,
            })
          }
        }
      }),
  )

describe("import runs read-only cells", () => {
  beforeEach(() => {
    // A plain console: no example dashboards, whatever the served config says.
    cy.intercept("GET", "**/assets/console-configuration.json", {
      body: { ctaBanner: false, readOnly: false },
    })
    cy.loadConsoleWithAuth()
    cy.getEditorTabs().should("be.visible")
  })

  it("re-runs DQL cells that were showing results when the notebook is opened and holds DDL/DML ones", () => {
    cy.getByDataHook("editor-tabs-menu-button").click()
    cy.getByDataHook("editor-tabs-menu-import").click()
    cy.getByDataHook("editor-tabs-import-input").selectFile(
      "test/e2e/fixtures/notebook-run-plan-export.json",
      { force: true },
    )

    cy.get(".toast-success-container")
      .should("be.visible")
      .should("contain", "Imported 1 tab successfully.")

    // The note on the cells that were showing a result follows once the
    // server has checked them, as a toast of its own.
    cy.get(".toast-info-container")
      .should("be.visible")
      .should(
        "contain",
        "1 cell that was showing a result will run when you open its notebook.",
      )
      .should("contain", "1 cell containing DDL/DML was not run automatically.")

    // Nothing ran in the background: the read-only cell waits for the
    // notebook's first open, with no result saved and no run marker.
    readStoredCell("Imported notebook runs", "dql").then(
      ({ bufferId, cell, savedResults }) => {
        expect(cell.lastRunStatus).to.equal(undefined)
        expect(savedResults).to.equal(0)
        cy.window().then((win) => {
          expect(
            JSON.parse(win.localStorage.getItem("notebook.importRuns")),
          ).to.deep.equal({ [bufferId]: ["dql"] })
        })
      },
    )

    cy.getEditorTabByTitle("Imported notebook runs")
      .find(".chrome-tab-drag-handle")
      .click()
    cy.get("[data-notebook-root]").should("be.visible")

    // The read-only cell has its rows back; the write cell shows its editor
    // only (nothing ran); the cell that never ran stays as it was.
    const cell = (id) => cy.get(`[data-notebook-cell][data-cell-id="${id}"]`)
    cell("dql").find('[data-hook="grid-cell"]').should("contain", "7")
    cell("dml").find('[data-hook="grid-cell"]').should("not.exist")
    cell("never").find('[data-hook="grid-cell"]').should("not.exist")
    cy.execQuery(
      "SELECT count() FROM tables() WHERE table_name = 'import_run_plan_t'",
    ).then((res) => expect(res.body.dataset[0][0]).to.equal(0))

    // The console ran the cell for the user, not an agent: no agent change
    // is announced, and the request was taken. An announcement follows the
    // commit; give it time to render before checking that there is none.
    cy.wait(1000)
    cy.getByDataHook("agent-changes-popper").should("not.exist")
    cy.getByDataHook("mcp-status-pill").should("not.contain", "new changes")
    cy.window().then((win) => {
      expect(
        JSON.parse(win.localStorage.getItem("notebook.importRuns")),
      ).to.deep.equal({})
    })
  })
})
