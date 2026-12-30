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
