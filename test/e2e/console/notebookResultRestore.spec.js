/// <reference types="cypress" />

// E2E coverage for notebook result persistence: a run cell's grid must survive
// a scroll far away and back (grid removal and recovery) and a full
// page reload (snapshot restore), never degrading into a permanent shimmer or
// a collapsed cell.

const contextPath = process.env.QDB_HTTP_CONTEXT_WEB_CONSOLE || ""
const baseUrl =
  Cypress.config("baseUrl") || `http://localhost:9999${contextPath}`

const {
  installFakeWebSocket,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
} = require("../utils/mcpFakeWebSocket")

// Computed in SQL so the sentinel appears ONLY in the result grid — asserting
// on it can never match the cell editor's SQL text.
const PROBE_SQL = "select concat('sen', 'tinel_val') as probe_col"
const PROBE_VALUE = "sentinel_val"
const NOTEBOOK_LABEL = "Restore NB"
// Enough collapsed cells below the probe to push it past the ±3-viewport
// retain band when scrolled to the bottom, so its result releases.
const FILLER_CELL_COUNT = 20

const deepLinkSuffix = () =>
  `?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}` +
  `&mcp-token=${encodeURIComponent(TEST_BRIDGE_TOKEN)}`

const loginAndVisitDeepLink = () => {
  cy.loadConsoleWithAuth(
    false,
    {
      "mcp:permissions": JSON.stringify({
        grantSchemaAccess: true,
        read: true,
        write: true,
      }),
    },
    {
      url: `${baseUrl}/${deepLinkSuffix()}`,
      onBeforeLoad: installFakeWebSocket,
    },
  )
}

const waitForPaired = () => {
  cy.window({ timeout: 10000 }).its("__mcpFakeWS").should("exist")
  cy.window({ timeout: 10000 }).should((win) => {
    expect(win.__mcpFakeWS.framesOfType("hello").length).to.be.greaterThan(0)
  })
  cy.window().then((win) => win.__mcpFakeWS.helloAck())
  cy.getByDataHook("mcp-status-pill", { timeout: 10000 }).should(
    "contain",
    "MCP connected",
  )
}

const toolResult = (win, requestId) =>
  win.__mcpFakeWS
    .framesOfType("tool_result")
    .find((r) => r.requestId === requestId)

const awaitToolResult = (id) => {
  cy.window({ timeout: 10000 }).should((win) => {
    expect(toolResult(win, id), `result for ${id}`).to.exist
  })
  return cy.window().then((win) => {
    const result = toolResult(win, id)
    expect(result.isError, `tool ${id} errored`).to.not.equal(true)
    const text = result.content[0].text
    const payloadLine = text
      .split("\n")
      .find((line) => line.trimStart().startsWith("{"))
    expect(payloadLine, `JSON payload in result for ${id}`).to.exist
    return JSON.parse(payloadLine)
  })
}

const callTool = (name, args) =>
  cy
    .window()
    .then((win) => awaitToolResult(win.__mcpFakeWS.toolCall(name, args)))

let probeCellId
const probeGridCell = (options = {}) =>
  cy.then(() =>
    cy.contains(
      `[data-cell-id="${probeCellId}"] [data-hook="grid-cell"]`,
      PROBE_VALUE,
      options,
    ),
  )

const expectGridRows = (scope, rows) =>
  scope()
    .find('[data-hook="grid-row"]')
    .should(($rows) => {
      const rendered = Array.from($rows, (row) =>
        Array.from(row.querySelectorAll('[data-hook="grid-cell"]'), (cell) =>
          cell.textContent.trim(),
        ),
      )
      expect(rendered, "rendered result grid rows").to.deep.equal(rows)
    })

