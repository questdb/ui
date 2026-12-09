/// <reference types="cypress" />

// Opens the generated monitoring dashboards and runs every statement against
// the real QuestDB, including the history panels. The console builds those only when
// telemetry is enabled, so the spec reports it as enabled. WAL telemetry is
// recorded regardless of that setting; materialized view telemetry is not.
// Without it (CI runs with telemetry disabled) the spec creates a table with
// the server's materialized view telemetry schema under the same name, so the
// server still compiles those statements; with it, the spec checks that the
// real table still has that schema.

// These tests stub or inspect `/exec` requests, which carry the console's SQL
// only over HTTP.
Cypress.expose("sqlTransport", "http")

const TABLE = "btc_trades"
const MATVIEW = "btc_trades_mv"
const MATVIEW_TELEMETRY = "sys.telemetry_mat_view"
const MATVIEW_TELEMETRY_COLUMNS = [
  ["created", "TIMESTAMP"],
  ["event", "SHORT"],
  ["view_table_id", "INT"],
  ["base_table_txn", "LONG"],
  ["invalidation_reason", "VARCHAR"],
  ["latency", "FLOAT"],
]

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

// The requests a notebook sends for a cell: one per statement, each as
// written, with the notebook's variables in the `variables` parameter
// (assignments joined as the console joins them).
const statementsOf = (view) => {
  const variables = (view.settings?.variables ?? [])
    .map((v) => `@${v.name} := ${v.value}`)
    .join("\n, ")
  return view.cells
    .filter((cell) => cell.type !== "markdown")
    .flatMap((cell) =>
      cell.value
        .split(/;\s*\n/)
        .map((sql) => ({ cell: cell.name, sql: sql.trim(), variables })),
    )
}

// The dashboard opens in Preview, where a grid shows its rows without the
// status line above them; an error would still show.
const expectHealthRow = (name) => {
  cy.getByDataHook("notebook-cell-result-pane").within(() => {
    cy.get('[data-hook="grid-row"]', { timeout: 20000 }).should(
      "have.length",
      1,
    )
    cy.contains(name).should("be.visible")
  })
  cy.getByDataHook("error-notification").should("not.exist")
}

const exec = (sql, limit = "0,5", variables) =>
  cy.request({
    method: "GET",
    url: `${Cypress.config("baseUrl")}/exec`,
    qs: { query: sql, limit, ...(variables ? { variables } : {}) },
    headers: { Authorization: `Basic ${btoa("admin:quest")}` },
    failOnStatusCode: false,
  })

