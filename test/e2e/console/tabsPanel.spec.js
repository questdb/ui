/// <reference types="cypress" />

const ROW = '[data-hook="tabs-panel-row"]'
const baseUrl = Cypress.config("baseUrl")

const openTabsPanel = () => {
  cy.getByDataHook("tabs-panel-button").then(($btn) => {
    if ($btn.attr("data-selected") !== "true") {
      cy.wrap($btn).click()
    }
  })
  cy.getByDataHook("tabs-panel").should("be.visible")
}

const editors = () => cy.getByDataHook("tabs-panel-group-sql")
const notebooks = () => cy.getByDataHook("tabs-panel-group-notebook")

const openRow = (label) =>
  cy.get('[data-hook="tabs-panel-open-row"]').contains(ROW, label)

const closedRow = (label) =>
  cy.get('[data-hook="tabs-panel-closed-row"]').contains(ROW, label)

const chooseRowAction = (row, label) => {
  row.focus()
  cy.realPress(["Shift", "F10"])
  cy.contains('[role="menuitem"]', label).focus()
  cy.realPress("Enter")
}

const setViewMode = (mode) => {
  cy.getByDataHook(`tabs-panel-view-${mode}`).click()
  cy.getByDataHook(`tabs-panel-view-${mode}`).should(
    "have.attr",
    "aria-pressed",
    "true",
  )
}

const includeClosed = () => {
  cy.getByDataHook("tabs-panel-include-closed").then(($box) => {
    if (!$box.prop("checked")) cy.wrap($box).click({ force: true })
  })
  cy.getByDataHook("tabs-panel-include-closed").should("be.checked")
}

// A tab with persisted content, so closing it archives instead of deleting.
const createTab = (label, sql) => {
  cy.createTabWithContent(sql, label)
  cy.waitForActiveBufferValue(sql)
  cy.getEditorTabByTitle(label).should("have.attr", "active")
}

// Closes a tab with its X; `onScreen` is the tab active once the close has
// finished. The tab leaves the bar before that: the next tab comes on screen
// after it, and its editor takes keyboard focus, which would close a menu
// opened in between.
const closeFromTabBar = (label, onScreen = "SQL") => {
  cy.getEditorTabByTitle(label).find(".chrome-tab-close").click()
  cy.getEditorTabByTitle(label).should("not.exist")
  cy.getEditorTabByTitle(onScreen).should("have.attr", "active")
}

