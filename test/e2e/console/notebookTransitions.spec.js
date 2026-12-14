/// <reference types="cypress" />

const { ctrlOrCmd } = require("../utils")
const { seedConsoleStorage } = require("../utils/consoleStorage")

// These tests stub and count `/exec` requests, which carry the console's SQL
// only over HTTP. Over QWP, the stubbed SQL would run on the server.
Cypress.expose("sqlTransport", "http")

// Rows start mid-day, not at the epoch: ECharts 5 takes seconds to lay out a
// bar time axis whose first second-spaced point sits on a year boundary.
const START = Date.UTC(2026, 2, 15, 12, 30)
const SQL = `SELECT timestamp_sequence(${START * 1000}, 1000000) ts, x probe_one FROM long_sequence(4);`
const SQL_TWO = `-- a second result\nSELECT timestamp_sequence(${START * 1000}, 1000000) ts, x probe_two FROM long_sequence(4);`
const RESULT_PANE = '[data-hook="notebook-cell-result-pane"]'

const checkBatchPaneHeights = (count) =>
  cy.get(RESULT_PANE).should(($panes) => {
    expect($panes).to.have.length(count)
    const heights = Array.from($panes, (pane) => {
      expect(pane.style.height).to.equal("424px")
      return pane.getBoundingClientRect().height
    })
    // Grid items can grow into the extra space created when their container
    // rounds up to its row step. The allocation and rendered symmetry hold.
    expect(heights[0]).to.be.at.least(424)
    expect(heights).to.deep.equal(Array(count).fill(heights[0]))
  })

const rows = (query, count = 4) => ({
  query,
  columns: [
    { name: "ts", type: "TIMESTAMP" },
    {
      name: query.includes("probe_two") ? "probe_two" : "probe_one",
      type: "LONG",
    },
  ],
  dataset: Array.from({ length: count }, (_, i) => [
    new Date(START + i * 1000).toISOString(),
    i + 1,
  ]),
  count,
  timings: { compiler: 10, authentication: 0, count: 0, execute: 20, fetch: 0 },
})

const load = (sql = SQL, notebooks = [], rowCount = 4) => {
  const executions = []
  cy.intercept("GET", "**/settings", {
    config: {
      "release.type": "OSS",
      "release.version": "9.3.1",
      "acl.enabled": false,
      "telemetry.enabled": false,
    },
  })
  cy.intercept("GET", "**/warnings*", [])
  cy.intercept("GET", "**/chk*", { status: "Exists" })
  cy.intercept("GET", "**/api/v1/sql/validate*", (req) => {
    const query = String(req.query.query)
    req.reply(
      /^CREATE/i.test(query.trim())
        ? { queryType: "CREATE TABLE" }
        : { query, columns: rows(query).columns, timestamp: 0 },
    )
  })
  // Every database call is stubbed, including the mixed script's write. These
  // browser tests neither require nor modify a running QuestDB instance.
  cy.intercept({ method: "GET", pathname: "/exec" }, (req) => {
    const query = String(req.query.query)
    if (
      query.includes("probe_") ||
      /^CREATE TABLE transfer_test/i.test(query)
    ) {
      executions.push(query)
      req.alias = "probeQuery"
      if (/^CREATE/i.test(query)) {
        req.reply({ ddl: "OK" })
      } else {
        const result = rows(query, rowCount)
        if (req.query.limit === "0,1000")
          result.dataset = result.dataset.slice(0, 1000)
        req.reply(result)
      }
    } else req.reply({ query, columns: [], dataset: [], count: 0 })
  })
  let seeded
  cy.handleStorageAndVisit("/", true, {}, (win) => {
    win.sessionStorage.clear()
    win.localStorage.setItem("appearance.themePreference", "dark")
    seeded = seedConsoleStorage(win, {
      buffers: [{ label: "Analysis", value: sql }, ...notebooks],
      activeBufferId: 1,
    })
  })
  cy.then(() => seeded)
  cy.getEditor().should("be.visible")
  return executions
}

const readBuffers = () =>
  cy.window().then(
    (win) =>
      new Cypress.Promise((resolve, reject) => {
        const open = win.indexedDB.open("web-console")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const req = db
            .transaction("buffers", "readonly")
            .objectStore("buffers")
            .getAll()
          req.onerror = () => {
            db.close()
            reject(req.error)
          }
          req.onsuccess = () => {
            db.close()
            resolve(req.result)
          }
        }
      }),
  )

const run = () => {
  cy.clickRunIconInLine(1)
  cy.wait("@probeQuery")
  cy.getByDataHook("result-add-notebook").should("be.enabled")
}

const repeatQuery = () => {
  cy.getByDataHook("grid-toolbar-refresh").should("be.enabled").click()
  cy.wait("@probeQuery")
  cy.getByDataHook("result-auto-refresh-notebook").should("be.visible")
  cy.getByDataHook("result-add-notebook").should("not.exist")
}

