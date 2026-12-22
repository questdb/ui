/// <reference types="cypress" />

const contextPath = process.env.QDB_HTTP_CONTEXT_WEB_CONSOLE || ""
const baseUrl =
  Cypress.config("baseUrl") || `http://localhost:9999${contextPath}`

const { ctrlOrCmd } = require("../utils")
const { seedConsoleStorage } = require("../utils/consoleStorage")

const SQL = "select x, x * 2 doubled from long_sequence(5)"

const notebook = {
  label: "Dashboard",
  notebookViewState: {
    cells: [
      { id: "query", position: 0, value: SQL, paneView: "editor_result" },
      {
        id: "notes",
        position: 1,
        type: "markdown",
        value: "## Notes",
      },
    ],
  },
}

const queryCell = () => cy.get('[data-notebook-cell][data-cell-id="query"]')

const resultPaneHeight = () =>
  queryCell()
    .find('[data-hook="notebook-cell-result-pane"]')
    .then(($pane) => Math.round($pane[0].getBoundingClientRect().height))

const loadNotebookWithResult = () => {
  cy.loadConsoleWithAuth(false, {}, { buffers: [notebook] })
  queryCell().find('[aria-label="Run cell"]').click()
  queryCell()
    .find('[data-hook="success-notification"]', { timeout: 20000 })
    .should("be.visible")
}

const reloadNotebook = () => {
  cy.reload()
  cy.getByDataHook("notebook-toolbar", { timeout: 20000 }).should("be.visible")
}

