/// <reference types="cypress" />

const editorExecution = { url: "**/exec*", query: { explain: "true" } }

const loadEditorWithQuery = (value) =>
  cy.loadConsoleWithAuth(false, {}, { buffers: [{ value }] })

const runQuery = () => cy.getByDataHook("button-run-query").click()

const sentTimeout = () =>
  cy.wait("@run").its("request.headers.statement-timeout")

const setQueryTimeout = (option) => {
  cy.getByDataHook("editor-tabs-menu-button").click()
  cy.getByDataHook("editor-tabs-menu-settings").click()
  cy.getByDataHook("editor-settings-default-query-timeout").click()
  cy.getByDataHook(`default-query-timeout-${option}`).click()
  cy.getByDataHook("editor-settings-save").click()
}

describe("query timeout", () => {
  it("keeps settings actions within reach in a short viewport", () => {
    // Given a short window where the form cannot fit in full
    cy.viewport(1280, 400)
    loadEditorWithQuery("select 1")

    // When the user edits a setting near the bottom of the form
    cy.getByDataHook("editor-tabs-menu-button").click()
    cy.getByDataHook("editor-tabs-menu-settings").click()
    cy.getByDataHook("editor-settings-capitalize-keywords").click()

    // Then the footer remains clickable without scrolling the window
    cy.getByDataHook("editor-settings-cancel").should("be.visible")
    cy.getByDataHook("editor-settings-save").click({ scrollBehavior: false })
    cy.getByDataHook("editor-settings-save").should("not.exist")
  })

  it("keeps a nested glyph override when paging the selected result", () => {
    // Given three statements sharing a glyph and a different saved timeout
    const sql = "select x from long_sequence(1200)"
    cy.loadConsoleWithAuth(
      false,
      { "editor.queryTimeoutMs": "300000" },
      {
        buffers: [{ value: `select 1; select 2; ${sql}` }],
      },
    )
    cy.intercept(editorExecution).as("run")
    cy.intercept({ url: "**/exec*", query: { nm: "true", query: sql } }).as(
      "page",
    )

    // When the user selects a one-off timeout for the third statement
    cy.openRunDropdownInLine(1)
    cy.getByDataHook("dropdown-item-query-2").realHover()
    cy.getByDataHook("dropdown-item-run-with-timeout-2").realHover()
    cy.getByDataHook("run-with-timeout-1800000").click()
    sentTimeout().should("eq", "1800000")
    cy.getGridCellAt(0, 0).should("have.text", "1")
    cy.getGridViewport().scrollTo("bottom")

    // Then the next page uses the same override, not the saved preference
    cy.wait("@page")
      .its("request.headers.statement-timeout")
      .should("eq", "1800000")
    cy.getGridCellAt(1199, 0).should("have.text", "1200")
  })

  it("shows the limit during Run all and retires the timer on leaving a running query", () => {
    // Given a single statement and another tab that unmounts the SQL editor
    cy.loadConsoleWithAuth(
      false,
      { "editor.queryTimeoutMs": "300000" },
      {
        activeBufferId: 1,
        buffers: [
          { label: "SQL", value: "select 1;" },
          { label: "Notebook", notebookViewState: { cells: [] } },
        ],
      },
    )
    let release
    cy.intercept(
      editorExecution,
      () =>
        new Cypress.Promise((resolve) => {
          release = resolve
        }),
    ).as("run")

    // When running the single statement as a script
    cy.clickRunScript()

    // Then the displayed limit matches the request
    cy.getCollapsedNotifications()
      .should("contain.text", "Elapsed:")
      .and("contain.text", "/5m")
    cy.then(() => release())
    sentTimeout().should("eq", "300000")

    // When a normal run is aborted by switching to a notebook
    runQuery()
    cy.getCollapsedNotifications().should("contain.text", "Elapsed:")
    cy.getEditorTabByTitle("Notebook").find(".chrome-tab-drag-handle").click()
    cy.getByDataHook("notebook-toolbar").should("be.visible")
    cy.then(() => release())

    // Then the cancelled request no longer has a live timer
    cy.getCollapsedNotifications().should("not.contain.text", "Elapsed:")
  })

  it("reads the saved preference as each Run all statement starts", () => {
    // Given three statements transferred to separate notebook cells
    cy.loadConsoleWithAuth(
      false,
      { "editor.queryTimeoutMs": "300000" },
      {
        buffers: [{ value: "select 1; select 2; select 3;" }],
      },
    )
    cy.window().then((win) => {
      cy.intercept(
        { url: "**/exec*", query: { query: /^select [123]$/ } },
        (req) => {
          // When the preference changes while the second request is in flight
          if (req.query.query === "select 2")
            win.localStorage.removeItem("editor.queryTimeoutMs")
        },
      ).as("run")
    })
    cy.clickRunScript()

    // Then the first two use 5m and the next statement uses Server default
    sentTimeout().should("eq", "300000")
    sentTimeout().should("eq", "300000")
    sentTimeout().should("be.undefined")
  })

  it("applies the saved timeout, overrides it once, then restores the server default", () => {
    // Given an editor with one query
    loadEditorWithQuery("select 1")
    cy.intercept(editorExecution).as("run")

    // When the user sets an editor default of 5 minutes
    setQueryTimeout("300000")

    // Then runs use it without adding a permanent toolbar control
    cy.contains("Timeout: 5m").should("not.exist")
    runQuery()
    sentTimeout().should("eq", "300000")

    // When the user runs the query once with 30 minutes from its glyph
    cy.openRunDropdownInLine(1)
    cy.getByDataHook("dropdown-item-run-with-timeout").click()
    cy.getByDataHook("run-with-timeout-1800000").click()

    // Then that run sends 30 minutes, and the next run the default again
    sentTimeout().should("eq", "1800000")
    runQuery()
    sentTimeout().should("eq", "300000")

    // When the user restores the server default in Editor Settings
    setQueryTimeout("server-default")

    // Then a run sends no timeout, and the server default applies
    runQuery()
    sentTimeout().should("be.undefined")
  })
})
