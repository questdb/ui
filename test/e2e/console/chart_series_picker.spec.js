/// <reference types="cypress" />

const QUERY =
  "SELECT timestamp_sequence(0, 1000000) ts, rnd_double() a, rnd_double() b, rnd_double() c FROM long_sequence(10);"

const seriesTrigger = () =>
  cy.getByDataHook("chart-settings-drawer").find('button[aria-label^="Series"]')
const rows = () =>
  cy.get('[role="listbox"][aria-label="Series"] [role="option"]')
const search = () => cy.getByDataHook("chart-series-input")

describe("chart Series picker", () => {
  it("works from the keyboard and keeps keys after a click on empty space", () => {
    cy.useSqlOverHttp()
    // Given: a result charted in a notebook ("Chart in notebook"), with three
    // numeric series, and its chart settings open.
    cy.loadConsoleWithAuth(false, {}, { buffers: [{ value: QUERY }] })
    cy.intercept("**/exec*", (request) => {
      if (String(request.query.query).includes("long_sequence(10)")) {
        request.alias = "run"
      }
    })
    cy.clickRunIconInLine(1)
    cy.wait("@run")
    cy.getByDataHook("chart-panel-button").click()
    cy.getByDataHook("draw-canvas").find("canvas").should("be.visible")
    cy.get('[data-notebook-cell] button[aria-label="More actions"]').click()
    cy.contains('[role="menuitem"]', "Chart settings").click()
    seriesTrigger().should("contain.text", "All (3)").focus()

    // When / Then: Space opens on the first series and toggles it each time.
    cy.realPress("Space")
    search().should("have.focus")
    rows().first().should("have.attr", "data-highlighted")
    cy.realPress("Space")
    rows().first().should("have.attr", "aria-selected", "false")
    cy.realPress("Space")
    rows().first().should("have.attr", "aria-selected", "true")
    search().should("have.value", "")

    // When / Then: a click on the popover padding keeps the keys.
    cy.getByDataHook("chart-series-dropdown").realClick({ x: 2, y: 20 })
    search().should("have.focus")

    // When / Then: End and Home reach the ends; Enter toggles like Space.
    cy.realPress("End")
    rows().last().should("have.attr", "data-highlighted")
    cy.realPress("Home")
    rows().first().should("have.attr", "data-highlighted")
    cy.realPress("ArrowDown")
    cy.realPress("Enter")
    rows().eq(1).should("have.attr", "aria-selected", "false")
    cy.realPress("Enter")
    rows().eq(1).should("have.attr", "aria-selected", "true")
    cy.realPress("Enter")
    rows().eq(1).should("have.attr", "aria-selected", "false")

    // When / Then: Escape closes and keeps the selection.
    cy.realPress("Escape")
    cy.get('[role="listbox"][aria-label="Series"]').should("not.exist")
    seriesTrigger().should("have.focus").and("contain.text", "a, c")
  })
})