describe("notebook Preview", () => {
  it("shows the SQL read-only, keeps the result height and remembers the mode", () => {
    // Given a notebook with a result in Edit
    loadNotebookWithResult()
    resultPaneHeight().then((editHeight) => {
      // When the user switches to Preview
      cy.getByDataHook("notebook-preview").click()

      // Then the SQL is read-only text and the result keeps its height
      queryCell().find(".monaco-editor").should("not.exist")
      queryCell()
        .find('[data-hook="notebook-cell-sql"]')
        .should("contain.text", "long_sequence")
      resultPaneHeight().should("eq", editHeight)
    })

    // And the grid shows its rows without the status line above them
    queryCell().find('[data-hook="success-notification"]').should("not.exist")
    queryCell().find('[data-hook="grid-row"]').should("have.length", 5)

    // And the editing controls are gone
    cy.get('[aria-label="Run cell"]').should("not.exist")
    cy.contains("button", "Variables").should("not.exist")
    cy.contains("Add Cell").should("not.exist")

    // And the notebook opens in Preview after a reload
    reloadNotebook()
    cy.getByDataHook("notebook-edit").should("be.visible")

    // When the user goes back to Edit
    cy.getByDataHook("notebook-edit").click()

    // Then the SQL editor is back
    queryCell().find(".monaco-editor").should("be.visible")
  })

  it("copies the SQL of a cell from its header", () => {
    // Given a notebook in Preview
    loadNotebookWithResult()
    cy.getByDataHook("notebook-preview").click()
    cy.window().then((win) =>
      cy
        .stub(win.navigator.clipboard, "writeText")
        .as("clipboardWrite")
        .resolves(),
    )

    // When the user hovers the query cell and copies its SQL
    queryCell().realHover()
    queryCell()
      .find('[data-hook="notebook-preview-copy-sql"]')
      .should("be.visible")
      .click()

    // Then the clipboard holds the cell's SQL
    cy.get("@clipboardWrite").should("have.been.calledOnceWith", SQL)
  })

  it("maximizes a cell from its header", () => {
    // Given a notebook in Preview
    loadNotebookWithResult()
    cy.getByDataHook("notebook-preview").click()

    // When the user hovers the query cell and maximizes it
    queryCell().realHover()
    queryCell().find('[aria-label="Maximize"]').should("be.visible").click()

    // Then only that cell is shown, until it is restored
    cy.get("[data-notebook-cell]").should("have.length", 1)
    queryCell().find('[aria-label="Restore"]').click({ force: true })
    cy.get("[data-notebook-cell]").should("have.length", 2)
  })

  it("keeps a grid where the user scrolled it when the mode switches", () => {
    // Given a notebook with a long result, scrolled down in Edit
    cy.loadConsoleWithAuth(
      false,
      {},
      {
        buffers: [
          {
            label: "Rows",
            notebookViewState: {
              cells: [
                {
                  id: "rows",
                  position: 0,
                  value: "select x from long_sequence(500)",
                  bottomHeight: 300,
                  bottomResized: true,
                },
              ],
            },
          },
        ],
      },
    )
    const rowsCell = () => cy.get('[data-notebook-cell][data-cell-id="rows"]')
    const gridViewport = () => rowsCell().find('[data-hook="grid-viewport"]')
    const scrolledTo = (top) =>
      gridViewport().should(($viewport) =>
        expect($viewport[0].scrollTop).to.be.closeTo(top, 2),
      )
    rowsCell().find('[aria-label="Run cell"]').click()
    rowsCell()
      .find('[data-hook="grid-row"]', { timeout: 20000 })
      .should("exist")
    gridViewport().scrollTo(0, 3000)
    scrolledTo(3000)

    // When the user switches to Preview
    cy.getByDataHook("notebook-preview").click()

    // Then the grid is where it was
    scrolledTo(3000)

    // When the user focuses the grid, scrolls, and goes back to Edit
    rowsCell().find('[data-hook="notebook-preview-cell-header"]').click()
    gridViewport().scrollTo(0, 1500)
    cy.getByDataHook("notebook-edit").click()

    // Then the grid is where they left it
    scrolledTo(1500)
  })

  it("routes wheel scrolling to the notebook until a Preview cell is focused", () => {
    const sql = [
      ...Array.from({ length: 40 }, (_, i) => `-- Comment ${i}`),
      "select x from long_sequence(500)",
    ].join("\n")
    cy.loadConsoleWithAuth(
      false,
      {},
      {
        buffers: [
          {
            label: "Scrollable dashboard",
            notebookViewState: {
              settings: { layoutMode: "grid" },
              cells: [
                {
                  id: "query",
                  position: 0,
                  value: sql,
                  paneView: "editor_result",
                  topHeight: 140,
                  topResized: true,
                  bottomHeight: 240,
                  bottomResized: true,
                },
                ...Array.from({ length: 8 }, (_, i) => ({
                  id: `extra-${i}`,
                  position: i + 1,
                  value: "select 1",
                })),
              ],
            },
          },
        ],
      },
    )
    const notebookScroll = () => cy.get("#notebook-scroll-container")
    const sqlPane = () => queryCell().find('[data-hook="notebook-cell-sql"]')
    const results = () => queryCell().find('[data-hook="grid-viewport"]')
    // Don't let Cypress scroll the notebook to center a pane before the wheel.
    const wheelDown = { deltaY: 120, position: "center", scrollBehavior: false }

    queryCell().find('[aria-label="Run cell"]').click()
    queryCell().find('[data-hook="grid-row"]').should("exist")
    cy.getByDataHook("notebook-preview").click()

    // Wheel over either unselected pane moves the notebook, not the pane.
    for (const pane of [sqlPane, results]) {
      notebookScroll().scrollTo("top")
      pane().should(($pane) => {
        const node = $pane[0]
        expect(node.scrollHeight).to.be.greaterThan(node.clientHeight)
        expect(node.scrollTop).to.equal(0)
      })
      pane().realMouseWheel(wheelDown)
      notebookScroll().should(($outer) => {
        expect($outer[0].scrollTop).to.be.greaterThan(0)
      })
      pane().should("have.prop", "scrollTop", 0)
    }

    // Clicking the cell gives wheel scrolling to the SQL and results.
    notebookScroll().scrollTo("top")
    sqlPane().click({ scrollBehavior: false })
    for (const pane of [sqlPane, results]) {
      pane().realMouseWheel(wheelDown)
      pane().should(($pane) => {
        expect($pane[0].scrollTop).to.be.greaterThan(0)
      })
      notebookScroll().should("have.prop", "scrollTop", 0)
    }

    cy.realPress("Escape")
    results().then(($results) => {
      const innerTop = $results[0].scrollTop
      results().realMouseWheel(wheelDown)
      notebookScroll().should(($outer) => {
        expect($outer[0].scrollTop).to.be.greaterThan(0)
      })
      results().should("have.prop", "scrollTop", innerTop)
    })

    // In Fullscreen, the same Escape first releases the cell, then exits.
    cy.getByDataHook("notebook-fullscreen").click()
    notebookScroll().scrollTo("top")
    sqlPane()
      .click({ scrollBehavior: false })
      .should("have.css", "overflow", "auto")
    cy.realPress("Escape")
    sqlPane().should("have.css", "overflow", "hidden")
    cy.get("#footer").should("not.be.visible")
    cy.realPress("Escape")
    cy.get("#footer").should("be.visible")
  })

  it("zooms a chart by dragging a range and resets it from the header or by double-click", () => {
    // Given a notebook with a chart cell, in Preview
    cy.loadConsoleWithAuth(
      false,
      {},
      {
        buffers: [
          {
            label: "Chart",
            notebookViewState: {
              cells: [
                { id: "query", position: 0, value: SQL },
                {
                  id: "chart",
                  position: 1,
                  mode: "draw",
                  paneView: "result",
                  value:
                    "SELECT timestamp_sequence(0, 1000000) ts, x v FROM long_sequence(500)",
                  chartConfig: {
                    xColumn: "ts",
                    queries: [{ type: "line", yColumns: ["v"] }],
                  },
                },
              ],
            },
          },
        ],
      },
    )
    const chartCell = () => cy.get('[data-notebook-cell][data-cell-id="chart"]')
    const canvas = () =>
      chartCell().find('[data-hook="draw-canvas"] canvas', { timeout: 20000 })
    const resetButton = () =>
      chartCell().find('[data-hook="notebook-preview-reset-zoom"]')
    const tooltip = () => cy.get(".qdb-chart-tooltip")
    const dragRange = ({ whileDragging = () => {} } = {}) =>
      canvas().then(($canvas) => {
        const { width, height } = $canvas[0].getBoundingClientRect()
        const y = height / 2
        cy.wrap($canvas).realMouseMove(width * 0.3, y)
        tooltip().should("be.visible")
        cy.wrap($canvas).realMouseDown({ x: width * 0.3, y })
        cy.wrap($canvas).realMouseMove(width * 0.6, y)
        whileDragging()
        cy.wrap($canvas).realMouseUp({ x: width * 0.6, y })
      })
    cy.getByDataHook("notebook-preview").click()
    canvas().should("be.visible")
    resetButton().should("not.exist")

    // When the user drags a range on the chart
    // Then the tooltip hides while the range is selected
    dragRange({ whileDragging: () => tooltip().should("not.be.visible") })

    // And the chart is zoomed, and the header resets it
    chartCell().realHover()
    resetButton().should("be.visible").click()
    resetButton().should("not.exist")

    // When the user zooms again and double-clicks the chart
    dragRange()
    resetButton().should("exist")
    canvas().then(($canvas) => {
      const { width, height } = $canvas[0].getBoundingClientRect()
      cy.wrap($canvas).dblclick(width / 2, height / 2)
    })

    // Then the zoom is reset
    resetButton().should("not.exist")
  })
})