describe("monitoring dashboards on a real server", () => {
  let standInTelemetry = false

  before(() => {
    cy.createTable(TABLE)
    cy.execAdminQuery(
      `INSERT INTO ${TABLE} VALUES ('BTC-USD', 'buy', 100.5, 0.25, now()), ('BTC-USD', 'sell', 101.0, 0.5, now())`,
    )
    cy.createMaterializedView(MATVIEW)
    exec(`SELECT 1 FROM '${MATVIEW_TELEMETRY}' LIMIT 1`).then(({ body }) => {
      if (body.error === undefined) {
        exec(
          `SELECT "column", type FROM table_columns('${MATVIEW_TELEMETRY}')`,
          "0,100",
        ).then(({ body: columns }) =>
          expect(columns.dataset, `${MATVIEW_TELEMETRY} schema`).to.deep.eq(
            MATVIEW_TELEMETRY_COLUMNS,
          ),
        )
        return
      }
      standInTelemetry = true
      const columns = MATVIEW_TELEMETRY_COLUMNS.map(
        ([name, type]) => `${name} ${type}`,
      ).join(", ")
      cy.execAdminQuery(
        `CREATE TABLE '${MATVIEW_TELEMETRY}' (${columns}) TIMESTAMP(created) PARTITION BY DAY`,
      )
    })
  })

  after(() => {
    cy.execAdminQuery(`DROP MATERIALIZED VIEW IF EXISTS ${MATVIEW};`)
    cy.dropTableIfExists(TABLE)
    if (standInTelemetry)
      cy.execAdminQuery(`DROP TABLE IF EXISTS '${MATVIEW_TELEMETRY}';`)
  })

  beforeEach(() => {
    cy.intercept(
      {
        method: "GET",
        pathname: "/exec",
        query: { query: /^telemetry_config/ },
      },
      (req) =>
        req.continue((res) => {
          const enabled = res.body.columns?.findIndex(
            ({ name }) => name === "enabled",
          )
          res.body.dataset?.forEach((row) => {
            row[enabled] = true
          })
        }),
    )
    cy.loadConsoleWithAuth()
    cy.refreshSchema()
  })

  // The new tab is in the tab bar while the dashboard's first queries run.
  // Opening it then must still fill the panels.
  it("fills a panel whose first run was in flight when the tab was opened", () => {
    let delayed = false
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: /Suspend reason/ } },
      (req) => {
        if (delayed) return
        delayed = true
        req.on("response", (res) => res.setDelay(4000))
      },
    )
    cy.expandTables()
    cy.openDetailsDrawer(TABLE, "table")
    cy.getByDataHook("table-details-monitoring-dashboard").click()
    cy.getByDataHook("table-details-monitoring-dashboard-progress").should(
      "exist",
    )
    cy.getEditorTabByTitle(`${TABLE} · monitoring`)
      .find(".chrome-tab-drag-handle")
      .click()
    cy.contains("[data-notebook-cell]", "Live table health", {
      timeout: 20000,
    }).within(() => expectHealthRow(TABLE))
  })

  for (const [name, kind] of [
    [TABLE, "table"],
    [MATVIEW, "matview"],
  ])
    it(`opens the ${kind} dashboard and runs every panel without an error`, () => {
      cy.intercept({
        method: "GET",
        pathname: "/exec",
        query: { variables: /^@window_minutes := 30\b/ },
      }).as("dashboardQuery")
      if (kind === "table") cy.expandTables()
      else cy.expandMatViews()
      cy.openDetailsDrawer(name, kind)
      cy.getByDataHook("table-details-monitoring-dashboard")
        .should("be.enabled")
        .click()
      cy.getEditorTabByTitle(`${name} · monitoring`).should(
        "have.attr",
        "active",
      )
      // What the user sees first: the dashboard in Preview, and the live
      // health panel showing the row.
      cy.getByDataHook("notebook-edit").should("be.visible")
      cy.contains("[data-notebook-cell]", /Live (table|view) health/, {
        timeout: 20000,
      }).within(() => expectHealthRow(name))

      // The console sends each panel's statement as written, its variables
      // in the `variables` parameter.
      cy.wait("@dashboardQuery")
        .its("request.query")
        .should((query) => {
          expect(query.query).to.include(`'${name}'`)
          expect(query.query).not.to.match(/\bDECLARE\b/)
        })

      // Every other panel's SQL, including those not scrolled into view.

      readBuffers().then((buffers) => {
        const dashboard = buffers.find(
          (buffer) =>
            buffer.templateId?.startsWith("monitoring:") &&
            buffer.monitoring?.target.name === name,
        )
        expect(dashboard, "dashboard notebook").to.exist
        const statements = statementsOf(dashboard.notebookViewState)
        expect(
          statements.some(({ sql }) => sql.includes("sys.telemetry_wal")),
          "history panels",
        ).to.be.true
        // A view's refresh panels need telemetry_config to report telemetry
        // as enabled.
        if (kind === "matview")
          expect(
            statements.some(({ sql }) => sql.includes(MATVIEW_TELEMETRY)),
            "refresh history panels",
          ).to.be.true

        for (const { cell, sql, variables } of statements) {
          expect(variables, `${cell} variables`).to.match(
            /^@window_minutes := 30\b/,
          )
          exec(sql, "0,5", variables).then(({ body }) => {
            expect(body.error, `${cell}: ${body.error}`).to.be.undefined
            if (/^Live (table|view) health$/.test(cell))
              expect(body.count, `${cell} rows`).to.eq(1)
          })
        }
      })
    })
})