// The user's open tabs (not the AI diff tab) as [label, position] pairs read
// from IndexedDB, polled until they match: deletes compact the positions after
// the tab bar has updated.
const waitForOpenPositions = (expected) =>
  cy.window().then((win) => {
    const deadline = Date.now() + 8000
    const read = () =>
      new Cypress.Promise((resolve, reject) => {
        const request = win.indexedDB.open("web-console")
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const database = request.result
          const transaction = database.transaction("buffers", "readonly")
          const rows = transaction.objectStore("buffers").getAll()
          transaction.onerror = () => {
            database.close()
            reject(transaction.error)
          }
          transaction.oncomplete = () => {
            database.close()
            resolve(
              rows.result
                .filter((buffer) => !buffer.archived && !buffer.isPreviewBuffer)
                .sort((left, right) => left.position - right.position)
                .map((buffer) => [buffer.label, buffer.position]),
            )
          }
        }
      })
    const poll = () =>
      read().then((actual) => {
        if (JSON.stringify(actual) === JSON.stringify(expected)) return
        if (Date.now() >= deadline) {
          throw new Error(
            `Open tab positions ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
          )
        }
        return new Cypress.Promise((resolve) =>
          win.setTimeout(resolve, 50),
        ).then(poll)
      })
    return poll()
  })

const {
  installFakeWebSocket,
  TEST_BRIDGE_TOKEN,
  TEST_BRIDGE_URL,
} = require("../utils/mcpFakeWebSocket")

const mcpDeepLinkSuffix = () =>
  `?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}` +
  `&mcp-token=${encodeURIComponent(TEST_BRIDGE_TOKEN)}`

const waitForMcpPaired = () => {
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

// The text of a tool result, once it arrives.
const awaitMcpToolResult = (requestId) => {
  const resultOf = (win) =>
    win.__mcpFakeWS
      .framesOfType("tool_result")
      .find((frame) => frame.requestId === requestId)
  cy.window({ timeout: 10000 }).should((win) => {
    expect(resultOf(win), `result for ${requestId}`).to.exist
  })
  return cy.window().then((win) => {
    const result = resultOf(win)
    expect(result.isError, `tool ${requestId} errored`).to.not.equal(true)
    return result.content[0].text
  })
}

// Delete of an open tab asks first: confirm it in the dialog.
const confirmDeleteTab = (label) => {
  cy.getByDataHook("tabs-panel-delete-dialog").should(
    "contain",
    `Delete "${label}"?`,
  )
  cy.getByDataHook("tabs-panel-delete-confirm").click()
}

// Close, Reopen and Delete accept one click per 500 ms across every row
// (ROW_ACTION_CLICK_WINDOW_MS), so a double-click acts once. noteRowAction
// records when the last accepted action was seen to take effect, which is
// after the app accepted it; afterRowActionWindow waits out what is left of
// that window before the next action.
const ROW_ACTION_CLICK_WINDOW_MS = 500
let lastRowActionAt = -Infinity
const noteRowAction = () =>
  cy.then(() => {
    lastRowActionAt = Date.now()
  })
const afterRowActionWindow = () =>
  cy.then(() => {
    const left = lastRowActionAt + ROW_ACTION_CLICK_WINDOW_MS + 50 - Date.now()
    if (left > 0) cy.wait(left)
  })

const closeFromPanel = (label) => {
  openRow(label).find('[data-hook="tabs-panel-close"]').click()
  cy.getEditorTabByTitle(label).should("not.exist")
  noteRowAction()
}

// A person's double-click: two clicks on the same spot, slow enough for the
// list to re-render between them, so the second one lands on the row that
// slid up under the pointer. Cypress' dblclick() sends both clicks at once.
const doubleClickLikeAPerson = (target) => {
  target().realClick()
  cy.wait(150)
  target().realClick()
}

const LONG_SQL = Array.from({ length: 300 }, (_, i) => `select ${i + 1};`).join(
  "\n",
)

// Retried until they match: the panel reorders at once, the tab bar once
// the new positions are read back from IndexedDB.
const expectTabTitles = (expected) =>
  cy.get(".chrome-tab").should(($tabs) => {
    expect(
      [...$tabs].map((tab) => tab.getAttribute("data-tab-title")),
    ).to.deep.equal(expected)
  })

describe("tabs panel", () => {
  beforeEach(() => {
    cy.loadConsoleWithAuth()
    cy.getEditorContent().should("be.visible")
    openTabsPanel()
  })

  it("finds a tab by title and opens it in the editor with the keyboard", () => {
    createTab("Trades Alpha", "select 'trades';")
    createTab("Prices", "select 'prices';")

    cy.getByDataHook("tabs-panel-filter").type("trades")
    openRow("Prices").should("not.exist")
    cy.realPress("ArrowDown")
    openRow("Trades Alpha").should("have.focus")
    cy.realPress("Enter")

    cy.getEditorTabByTitle("Trades Alpha").should("have.attr", "active")
    cy.waitForActiveBufferValue("select 'trades';")
  })

  it("hides closed tabs until asked, then lists them after the open ones, newest first", () => {
    // Given Alpha and Beta closed in that order, Gamma open
    createTab("Alpha", "select 1;")
    createTab("Beta", "select 2;")
    createTab("Gamma", "select 3;")
    closeFromPanel("Alpha")
    afterRowActionWindow()
    closeFromPanel("Beta")

    // Then closed tabs are not listed by default
    editors().find(ROW).should("have.length", 2)
    editors()
      .find('[data-hook="tabs-panel-section-count"]')
      .should("have.text", "2")
    cy.get('[data-hook="tabs-panel-closed-row"]').should("not.exist")

    // When the user includes closed tabs
    includeClosed()

    // Then they follow the open tabs, most recently closed first, with their age
    editors()
      .find('[data-hook="tabs-panel-section-count"]')
      .should("have.text", "2 open · 2 closed")
    editors()
      .find(ROW)
      .then(($rows) => {
        const labels = [...$rows].map((row) => row.textContent)
        expect(labels[0]).to.contain("SQL")
        expect(labels[1]).to.contain("Gamma")
        expect(labels[2]).to.contain("Beta")
        expect(labels[3]).to.contain("Alpha")
      })
    closedRow("Beta").should("contain", "ago")

    // And the choice survives a reload
    cy.reload()
    cy.getEditorContent().should("be.visible")
    openTabsPanel()
    cy.getByDataHook("tabs-panel-include-closed").should("be.checked")
    closedRow("Alpha").should("be.visible")
    cy.getEditorTabByTitle("Alpha").should("not.exist")
  })

  it("keeps the last open tab", () => {
    // Given a second tab with content
    createTab("Alpha", "select 1;")

    // When the user closes it from the panel
    closeFromPanel("Alpha")

    // Then the remaining tab cannot be closed or deleted
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
    openRow("SQL").find('[data-hook="tabs-panel-close"]').should("be.disabled")
    openRow("SQL").find('[data-hook="tabs-panel-delete"]').should("be.disabled")
  })

  it("previews a closed tab read-only and closes the preview", () => {
    // Given a closed tab
    createTab("Alpha", "alpha_query;")
    closeFromPanel("Alpha")
    includeClosed()

    // When the user clicks its row
    closedRow("Alpha").click()

    // Then it opens as a read-only preview
    cy.getByDataHook("tab-preview-bar").should("be.visible")
    cy.getEditorTabByTitle("Alpha")
      .should("have.class", "temporary-tab")
      .should("have.attr", "active")
    cy.getEditor().should("contain", "alpha_query")

    // When the user closes the preview
    cy.getByDataHook("tab-preview-close").click()

    // Then the tab is still closed and the open tab is shown again
    cy.getByDataHook("tab-preview-bar").should("not.exist")
    cy.getEditorTabByTitle("Alpha").should("not.exist")
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
    closedRow("Alpha").should("be.visible")
  })

  it("always lists the previewed tab, even with closed tabs hidden", () => {
    // Given a closed tab previewed from search
    createTab("Alpha", "alpha_query;")
    closeFromPanel("Alpha")
    cy.openSearchPanel()
    cy.searchFor("alpha_query")
    cy.getSearchResults().contains("alpha_query").click()
    cy.getEditorTabByTitle("Alpha").should("have.class", "temporary-tab")

    // Then the panel shows it in its folder
    openTabsPanel()
    cy.getByDataHook("tabs-panel-include-closed").should("not.be.checked")
    closedRow("Alpha").should("be.visible")
  })

  it("keeps a previewed tab open from the preview bar", () => {
    // Given a previewed closed tab
    createTab("Alpha", "alpha_query;")
    closeFromPanel("Alpha")
    includeClosed()
    closedRow("Alpha").click()
    cy.getByDataHook("tab-preview-bar").should("be.visible")

    // When the user keeps it open
    cy.getByDataHook("tab-preview-keep-open").click()

    // Then it is a regular open tab again
    cy.getByDataHook("tab-preview-bar").should("not.exist")
    cy.getEditorTabByTitle("Alpha")
      .should("not.have.class", "temporary-tab")
      .should("have.attr", "active")
    openRow("Alpha").should("be.visible")
    cy.get('[data-hook="tabs-panel-closed-row"]').should("not.exist")
  })

  it("reopens a closed tab as the last open tab", () => {
    // Given two extra tabs, the first one closed
    createTab("Alpha", "select 1;")
    createTab("Beta", "select 2;")
    closeFromPanel("Alpha")
    includeClosed()

    // When the user reopens it from its row, past the double-click window
    afterRowActionWindow()
    closedRow("Alpha").find('[data-hook="tabs-panel-reopen"]').click()

    // Then it is active and placed after the other open tabs
    cy.getEditorTabByTitle("Alpha")
      .should("not.have.class", "temporary-tab")
      .should("have.attr", "active")
    cy.getEditorTabs().last().should("have.attr", "data-tab-title", "Alpha")
    cy.get('[data-hook="tabs-panel-open-row"]')
      .last()
      .should("contain", "Alpha")
    cy.get('[data-hook="tabs-panel-closed-row"]').should("not.exist")
  })

  it("deletes open and closed tabs from their rows, and a new tab still lands last", () => {
    // Given one closed tab and three extra open tabs
    createTab("Alpha", "select 1;")
    closeFromPanel("Alpha")
    createTab("Beta", "select 2;")
    createTab("Gamma", "select 3;")
    createTab("Delta", "select 4;")
    includeClosed()

    // When the user deletes the closed tab
    closedRow("Alpha").find('[data-hook="tabs-panel-delete"]').click()

    // Then it is gone for good
    cy.get('[data-hook="tabs-panel-closed-row"]').should("not.exist")
    noteRowAction()

    // When the user deletes two open tabs in the middle, confirming each
    afterRowActionWindow()
    openRow("Beta").find('[data-hook="tabs-panel-delete"]').click()
    confirmDeleteTab("Beta")
    cy.getEditorTabByTitle("Beta").should("not.exist")
    noteRowAction()
    afterRowActionWindow()
    openRow("Gamma").find('[data-hook="tabs-panel-delete"]').click()
    confirmDeleteTab("Gamma")

    // Then they are gone from the tab bar and are not listed as closed
    cy.getEditorTabByTitle("Gamma").should("not.exist")
    editors()
      .find('[data-hook="tabs-panel-section-count"]')
      .should("have.text", "2 open · 0 closed")

    // And the remaining open tabs keep contiguous positions
    waitForOpenPositions([
      ["SQL", 0],
      ["Delta", 1],
    ])

    // And a new tab is appended, not inserted into a gap
    cy.addEditorTab()
    cy.getEditorTabs().should("have.length", 3)
    cy.getEditorTabs().last().should("have.attr", "data-tab-title", "SQL 1")
  })

  it("keeps keyboard focus in the panel when a tab is closed or deleted", () => {
    // Given three editor tabs, the last one active
    createTab("Alpha", "select 1;")
    createTab("Beta", "select 2;")

    // When a keyboard user closes another tab from its row
    chooseRowAction(openRow("Alpha"), "Close tab")
    cy.getEditorTabByTitle("Alpha").should("not.exist")
    noteRowAction()

    // Then focus stays in the panel, on a neighbouring row, and typing does
    // not reach the active tab's SQL
    cy.focused().should("have.attr", "data-hook", "tabs-panel-row")
    cy.focused().closest('[data-hook="tabs-panel"]').should("exist")
    cy.realType("x")
    cy.waitForActiveBufferValue("select 2;")

    // When the user deletes the active tab from its row, and confirms with
    // the keyboard (the dialog opens on Keep)
    afterRowActionWindow()
    chooseRowAction(openRow("Beta"), "Delete tab")
    cy.getByDataHook("tabs-panel-delete-dismiss").should("have.focus")
    cy.realPress("Tab")
    cy.getByDataHook("tabs-panel-delete-confirm").should("have.focus")
    cy.realPress("Enter")
    cy.getEditorTabByTitle("Beta").should("not.exist")

    // Then the panel keeps focus while another tab becomes active
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
    cy.focused().should("have.attr", "data-hook", "tabs-panel-row")
  })

  it("ignores the second click of a double-click on Delete", () => {
    // Given two closed tabs
    createTab("Alpha", "select 1;")
    createTab("Beta", "select 2;")
    closeFromPanel("Alpha")
    afterRowActionWindow()
    closeFromPanel("Beta")
    includeClosed()
    cy.get('[data-hook="tabs-panel-closed-row"]').should("have.length", 2)
    afterRowActionWindow()

    // When the user double-clicks Delete on the first closed row
    doubleClickLikeAPerson(() =>
      cy
        .get('[data-hook="tabs-panel-closed-row"]')
        .first()
        .find('[data-hook="tabs-panel-delete"]'),
    )

    // Then only that tab is deleted; the row that slid up is untouched
    cy.get('[data-hook="tabs-panel-closed-row"]').should("have.length", 1)
    closedRow("Alpha").should("be.visible")
    cy.wait(700)
    cy.get('[data-hook="tabs-panel-closed-row"]').should("have.length", 1)
  })

  it("ignores the second click of a double-click on Close", () => {
    // Given three extra open tabs
    createTab("Alpha", "select 1;")
    createTab("Beta", "select 2;")
    createTab("Gamma", "select 3;")
    cy.get(`[data-hook="tabs-panel-open-row"] ${ROW}`).should(($rows) => {
      expect([...$rows].map((row) => row.textContent)).to.deep.equal([
        "SQL",
        "Alpha",
        "Beta",
        "Gamma",
      ])
    })

    // When the user double-clicks Close on Alpha's row (the second open row)
    doubleClickLikeAPerson(() =>
      cy
        .get('[data-hook="tabs-panel-open-row"]')
        .eq(1)
        .find('[data-hook="tabs-panel-close"]'),
    )

    // Then only Alpha is closed; Beta, which slid up under the pointer, stays
    cy.getEditorTabByTitle("Alpha").should("not.exist")
    cy.wait(700)
    cy.getEditorTabByTitle("Beta").should("exist")
    openRow("Beta").should("be.visible")
  })

  it("keeps a double-clicked row under the pointer in a long list", () => {
    // Given more tabs than fit in the panel, the first one active
    const buffers = Array.from({ length: 60 }, (_, index) => ({
      label: `Tab ${index + 1}`,
      value: `select ${index + 1}`,
    }))
    cy.loadConsoleWithAuth(
      false,
      { "tabs.panel.viewMode": "list" },
      { buffers, activeBufferId: 1 },
    )
    openTabsPanel()
    openRow("Tab 20").should("be.visible")

    // When the user double-clicks a row well below the middle of the list,
    // both clicks on the same screen point
    openRow("Tab 20").then(($row) => {
      const rect = $row[0].getBoundingClientRect()
      const x = Math.round(rect.left + 60)
      const y = Math.round(rect.top + rect.height / 2)
      cy.get("body").realClick({ x, y, scrollBehavior: false })
      cy.wait(150)
      cy.get("body").realClick({ x, y, scrollBehavior: false })
    })

    // Then the double-clicked tab is the active one
    cy.getEditorTabByTitle("Tab 20").should("have.attr", "active")
    openRow("Tab 20").should("have.attr", "data-active", "true")
  })

  it("moves keyboard focus past the content of a previewed tab", () => {
    // Given a previewed closed tab, with focus on the preview bar's Close
    createTab("Alpha", "alpha_query;")
    closeFromPanel("Alpha")
    includeClosed()
    closedRow("Alpha").click()
    cy.getByDataHook("tab-preview-close").focus()

    // When the user presses Tab
    cy.realPress("Tab")

    // Then focus skips the read-only content and lands on a visible control
    cy.focused().should(($focused) => {
      expect($focused[0].tagName).not.to.equal("BODY")
      expect($focused.closest('[data-hook="read-only-guard"]')).to.have.length(
        0,
      )
    })

    // When the user presses Shift+Tab
    cy.realPress(["Shift", "Tab"])

    // Then focus skips the content again, back to Close
    cy.focused().should("have.attr", "data-hook", "tab-preview-close")
  })

  it("scrolls a long previewed tab with the mouse wheel", () => {
    // Given a previewed closed tab longer than the editor
    createTab("Long", LONG_SQL)
    closeFromPanel("Long")
    includeClosed()
    closedRow("Long").click()
    cy.getByDataHook("read-only-overlay").should("exist")
    cy.window().then((win) =>
      expect(win.monaco.editor.getEditors()[0].getScrollTop()).to.equal(0),
    )

    // When the user scrolls over the read-only content
    cy.getByDataHook("read-only-overlay").realMouseWheel({
      deltaY: 400,
      position: "center",
    })

    // Then the editor scrolls
    cy.window().should((win) =>
      expect(
        win.monaco.editor.getEditors()[0].getScrollTop(),
      ).to.be.greaterThan(0),
    )
  })

  it("updates the tab bar after dragging a tab in the List view", () => {
    createTab("Alpha", "select 1;")
    createTab("Beta", "select 2;")
    setViewMode("list")
    cy.getByDataHook("tabs-panel-sort").click()
    cy.getByDataHook("tabs-panel-sort-tab-bar").click()
    expectTabTitles(["SQL", "Alpha", "Beta"])

    openRow("Alpha").then(($alpha) => {
      const { left, top, width, height } = $alpha[0].getBoundingClientRect()
      const x = left + width / 2
      const y = top + height / 2
      openRow("Beta").realMouseDown({ scrollBehavior: false })
      cy.get("body").realMouseMove(x, y, {
        position: "topLeft",
        keepMouseDownButton: "left",
        scrollBehavior: false,
      })
      cy.get("body").realMouseUp({ x, y, scrollBehavior: false })
    })

    expectTabTitles(["SQL", "Beta", "Alpha"])
  })
})

describe("tabs panel while a script runs", () => {
  beforeEach(() => {
    // The script's first statement is held at `/exec`, which carries the
    // console's SQL only over HTTP.
    cy.useSqlOverHttp()
    cy.loadConsoleWithAuth()
    cy.getEditorContent().should("be.visible")
    openTabsPanel()
  })

  it("keeps the editor read-only when the running tab is activated from its row", () => {
    // Given a script whose first statement is held in flight
    const script = "select 1;"
    createTab("Alpha", script)
    let release
    cy.intercept(
      { url: "**/exec*", query: { explain: "true" }, times: 1 },
      () =>
        new Cypress.Promise((resolve) => {
          release = resolve
        }),
    )
    const readOnly = () =>
      cy.window().then((win) => {
        const editor = win.monaco.editor.getEditors()[0]
        return editor.getOption(win.monaco.editor.EditorOption.readOnly)
      })
    cy.clickRunScript()
    cy.getByDataHook("button-cancel-script").should("be.visible")
    cy.wrap(null).should(() => expect(release).to.be.a("function"))
    readOnly().should("eq", true)

    // When the user clicks the running tab's own row
    setViewMode("list")
    openRow("Alpha").click()

    // Then the editor stays locked and typing does not change the script
    readOnly().should("eq", true)
    cy.getEditorContent().type("XYZ", { force: true })
    cy.window().then((win) => {
      expect(win.monaco.editor.getEditors()[0].getValue()).to.eq(script)
    })

    // And it unlocks once the script ends
    cy.then(() => release())
    cy.getByDataHook("button-cancel-script").should("not.exist")
    readOnly().should("eq", false)
    setViewMode("groups")
  })
})

describe("tabs panel closed notebook", () => {
  beforeEach(() => {
    cy.loadConsoleWithAuth(
      false,
      {},
      {
        buffers: [
          { label: "SQL", value: "select 1;" },
          {
            label: "Trades",
            value: "",
            archived: true,
            archivedAt: Date.now(),
            position: -1,
            notebookViewState: {
              cells: [
                {
                  id: "c1",
                  position: 0,
                  value: "select 'preview_marker'",
                  paneView: "editor",
                },
              ],
            },
          },
        ],
        activeBufferId: 1,
      },
    )
    cy.getEditorContent().should("be.visible")
    openTabsPanel()
    includeClosed()
  })

  it("previews it read-only, then keeps it open as a live notebook", () => {
    // When the user previews the closed notebook and types into its cell
    closedRow("Trades").click()
    cy.getByDataHook("tab-preview-bar").should("be.visible")
    cy.get("[data-notebook-cell]").should("contain", "preview_marker")
    cy.get("[data-notebook-cell]").first().realClick()
    cy.realType("XYZ")

    // Then the cell is unchanged
    cy.get("[data-notebook-cell]").should("not.contain", "XYZ")

    // When a keyboard user keeps it open
    cy.get("[data-notebook-root]").then(($previewed) => {
      cy.getByDataHook("tab-preview-keep-open").focus()
      cy.realPress("Enter")

      // Then the read-only layers are gone and the notebook is mounted again,
      // live
      cy.getByDataHook("tab-preview-bar").should("not.exist")
      cy.getByDataHook("read-only-guard").should("not.exist")
      cy.getByDataHook("read-only-overlay").should("not.exist")
      cy.wrap(null).should(() =>
        expect(Cypress.dom.isDetached($previewed[0])).to.equal(true),
      )
    })
    cy.get("[data-notebook-cell]").should("contain", "preview_marker")

    // And focus is on the notebook's tab, not lost on the page
    cy.focused()
      .should("have.class", "chrome-tab")
      .and("have.attr", "data-tab-title", "Trades")
  })

  it("keeps keyboard focus in the panel when it is reopened from its row", () => {
    // When a keyboard user reopens the closed notebook from its row
    chooseRowAction(closedRow("Trades"), "Reopen tab")

    // Then it is open and focus stays on a row of the panel
    cy.getEditorTabByTitle("Trades").should("have.attr", "active")
    openRow("Trades").should("be.visible")
    cy.focused()
      .should("have.attr", "data-hook", "tabs-panel-row")
      .closest('[data-hook="tabs-panel"]')
      .should("exist")
  })
})

describe("tabs panel example dashboards", () => {
  const consoleConfiguration = {
    ctaBanner: false,
    readOnly: false,
    exampleDashboards: [
      {
        id: "demo-trades",
        title: "Trades overview",
        path: "assets/examples/trades.json",
      },
      {
        id: "demo-weather",
        title: "Weather",
        path: "assets/examples/weather.json",
      },
    ],
  }

  const submitLogin = () => {
    cy.getByDataHook("auth-login").should("be.visible")
    cy.get("input[name='username']").type("admin")
    cy.get("input[type='password']").type("quest")
    cy.get("button[type='submit']").click()
  }

  const expectTradesResult = () => {
    cy.getByDataHook("notebook-edit").should("be.visible")
    cy.get("[data-notebook-root]")
      .find('[data-hook="grid-row"]')
      .should("have.length", 1)
      .find('[data-hook="grid-cell"]')
      .should(($cells) => {
        expect(
          [...$cells].map((cell) => cell.textContent.trim()),
        ).to.deep.equal(["example", "42"])
      })
  }

  // A load that shows the SQL editor without fetching the example has
  // already decided not to auto-open it.
  const reloadWithoutFetching = (alias) =>
    cy.get(`@${alias}.all`).then((requests) => {
      const before = requests.length
      cy.reload()
      cy.getEditorContent().should("be.visible")
      cy.get(`@${alias}.all`).should("have.length", before)
    })

  beforeEach(() => {
    cy.intercept(
      { method: "GET", url: `${baseUrl}/assets/console-configuration.json` },
      consoleConfiguration,
    ).as("getConsoleConfiguration")
    cy.readFile("test/e2e/fixtures/example-dashboard.json").then((body) => {
      cy.intercept(
        { method: "GET", url: `${baseUrl}/assets/examples/trades.json` },
        body,
      ).as("getTradesExample")
    })
    cy.intercept(
      { method: "GET", url: `${baseUrl}/assets/examples/weather.json` },
      { statusCode: 404, body: "" },
    )
    // Most tests here start from a visitor who has already seen the auto-opened
    // dashboard; the first-visit behaviour has its own test below.
    cy.loadConsoleWithAuth(false, { "tabs.panel.exampleAutoOpened": "true" })
    cy.getEditorContent().should("be.visible")
  })

  it("opens the first example dashboard on the very first visit, before any click", () => {
    // Cypress's bundled Electron fails to load Monaco's editor worker when the
    // first Monaco instance on the page is a notebook cell and the main SQL
    // editor mounts later. Chrome does not; ignore that one error here.
    cy.on("uncaught:exception", (err) =>
      err.message.includes("importScripts") ? false : undefined,
    )

    // Given a browser that has never held a tab and never auto-opened anything
    cy.handleStorageAndVisit(baseUrl, true, {})
    submitLogin()

    // Then the first example is active in Preview and its query has run
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")
    expectTradesResult()
    cy.getEditorTabs().should("have.length", 2)
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("have.attr", "data-active", "true")

    // When the visitor closes it and comes back
    cy.getEditorTabByTitle("Trades overview")
      .find(".chrome-tab-close")
      .click({ force: true })
    cy.getEditorTabByTitle("Trades overview").should("not.exist")
    cy.getEditorTabs().should("have.length", 1)
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
    cy.waitForActiveBufferValue("")
    reloadWithoutFetching("getTradesExample")

    // Then it does not open again on its own
    cy.getEditorTabs().should("have.length", 1)
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
  })

  it("shows a spinner while a first visitor's example loads", () => {
    cy.on("uncaught:exception", (err) =>
      err.message.includes("importScripts") ? false : undefined,
    )
    // Given a slow example file
    cy.readFile("test/e2e/fixtures/example-dashboard.json").then((body) => {
      cy.intercept(
        { method: "GET", url: `${baseUrl}/assets/examples/trades.json` },
        { body, delay: 2000 },
      ).as("getSlowTradesExample")
    })

    // When a first-time visitor loads the console and logs in
    cy.handleStorageAndVisit(baseUrl, true, {})
    submitLogin()

    // Then a spinner stands in for the console until the example opens
    cy.getByDataHook("example-dashboard-loading").should("be.visible")
    cy.wait("@getSlowTradesExample")
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")
    cy.getByDataHook("example-dashboard-loading").should("not.exist")
  })

  it("reports a failed first-visit example download and retries on reload", () => {
    // Given a temporary failure on the first request only
    cy.intercept(
      {
        method: "GET",
        url: `${baseUrl}/assets/examples/trades.json`,
        times: 1,
      },
      { statusCode: 404, body: "" },
    ).as("getMissingTradesExample")

    // When a first-time visitor loads the console
    cy.handleStorageAndVisit(baseUrl, true, {})
    cy.loginWithUserAndPassword()

    // Then the stored tab opens and the failure is reported
    cy.getEditorContent().should("be.visible")
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
    cy.get(".Toastify").should(
      "contain",
      'Could not open the example dashboard "Trades overview"',
    )

    // When the visitor reloads, the successful download opens the example.
    cy.reload()
    cy.wait("@getTradesExample")
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")
    expectTradesResult()
  })

  it("opens one copy when an example row is double-clicked while it loads", () => {
    // Given a slow example file
    cy.readFile("test/e2e/fixtures/example-dashboard.json").then((body) => {
      cy.intercept(
        { method: "GET", url: `${baseUrl}/assets/examples/trades.json` },
        { body, delay: 1500 },
      ).as("getSlowTradesExample")
    })

    // When the user double-clicks the example row
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .dblclick()

    // Then the row shows it is loading
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("have.attr", "aria-busy", "true")
      .find('[data-hook="loading-spinner"]')
      .should("be.visible")

    // And one notebook opens: the row stops loading once the one open,
    // its tab included, has finished
    cy.wait("@getSlowTradesExample")
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("not.have.attr", "aria-busy")
    cy.getEditorTabs().should("have.length", 2)
    cy.get("@getSlowTradesExample.all").should("have.length", 1)
  })

  it("does not show the release intro overlay when examples are configured", () => {
    // Given a first visit with no release intro state at all (the shared helper
    // normally seeds it as already seen; here the config alone must hide it)
    cy.handleStorageAndVisit(
      baseUrl,
      true,
      { "tabs.panel.exampleAutoOpened": "true" },
      (win) => {
        win.localStorage.removeItem("notebook.onboarding")
        win.localStorage.removeItem("releaseIntro.oss-10.3")
        win.localStorage.removeItem("releaseIntro.ent-5.0")
      },
    )
    cy.loginWithUserAndPassword()
    cy.getEditorContent().should("be.visible")

    // Then no release intro overlay appears, and the console is usable
    cy.getByDataHook("tabs-panel").should("be.visible")
    cy.getByDataHook("release-intro-overlay").should("not.exist")
  })

  it("opens the Tabs panel by default until a panel choice is stored, and a narrow window's hide is one", () => {
    // Given a visitor with no stored panel choice (the storage was cleared)
    // Then the Tabs panel is open without a click, because examples are
    // configured, and that default is not stored as the visitor's choice
    cy.getByDataHook("tabs-panel").should("be.visible")
    cy.getByDataHook("tabs-panel-button").should(
      "have.attr",
      "data-selected",
      "true",
    )
    cy.window().then((win) => {
      expect(win.localStorage.getItem("left.panel.state")).to.equal(null)
    })

    // When the visitor comes back without choosing a panel
    cy.reload()
    cy.getEditorContent().should("be.visible")

    // Then the default applies again
    cy.getByDataHook("tabs-panel").should("be.visible")

    // When a window of 1024px or less hides the panel, and the visitor comes
    // back on a wide window
    cy.viewport(1000, 1080)
    cy.getByDataHook("tabs-panel-button").should(
      "have.attr",
      "data-selected",
      "false",
    )
    cy.getByDataHook("tabs-panel").should("not.be.visible")
    cy.viewport(1920, 1080)
    cy.reload()
    cy.getEditorContent().should("be.visible")

    // Then the hide is kept as the visitor's choice of no panel
    cy.getByDataHook("tabs-panel-button").should(
      "have.attr",
      "data-selected",
      "false",
    )
    cy.getByDataHook("tabs-panel").should("not.be.visible")

    // When the user shows the schema panel and reloads
    cy.getByDataHook("tables-panel-button").click()
    cy.reload()
    cy.getEditorContent().should("be.visible")

    // Then their choice is kept
    cy.getByDataHook("tables-panel-button").should(
      "have.attr",
      "data-selected",
      "true",
    )
    cy.getByDataHook("tabs-panel").should("not.be.visible")
  })

  it("lists the examples first and opens one as a running notebook, once", () => {
    // Then the Examples folder is first
    cy.getByDataHook("tabs-panel")
      .find("section")
      .first()
      .should("have.attr", "data-hook", "tabs-panel-examples")
    cy.getByDataHook("tabs-panel-examples")
      .find('[data-hook="tabs-panel-section-count"]')
      .should("have.text", "2")
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("not.have.attr", "data-active")

    // When the user clicks an example
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .click()
    cy.wait("@getTradesExample")

    // Then a notebook tab named after the example opens and runs
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")
    expectTradesResult()

    // And the example row is the active one; no Notebooks folder appears
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("have.attr", "data-active", "true")
    cy.getByDataHook("tabs-panel-group-notebook").should("not.exist")
    cy.getByDataHook("tabs-panel-example-list")
      .find(ROW)
      .should("have.length", 2)

    // When the user switches away and clicks the example again
    cy.getEditorTabByTitle("SQL").find(".chrome-tab-drag-handle").click()
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("not.have.attr", "data-active")
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .click()

    // Then the existing notebook is activated instead of a second copy
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")
    cy.getEditorTabs().should("have.length", 2)

    // When the user closes the example's tab
    cy.getEditorTabByTitle("Trades overview")
      .find(".chrome-tab-close")
      .click({ force: true })

    // Then it is gone for good, not kept in history, and the row is plain again
    cy.getEditorTabByTitle("Trades overview").should("not.exist")
    cy.getByDataHook("tabs-panel-include-closed").click({ force: true })
    cy.get('[data-hook="tabs-panel-closed-row"]').should("not.exist")
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("not.have.attr", "data-active")
  })

  it("in List mode an open example is just a tab; a closed one is not listed", () => {
    // Given one example is open and another is not
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .click()
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")

    // When the user switches to List mode
    setViewMode("list")

    // Then there is no Example dashboards folder, the open example sits in
    // the Open folder, and the other example is nowhere
    cy.getByDataHook("tabs-panel-examples").should("not.exist")
    cy.getByDataHook("tabs-panel-open")
      .find(ROW)
      .then(($rows) => {
        expect([...$rows].map((row) => row.textContent)).to.deep.equal([
          "SQL",
          "Trades overview",
        ])
      })
    openRow("Trades overview").should("have.attr", "data-active", "true")
    cy.getByDataHook("tabs-panel").should("not.contain", "Weather")

    // When the example tab is closed from its row
    closeFromPanel("Trades overview")

    // Then it is gone from the panel entirely (deleted, not archived)
    cy.getByDataHook("tabs-panel").should("not.contain", "Trades overview")
    cy.getByDataHook("tabs-panel-closed").find(ROW).should("not.exist")

    // And back in Groups mode the example row is plain again
    setViewMode("groups")
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("not.have.attr", "data-active")
  })

  it("takes ownership in Edit before renaming an example", () => {
    // Given an open example
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .click()
    cy.wait("@getTradesExample")
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")

    // Entering Edit takes ownership, even before the title changes.
    cy.getByDataHook("notebook-edit").click()
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("not.have.attr", "data-active")
    cy.getByDataHook("tabs-panel-group-notebook")
      .contains(ROW, "Trades overview")
      .should("have.attr", "data-active", "true")

    // The renamed notebook stays under Notebooks.
    cy.getByDataHook("notebook-rename").click()
    cy.getByDataHook("notebook-rename-input").clear().type("My trades{enter}")
    cy.getEditorTabByTitle("My trades").should("have.attr", "active")
    cy.getByDataHook("tabs-panel-group-notebook").should(
      "have.attr",
      "aria-expanded",
      "true",
    )
    cy.getByDataHook("tabs-panel-group-notebook")
      .find(ROW)
      .should("have.length", 1)
      .should("contain", "My trades")
      .should("have.attr", "data-active", "true")

    // And closing it keeps it in history instead of deleting it
    cy.getEditorTabByTitle("My trades")
      .find(".chrome-tab-close")
      .click({ force: true })
    cy.getEditorTabByTitle("My trades").should("not.exist")
    cy.getByDataHook("tabs-panel-include-closed").click({ force: true })
    // Show the archived notebook even if the folder remounted collapsed.
    cy.getByDataHook("tabs-panel-group-notebook").then(($section) => {
      if ($section.attr("aria-expanded") === "false") {
        cy.wrap($section)
          .find('[data-hook="tabs-panel-section-toggle"]')
          .click()
      }
    })
    cy.get('[data-hook="tabs-panel-closed-row"]').should("contain", "My trades")

    // And the example opens a fresh copy again
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .click()
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")
  })

  it("decides the auto-open once: a visitor who already has tabs never gets it later", () => {
    // Given a returning visitor with their own tab and no auto-open decision yet
    cy.loadConsoleWithAuth(false, {}, { buffers: [{ value: "select 1;" }] })
    cy.getEditorContent().should("be.visible")

    // Then the example is not opened, and the decision is stored
    cy.window().should((win) => {
      expect(win.localStorage.getItem("tabs.panel.exampleAutoOpened")).to.eq(
        "true",
      )
    })
    cy.getEditorTabs().should("have.length", 1)

    // When the visitor empties the workspace and comes back
    cy.clearEditor()
    cy.waitForActiveBufferValue("")
    reloadWithoutFetching("getTradesExample")

    // Then the example still does not open on its own
    cy.getEditorTabs().should("have.length", 1)
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
  })

  it("lists an example notebook closed by an agent with the closed notebooks", () => {
    // Given an MCP client paired with the console and an open example notebook
    cy.loadConsoleWithAuth(
      false,
      {
        "tabs.panel.exampleAutoOpened": "true",
        "mcp:permissions": JSON.stringify({
          grantSchemaAccess: true,
          read: true,
          write: true,
        }),
      },
      {
        url: `${baseUrl}/${mcpDeepLinkSuffix()}`,
        onBeforeLoad: installFakeWebSocket,
      },
    )
    cy.getByDataHook("mcp-pair-consent-connect").click()
    waitForMcpPaired()
    openTabsPanel()
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .click()
    cy.getEditorTabByTitle("Trades overview").should("have.attr", "active")

    // When the agent closes it
    cy.getEditorTabByTitle("Trades overview")
      .invoke("attr", "data-tab-id")
      .then((id) =>
        cy.window().then((win) =>
          awaitMcpToolResult(
            win.__mcpFakeWS.toolCall("archive_tab", {
              buffer_id: Number(id),
            }),
          ),
        ),
      )
    cy.getEditorTabByTitle("Trades overview").should("not.exist")

    // Then it is listed as a closed notebook in the Tabs panel, like in the
    // history, and the example row is not marked open
    includeClosed()
    notebooks()
      .find('[data-hook="tabs-panel-section-count"]')
      .should("have.text", "0 open · 1 closed")
    notebooks()
      .should("have.attr", "aria-expanded", "false")
      .find('[data-hook="tabs-panel-section-toggle"]')
      .click()
    notebooks()
      .find('[data-hook="tabs-panel-closed-row"]')
      .should("contain", "Trades overview")
    cy.getByDataHook("tabs-panel-example-list")
      .contains(ROW, "Trades overview")
      .should("not.have.attr", "data-active")
    cy.getByDataHook("editor-tabs-history-button").click()
    cy.getByDataHook("editor-tabs-history-item").should(
      "contain",
      "Trades overview",
    )
  })

  it("reports an example that cannot be loaded", () => {
    cy.getByDataHook("tabs-panel-example-list").contains(ROW, "Weather").click()
    cy.get(".Toastify").should(
      "contain",
      "Could not open the example dashboard",
    )
    cy.getEditorTabs().should("have.length", 1)
  })
})

describe("tab history dropdown", () => {
  beforeEach(() => {
    cy.loadConsoleWithAuth()
    cy.getEditorContent().should("be.visible")
  })

  it("clears the history only after confirmation", () => {
    // Given a tab closed from the tab bar
    createTab("Alpha", "select 1;")
    closeFromTabBar("Alpha")
    cy.getByDataHook("editor-tabs-history-button").click()
    cy.getByDataHook("editor-tabs-history-item").should("contain", "Alpha")

    // When the user clears the history and then keeps it
    cy.getByDataHook("editor-tabs-history-clear").click()
    cy.getByDataHook("clear-history-dialog")
      .should("be.visible")
      .should("contain", "This deletes 1 closed tab ")
    cy.getByDataHook("clear-history-dismiss").click()
    cy.getByDataHook("clear-history-dialog").should("not.exist")

    // Then the closed tab is still in the history
    cy.getByDataHook("editor-tabs-history-button").click()
    cy.getByDataHook("editor-tabs-history-item").should("contain", "Alpha")

    // When the user clears the history and confirms
    cy.getByDataHook("editor-tabs-history-clear").click()
    cy.getByDataHook("clear-history-confirm").click()
    cy.getByDataHook("clear-history-dialog").should("not.exist")

    // Then the history is empty
    cy.getByDataHook("editor-tabs-history-button").click()
    cy.getByDataHook("editor-tabs-history").should(
      "contain",
      "History is empty",
    )
    cy.getByDataHook("editor-tabs-history-item").should("not.exist")
  })

  it("ignores the second click of a double-click on a row's Delete", () => {
    // Given two closed tabs
    createTab("Alpha", "select 1;")
    createTab("Beta", "select 2;")
    closeFromTabBar("Alpha", "Beta")
    closeFromTabBar("Beta")
    cy.getByDataHook("editor-tabs-history-button").click()
    cy.getByDataHook("editor-tabs-history-item-delete").should("have.length", 2)

    // When the user double-clicks the first row's Delete
    doubleClickLikeAPerson(() =>
      cy
        .getByDataHook("editor-tabs-history-item")
        .first()
        .find('[data-hook="editor-tabs-history-item-delete"]'),
    )

    // Then one tab is deleted, not two
    cy.getByDataHook("editor-tabs-history-item").should("have.length", 1)
    cy.wait(700)
    cy.getByDataHook("editor-tabs-history-item")
      .should("have.length", 1)
      .and("contain", "Alpha")
    cy.getEditorTabByTitle("Beta").should("not.exist")

    cy.getByDataHook("editor-tabs-history-item").click()
    cy.getEditorTabByTitle("Alpha").should("have.attr", "active")
  })
  it("deletes a history entry from the keyboard and keeps focus in the menu", () => {
    // Given three closed tabs
    for (const [label, sql] of [
      ["Alpha", "select 1;"],
      ["Beta", "select 2;"],
      ["Gamma", "select 3;"],
    ]) {
      createTab(label, sql)
      closeFromTabBar(label)
    }

    // When the user opens the history with the keyboard: focus lands on the
    // first entry (newest first: Gamma)
    cy.getByDataHook("editor-tabs-history-button").focus()
    cy.realPress("Enter")
    cy.getByDataHook("editor-tabs-history-item").should("have.length", 3)
    cy.focused()
      .should("have.attr", "data-hook", "editor-tabs-history-item")
      .and("contain", "Gamma")
      .and("have.attr", "aria-keyshortcuts", "Delete")

    // And presses Delete
    cy.realPress("Delete")

    // Then that entry is gone and focus moves to the next one
    cy.getByDataHook("editor-tabs-history-item").should("have.length", 2)
    cy.getByDataHook("editor-tabs-history").should("not.contain", "Gamma")
    cy.focused()
      .should("have.attr", "data-hook", "editor-tabs-history-item")
      .and("contain", "Beta")

    // When the user presses Backspace (the Mac delete key) on it
    cy.realPress("Backspace")

    // Then it is deleted as well, and the remaining entry keeps focus
    cy.getByDataHook("editor-tabs-history-item").should("have.length", 1)
    cy.focused()
      .should("have.attr", "data-hook", "editor-tabs-history-item")
      .and("contain", "Alpha")
  })

  it("deletes one history entry per key press, even when the key is held", () => {
    // Given three closed tabs
    for (const [label, sql] of [
      ["Alpha", "select 1;"],
      ["Beta", "select 2;"],
      ["Gamma", "select 3;"],
    ]) {
      createTab(label, sql)
      closeFromTabBar(label)
    }
    cy.getByDataHook("editor-tabs-history-button").focus()
    cy.realPress("Enter")
    cy.getByDataHook("editor-tabs-history-item").should("have.length", 3)

    // When the user holds Delete: the key press, then auto-repeats that land
    // on the entry that took focus
    const pressDelete = (repeat) =>
      cy.document().then((doc) =>
        doc.activeElement.dispatchEvent(
          new doc.defaultView.KeyboardEvent("keydown", {
            key: "Delete",
            code: "Delete",
            repeat,
            bubbles: true,
            cancelable: true,
          }),
        ),
      )
    pressDelete(false)
    pressDelete(true)
    pressDelete(true)

    // Then only the first entry is deleted
    cy.getByDataHook("editor-tabs-history-item").should("have.length", 2)
    cy.wait(500)
    cy.getByDataHook("editor-tabs-history-item").should("have.length", 2)
    cy.getByDataHook("editor-tabs-history").should("contain", "Beta")
  })

  it("keeps focus in the menu when the previewed entry is deleted from the keyboard", () => {
    // Given two closed tabs, the newest one previewed
    for (const [label, sql] of [
      ["Alpha", "select 1;"],
      ["Beta", "select 2;"],
    ]) {
      createTab(label, sql)
      closeFromTabBar(label)
    }
    openTabsPanel()
    includeClosed()
    closedRow("Beta").click()
    cy.getEditorTabByTitle("Beta").should("have.class", "temporary-tab")

    // When the user opens the history with the keyboard and deletes the
    // previewed entry, which has focus first
    cy.getByDataHook("editor-tabs-history-button").focus()
    cy.realPress("Enter")
    cy.focused().should("contain", "Beta")
    cy.realPress("Delete")

    // Then the preview ends, an open tab is shown, and focus stays on the
    // remaining entry
    cy.getEditorTabByTitle("Beta").should("not.exist")
    cy.getEditorTabByTitle("SQL").should("have.attr", "active")
    cy.getByDataHook("editor-tabs-history").should("be.visible")
    cy.focused()
      .should("have.attr", "data-hook", "editor-tabs-history-item")
      .and("contain", "Alpha")
  })

  it("returns focus to the history button when Clear history is dismissed", () => {
    // Given a closed tab
    createTab("Alpha", "select 1;")
    closeFromTabBar("Alpha")

    // When a keyboard user opens Clear history and dismisses it
    cy.getByDataHook("editor-tabs-history-button").focus()
    cy.realPress("Enter")
    cy.getByDataHook("editor-tabs-history-clear").focus()
    cy.realPress("Enter")
    cy.getByDataHook("clear-history-dialog").should("be.visible")
    cy.realPress("Escape")

    // Then focus is back on the history button
    cy.getByDataHook("clear-history-dialog").should("not.exist")
    cy.focused().should("have.attr", "data-hook", "editor-tabs-history-button")
  })
})

describe("AI diff tab", () => {
  const expectPanelLabels = (expected) =>
    cy
      .getByDataHook("tabs-panel-open")
      .find(ROW)
      .should(($rows) => {
        expect([...$rows].map((row) => row.textContent)).to.deep.equal(expected)
      })

  const dragTabOnto = (source, target) => {
    const handle = (title) =>
      `.chrome-tab[data-tab-title="${title}"] .chrome-tab-drag-handle`
    cy.waitForTabBarLayout(target, "tabs-panel")
    cy.get(handle(target)).then(($target) => {
      const { x, y, width, height } = $target[0].getBoundingClientRect()
      const destination = { x: x + width - 4, y: y + height / 2 }
      cy.get(handle(source)).realMouseDown({
        position: "center",
        scrollBehavior: false,
      })
      cy.get(handle(source)).realMouseMove(10, 0, {
        position: "center",
        keepMouseDownButton: "left",
        scrollBehavior: false,
      })
      cy.get(".chrome-tab-is-dragging").should("exist")
      cy.get("body").realMouseMove(destination.x, destination.y, {
        position: "topLeft",
        keepMouseDownButton: "left",
        scrollBehavior: false,
      })
      cy.get("body").realMouseUp({ ...destination, scrollBehavior: false })
    })
    cy.get(".chrome-tabs-is-sorting").should("not.exist")
  }

  beforeEach(() => {
    // Given an AI suggestion tab stored between two of the user's tabs, and an
    // MCP client paired with the console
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
        url: `${baseUrl}/${mcpDeepLinkSuffix()}`,
        onBeforeLoad: installFakeWebSocket,
        activeBufferId: 1,
        buffers: [
          { label: "SQL", value: "select 1;" },
          {
            label: "AI Suggestion",
            value: "",
            isPreviewBuffer: true,
            previewContent: {
              type: "diff",
              original: "select 1;",
              modified: "select 2;",
            },
          },
          { label: "Beta", value: "select 2;" },
        ],
      },
    )
    cy.getByDataHook("mcp-pair-consent-connect").click()
    waitForMcpPaired()
    cy.getEditorContent().should("be.visible")
  })

  it("stays after every tab, is not listed in the Tabs panel, and does not shift a reorder", () => {
    // Then the diff tab is last in the tab bar
    expectTabTitles(["SQL", "Beta", "AI Suggestion"])

    // And the Tabs panel lists only the user's tabs, in both modes
    openTabsPanel()
    editors().find(ROW).should("have.length", 2)
    cy.getByDataHook("tabs-panel").should("not.contain", "AI Suggestion")
    setViewMode("list")
    cy.getByDataHook("tabs-panel-sort").click()
    cy.getByDataHook("tabs-panel-sort-tab-bar").click()
    expectPanelLabels(["SQL", "Beta"])

    // When the user moves SQL down from the keyboard in the list
    openRow("SQL").focus()
    cy.realPress(["Alt", "ArrowDown"])

    // Then the list and the tab bar agree, and the diff tab is still last
    expectPanelLabels(["Beta", "SQL"])
    expectTabTitles(["Beta", "SQL", "AI Suggestion"])

    // And they still agree once the new order is stored
    waitForOpenPositions([
      ["Beta", 0],
      ["SQL", 1],
    ])
    expectPanelLabels(["Beta", "SQL"])
    setViewMode("groups")

    // When the user drags a tab onto the diff tab
    dragTabOnto("Beta", "AI Suggestion")

    // Then it lands last among the user's tabs, never after the diff tab
    expectTabTitles(["SQL", "Beta", "AI Suggestion"])

    // And the diff tab itself cannot be dragged
    cy.get(
      '.chrome-tab[data-tab-title="AI Suggestion"] .chrome-tab-drag-handle',
    )
      .realMouseDown({ position: "center", scrollBehavior: false })
      .realMouseMove(-200, 0, {
        position: "center",
        keepMouseDownButton: "left",
        scrollBehavior: false,
      })
    cy.get(".chrome-tab-is-dragging").should("not.exist")
    cy.get("body").realMouseUp({ scrollBehavior: false })
    expectTabTitles(["SQL", "Beta", "AI Suggestion"])
  })

  it("closes next to a single tab and is not reported to the agent as a user deletion", () => {
    // Given only one of the user's tabs left next to the diff tab
    cy.getEditorTabByTitle("Beta").find(".chrome-tab-close").click()
    cy.getEditorTabByTitle("Beta").should("not.exist")
    cy.window().then((win) =>
      awaitMcpToolResult(
        win.__mcpFakeWS.toolCall("get_recent_user_actions", {}),
      ),
    )

    // When the user closes the diff tab with its X
    cy.getEditorTabByTitle("AI Suggestion")
      .find(".chrome-tab-close")
      .should("be.visible")
      .click()

    // Then it is gone, and the user's tab remains
    cy.getEditorTabByTitle("AI Suggestion").should("not.exist")
    expectTabTitles(["SQL"])

    // And the agent's digest does not report a deleted tab
    cy.window()
      .then((win) =>
        awaitMcpToolResult(
          win.__mcpFakeWS.toolCall("get_recent_user_actions", {}),
        ),
      )
      .then((text) => {
        expect(text).not.to.contain("tabs_deleted")
        expect(text).not.to.contain("AI Suggestion")
      })

    // While deleting one of the user's tabs is reported (control)
    createTab("Gamma", "select 3;")
    openTabsPanel()
    openRow("Gamma").find('[data-hook="tabs-panel-delete"]').click()
    confirmDeleteTab("Gamma")
    cy.getEditorTabByTitle("Gamma").should("not.exist")
    cy.window()
      .then((win) =>
        awaitMcpToolResult(
          win.__mcpFakeWS.toolCall("get_recent_user_actions", {}),
        ),
      )
      .then((text) => {
        expect(text).to.contain("tabs_deleted")
        expect(text).to.contain("Gamma")
      })
  })
})

describe("tabs panel layout", () => {
  const filterTopIsInView = () =>
    cy.getByDataHook("tabs-panel").then(($panel) => {
      const panelTop = $panel[0].getBoundingClientRect().top
      cy.getByDataHook("tabs-panel-filter").should(($filter) => {
        expect($filter[0].getBoundingClientRect().top).to.be.at.least(panelTop)
      })
    })

  it("keeps the filter in view while a long list scrolls", () => {
    // Given more tabs than fit in the panel, with the last one active
    const buffers = Array.from({ length: 60 }, (_, index) => ({
      label: `Tab ${index + 1}`,
      value: `select ${index + 1}`,
    }))
    cy.loadConsoleWithAuth(false, {}, { buffers, activeBufferId: 60 })

    // When the panel opens, scrolled to the active tab
    openTabsPanel()
    setViewMode("list")
    openRow("Tab 60").should("be.visible")

    // Then the filter is still in view
    filterTopIsInView()

    // And it stays there when the user scrolls the list to the top and back
    openRow("Tab 1").scrollIntoView()
    openRow("Tab 60").scrollIntoView()
    filterTopIsInView()
  })
})
