/// <reference types="cypress" />

// The console sends its SQL over QWP, QuestDB's binary WebSocket protocol,
// and over `/exec` only where QWP cannot serve a request.

const baseUrl = Cypress.config("baseUrl")
const table = `qwp_e2e_${Date.now()}`
const typesTable = `qwp_e2e_types_${Date.now()}`
const sleepQuery = "sleep(30.0) /* qwp_cancel_journey */"

let httpQueries = []

const loadBuffer = (buffer, onBeforeLoad) => {
  httpQueries = []
  cy.intercept("GET", "**/exec*", (request) => {
    httpQueries.push(new URL(request.url).searchParams.get("query"))
  })
  cy.loadConsoleWithAuth(false, {}, { buffers: [buffer], onBeforeLoad })
  // The console's first reads open the first connection.
  cy.window().its("__sqlRequests.qwp").should("be.above", 0)
}

const loadConsole = (query, onBeforeLoad) =>
  loadBuffer({ value: query }, onBeforeLoad)

// A notebook whose one cell runs `sql` with the notebook's `variables`.
const loadNotebook = (variables, sql, onBeforeLoad) =>
  loadBuffer(
    {
      label: "Variables",
      notebookViewState: {
        settings: { variables },
        cells: [
          { id: "query", position: 0, value: sql, paneView: "editor_result" },
        ],
      },
    },
    onBeforeLoad,
  )

const queryCell = () => cy.get('[data-notebook-cell][data-cell-id="query"]')

const runCell = () => queryCell().find('[aria-label="Run cell"]').click()

// Waits until QuestDB no longer runs a query whose text holds the mark, and
// fails once the deadline has passed.
const awaitQueryStopped = (mark, deadline) =>
  cy
    .execAdminQuery(
      // The split mark keeps this query from finding itself.
      `select query_id from query_activity() where query like '%${mark.slice(0, -3)}' || '${mark.slice(-3)}%'`,
    )
    .then(({ body }) => {
      if (body.dataset.length === 0) return
      if (Date.now() > deadline) {
        throw new Error(`QuestDB still runs the query marked ${mark}`)
      }
      cy.wait(250)
      awaitQueryStopped(mark, deadline)
    })

const sentOverHttp = (text) =>
  cy.then(() => httpQueries.filter((query) => query?.includes(text)))

// The console's QWP connections ask for version 1 of QWP, the only one a
// QuestDB without INTERVAL and NULL results speaks.
const askForQwpVersion1 = (win) => {
  const PageWebSocket = win.WebSocket
  win.WebSocket = class extends PageWebSocket {
    constructor(url, protocols) {
      const target = new URL(url)
      if (target.searchParams.has("qwp_max_version")) {
        target.searchParams.set("qwp_max_version", "1")
      }
      super(target.toString(), protocols)
    }
  }
}

// A run with `--expose sqlTransport=http` has no QWP to test.
const describeQwp =
  Cypress.expose("sqlTransport") === "http" ? describe.skip : describe

