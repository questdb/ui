/// <reference types="cypress" />

// Cell editing as a real browser runs it: Radix giving focus back to a
// closed menu's trigger, and the toolbar's history buttons. Which items the
// cell menu offers in each state, and the toolbar tier that puts Copy in the
// menu or the toolbar, are cellToolbarMenuFlags, cellToolbarTier and
// CellToolbar tests.

const cell = (id, position) => ({ id, position, value: "SELECT 1" })
const menuOf = (id) =>
  cy.get(`[data-cell-id="${id}"] button[aria-label="More actions"]`)

// The cell a paste or a duplicate below "target" adds is the last one. Once
// its menu has closed, the added cell keeps focus, so Delete removes it and
// not the cell whose menu ran the action.
const deleteFocusedAddedCell = () => {
  cy.get('[role="menu"]').should("not.exist")
  cy.get("[data-notebook-cell]")
    .should("have.length", 3)
    .last()
    .invoke("attr", "data-cell-id")
    .then((addedId) => {
      cy.focused().should("have.attr", "data-cell-id", addedId)
      cy.realPress("Delete")
      cy.get(`[data-cell-id="${addedId}"]`).should("not.exist")
      cy.get("[data-notebook-cell]").should("have.length", 2)
      cy.get('[data-cell-id="target"]').should("exist")
    })
}

describe("notebook cell editing", () => {
  beforeEach(() => {
    cy.loadConsoleWithAuth(
      false,
      {},
      {
        buffers: [
          {
            label: "Editing",
            notebookViewState: {
              cells: [cell("source", 0), cell("target", 1)],
              focusedCellId: "source",
            },
          },
        ],
      },
    )
  })

  it("copies, pastes and duplicates from the cell menu, keeping the added cell focused", () => {
    // A compact cell, whose menu offers Copy cell
    cy.viewport(600, 820)

    menuOf("source").click()
    cy.contains('[role="menuitem"]', "Copy cell").click()
    cy.contains("Cell copied.").should("be.visible")

    // A menu closed without an action gives focus back to its trigger
    menuOf("target").click()
    cy.realPress("Escape")
    menuOf("target").should("have.focus")

    menuOf("target").click()
    cy.contains('[role="menuitem"]', "Paste cell below").click()
    deleteFocusedAddedCell()

    menuOf("target").click()
    cy.realPress([Cypress.platform === "darwin" ? "Meta" : "Control", "V"])
    deleteFocusedAddedCell()

    menuOf("target").click()
    cy.contains('[role="menuitem"]', "Duplicate").click()
    deleteFocusedAddedCell()
  })

  it("steps the notebook history from the toolbar and updates availability", () => {
    const undo = () => cy.get('button[aria-label="Undo"]')
    const redo = () => cy.get('button[aria-label="Redo"]')

    undo().should("be.disabled")
    redo().should("be.disabled")

    menuOf("target").click()
    cy.contains('[role="menuitem"]', "Duplicate").click()
    cy.get("[data-notebook-cell]").should("have.length", 3)

    undo().should("be.enabled").click()
    cy.get("[data-notebook-cell]").should("have.length", 2)
    undo().should("be.disabled")
    redo().should("be.enabled").click()
    cy.get("[data-notebook-cell]").should("have.length", 3)
    redo().should("be.disabled")
  })
})