describe("notebook result restore (e2e)", () => {
  it("keeps the transferred grid values through Preview, Edit and reload without sending again", () => {
    cy.useSqlOverHttp()
    // Given a read in the SQL editor whose arithmetic result is not SQL text
    const source = "Analysis"
    const notebook = `${source} – notebook`
    const cell = "[data-notebook-cell]"
    const sent = []
    const rows = [["517"], ["534"]]
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: /copied_amount/ } },
      (req) => {
        sent.push(String(req.query.query))
        req.alias = "copyRead"
      },
    )
    cy.loadConsoleWithAuth(
      false,
      {},
      {
        buffers: [
          {
            label: source,
            value:
              "select x * 17 + 500 as copied_amount from long_sequence(2);",
          },
        ],
      },
    )
    cy.clickRunIconInLine(1)
    cy.wait("@copyRead").its("response.statusCode").should("eq", 200)
    expectGridRows(() => cy.getGridViewport(), rows)

    // When the displayed result (not merely the SQL) is sent into a notebook
    cy.getByDataHook("result-add-notebook").should("be.enabled").click()
    cy.getEditorTabByTitle(notebook).should("have.attr", "active")
    const result = () =>
      cy.get(cell).find('[data-hook="notebook-cell-result-pane"]')
    expectGridRows(result, rows)
    cy.getByDataHook("notebook-preview").click()

    // Then the same values are visible in read-only Preview, then back in Edit
    cy.getByDataHook("notebook-edit").should("be.visible")
    cy.get(cell).find(".monaco-editor").should("not.exist")
    cy.get(cell).find('button[aria-label="Run cell"]').should("not.exist")
    expectGridRows(result, rows)
    cy.getByDataHook("notebook-edit").click()
    cy.getByDataHook("notebook-preview").should("be.visible")
    expectGridRows(result, rows)
    cy.reload()
    cy.getEditorTabByTitle(notebook).should("have.attr", "active")
    cy.getByDataHook("notebook-preview").should("be.visible")
    expectGridRows(result, rows)
    cy.then(() => expect(sent, "original editor read only").to.have.length(1))
  })

  it("restores a run cell's grid after a far scroll round-trip and after a reload", () => {
    cy.useSqlOverHttp()
    const executions = []
    cy.intercept("GET", "**/exec?*", (req) => {
      if (
        new URL(req.url).searchParams.get("query")?.replace(/;$/, "") ===
        PROBE_SQL
      ) {
        executions.push(req.url)
        req.alias = "probeExecution"
      }
    })
    // Given the browser is paired to the bridge
    loginAndVisitDeepLink()
    cy.getByDataHook("mcp-pair-consent-connect").click()
    waitForPaired()

    // Given a notebook whose run cell (the probe) is followed by a tall stack
    // of filler cells — enough to push the probe past the ±3-viewport retain
    // band when scrolled to the bottom. Built and run in the background over
    // the bridge.
    callTool("create_notebook", { label: NOTEBOOK_LABEL }).then((created) => {
      callTool("get_notebook_state", { buffer_id: created.bufferId })
      callTool("add_cell", {
        buffer_id: created.bufferId,
        sql: PROBE_SQL,
        after_cell_id: null,
        run: true,
        type: "sql",
      }).then((result) => {
        probeCellId = result.cellId
      })
      for (let i = 0; i < FILLER_CELL_COUNT; i++) {
        callTool("add_cell", {
          buffer_id: created.bufferId,
          sql: `select ${i}`,
          after_cell_id: null,
          run: false,
          type: "sql",
        })
      }
    })

    cy.wait("@probeExecution").its("response.statusCode").should("equal", 200)
    cy.then(() => expect(executions).to.have.length(1))

    // Given the notebook is opened — the open reveals the agent's LAST-touched
    // cell (the bottom filler), so the probe starts beyond the retain band
    cy.getByDataHook("agent-changes-view", { timeout: 10000 }).click()
    cy.get(".chrome-tab[active]").should(
      "have.attr",
      "data-tab-title",
      NOTEBOOK_LABEL,
    )

    // When the probe is scrolled into view
    cy.get("[data-cell-id]", { timeout: 10000 }).first().scrollIntoView()
    // Then its grid hydrates on demand from the persisted snapshot
    probeGridCell({ timeout: 10000 }).should("be.visible")

    // When the user scrolls far past the retain band
    cy.get("[data-cell-id]").last().scrollIntoView()
    // Then the grid leaves the mounted result area
    probeGridCell({ timeout: 10000 }).should("not.exist")

    // When the user scrolls back to the probe
    cy.get("[data-cell-id]").first().scrollIntoView()
    // Then the same grid re-hydrates — not a stuck shimmer
    probeGridCell({ timeout: 10000 }).should("be.visible")

    // When the page reloads (the notebook stays the active tab)
    cy.reload()
    // Then the notebook reopens and its run cell restores the grid from the
    // snapshot once scrolled back into the band (the reload lands on the
    // persisted focused cell)
    cy.get(".chrome-tab[active]", { timeout: 10000 }).should(
      "have.attr",
      "data-tab-title",
      NOTEBOOK_LABEL,
    )
    cy.get("[data-cell-id]", { timeout: 15000 }).first().scrollIntoView()
    probeGridCell({ timeout: 15000 }).should("be.visible")
    cy.then(() => expect(executions).to.have.length(1))
  })
})