describeQwp("SQL over QWP", () => {
  after(() => {
    cy.execAdminQuery(`DROP TABLE IF EXISTS ${table};`)
    cy.execAdminQuery(`DROP TABLE IF EXISTS ${typesTable};`)
    cy.execAdminQuery(
      "select query_id from query_activity() where query like '%qwp_cancel_journey%'",
    ).then(({ body }) => {
      for (const [id] of body.dataset ?? []) {
        cy.request({
          url: `${baseUrl}/exec`,
          qs: { query: `CANCEL QUERY ${id}` },
          headers: { Authorization: `Basic ${btoa("admin:quest")}` },
          failOnStatusCode: false,
        })
      }
    })
  })

  it("shows the values QuestDB streams, as /exec would send them", () => {
    // Given
    loadConsole(
      "select x, x * 9007199254740993L l, 0.1::float f, " +
        "'2024-01-02T03:04:05.123456Z'::timestamp ts, " +
        "'11111111-2222-3333-4444-555555555555'::uuid u, " +
        "cast(null as varchar) n from long_sequence(2)",
    )

    // When
    cy.clickRunQuery()

    // Then
    cy.getGridCellAt(0, 0).should("have.text", "1")
    cy.getGridCellAt(1, 1).should("have.text", "18014398509481986")
    cy.getGridCellAt(0, 2).should("have.text", "0.1")
    cy.getGridCellAt(0, 3).should("have.text", "2024-01-02T03:04:05.123456Z")
    cy.getGridCellAt(0, 4).should(
      "have.text",
      "11111111-2222-3333-4444-555555555555",
    )
    cy.getGridCellAt(0, 5).should("have.text", "null")
    sentOverHttp("9007199254740993L").should("be.empty")
  })

  it("shows INTERVAL and NULL values as /exec would send them", () => {
    // Given
    loadConsole(
      "select interval('2024-01-02T03:04:05.123456Z'::timestamp, " +
        "'2024-01-02T03:04:05.987654Z'::timestamp) i, " +
        "interval('2024-01-02T03:04:05.123456789Z'::timestamp_ns, " +
        "'2024-01-02T03:04:05.999999999Z'::timestamp_ns) i_ns, " +
        "1:3 r, null n from long_sequence(1)",
    )

    // When
    cy.clickRunQuery()

    // Then
    cy.getGridCellAt(0, 0).should(
      "have.text",
      "('2024-01-02T03:04:05.123Z', '2024-01-02T03:04:05.987Z')",
    )
    cy.getGridCellAt(0, 1).should(
      "have.text",
      "('2024-01-02T03:04:05.123Z', '2024-01-02T03:04:05.999Z')",
    )
    cy.getGridCellAt(0, 2).should("have.text", "('1', '3')")
    cy.getGridCellAt(0, 3).should("have.text", "null")
    // `/exec` reports the type of the NULL literal as STRING.
    cy.get("[role='columnheader']").eq(3).should("contain", "string")
    sentOverHttp("1:3 r").should("be.empty")
  })

  it("shows LONG128 values in hex, which /exec cannot send", () => {
    // Given
    loadConsole(
      "select to_long128(1, 2) l, to_long128(-1, -1) m, " +
        "to_long128(null, null) n from long_sequence(1)",
    )

    // When
    cy.clickRunQuery()

    // Then
    cy.getGridCellAt(0, 0).should("have.text", "0x020000000000000001")
    cy.getGridCellAt(0, 1).should("have.text", "0x" + "f".repeat(32))
    cy.getGridCellAt(0, 2).should("have.text", "null")
    cy.get("[role='columnheader']").eq(0).should("contain", "long128")
    sentOverHttp("to_long128(").should("be.empty")
  })

  it("names column types as /exec does", () => {
    // Given: a DOUBLE[][] column that is NULL in every row, so no value tells
    // its dimensions
    cy.execAdminQuery(
      `CREATE TABLE ${typesTable} (s STRING, d DECIMAL(10, 2), arr DOUBLE[][]);`,
    )
    cy.execAdminQuery(`INSERT INTO ${typesTable} VALUES ('a', 12.34m, NULL);`)
    loadConsole(`select * from ${typesTable}`)

    // When
    cy.clickRunQuery()

    // Then
    cy.getGridCellAt(0, 0).should("have.text", "a")
    cy.getGridCellAt(0, 1).should("have.text", "12.34")
    cy.get("[role='columnheader']").eq(0).should("contain", "string")
    cy.get("[role='columnheader']").eq(1).should("contain", "decimal(10,2)")
    cy.get("[role='columnheader']").eq(2).should("contain", "double[][]")
    sentOverHttp(typesTable).should("be.empty")
  })

  it("shows BINARY values as /exec does, without streaming their bytes", () => {
    // Given: 100 values of 64 KiB, about half of them NULL
    loadConsole("select x, rnd_bin(65536, 65536, 1) b from long_sequence(100)")
    let bytesBefore = 0
    cy.window().then((win) => {
      bytesBefore = win.__sqlRequests.qwpBytes
    })

    // When
    cy.clickRunQuery()

    // Then
    cy.getGridCellAt(0, 0).should("have.text", "1")
    // `/exec` sends every BINARY value as [], which the grid shows empty.
    cy.getGridCellAt(0, 1).should("have.text", "")
    cy.getGridCellAt(1, 1).should("have.text", "")
    cy.getGridViewport().scrollTo("bottom")
    cy.getGridCellAt(99, 0).should("have.text", "100")
    // Fewer bytes than 10 of the values take, other reads included.
    cy.window().should((win) => {
      expect(win.__sqlRequests.qwpBytes - bytesBefore).to.be.below(10 * 65536)
    })
    sentOverHttp("rnd_bin(").should("be.empty")
  })

  it("loads deep pages over QWP", () => {
    // Given
    loadConsole("select x a, x * 10 b from long_sequence(5000)")
    cy.clickRunQuery()
    cy.getGridCellAt(0, 0).should("have.text", "1")

    // When
    cy.getGridViewport().scrollTo("bottom")

    // Then
    cy.getGridCellAt(4999, 0).should("have.text", "5000")
    cy.getGridCellAt(4999, 1).should("have.text", "50000")
    sentOverHttp("long_sequence(5000)").should("be.empty")
  })

  it("marks where the query fails", () => {
    // Given
    loadConsole("select foo from long_sequence(1)")

    // When
    cy.clickRunQuery()

    // Then
    cy.getByDataHook("error-notification").should(
      "contain",
      "Invalid column: foo",
    )
    cy.window().should((win) => {
      const model = win.monaco.editor.getEditors()[0].getModel()
      const markers = win.monaco.editor.getModelMarkers({
        resource: model.uri,
      })
      expect(markers.map((marker) => model.getValueInRange(marker))).to.include(
        "foo",
      )
    })
    sentOverHttp("select foo").should("be.empty")
  })

  it("runs statements", () => {
    // Given
    loadConsole(
      `CREATE TABLE ${table} (ts TIMESTAMP, x LONG) TIMESTAMP(ts) PARTITION BY DAY WAL;`,
    )

    // When
    cy.clickRunQuery()

    // Then
    cy.getByDataHook("success-notification").should("contain", table)

    // When
    cy.clearEditor()
    cy.typeQueryDirectly(`INSERT INTO ${table} VALUES (now(), 42);`)
    cy.clickRunQuery()

    // Then
    cy.getByDataHook("success-notification").should("contain", "INSERT")
    sentOverHttp(table).should("be.empty")
  })

  it("runs a notebook cell with the notebook's variables", () => {
    // Given a notebook whose cell reads its variables, one of which reads
    // another
    loadNotebook(
      [
        { name: "lo", value: "3" },
        { name: "label", value: "concat('from ', @lo)" },
      ],
      "select x, @label label from long_sequence(5) where x >= @lo",
    )

    // When
    runCell()

    // Then
    queryCell()
      .find('[data-hook="success-notification"]', { timeout: 20000 })
      .should("be.visible")
    queryCell().find('[data-hook="grid-row"]').should("have.length", 3)
    queryCell()
      .find("[data-grid-coordinate='cell-0-0']")
      .should("have.text", "3")
    queryCell()
      .find("[data-grid-coordinate='cell-0-1']")
      .should("have.text", "from 3")
    sentOverHttp("long_sequence(5) where x >= @lo").should("be.empty")
  })

  it("names the variable a notebook cell fails in", () => {
    // Given a notebook whose second variable calls no function QuestDB has
    loadNotebook(
      [
        { name: "a", value: "1" },
        { name: "b", value: "nope(@a)" },
      ],
      "select @b from long_sequence(1)",
    )

    // When
    runCell()

    // Then
    queryCell()
      .find('[data-hook="error-notification"]', { timeout: 20000 })
      .should("contain", "nope")
      .and("contain", "(in variable @b)")
    sentOverHttp("select @b from").should("be.empty")
  })

  it("leaves notebook variables a QuestDB on QWP version 1 cannot read to /exec", () => {
    // Given
    loadNotebook(
      [{ name: "lo", value: "3" }],
      "select x from long_sequence(5) where x >= @lo",
      askForQwpVersion1,
    )

    // When
    runCell()

    // Then
    queryCell()
      .find('[data-hook="success-notification"]', { timeout: 20000 })
      .should("be.visible")
    queryCell().find('[data-hook="grid-row"]').should("have.length", 3)
    sentOverHttp("long_sequence(5) where x >= @lo").should("have.length", 1)
  })

  it("leaves results a QuestDB on QWP version 1 cannot send to /exec", () => {
    // Given
    loadConsole(
      "select interval(0::timestamp, 1000000::timestamp) i",
      askForQwpVersion1,
    )

    // When
    cy.clickRunQuery()

    // Then
    cy.getGridCellAt(0, 0).should(
      "have.text",
      "('1970-01-01T00:00:00.000Z', '1970-01-01T00:00:01.000Z')",
    )
    sentOverHttp("select interval(").should("have.length", 1)
  })

  it("cancels a running query and runs the next one", () => {
    // Given
    loadConsole(sleepQuery)
    cy.getByDataHook("button-run-query").click()
    cy.getByDataHook("button-cancel-query").should("be.visible")

    // When
    cy.getByDataHook("button-cancel-query").click()

    // Then
    cy.getByDataHook("button-run-query").should("be.visible")
    cy.expandNotifications()
    cy.getExpandedNotifications().should("contain", "Cancelled by user")
    // QuestDB stops it too, long before its 30 seconds, as it does when the
    // console aborts an /exec request.
    cy.then(() => awaitQueryStopped("qwp_cancel_journey", Date.now() + 10000))

    // When
    cy.clearEditor()
    cy.typeQueryDirectly("select 7 seven")
    cy.clickRunQuery()

    // Then
    cy.getGridCellAt(0, 0).should("have.text", "7")
    sentOverHttp("qwp_cancel_journey").should("be.empty")
  })
})
