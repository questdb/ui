/// <reference types="cypress" />

const { getOpenAIConfiguredSettings } = require("../utils/aiAssistant")

it("keeps slash suggestions above the focused message box while typing", () => {
  // Given a chat with a model and effort to choose from
  cy.intercept("GET", "**/settings", {
    config: { "release.type": "OSS" },
    preferences: {},
  })
  cy.handleStorageAndVisit(
    Cypress.config("baseUrl"),
    true,
    getOpenAIConfiguredSettings(),
  )
  cy.getByDataHook("ai-chat-button").click()

  for (const draft of ["/", "/model", "/effort"]) {
    // When the draft shows the list or narrows it to a single command
    cy.getByDataHook("chat-input-textarea")
      .clear()
      .type(draft)
      .should("be.focused")

    // Then the popup leaves the entire text field visible
    cy.getByDataHook("chat-command-menu").should(($menu) => {
      const field = $menu[0].ownerDocument.querySelector(
        '[data-hook="chat-input-textarea"]',
      )
      const menu = $menu[0].getBoundingClientRect()
      expect(menu.height).to.be.greaterThan(0)
      expect(menu.bottom).to.be.lessThan(field.getBoundingClientRect().top)
    })
  }
})
