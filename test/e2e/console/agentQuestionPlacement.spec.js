/// <reference types="cypress" />

const {
  installFakeWebSocket,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
} = require("../utils/mcpFakeWebSocket")

const agent = { id: "claude", label: "Claude Code", cwd: "/work" }
const link = new URLSearchParams({
  "mcp-pair": "1",
  "mcp-ws": TEST_BRIDGE_URL,
  "mcp-token": TEST_BRIDGE_TOKEN,
  "mcp-agent": agent.label,
  "mcp-agent-cwd": agent.cwd,
})

const socketWithFrame = (type) =>
  cy
    .window()
    .should((win) => {
      expect(win.__mcpFakeWS.framesOfType(type)).to.have.length(1)
    })
    .its("__mcpFakeWS")

const box = (hook) =>
  Cypress.$(`[data-hook="${hook}"]`)[0].getBoundingClientRect()

it("shows a long question of an agent in full view of a long chat", () => {
  // Given a chat with an agent whose answer is longer than the window
  cy.viewport(1024, 600)
  cy.intercept("GET", "**/settings", {
    config: { "release.type": "OSS" },
    preferences: {},
  })
  cy.handleStorageAndVisit(
    `${Cypress.config("baseUrl")}/?${link}`,
    true,
    {},
    installFakeWebSocket,
  )
  cy.getByDataHook("mcp-pair-consent-connect").click()
  socketWithFrame("hello").then((socket) => {
    socket.helloAck({ agent })
    socket.receive({
      v: "1",
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
    })
  })
  cy.getByDataHook("mcp-pair-consent-cancel").click()
  cy.getByDataHook("chat-input-textarea").type("Build a dashboard{enter}")
  socketWithFrame("agent_prompt").then((socket) => {
    const [{ v, conversationId, turnId }] = socket.framesOfType("agent_prompt")
    socket.receive({
      v,
      type: "agent_update",
      conversationId,
      turnId,
      update: {
        kind: "message_chunk",
        messageId: null,
        text: `${"A line of the answer.\n\n".repeat(60)}Which table is it?`,
      },
    })
    cy.contains("Which table is it?").should("be.visible")

    // When the agent asks a question with many options
    cy.then(() =>
      socket.receive({
        v,
        type: "agent_question",
        requestId: "table",
        conversationId,
        message: "",
        fields: [
          {
            id: "table",
            kind: "choice",
            title: "Table",
            prompt: "Which table?",
            options: Array.from({ length: 14 }, (_, index) => ({
              value: `${index}`,
              label: `Table ${index}`,
              description: "A table",
            })),
            multiple: false,
            required: false,
            otherFieldId: null,
          },
        ],
      }),
    )
  })

  // Then the text before it stays in view, above the card
  cy.getByDataHook("chat-question-card").should(() => {
    const transcript = box("chat-messages-container")
    const card = box("chat-question-card")
    expect(transcript.height).to.be.greaterThan(80)
    expect(transcript.bottom).to.be.at.most(card.top)
    expect(card.height).to.be.greaterThan(200)
  })
  cy.contains("Which table is it?").should("be.visible")

  // And its title and buttons stay in view while the options scroll
  cy.getByDataHook("chat-question-option").first().should("be.visible")
  cy.getByDataHook("chat-question-option").last().scrollIntoView()
  cy.getByDataHook("chat-question-option").last().should("be.visible")
  cy.getByDataHook("chat-question-stop").should("be.visible")
  cy.getByDataHook("chat-question-skip").click()
  cy.getByDataHook("chat-question-card").should("not.exist")
})