describe("monitoring dashboards opened in the background", () => {
  const BACKGROUND_TABLE = "integration_wal_preview"

  before(() => {
    cy.execAdminQuery(`CREATE TABLE ${BACKGROUND_TABLE} AS (
      SELECT timestamp_sequence(1773577800000000, 1000000) ts, x amount
      FROM long_sequence(3)
    ) TIMESTAMP(ts) PARTITION BY DAY WAL`)
  })
  after(() => cy.dropTableIfExists(BACKGROUND_TABLE))

  it("preserves the active tab when Table Details closes and View opens the populated dashboard in Preview", () => {
    // Given a disposable WAL table and a first health read held in the background
    const table = BACKGROUND_TABLE
    const dashboard = `${table} · monitoring`
    const healthQuery = /Suspend reason[\s\S]*integration_wal_preview/
    // Hold later health reads too: the displayed row must come from the
    // initial result, not from some refresh that happens after View.
    let releaseInitial
    const laterReads = []
    cy.intercept(
      { method: "GET", pathname: "/exec", query: { query: healthQuery } },
      (req) => {
        req.alias = "initialHealth"
        if (!releaseInitial) {
          return new Cypress.Promise((resolve) => {
            releaseInitial = () => {
              req.continue()
              resolve()
            }
          })
        }
        // Don't let a later refresh supply the row before View opens it.
        return new Cypress.Promise((resolve) => {
          laterReads.push(() => {
            req.continue()
            resolve()
          })
        })
      },
    )
    cy.loadConsoleWithAuth(
      false,
      {},
      { buffers: [{ label: "Analysis", value: "select 1;" }] },
    )
    cy.ensureDataSourcesPanel()
    cy.expandTables()
    cy.openDetailsDrawer(table, "table")
    cy.getByDataHook("table-details-monitoring-dashboard")
      .should("be.enabled")
      .click()
    cy.getByDataHook("table-details-monitoring-dashboard-progress").should(
      "exist",
    )
    cy.wrap(null).should(() => expect(releaseInitial).to.be.a("function"))
    cy.getEditorTabByTitle(dashboard).should("not.have.attr", "active")

    // When the initiating drawer closes before the result is returned
    cy.getByDataHook("sidebar-close-button").click()
    cy.getByDataHook("table-details-drawer").should("not.exist")
    cy.getEditorTabByTitle("Analysis").should("have.attr", "active")
    cy.then(() => releaseInitial())
    cy.wait("@initialHealth")
      .its("response.body.dataset.0")
      .should((row) => {
        // The console client can request quoted LONGs from QuestDB.
        expect(
          row.slice(0, 3).map(String),
          "database health row",
        ).to.deep.equal([table, "3", "Running"])
      })

    // Then exactly one ready toast offers View without stealing focus
    const ready = `Monitoring dashboard for ${table} is ready.`
    cy.get(".Toastify", { timeout: 6000 }).should(($toasts) => {
      const matches = $toasts
        .find('[role="alert"]')
        .filter((_, alert) => alert.textContent.includes(ready))
      expect(matches, "one background dashboard ready toast").to.have.length(1)
    })
    cy.getEditorTabByTitle("Analysis").should("have.attr", "active")
    cy.get("@initialHealth.all").should("have.length", 1)
    cy.contains('[role="alert"]', ready)
      .contains("button", /^View$/)
      .click()
    cy.getEditorTabByTitle(dashboard).should("have.attr", "active")
    cy.getByDataHook("notebook-edit").should("be.visible")
    cy.contains("[data-notebook-cell]", "Live table health")
      .find('[data-hook="notebook-cell-result-pane"] [data-hook="grid-row"]')
      .should(($rows) => {
        expect($rows).to.have.length(1)
        const values = Array.from(
          $rows[0].querySelectorAll('[data-hook="grid-cell"]'),
          (cell) => cell.textContent.trim(),
        )
        expect(values.slice(0, 3), "restored health grid").to.deep.equal([
          table,
          "3",
          "Running",
        ])
      })
    cy.then(() => laterReads.forEach((reply) => reply()))
  })
})