describe("notebook Fullscreen", () => {
  const consoleChromeHidden = () => {
    cy.get("#footer").should("not.be.visible")
    cy.getEditorTabByTitle("Dashboard").should("not.be.visible")
  }
  const consoleChromeShown = () => {
    cy.get("#footer").should("be.visible")
    cy.getEditorTabByTitle("Dashboard").should("be.visible")
  }

  it("hides the console around the notebook until Escape", () => {
    // Given a notebook whose query cell has the focus
    loadNotebookWithResult()

    // When the user enters Fullscreen
    cy.getByDataHook("notebook-fullscreen").click()

    // Then only the notebook is shown, also after a reload
    consoleChromeHidden()
    reloadNotebook()
    consoleChromeHidden()

    // When the user presses Escape
    cy.realPress("Escape")

    // Then the focused cell lets go first, and Fullscreen stays
    consoleChromeHidden()

    // When the user presses Escape again
    cy.realPress("Escape")

    // Then the console is back
    consoleChromeShown()
  })

  it("ends when the user opens a panel", () => {
    // Given a notebook in Fullscreen
    loadNotebookWithResult()
    cy.getByDataHook("notebook-fullscreen").click()
    consoleChromeHidden()

    // When the user opens the search panel
    cy.get("body").type(`${ctrlOrCmd}{shift}f`)

    // Then the console and the panel are shown
    consoleChromeShown()
    cy.get('[placeholder="Search in tabs..."]').should("be.visible")
  })

  it("opens a linked example in Fullscreen", () => {
    // Given a deployment with an example dashboard
    cy.intercept("GET", "**/assets/console-configuration.json*", {
      ctaBanner: false,
      readOnly: false,
      exampleDashboards: [
        { id: "linked", title: "Linked dashboard", path: "assets/link.json" },
      ],
    })
    cy.intercept("GET", "**/assets/link.json", {
      formatName: "dexie",
      data: {
        databaseVersion: 9,
        data: [
          {
            tableName: "buffers",
            rows: [
              {
                label: "Linked dashboard",
                value: "",
                position: 0,
                notebookViewState: {
                  cells: [{ id: "intro", type: "markdown", value: "# Intro" }],
                },
              },
            ],
          },
        ],
      },
    })

    // When a visitor follows a link that asks for Fullscreen
    let seeded
    cy.loginWithApi().then((credentials) => {
      cy.handleStorageAndVisit(
        `${baseUrl}/?templateId=linked&fullscreen=true&keep=yes`,
        true,
        { ...credentials, "tabs.panel.exampleAutoOpened": "true" },
        (win) => {
          win.sessionStorage.clear()
          win.sessionStorage.setItem("auth.login.method", "password")
          seeded = seedConsoleStorage(win, {
            buffers: [{ label: "My SQL", value: "select 42" }],
            activeBufferId: 1,
          })
        },
      )
    })
    cy.then(() => seeded)

    // Then the dashboard fills the browser tab and the link is consumed
    cy.getByDataHook("notebook-toolbar-name").should(
      "have.text",
      "Linked dashboard",
    )
    cy.get("#footer").should("not.be.visible")
    cy.location("search").should("eq", "?keep=yes")
  })
})