describe("SQL work → notebook", () => {
  beforeEach(() => cy.viewport(1280, 720))

  it("adds the displayed query and rows to a new notebook without re-running or touching other notebooks", () => {
    const layout = [{ i: "existing", x: 6, y: 0, w: 6, h: 8 }]
    const executions = load(SQL, [
      {
        label: "Monitoring",
        notebookViewState: {
          cells: [
            { id: "existing", position: 0, value: "select 42", topHeight: 180 },
          ],
          settings: { layoutMode: "grid", layout, autoRefreshDefault: true },
        },
      },
    ])
    run()
    cy.window().then((win) =>
      win.monaco.editor.getEditors()[0].setValue(SQL_TWO),
    )
    cy.getByDataHook("result-add-notebook").click()
    cy.getEditorTabByTitle("Analysis – notebook").should("have.attr", "active")
    cy.get("[data-notebook-cell]").should("have.length", 1)
    cy.get("[data-notebook-cell]").should("contain.text", "probe_one")
    readBuffers().then((buffers) => {
      const existing = buffers.find((b) => b.id === 2).notebookViewState
      expect(existing.cells).to.have.length(1)
      expect(existing.settings.layout[0]).to.deep.eq(layout[0])
      expect(existing.settings.autoRefreshDefault).to.eq(true)
      const created = buffers.find(
        (b) => b.id !== 2 && b.notebookViewState,
      ).notebookViewState
      expect(created.cells[0].value).to.contain("probe_one")
      expect(created.cells[0].autoRefresh).to.eq(false)
      expect(buffers.find((b) => b.id === 1).archived).not.to.eq(true)
      expect(executions).to.have.length(1)
    })
    cy.screenshot("notebook-transfer-grid")
    cy.getEditorTabByTitle("Analysis").find(".chrome-tab-drag-handle").click()
    cy.getEditorTabByTitle("Analysis").should("have.attr", "active")
    cy.getByDataHook("result-add-notebook").should("be.visible")
    cy.getEditor().should(($editor) => {
      const monaco = $editor[0].ownerDocument.defaultView.monaco
      const source = monaco?.editor
        .getEditors()
        .find((editor) => editor.getDomNode() === $editor[0])
      expect(source?.getValue(), "mounted source editor's SQL").to.eq(SQL_TWO)
    })
    cy.waitForActiveBufferValue(SQL_TWO)
    cy.then(() => expect(executions).to.have.length(1))
  })

  it("opens the displayed query in a new notebook with its chart below the SQL", () => {
    const executions = load()
    run()
    cy.window().then((win) =>
      win.monaco.editor.getEditors()[0].setValue(SQL_TWO),
    )
    cy.getByDataHook("chart-panel-button")
      .should("have.attr", "aria-label", "Chart in notebook")
      .click()
    cy.getEditorTabByTitle("Analysis – notebook").should("have.attr", "active")
    cy.get("[data-notebook-cell]").should("have.length", 1)
    cy.get("[data-notebook-cell] .monaco-editor").should("be.visible")
    cy.get(RESULT_PANE)
      .find('[data-hook="draw-canvas"] canvas')
      .should("be.visible")
    readBuffers().then((buffers) => {
      const cell = buffers.find((b) => b.notebookViewState).notebookViewState
        .cells[0]
      expect(cell.value).to.contain("probe_one")
      expect(cell.mode).to.eq("draw")
      expect(cell.paneView).to.eq("editor_result")
      expect(cell.autoRefresh).to.eq(false)
      expect(executions).to.have.length(1)
    })
    cy.screenshot("notebook-transfer-chart")
    cy.getEditorTabByTitle("Analysis").find(".chrome-tab-drag-handle").click()
    cy.getByDataHook("result-add-notebook").should("be.visible")
    cy.then(() => expect(executions).to.have.length(1))
  })

  it("fetches the notebook chart frame when the grid only loaded the first page", () => {
    const executions = load(SQL, [], 1001)
    run()
    cy.getByDataHook("chart-panel-button").click()
    cy.wait("@probeQuery").its("request.query.limit").should("eq", "0,10000")
    cy.getByDataHook("draw-canvas").find("canvas").should("be.visible")
    cy.then(() => expect(executions).to.have.length(2))
  })

  it("leaves the editor error visible and removes the previous result's chart action", () => {
    const invalid = "SELECT probe_missing FROM long_sequence(1)"
    load(`${SQL}\n${invalid}`)
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: invalid } },
      {
        statusCode: 400,
        body: {
          query: invalid,
          error: "Invalid column: probe_missing",
          position: 7,
        },
      },
    ).as("invalidQuery")
    run()
    cy.getByDataHook("chart-panel-button").should("be.visible")
    cy.clickRunIconInLine(2)
    cy.wait("@invalidQuery")
    cy.contains("Invalid column: probe_missing").should("be.visible")
    cy.getByDataHook("chart-panel-button").should("not.exist")
    cy.getEditorTabs().should("have.length", 1)
  })

  it("keeps an empty result in the chart pane without running the query again", () => {
    const executions = load(SQL, [], 0)
    run()
    cy.getByDataHook("chart-panel-button").click()
    cy.get(RESULT_PANE)
      .find('[data-hook="draw-message"]')
      .should("be.visible")
      .and("have.text", "The query returned no rows.")
    cy.getByDataHook("draw-canvas").should("not.exist")
    cy.then(() => expect(executions).to.have.length(1))
  })

  it("shows a message for a result with no chartable series", () => {
    load()
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: /probe_one/ } },
      (req) => {
        req.reply({
          ...rows(String(req.query.query), 1),
          columns: [
            { name: "first_id", type: "UUID" },
            { name: "second_id", type: "UUID" },
          ],
          dataset: [
            [
              "00000000-0000-4000-8000-000000000001",
              "00000000-0000-4000-8000-000000000002",
            ],
          ],
        })
      },
    ).as("uuidResult")
    cy.clickRunIconInLine(1)
    cy.wait("@uuidResult")
    cy.getByDataHook("chart-panel-button").click()
    cy.get(RESULT_PANE)
      .find('[data-hook="draw-message"]')
      .should("be.visible")
      .and(
        "have.text",
        "Nothing to draw: the chart settings select no column of the result.",
      )
    cy.getByDataHook("draw-canvas").should("not.exist")
    cy.get("@uuidResult.all").should("have.length", 1)
  })

  it("re-runs the displayed query and keeps its transfer attached to the source tab", () => {
    const executions = load(SQL, [
      {
        label: "Notes",
        notebookViewState: {
          cells: [{ id: "note", position: 0, value: "select 42" }],
        },
      },
      { label: "Other SQL", value: SQL_TWO },
    ])
    run()
    // The notebook unmounts Monaco. The next editor shows another tab's
    // SQL while the grid still shows the original result.
    cy.getEditorTabByTitle("Notes").find(".chrome-tab-drag-handle").click()
    cy.get("[data-notebook-cell]").should("be.visible")
    cy.getEditorTabByTitle("Other SQL").find(".chrome-tab-drag-handle").click()
    cy.getEditor().should("be.visible")
    cy.getByDataHook("grid-toolbar-refresh").should("be.enabled").click()
    cy.wait("@probeQuery")
    cy.then(() => {
      expect(executions).to.have.length(2)
      expect(executions[1]).to.contain("probe_one")
    })
    cy.getByDataHook("result-auto-refresh-notebook").click()
    cy.getEditorTabByTitle("Analysis – notebook").should("have.attr", "active")
  })

  it("monitors a repeated query in a notebook with polling off until an interval is chosen", () => {
    const executions = load()
    run()
    cy.getByDataHook("result-auto-refresh-notebook").should("not.exist")
    repeatQuery()
    cy.getByDataHook("result-auto-refresh-notebook").click()
    cy.contains('[role="menuitemradio"]', /^Off$/).should(
      "have.attr",
      "aria-checked",
      "true",
    )
    cy.then(() => expect(executions).to.have.length(2))
    cy.contains('[role="menuitemradio"]', /^1s$/).click()
    cy.wait("@probeQuery")
    // Leaving the notebook flushes its debounced settings write.
    cy.getEditorTabByTitle("Analysis").find(".chrome-tab-drag-handle").click()
    readBuffers().then((buffers) => {
      const view = buffers.find((b) => b.notebookViewState).notebookViewState
      expect(view.cells[0].autoRefresh).to.eq("1s")
      expect(view.settings?.autoRefreshDefault).to.eq(undefined)
    })
  })

  it("converts an editor script into one cell per query without executing it", () => {
    const source = `${SQL}\n${SQL_TWO}`
    const executions = load(source)
    cy.getByDataHook("notebook-from-editor-button").click()
    cy.get("[data-notebook-cell]").should("have.length", 2)
    readBuffers().then((buffers) => {
      const cells = buffers.find((b) => b.notebookViewState).notebookViewState
        .cells
      expect(cells.every((c) => !c.mode && !c.result)).to.eq(true)
      expect(buffers.find((b) => b.id === 1).value).to.eq(source)
      expect(executions).to.have.length(0)
    })
  })

  it("keeps the result notification and tabs steady during polling", () => {
    load(SQL, [
      {
        label: "Live results",
        notebookViewState: {
          cells: [
            {
              id: "live",
              position: 0,
              value: `${SQL}
${SQL_TWO}`,
              autoRefresh: false,
            },
          ],
        },
      },
    ])
    cy.getEditorTabByTitle("Live results")
      .find(".chrome-tab-drag-handle")
      .click()
    cy.get('[data-cell-id="live"] button[aria-label="Run cell"]').click()
    cy.wait("@probeQuery")
    cy.wait("@probeQuery")

    const cell = () => cy.get('[data-cell-id="live"]')
    const notification = (type) =>
      cell().find(`[data-hook="${type}-notification"]`)
    cell().find('[role="tab"]').first().click()
    notification("success").should("contain.text", "4 rows")
    let finish
    cy.intercept({ method: "GET", pathname: "/exec" }, (req) => {
      if (!String(req.query.query).includes("probe_one")) return
      return new Cypress.Promise((resolve) => {
        finish = (body) => {
          finish = undefined
          req.reply(body)
          resolve()
        }
      })
    })

    cy.get(
      '[data-cell-id="live"] button[aria-label^="Auto-refresh interval"]',
    ).click()
    cy.contains('[role="menuitemradio"]', /^1s$/).click()
    cy.wrap(null).should(() => expect(finish).to.be.a("function"))
    notification("success").should("contain.text", "4 rows")
    notification("loading").should("not.exist")
    cell().find('[data-hook="result-tab-loading"]').should("not.exist")
    cell().find('[data-hook="result-tab-success"]').should("have.length", 2)
    cell()
      .find('button[aria-label="Refresh"]')
      .should("have.attr", "aria-busy", "true")
    // A slow round keeps the line and offers Stop beside it.
    notification("success")
      .find('button[aria-label="Stop"]')
      .should("be.visible")
    notification("success").should("contain.text", "4 rows")
    notification("loading").should("not.exist")

    cy.then(() =>
      finish({ query: SQL, position: 0, error: "Refresh unavailable" }),
    )
    notification("error").should(
      "contain.text",
      "Refresh failed: Refresh unavailable",
    )
    cell()
      .find('[data-hook="result-tab-refresh-error"]')
      .should("have.length", 1)
    cell().find('[role="columnheader"]').should("contain.text", "probe_one")

    cy.wrap(null).should(() => expect(finish).to.be.a("function"))
    cy.then(() => finish(rows(SQL)))
    notification("error").should("not.exist")
    notification("success").should("contain.text", "4 rows")
  })

  it("opens the notebook before running a full script in source order", () => {
    const create = "CREATE TABLE transfer_test(x int)"
    const insert = "INSERT INTO transfer_test VALUES (7)"
    const select = "SELECT x probe_one FROM transfer_test"
    load(`${create};\n${insert};\n${select};`)
    const executions = []
    let finishCreate
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: /transfer_test/ } },
      (req) => {
        const query = String(req.query.query)
        expect(req.query.limit).to.equal("0,10000")
        executions.push(query)
        if (query === create) {
          return new Cypress.Promise((resolve) => {
            finishCreate = () => {
              req.reply({ ddl: "OK" })
              resolve()
            }
          })
        }
        req.reply(query === insert ? { dml: "OK", updated: 1 } : rows(query))
      },
    )

    cy.getByDataHook("button-run-query-dropdown").click()
    cy.getByDataHook("button-run-script")
      .should("contain", "Run all queries")
      .find("svg")
      .should("be.visible")
    cy.getByDataHook("button-run-script").click()
    cy.getByDataHook("run-all-queries-confirm").find("svg").should("be.visible")
    cy.getByDataHook("run-all-queries-confirm").click()
    cy.getEditorTabByTitle("Analysis – notebook").should("have.attr", "active")
    cy.get("[data-notebook-cell]").should("have.length", 3)
    cy.getByDataHook("notebook-batch-status").should(
      "have.text",
      "0/3 queries completed",
    )
    cy.get('button[aria-label="Duplicate notebook"]').should("be.disabled")
    cy.wrap(null).should(() => {
      expect(executions).to.deep.equal([create])
      expect(finishCreate).to.be.a("function")
    })
    checkBatchPaneHeights(3)
    cy.get("[data-notebook-cell]").eq(1).should("contain.text", "Queued")
    cy.get("[data-notebook-cell]")
      .eq(0)
      .find('[data-hook="loading-notification"]')
      .should("contain.text", "Running")
      .and(($notification) => {
        const status = $notification[0].getBoundingClientRect()
        const pane = $notification[0]
          .closest(RESULT_PANE)
          .getBoundingClientRect()
        expect(status.height).to.be.greaterThan(0)
        expect(status.top).to.be.at.least(pane.top)
        expect(status.bottom).to.be.at.most(pane.bottom)
      })
    cy.then(() => finishCreate())

    cy.getByDataHook("stop-notebook-batch").should("not.exist")
    cy.get('button[aria-label="Duplicate notebook"]').should("be.enabled")
    cy.getByDataHook("notebook-batch-status")
      .invoke("text")
      .should("match", /^Running completed in .+ with 3 successful queries$/)
    cy.get("[data-notebook-cell]").eq(2).should("contain.text", "4 rows")
    cy.getByDataHook("chart-panel-button").should("not.exist")
    checkBatchPaneHeights(3)
    cy.get('button[title="List layout"]').click()
    checkBatchPaneHeights(3)
    cy.then(() => expect(executions).to.deep.equal([create, insert, select]))
    readBuffers().then((buffers) => {
      const notebook = buffers.find((b) => b.notebookViewState)
      expect(
        notebook.notebookViewState.cells.map((cell) => cell.value),
      ).to.deep.equal([create, insert, select])
    })
    cy.getByDataHook("notebook-batch-status").should("not.exist")
    cy.getEditorTabByTitle("Analysis").find(".chrome-tab-drag-handle").click()
    cy.getEditor().should("be.visible")
    cy.getEditorTabByTitle("Analysis – notebook")
      .find(".chrome-tab-drag-handle")
      .click()
    cy.get("[data-notebook-cell]").eq(2).scrollIntoView()
    cy.get("[data-notebook-cell]").eq(2).should("contain.text", "4 rows")
    checkBatchPaneHeights(3)
    cy.then(() => expect(executions).to.deep.equal([create, insert, select]))
  })

  it("keeps Run All ordered through Preview and Fullscreen", () => {
    cy.viewport(1500, 900)
    const first = "select 731 as batch_first"
    const second = "select 842 as batch_second"
    const sent = []
    let releaseFirst
    let windowedWidth

    // Given a script whose first read is held at the transport boundary.
    load(`${first};\n${second};`)
    cy.intercept(
      {
        method: "GET",
        pathname: "/exec",
        query: { query: /batch_(first|second)/ },
      },
      (req) => {
        const sql = String(req.query.query).replace(/;$/, "")
        sent.push(sql)
        const index = sql === first ? 0 : 1
        const result = {
          query: sql,
          columns: [
            { name: ["batch_first", "batch_second"][index], type: "INT" },
          ],
          dataset: [[[731, 842][index]]],
          count: 1,
        }
        if (index === 1) return req.reply(result)
        return new Cypress.Promise((resolve) => {
          releaseFirst = () => {
            req.reply(result)
            resolve()
          }
        })
      },
    )

    // Read the pane only once the grid has caught up with its container's size.
    const checkPaneWidth = (check) =>
      cy.get("[data-notebook-root] .react-grid-layout").should(($grid) => {
        const grid = $grid[0]
        const panes = [...grid.querySelectorAll(RESULT_PANE)]
        expect(panes, "side-by-side result panes").to.have.length(2)
        const [left, right] = panes.map((pane) => pane.getBoundingClientRect())
        const bounds = grid.getBoundingClientRect()
        expect(left.width, "matching pane widths").to.be.closeTo(right.width, 2)
        expect(right.left, "second pane starts after the first").to.be.at.least(
          left.right,
        )
        expect(left.left, "first pane starts at the grid edge").to.be.closeTo(
          bounds.left,
          2,
        )
        expect(right.right, "second pane reaches the grid edge").to.be.closeTo(
          bounds.right,
          2,
        )
        check(left.width)
      })

    cy.ensureDataSourcesPanel()
    cy.clickRunScript()
    cy.getEditorTabByTitle("Analysis – notebook").should("have.attr", "active")
    cy.wrap(null).should(() =>
      expect(releaseFirst, "held first request").to.be.a("function"),
    )

    // When entering Preview and Fullscreen with the first read still in flight.
    cy.getByDataHook("notebook-preview").click()
    cy.getByDataHook("notebook-edit").should("be.visible")
    checkPaneWidth((width) => {
      windowedWidth = width
    })
    cy.getByDataHook("notebook-fullscreen").click()
    cy.get("#footer").should("not.be.visible")
    checkPaneWidth((width) =>
      expect(width, "fullscreen pane width").to.be.greaterThan(
        windowedWidth + 100,
      ),
    )
    cy.getByDataHook("notebook-batch-status").should(
      "have.text",
      "0/2 queries completed",
    )
    cy.then(() =>
      expect(sent, "requests before releasing the first read").to.deep.equal([
        first,
      ]),
    )

    // Then both results appear in their own cell, in source order.
    cy.then(() => releaseFirst())
    cy.getByDataHook("stop-notebook-batch").should("not.exist")
    for (const [index, value] of ["731", "842"].entries()) {
      cy.get("[data-notebook-cell]").eq(index).scrollIntoView()
      cy.get("[data-notebook-cell]")
        .eq(index)
        .find(`${RESULT_PANE} [data-hook="grid-cell"]`)
        .should("have.length", 1)
        .and("have.text", value)
    }

    // Opening a panel exits Fullscreen without changing the notebook or its mode.
    cy.get("body").type(`${ctrlOrCmd}{shift}f`)
    cy.getByDataHook("search-input").should("be.visible")
    cy.get("#footer").should("be.visible")
    cy.getEditorTabByTitle("Analysis – notebook").should("have.attr", "active")
    cy.getByDataHook("notebook-edit").should("be.visible")
    cy.ensureDataSourcesPanel()
    checkPaneWidth((width) =>
      expect(width, "restored pane width").to.be.closeTo(windowedWidth, 2),
    )
    cy.then(() =>
      expect(sent, "one request per statement in source order").to.deep.equal([
        first,
        second,
      ]),
    )
  })

  it("runs in the editor when the selection starts with a trailing block comment", () => {
    const first = "SELECT 1 probe_one"
    const second = "SELECT 2 probe_two"
    const executions = load(`${first} /* tail */;\n${second};`)
    cy.selectRange(
      { lineNumber: 1, column: first.length + 2 },
      { lineNumber: 2, column: second.length + 2 },
    )
    cy.getByDataHook("button-run-query")
      .should("contain.text", "Run selected query")
      .click()
    cy.wait("@probeQuery")
    cy.getEditorTabByTitle("Analysis").should("have.attr", "active")
    cy.get("[data-notebook-cell]").should("not.exist")
    cy.then(() => expect(executions).to.deep.equal([second]))
  })

  it("runs only the selected SQL and continues after an error", () => {
    const first = "SELECT 1 probe_one"
    const second = "SELECT 2 probe_two"
    load(`${first};\n${second};\nSELECT 3 probe_unselected;`)
    const executions = []
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: /probe_/ } },
      (req) => {
        const query = String(req.query.query)
        executions.push(query)
        req.reply(
          query === first
            ? {
                statusCode: 400,
                body: { query, position: 0, error: "Invalid test query" },
              }
            : rows(query),
        )
      },
    )
    cy.selectRange(
      { lineNumber: 1, column: 1 },
      { lineNumber: 2, column: second.length + 2 },
    )
    cy.getByDataHook("button-run-query")
      .should("contain", "Run selected queries")
      .find("svg")
      .should("be.visible")
    cy.getByDataHook("button-run-query").click()

    cy.get("[data-notebook-cell]").should("have.length", 2)
    cy.get("[data-notebook-cell]")
      .eq(0)
      .should("contain.text", "Invalid test query")
    cy.get("[data-notebook-cell]").eq(1).should("contain.text", "4 rows")
    cy.getByDataHook("notebook-batch-status")
      .invoke("text")
      .should(
        "match",
        /^Running completed in .+ with 1 successful and 1 failed queries$/,
      )
    cy.then(() => expect(executions).to.deep.equal([first, second]))
    // The query log keeps the summary after the notebook's line clears.
    cy.getByDataHook("notebook-batch-status").should("not.exist")
    cy.getByDataHook("expand-notifications").click()
    cy.getByDataHook("notifications-expanded")
      .find('[data-hook="success-notification"]')
      .invoke("text")
      .should(
        "match",
        /Running completed in .+ with 1 successful and 1 failed queries/,
      )
  })

  for (const stopAfterFailure of [true, false]) {
    it(`honors Run all’s stop-after-failure checkbox when ${stopAfterFailure ? "checked" : "unchecked"}`, () => {
      const executions = load(`${SQL}\n${SQL_TWO}`)
      cy.intercept(
        { method: "GET", pathname: "/exec", query: { query: /probe_one/ } },
        (req) => {
          const query = String(req.query.query)
          executions.push(query)
          req.reply({
            statusCode: 400,
            body: { query, position: 0, error: "Invalid test query" },
          })
        },
      )
      cy.getByDataHook("button-run-query-dropdown").click()
      cy.getByDataHook("button-run-script").click()
      if (stopAfterFailure) {
        cy.getByDataHook("stop-after-failure-checkbox").should("be.checked")
      } else {
        cy.getByDataHook("stop-after-failure-checkbox").uncheck()
      }
      cy.getByDataHook("run-all-queries-confirm").click()

      cy.get("[data-notebook-cell]")
        .eq(0)
        .should("contain.text", "Invalid test query")
      cy.get("[data-notebook-cell]")
        .eq(1)
        .should(
          "contain.text",
          stopAfterFailure ? "Skipped: a previous query failed." : "4 rows",
        )
      cy.getByDataHook("stop-notebook-batch").should("not.exist")
      if (stopAfterFailure) {
        cy.getByDataHook("notebook-batch-status").should(
          "have.text",
          "Stopped after running 1 failed query",
        )
      }
      checkBatchPaneHeights(2)
      cy.then(() => expect(executions).to.have.length(stopAfterFailure ? 1 : 2))
    })
  }

  it("stops a notebook batch and leaves completed results and unstarted cells in place", () => {
    const executions = load(`${SQL}\n${SQL_TWO}\nSELECT 3 probe_three;`)
    let finishSecond
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: /probe_two/ } },
      (req) => {
        const query = String(req.query.query)
        executions.push(query)
        return new Cypress.Promise((resolve) => {
          finishSecond = () => {
            req.reply(rows(query))
            resolve()
          }
        })
      },
    )
    cy.clickRunScript()
    cy.getByDataHook("notebook-batch-status").should(
      "have.text",
      "1/3 queries completed",
    )
    cy.wrap(null).should(() => expect(finishSecond).to.be.a("function"))
    cy.get("[data-notebook-cell]").eq(0).should("contain.text", "4 rows")
    cy.get("[data-notebook-cell]")
      .eq(0)
      .find('button[aria-label="Maximize"]')
      .click()
    cy.getByDataHook("notebook-toolbar").should("not.exist")
    cy.getByDataHook("stop-notebook-batch").should("be.visible")
    cy.getByDataHook("stop-notebook-batch").click()
    cy.getByDataHook("stop-notebook-batch").should("not.exist")
    cy.getByDataHook("notebook-batch-status").should(
      "have.text",
      "Stopped after running 1 successful query",
    )
    cy.getByDataHook("notifications-collapsed")
      .find('[data-hook="error-notification"]')
      .should("contain.text", "Stopped after running 1 successful query")
    cy.get('button[aria-label="Restore"]').click()
    cy.get("[data-notebook-cell]").eq(2).should("contain.text", "Not run")
    checkBatchPaneHeights(3)
    cy.then(() => {
      expect(executions).to.have.length(2)
      finishSecond()
    })
    cy.get("[data-notebook-cell]").eq(0).should("contain.text", "4 rows")
  })

  it("continues with the remaining queries after a queued cell is deleted", () => {
    const first = "SELECT 1 probe_one"
    const second = "SELECT 2 probe_two"
    const third = "SELECT 3 probe_three"
    const executions = load(`${first};\n${second};\n${third};`)
    let finishFirst
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: first } },
      (req) => {
        executions.push(first)
        return new Cypress.Promise((resolve) => {
          finishFirst = () => {
            req.reply(rows(first))
            resolve()
          }
        })
      },
    )
    cy.clickRunScript()
    cy.wrap(null).should(() => expect(finishFirst).to.be.a("function"))
    cy.get("[data-notebook-cell]")
      .eq(1)
      .scrollIntoView()
      .find('button[aria-label="More actions"]')
      .click()
    cy.contains('[role="menuitem"]', "Delete").click()
    cy.get("[data-notebook-cell]").should("have.length", 2)
    cy.then(() => finishFirst())
    cy.get("[data-notebook-cell]").eq(1).should("contain.text", "4 rows")
    cy.then(() => expect(executions).to.deep.equal([first, third]))
  })

  it("shows the query limit before running an oversized batch", () => {
    const executions = load(
      Array.from(
        { length: 201 },
        (_, index) => `SELECT ${index} probe_limit;`,
      ).join("\n"),
    )
    cy.clickRunScript()
    cy.contains("Cannot run more than 200 queries").should("be.visible")
    cy.getEditorTabByTitle("Analysis").should("have.attr", "active")
    cy.get("[data-notebook-cell]").should("not.exist")
    cy.then(() => expect(executions).to.be.empty)
  })

  it("executes nothing if the notebook cannot be created", () => {
    const executions = load(
      `${SQL}\n${SQL_TWO}`,
      Array.from({ length: 99 }, (_, index) => ({
        label: `Closed SQL ${index + 1}`,
        archived: true,
        archivedAt: index + 1,
        position: -1,
      })),
    )
    cy.clickRunScript()
    cy.contains(
      "Tab limit reached (100). Run all needs a free tab for its notebook.",
    ).should("be.visible")
    cy.getEditorTabByTitle("Analysis").should("have.attr", "active")
    cy.get("[data-notebook-cell]").should("not.exist")
    cy.then(() => expect(executions).to.be.empty)
  })

  it("opens a multi-query link as an idle notebook when execution is omitted", () => {
    const executions = load(SQL, [
      { label: "Existing notebook", notebookViewState: { cells: [] } },
    ])
    cy.getEditorTabByTitle("Existing notebook")
      .find(".chrome-tab-drag-handle")
      .click()
    cy.getEditorTabByTitle("Existing notebook").should("have.attr", "active")

    cy.visit(`/?query=${encodeURIComponent(`${SQL}\n${SQL_TWO}`)}`)
    cy.getEditorTabByTitle("Shared Query – notebook").should(
      "have.attr",
      "active",
    )
    cy.getEditorTabByTitle("Shared Query").should("not.exist")
    cy.get("[data-notebook-cell]").should("have.length", 2)
    cy.getByDataHook("share-link-confirmation-dialog").should("not.exist")
    cy.getByDataHook("stop-notebook-batch").should("not.exist")
    cy.then(() => expect(executions).to.be.empty)
  })

  it("runs shared reads in parallel even when one statement fails validation", () => {
    const executions = load()
    const first = "SELECT 1 probe_one"
    const invalid = "SELECT missing_column FROM long_sequence(1)"
    const second = "SELECT 2 probe_two"
    cy.intercept(
      {
        method: "GET",
        pathname: "/api/v1/sql/validate",
        query: { query: invalid },
      },
      {
        statusCode: 400,
        body: { query: invalid, position: 7, error: "Invalid column" },
      },
    )
    let finishFirst
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: /probe_one/ } },
      (req) => {
        const query = String(req.query.query)
        executions.push(query)
        return new Cypress.Promise((resolve) => {
          finishFirst = () => {
            req.reply({
              statusCode: 400,
              body: { query, position: 0, error: "Shared query failed" },
            })
            resolve()
          }
        })
      },
    )
    cy.visit(
      `/?query=${encodeURIComponent(`${first}; ${invalid}; ${second}`)}&executeQuery=true`,
    )
    cy.getEditorTabByTitle("Shared Query – notebook").should(
      "have.attr",
      "active",
    )
    cy.getEditorTabByTitle("Shared Query").should("not.exist")
    cy.getByDataHook("share-link-confirmation-dialog").should("not.exist")
    cy.get("[data-notebook-cell]")
      .eq(1)
      .should("contain.text", "Invalid column")
      .and("not.contain.text", "Queued")
    cy.get("[data-notebook-cell]").eq(2).should("contain.text", "4 rows")
    cy.wrap(null).should(() => {
      expect(executions).to.have.deep.members([first, second])
      expect(finishFirst).to.be.a("function")
    })
    cy.then(() => finishFirst())
    cy.get("[data-notebook-cell]")
      .eq(0)
      .should("contain.text", "Shared query failed")
    cy.location("search").should("not.contain", "executeQuery")
  })

  for (const proceed of [true, false]) {
    it(`opens the notebook before asking to run shared writes, then ${proceed ? "runs" : "cancels"}`, () => {
      const executions = load()
      const create = "CREATE TABLE transfer_test(x int)"
      const select = "SELECT x probe_one FROM transfer_test"
      let finishCreate
      cy.intercept(
        {
          method: "GET",
          pathname: "/exec",
          query: { query: /^CREATE TABLE transfer_test/ },
        },
        (req) => {
          executions.push(String(req.query.query))
          return new Cypress.Promise((resolve) => {
            finishCreate = () => {
              req.reply({ ddl: "OK" })
              resolve()
            }
          })
        },
      )
      cy.visit(
        `/?query=${encodeURIComponent(`${create}; ${select}`)}&executeQuery=true`,
      )
      cy.getEditorTabByTitle("Shared Query – notebook").should(
        "have.attr",
        "active",
      )
      cy.getEditorTabByTitle("Shared Query").should("not.exist")
      cy.get("[data-notebook-cell]").should("have.length", 2)
      cy.getByDataHook("share-link-confirmation-dialog")
        .should("be.visible")
        .and("contain.text", "a write statement")
      cy.then(() => expect(executions).to.be.empty)

      if (proceed) {
        cy.getByDataHook("share-link-confirmation-confirm").click()
        cy.wrap(null).should(() => {
          expect(executions).to.deep.equal([create])
          expect(finishCreate).to.be.a("function")
        })
        cy.then(() => finishCreate())
        cy.get("[data-notebook-cell]").eq(1).should("contain.text", "4 rows")
        cy.then(() => expect(executions).to.deep.equal([create, select]))
      } else {
        cy.getByDataHook("share-link-confirmation-cancel").click()
        cy.getByDataHook("share-link-confirmation-dialog").should("not.exist")
        cy.getEditorTabByTitle("Shared Query – notebook").should(
          "have.attr",
          "active",
        )
        cy.getEditorTabByTitle("Shared Query").should("not.exist")
        cy.get("[data-notebook-cell]").each(($cell) => {
          cy.wrap($cell).should("contain.text", "Not run")
        })
        cy.then(() => expect(executions).to.be.empty)
      }
    })
  }

  it("requires confirmation in the notebook if shared SQL validation cannot complete", () => {
    const executions = load()
    const first = "SELECT 1 probe_one"
    const second = "SELECT 2 probe_two"
    cy.intercept(
      {
        method: "GET",
        pathname: "/api/v1/sql/validate",
        query: { query: /probe_/ },
      },
      { statusCode: 500 },
    )
    cy.visit(
      `/?query=${encodeURIComponent(`${first}; ${second}`)}&executeQuery=true`,
    )
    cy.getEditorTabByTitle("Shared Query – notebook").should(
      "have.attr",
      "active",
    )
    cy.getEditorTabByTitle("Shared Query").should("not.exist")
    cy.getByDataHook("share-link-confirmation-dialog")
      .should("be.visible")
      .and("contain.text", "Could not classify the shared SQL")
    cy.then(() => expect(executions).to.be.empty)
    cy.getByDataHook("share-link-confirmation-confirm").click()
    cy.get("[data-notebook-cell]").eq(1).should("contain.text", "4 rows")
    cy.then(() => expect(executions).to.deep.equal([first, second]))
  })

  it("shows a failed read gate in its cell and completes the other reads", () => {
    const executions = load()
    const first = "SELECT 1 probe_one"
    const second = "SELECT 2 probe_two"
    let validations = 0
    cy.intercept(
      {
        method: "GET",
        pathname: "/api/v1/sql/validate",
        query: { query: first },
      },
      (req) => {
        validations++
        req.reply(
          validations === 1
            ? { query: first, columns: rows(first).columns, timestamp: 0 }
            : { statusCode: 500 },
        )
      },
    )
    cy.visit(
      `/?query=${encodeURIComponent(`${first}; ${second}`)}&executeQuery=true`,
    )
    cy.get("[data-notebook-cell]")
      .eq(0)
      .should("contain.text", "Could not validate this query")
    cy.get("[data-notebook-cell]").eq(1).should("contain.text", "4 rows")
    cy.getByDataHook("share-link-confirmation-dialog").should("not.exist")
    cy.then(() => expect(executions).to.deep.equal([second]))
  })

  it("aborts pending validations when a shared-link preflight request fails", () => {
    const executions = load()
    const first = "SELECT 1 probe_preflight_failure"
    const second = "SELECT 2 probe_preflight_pending"
    let failFirst
    let pendingSignal
    cy.visit(
      `/?query=${encodeURIComponent(`${first}; ${second}`)}&executeQuery=true`,
      {
        onBeforeLoad(win) {
          const fetch = win.fetch.bind(win)
          win.fetch = (input, init) => {
            const url = new URL(input, win.location.href)
            if (url.pathname === "/api/v1/sql/validate") {
              const sql = url.searchParams.get("query")
              if (sql === first) {
                return new Promise((resolve) => {
                  failFirst = () =>
                    resolve(new win.Response(null, { status: 500 }))
                })
              }
              if (sql === second) {
                pendingSignal = init.signal
                return new Promise((_, reject) => {
                  pendingSignal.addEventListener(
                    "abort",
                    () => reject(pendingSignal.reason),
                    { once: true },
                  )
                })
              }
            }
            return fetch(input, init)
          }
        },
      },
    )
    cy.wrap(null).should(() => {
      expect(failFirst).to.be.a("function")
      expect(pendingSignal?.aborted).to.equal(false)
    })
    cy.then(() => failFirst())
    cy.getByDataHook("share-link-confirmation-dialog").should("be.visible")
    cy.then(() => expect(pendingSignal.aborted).to.equal(true))
    cy.getByDataHook("share-link-confirmation-cancel").click()
    cy.getByDataHook("share-link-confirmation-dialog").should("not.exist")
    cy.then(() => expect(executions).to.be.empty)
  })

  it("keeps a shared single query in the SQL editor", () => {
    const executions = load()
    const query = "SELECT 1 probe_one"
    cy.visit(`/?query=${encodeURIComponent(query)}&executeQuery=true`)
    cy.getEditorTabByTitle("Shared Query").should("have.attr", "active")
    cy.getByDataHook("result-add-notebook").should("be.enabled")
    cy.get("[data-notebook-cell]").should("not.exist")
    cy.then(() => expect(executions).to.deep.equal([query]))
  })

  it("counts statements beyond the editor viewport toward the shared query cap", () => {
    const executions = load()
    const script = Array.from(
      { length: 201 },
      (_, index) => `SELECT ${index} probe_limit;`,
    ).join("\n".repeat(4))
    cy.visit(`/?query=${encodeURIComponent(script)}&executeQuery=true`)
    cy.contains("Cannot run more than 200 queries").should("be.visible")
    cy.getEditorTabByTitle("Analysis").should("have.attr", "active")
    cy.getEditorTabByTitle("Shared Query").should("not.exist")
    cy.get("[data-notebook-cell]").should("not.exist")
    cy.then(() => expect(executions).to.be.empty)
  })
})
