require("cypress-real-events")

require("@4tw/cypress-drag-drop")

const { ctrlOrCmd, escapeRegExp, seedNotebookOnboarding } = require("./utils")
const { seedConsoleStorage } = require("./utils/consoleStorage")

const contextPath = process.env.QDB_HTTP_CONTEXT_WEB_CONSOLE || ""
const baseUrl =
  Cypress.config("baseUrl") || `http://localhost:9999${contextPath}`

const tableSchemas = {
  btc_trades:
    "CREATE TABLE IF NOT EXISTS 'btc_trades' (symbol SYMBOL capacity 256 CACHE, side SYMBOL capacity 256 CACHE, price DOUBLE, amount DOUBLE, timestamp TIMESTAMP) timestamp (timestamp) PARTITION BY DAY WAL DEDUP UPSERT KEYS(symbol, price, amount, timestamp);",
  chicago_weather_stations:
    "CREATE TABLE IF NOT EXISTS 'chicago_weather_stations' (MeasurementTimestamp TIMESTAMP, StationName SYMBOL capacity 256 CACHE, AirTemperature DOUBLE, WetBulbTemperature DOUBLE, Humidity INT, RainIntensity DOUBLE, IntervalRain DOUBLE, TotalRain DOUBLE, PrecipitationType INT, WindDirection INT, WindSpeed DOUBLE, MaximumWindSpeed DOUBLE, BarometricPressure DOUBLE, SolarRadiation INT, Heading INT, BatteryLife DOUBLE, MeasurementTimestampLabel STRING, MeasurementID STRING) timestamp (MeasurementTimestamp) PARTITION BY MONTH WAL DEDUP UPSERT KEYS(MeasurementTimestamp, StationName);",
  ecommerce_stats:
    "CREATE TABLE IF NOT EXISTS 'ecommerce_stats' (ts TIMESTAMP, country SYMBOL capacity 256 CACHE, category SYMBOL capacity 256 CACHE, visits LONG, unique_visitors LONG, sales DOUBLE,  number_of_products INT) timestamp (ts) PARTITION BY DAY WAL DEDUP UPSERT KEYS(ts, country, category);",
  test_trades:
    "CREATE TABLE IF NOT EXISTS test_trades (symbol SYMBOL, price DOUBLE, ts TIMESTAMP) TIMESTAMP(ts) PARTITION BY DAY WAL;",
  gitlog:
    "CREATE TABLE IF NOT EXISTS 'gitlog' (committed_datetime TIMESTAMP, repo SYMBOL capacity 256 CACHE, author_name SYMBOL capacity 256 CACHE, summary STRING, size INT, insertions INT, deletions INT, lines INT, files INT) timestamp (committed_datetime) PARTITION BY MONTH WAL DEDUP UPSERT KEYS(committed_datetime, repo, author_name);",
  my_publics: "CREATE TABLE IF NOT EXISTS 'my_publics' (public STRING);",
  my_secrets: "CREATE TABLE IF NOT EXISTS 'my_secrets' (secret STRING);",
  my_secrets2: "CREATE TABLE IF NOT EXISTS 'my_secrets2' (secret STRING);",
  contains_magicword:
    "CREATE TABLE IF NOT EXISTS 'contains_magicword' (ts TIMESTAMP, magicword VARCHAR) timestamp (ts) PARTITION BY DAY;",
  contains_simpleword:
    "CREATE TABLE IF NOT EXISTS 'contains_simpleword' (timestamp TIMESTAMP, simpleword VARCHAR) timestamp (timestamp) PARTITION BY DAY;",
  btc_trades_no_wal:
    "CREATE TABLE IF NOT EXISTS 'btc_trades_no_wal' (symbol SYMBOL capacity 256 CACHE, side SYMBOL capacity 256 CACHE, price DOUBLE, amount DOUBLE, timestamp TIMESTAMP) timestamp (timestamp) PARTITION BY DAY BYPASS WAL;",
}

const materializedViewSchemas = {
  btc_trades_mv:
    "CREATE MATERIALIZED VIEW IF NOT EXISTS btc_trades_mv WITH BASE btc_trades as (" +
    "SELECT timestamp, avg(amount) avg FROM btc_trades SAMPLE BY 1m) PARTITION BY week;",
  btc_trades_mv_on_mv:
    "CREATE MATERIALIZED VIEW IF NOT EXISTS btc_trades_mv_on_mv as (" +
    "SELECT timestamp, avg(avg) avg FROM btc_trades_mv SAMPLE BY 1h) PARTITION BY week;",
}

const viewSchemas = {
  btc_trades_view:
    "CREATE VIEW IF NOT EXISTS btc_trades_view AS SELECT * FROM btc_trades;",
}

const liveViewSchemas = {
  btc_trades_lv:
    "CREATE LIVE VIEW IF NOT EXISTS btc_trades_lv FLUSH EVERY 1s IN MEMORY 5s START FROM BEGINNING AS " +
    "SELECT timestamp, symbol, avg(price) OVER (PARTITION BY symbol ORDER BY timestamp ROWS 100 PRECEDING) AS moving_avg FROM btc_trades;",
}

Cypress.on("uncaught:exception", (err) => {
  // Monaco editor's word highlighter throws "Canceled" errors during rapid tab switching
  // when restoreViewState cancels pending async operations - this is harmless
  if (err.message.includes("Canceled")) {
    return false
  }
  // Monaco loads its worker about a second after the page. A test that reloads
  // the page at that moment ends the load - this is harmless
  if (err.message.includes("importScripts")) {
    return false
  }
})

Cypress.on("window:before:load", (win) => {
  seedNotebookOnboarding(win)

  const OriginalRO = win.ResizeObserver
  win.ResizeObserver = class extends OriginalRO {
    constructor(cb) {
      super((entries, observer) => {
        win.requestAnimationFrame(() => {
          try {
            cb(entries, observer)
          } catch {
            /* swallow callback errors */
          }
        })
      })
    }
  }
})

before(() => {
  indexedDB.deleteDatabase("web-console")
})

beforeEach(() => {
  // Preserve Cypress 10 cleanup for suites that keep the page between tests.
  cy.clearLocalStorage()
  cy.clearCookies()

  cy.intercept(
    {
      method: "GET",
      url: "/github/latest",
      hostname: "github-api.questdb.io",
    },
    (req) => {
      req.reply("{}")
    },
  )

  cy.intercept(
    {
      method: "POST",
      url: "/**",
      hostname: "fara.questdb.io",
    },
    (req) => {
      req.reply("{}")
    },
  ).as("addTelemetry")

  cy.intercept(
    {
      method: "POST",
      url: "/**",
      hostname: "alurin.questdb.io",
    },
    (req) => {
      req.reply("{}")
    },
  ).as("addTelemetry")

  cy.intercept(
    {
      method: "GET",
      url: "/api/news*",
      hostname: "cloud.questdb.com",
    },
    (req) => {
      req.reply("[]")
    },
  )
})

Cypress.Commands.add("clearSimulatedWarnings", () => {
  cy.execAdminQuery("select simulate_warnings('', '');")
})

// The chat button toggles the chat, so it is clicked only while closed.
Cypress.Commands.add("openChat", () => {
  cy.get("body").then(($body) => {
    if ($body.find('[data-hook="ai-chat-window"]').length === 0) {
      cy.getByDataHook("ai-chat-button").click()
    }
  })
  cy.getByDataHook("ai-chat-window").should("be.visible")
})

// The model picker lives in the chat composer, so the chat opens first.
Cypress.Commands.add("openModelPicker", () => {
  cy.openChat()
  cy.getByDataHook("chat-model-picker").click()
  // The picker opens only the selected model's provider; specs list them all.
  cy.get("body").then(($body) => {
    const collapsed = $body.find(
      '[data-hook="chat-model-picker-group"][aria-expanded="false"]',
    )
    if (collapsed.length > 0) cy.wrap(collapsed).click({ multiple: true })
  })
})

Cypress.Commands.add("getByDataHook", (name, options) =>
  cy.get(`[data-hook="${name}"]`, options),
)

Cypress.Commands.add("containsByDataHook", (name, text, options) =>
  cy.contains(`[data-hook="${name}"]`, text, options),
)

Cypress.Commands.add("getByRoleAttribute", (name) => cy.get(`[role="${name}"]`))

Cypress.Commands.add("getGrid", () =>
  cy
    .get("[data-hook='grid-viewport'] [data-hook='grid-canvas']")
    .should("be.visible"),
)

Cypress.Commands.add("getGridViewport", () =>
  cy.get("[data-hook='grid-viewport']"),
)

Cypress.Commands.add("getGridRow", (n) =>
  cy.get("[data-hook='grid-row']").filter(":visible").eq(n),
)

Cypress.Commands.add("getColumnName", (n) =>
  cy.get("[data-hook='grid-header-name']").eq(n).invoke("text"),
)

Cypress.Commands.add("getGridCol", (n) =>
  cy.get("[data-hook='grid-cell']").filter(":visible").eq(n),
)

Cypress.Commands.add("getGridRows", () =>
  cy.get("[data-hook='grid-row']").filter(":visible"),
)

Cypress.Commands.add("getGridCellAt", (row, col) =>
  cy.get(`[data-grid-coordinate='cell-${row}-${col}']`),
)

Cypress.Commands.add("getActiveCell", () =>
  cy.get("[data-hook='grid-cell'][aria-selected='true']"),
)

Cypress.Commands.add("getFrozenCells", () =>
  cy.get("[data-hook='grid-cell'][data-frozen='true']"),
)

Cypress.Commands.add("getGridHeaderCopy", (n) =>
  cy.get("[role='columnheader']").eq(n).find(".header-copy-btn"),
)

Cypress.Commands.add("gridToolbar", (name) =>
  cy.get(`[data-hook='grid-toolbar-${name}']`),
)

Cypress.Commands.add("selectGridCell", (row, col) => {
  const selector = `[data-grid-coordinate='cell-${row}-${col}']`
  cy.get(selector).click()
  cy.get(selector).should("have.attr", "aria-selected", "true")
})

Cypress.Commands.add("gridKey", (keyOptions) =>
  cy.get("[role='grid']").trigger("keydown", { force: true, ...keyOptions }),
)

Cypress.Commands.add("resizeColumn", (n, dx) => {
  cy.get("[data-hook='grid-col-resizer']")
    .filter(":visible")
    .eq(n)
    .then(($resizer) => {
      const rect = $resizer[0].getBoundingClientRect()
      const startX = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      cy.wrap($resizer).trigger("mousedown", {
        button: 0,
        clientX: startX,
        clientY: y,
        force: true,
      })
      cy.get("body").trigger("mousemove", {
        clientX: startX + dx,
        clientY: y,
        force: true,
      })
      cy.get("body").trigger("mouseup", {
        clientX: startX + dx,
        clientY: y,
        force: true,
      })
    })
})

Cypress.Commands.add("freezeColumnViaHandle", (dx) => {
  cy.get("[data-hook='grid-freeze-handle']").then(($handle) => {
    const rect = $handle[0].getBoundingClientRect()
    const startX = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    cy.wrap($handle).trigger("mousedown", {
      button: 0,
      clientX: startX,
      clientY: y,
      force: true,
    })
    cy.get("body").trigger("mousemove", {
      clientX: startX + dx,
      clientY: y,
      force: true,
    })
    cy.get("body").trigger("mouseup", {
      clientX: startX + dx,
      clientY: y,
      force: true,
    })
  })
})

Cypress.Commands.add("dragFreezeHandleTo", (clientX) => {
  cy.get("[data-hook='grid-freeze-handle']").then(($handle) => {
    const rect = $handle[0].getBoundingClientRect()
    const startX = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    cy.wrap($handle).trigger("mousedown", {
      button: 0,
      clientX: startX,
      clientY: y,
      force: true,
    })
    cy.get("body").trigger("mousemove", { clientX, clientY: y, force: true })
    cy.get("body").trigger("mouseup", { clientX, clientY: y, force: true })
  })
})

// Allotment sizes its panes only after measuring them. Until then the editor
// can sit squeezed under the left panel, so a click at its centre lands on
// another element and focus never reaches Monaco. Wait until the editor's
// centre hits its text area and its box has stopped moving.
Cypress.Commands.add("waitForEditorLayout", () => {
  let previousBox
  cy.getEditor().should(($editors) => {
    const editor = $editors[0]
    const rect = editor.getBoundingClientRect()
    const hit = editor.ownerDocument.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    )
    const box = [rect.left, rect.top, rect.width, rect.height]
      .map(Math.round)
      .join()
    const stable = box === previousBox
    previousBox = box
    expect(
      Boolean(hit && editor.contains(hit) && hit.closest(".editor-scrollable")),
      "editor centre is inside its text area",
    ).to.equal(true)
    expect(stable, "editor layout is stable").to.equal(true)
  })
})

Cypress.Commands.add("typeQuery", (query) => {
  cy.waitForEditorLayout()
  return cy.getEditor().realClick().type(query)
})

Cypress.Commands.add("typeQueryDirectly", (query) => {
  // After a sign-in, the console may still be mounting Monaco.
  cy.window()
    .should(
      (win) =>
        expect(win.monaco?.editor.getEditors(), "Monaco editors").to.not.be
          .empty,
    )
    .then((win) => {
      win.monaco.editor.getEditors()[0].setValue(query)
    })
})

Cypress.Commands.add("waitForActiveBufferValue", (expectedValue) => {
  cy.window().then((win) => {
    const readActiveBufferValue = () =>
      new Cypress.Promise((resolve, reject) => {
        const openRequest = win.indexedDB.open("web-console")
        openRequest.onerror = () => reject(openRequest.error)
        openRequest.onblocked = () =>
          reject(new Error("web-console IndexedDB open is blocked"))
        openRequest.onsuccess = () => {
          const database = openRequest.result
          const fail = (error) => {
            database.close()
            reject(error)
          }
          try {
            const transaction = database.transaction(
              ["editor_settings", "buffers"],
              "readonly",
            )
            transaction.onerror = () => fail(transaction.error)
            const activeBufferRequest = transaction
              .objectStore("editor_settings")
              .index("key")
              .get("activeBufferId")

            activeBufferRequest.onerror = () => fail(activeBufferRequest.error)
            activeBufferRequest.onsuccess = () => {
              try {
                const activeBufferId = activeBufferRequest.result?.value
                if (activeBufferId === undefined) {
                  fail(new Error("no activeBufferId row in editor_settings"))
                  return
                }
                const bufferRequest = transaction
                  .objectStore("buffers")
                  .get(activeBufferId)
                bufferRequest.onerror = () => fail(bufferRequest.error)
                bufferRequest.onsuccess = () => {
                  const value = bufferRequest.result?.value
                  database.close()
                  resolve(value)
                }
              } catch (error) {
                fail(error)
              }
            }
          } catch (error) {
            fail(error)
          }
        }
      })

    // Poll well inside Cypress's own command timeout so this command's
    // message wins over a generic cy.then() timeout.
    const deadline = Date.now() + 8000
    const poll = () =>
      readActiveBufferValue().then((value) => {
        if (value === expectedValue) return
        if (Date.now() >= deadline) {
          throw new Error(
            `Active buffer did not persist ${JSON.stringify(
              expectedValue,
            )} — last read ${JSON.stringify(value)}`,
          )
        }
        return new Cypress.Promise((resolve) =>
          win.setTimeout(resolve, 50),
        ).then(poll)
      })

    return poll()
  })
})

Cypress.Commands.add("runLine", () => {
  cy.intercept("/exec*").as("exec")
  cy.typeQuery(`${ctrlOrCmd}{enter}`)
  cy.wait("@exec")
})

Cypress.Commands.add("runLineWithResponse", (response) => {
  cy.intercept("/exec*", response).as("exec")
  cy.typeQuery(`${ctrlOrCmd}{enter}`)
  cy.wait("@exec")
})

Cypress.Commands.add("clickLine", (n) => {
  cy.window().then((win) => {
    const monacoEditor = win.monaco.editor.getEditors()[0]
    monacoEditor.revealLine(n)
    monacoEditor.setPosition({
      lineNumber: n,
      column: monacoEditor.getModel().getLineMaxColumn(n),
    })
  })
  cy.get(".active-line-number").should("contain", n)
})

Cypress.Commands.add("scrollToLine", (n) => {
  cy.window().then((win) => {
    const monacoEditor = win.monaco.editor.getEditors()[0]
    monacoEditor.revealLine(n)
  })
})

Cypress.Commands.add("clearEditor", () => {
  cy.window().then((win) => {
    const monacoEditor = win.monaco.editor.getEditors()[0]
    monacoEditor.setValue("")
    monacoEditor.focus()
  })
})

Cypress.Commands.add("getMountedEditor", () =>
  cy.get(".monaco-scrollable-element"),
)

Cypress.Commands.add("getEditor", () => cy.get(".monaco-editor"))

Cypress.Commands.add("getEditorContent", () =>
  cy.get(".monaco-editor").find("textarea").should("be.visible"),
)

Cypress.Commands.add("getEditorHitbox", () =>
  cy.get(".monaco-editor .view-lines"),
)

Cypress.Commands.add("getAutocomplete", () =>
  cy.get('[widgetid="editor.widget.suggestWidget"]'),
)

Cypress.Commands.add("getMonacoListRow", () => cy.get(".monaco-list-row"))

Cypress.Commands.add("getErrorMarker", () => cy.get(".squiggly-error"))

Cypress.Commands.add("getCursorQueryDecoration", () =>
  cy.get(".cursorQueryDecoration"),
)

Cypress.Commands.add("getCursorQueryGlyph", () =>
  cy.get(".glyph-widget-container"),
)

Cypress.Commands.add("getRunIconInLine", (lineNumber) => {
  cy.getCursorQueryGlyph().should("be.visible")
  const selector = `.glyph-widget-${lineNumber}`
  return cy.get(selector).find(".glyph-run-icon").first()
})

Cypress.Commands.add("getAIIconInLine", (lineNumber, expectedClass) => {
  const selector = `.glyph-widget-${lineNumber}`
  cy.get(selector).should("be.visible")
  if (expectedClass) {
    return cy.get(`${selector} .glyph-ai-icon.${expectedClass}`)
  }
  return cy.get(selector).find(".glyph-ai-icon")
})

Cypress.Commands.add("getCancelIconInLine", (lineNumber) => {
  const selector = `.glyph-widget-${lineNumber}`
  cy.get(selector).should("be.visible")
  return cy.get(selector).find(".glyph-run-icon.cancel")
})

Cypress.Commands.add("getSuccessIcons", () => cy.get(".glyph-run-icon.success"))

Cypress.Commands.add("getErrorIcons", () => cy.get(".glyph-run-icon.error"))

Cypress.Commands.add("openRunDropdownInLine", (lineNumber) => {
  cy.getRunIconInLine(lineNumber).rightclick({ force: true })
})

Cypress.Commands.add("clickRunIconInLine", (lineNumber) => {
  cy.getRunIconInLine(lineNumber).click({ force: true })
})

Cypress.Commands.add("clickDropdownRunQuery", () => {
  cy.intercept("/exec*").as("exec")
  return cy.getByDataHook("dropdown-item-run-query").click().wait("@exec")
})

Cypress.Commands.add("clickDropdownGetQueryPlan", () => {
  cy.intercept("/exec*").as("exec")
  return cy.getByDataHook("dropdown-item-get-query-plan").click().wait("@exec")
})

Cypress.Commands.add("clickRunQuery", () => {
  cy.intercept("/exec*").as("exec")
  cy.getByDataHook("button-run-query")
    .should("not.be.disabled")
    .click()
    .wait("@exec")
})

Cypress.Commands.add("clickRunScript", (continueOnFailure = false) => {
  cy.getEditor().should("be.visible")
  cy.getByDataHook("button-run-query-dropdown").click()
  cy.getByDataHook("button-run-script").click()

  cy.getByRoleAttribute("dialog").should("be.visible")
  if (continueOnFailure) {
    cy.getByDataHook("stop-after-failure-checkbox").uncheck()
  }
  cy.getByDataHook("run-all-queries-confirm").click()
})

const numberRangeRegexp = (n, width = 3) => {
  const [min, max] = [n - width, n + width]
  const numbers = Array.from({ length: Math.abs(max - min) }, (_, i) => min + i)
  return `(${numbers.join("|")})`
}

Cypress.Commands.add("matchErrorMarkerPosition", ({ left, width }) =>
  cy
    .getErrorMarker()
    .should("have.attr", "style")
    .and(
      "match",
      new RegExp(
        `left:${numberRangeRegexp(left)}px;width:${numberRangeRegexp(width)}px;`,
      ),
    ),
)

Cypress.Commands.add("F9", () => {
  cy.intercept("/exec*").as("exec")
  return cy.getEditor().realPress("F9").wait("@exec").wait(501)
})

Cypress.Commands.add("getSelectedLines", () => cy.get(".selected-text"))

Cypress.Commands.add("selectRange", (startPos, endPos) => {
  cy.window().then((win) => {
    const monacoEditor = win.monaco.editor.getEditors()[0]
    monacoEditor.setSelection({
      startLineNumber: startPos.lineNumber,
      startColumn: startPos.column,
      endLineNumber: endPos.lineNumber,
      endColumn: endPos.column,
    })
  })
})

Cypress.Commands.add("createNotebook", () => {
  // The checks below also pass on a notebook that is already open, so first
  // wait for the new tab to become the active one
  cy.get(".chrome-tab[active]")
    .invoke("attr", "data-tab-id")
    .then((previousTabId) => {
      cy.get(".chrome-tabs .new-tab-button").click()
      cy.getByDataHook("new-tab-notebook").click()
      cy.get(".chrome-tab[active]").should(
        "not.have.attr",
        "data-tab-id",
        previousTabId,
      )
    })
  cy.getByDataHook("notebook-toolbar").should("be.visible")
  cy.getByDataHook("cell-editor-shimmer").should("not.exist")
  cy.getByDataHook("cell-grid-shimmer").should("not.exist")
  cy.get("[data-notebook-cell] .monaco-editor textarea").should("exist")
})

Cypress.Commands.add("focusNotebookCell", () => {
  cy.get("[data-notebook-cell] .monaco-editor .view-lines").first().click()
  cy.focused().should("have.class", "inputarea")
})

Cypress.Commands.add("withFocusedEditor", (fn) => {
  cy.window().should((win) => {
    const hasFocusedEditor = win.monaco.editor
      .getEditors()
      .some((candidate) => candidate.hasTextFocus())
    expect(hasFocusedEditor, "a Monaco editor has focus").to.eq(true)
  })
  cy.window().then((win) =>
    fn(
      win.monaco.editor
        .getEditors()
        .find((candidate) => candidate.hasTextFocus()),
    ),
  )
})

Cypress.Commands.add("getVisibleLines", () => cy.get(".view-lines"))

Cypress.Commands.add("expandNotifications", () =>
  cy.get('[data-hook="expand-notifications"]').click(),
)

Cypress.Commands.add("collapseNotifications", () => {
  cy.get('[data-hook="collapse-notifications"]').click()
  cy.get('[data-hook="notifications-collapsed"]').should("be.visible")
})

Cypress.Commands.add("getCollapsedNotifications", () =>
  cy.get('[data-hook="notifications-collapsed"]'),
)

Cypress.Commands.add("getExpandedNotifications", () =>
  cy.get('[data-hook="notifications-expanded"]'),
)

Cypress.Commands.add("selectQueries", (selection) => {
  cy.window().then((win) => {
    const editor = win.monaco.editor.getEditors()[0]
    editor.focus()
    editor.setSelection(selection)
  })
})

Cypress.Commands.add("execQuery", (query) => {
  return cy.window().then(({ localStorage }) => {
    // EE password login stores a REST token, OSS stores a Basic header.
    // Read the application's storage at request time, not the runner window.
    const restToken = localStorage.getItem("rest.token")
    const authorization = restToken
      ? `Bearer ${restToken}`
      : localStorage.getItem("basic.auth.header")
    return cy.request({
      method: "GET",
      url: `${baseUrl}/exec?query=${encodeURIComponent(query)};`,
      headers: authorization ? { Authorization: authorization } : {},
    })
  })
})

Cypress.Commands.add("execAdminQuery", (query) =>
  cy.request({
    method: "GET",
    url: `${baseUrl}/exec`,
    qs: { query },
    headers: { Authorization: `Basic ${btoa("admin:quest")}` },
  }),
)

Cypress.Commands.add("createTable", (name) => {
  cy.execAdminQuery(tableSchemas[name])
})

Cypress.Commands.add("createMaterializedView", (name) => {
  cy.execAdminQuery(materializedViewSchemas[name])
})

Cypress.Commands.add("createView", (name) => {
  cy.execAdminQuery(viewSchemas[name])
})

Cypress.Commands.add("dropTable", (name) => {
  cy.execAdminQuery(`DROP TABLE ${name};`)
})

Cypress.Commands.add("dropTableIfExists", (name) => {
  cy.execAdminQuery(`DROP TABLE IF EXISTS ${name};`)
})

Cypress.Commands.add("dropMaterializedView", (name) => {
  cy.execAdminQuery(`DROP MATERIALIZED VIEW ${name};`)
})

Cypress.Commands.add("dropViewIfExists", (name) => {
  cy.execAdminQuery(`DROP VIEW IF EXISTS ${name};`)
})

Cypress.Commands.add("createLiveView", (name) => {
  cy.execAdminQuery(liveViewSchemas[name])
})

Cypress.Commands.add("dropLiveViewIfExists", (name) => {
  cy.execAdminQuery(`DROP LIVE VIEW IF EXISTS ${name};`)
})

Cypress.Commands.add("interceptQuery", (query, alias, response) => {
  cy.intercept(
    {
      method: "GET",
      url: new RegExp(
        `^${escapeRegExp(baseUrl)}\/exec.*query=${encodeURIComponent(
          escapeRegExp(query),
        )}`,
        "gmi",
      ),
    },
    response,
  ).as(alias)
})

Cypress.Commands.add(
  "loginWithUserAndPassword",
  (username = "admin", password = "quest") => {
    cy.getByDataHook("auth-login").should("be.visible")
    cy.get("input[name='username']").type(username)
    cy.get("input[type='password']").type(password)
    cy.get("button[type='submit']").click()

    cy.getEditor().should("be.visible")
  },
)

Cypress.Commands.add(
  "handleStorageAndVisit",
  (url, clearLocalStorage = true, localStorageItems = {}, onBeforeLoad) => {
    cy.visit(url, {
      onBeforeLoad: (win) => {
        if (clearLocalStorage) {
          win.localStorage.clear()
        }
        for (const [key, value] of Object.entries(localStorageItems)) {
          win.localStorage.setItem(key, value)
        }
        seedNotebookOnboarding(win)
        win.indexedDB.deleteDatabase("web-console")
        onBeforeLoad?.(win)
      },
    })
  },
)

Cypress.Commands.add(
  "loginWithApi",
  (username = "admin", password = "quest") => {
    const authorization = `Basic ${btoa(`${username}:${password}`)}`
    return cy.request(`${baseUrl}/settings`).then(({ body }) => {
      const isEnterprise = body.config["release.type"] === "EE"
      const query = isEnterprise
        ? `alter user '${username}' create token type rest with ttl '1d' refresh transient`
        : "select 1"

      return cy
        .request({
          method: "GET",
          url: `${baseUrl}/exec`,
          qs: { query, session: true },
          headers: { Authorization: authorization },
        })
        .then(({ body }) =>
          isEnterprise
            ? { "rest.token": body.dataset[0][1] }
            : { "basic.auth.header": authorization },
        )
    })
  },
)

Cypress.Commands.add(
  "loadConsoleWithAuth",
  (clearWarnings = false, localStorageItems = {}, options = {}) => {
    const {
      username,
      password,
      url = baseUrl,
      onBeforeLoad,
      buffers,
      activeBufferId,
      conversations,
    } = options
    let seeded
    if (clearWarnings) {
      cy.clearSimulatedWarnings()
    }
    cy.loginWithApi(username, password).then((credentials) => {
      cy.handleStorageAndVisit(url, true, localStorageItems, (win) => {
        win.sessionStorage.clear()
        if (buffers || conversations) {
          seeded = seedConsoleStorage(win, {
            buffers,
            activeBufferId,
            conversations,
          })
        }
        onBeforeLoad?.(win)
        for (const [key, value] of Object.entries(credentials)) {
          win.localStorage.setItem(key, value)
        }
        win.sessionStorage.setItem("auth.login.method", "password")
      })
    })
    cy.then(() => seeded)
    cy.getEditor().should("be.visible")
  },
)

Cypress.Commands.add(
  "loadConsoleAsAdminAndCreateSSOGroup",
  (group, externalGroup = undefined) => {
    cy.execAdminQuery(
      `CREATE GROUP '${group}' WITH EXTERNAL ALIAS '${externalGroup || group}';`,
    )
    cy.execAdminQuery(`GRANT HTTP TO '${group}';`)
  },
)

Cypress.Commands.add(
  "loadConsoleAsAdminAndCreateDBUser",
  (username, password = "pwd") => {
    cy.execAdminQuery(`create user '${username}' with password '${password}'`)
    cy.execAdminQuery(`grant HTTP to '${username}'`)
  },
)

Cypress.Commands.add("logout", () => {
  cy.getByDataHook("button-logout").click()
  cy.getByDataHook("auth-login").should("be.visible")
})

Cypress.Commands.add("executeSQL", (sql) => {
  cy.typeQueryDirectly(sql)
  cy.intercept("/exec*").as("exec")
  cy.clickRunIconInLine(1)
  cy.wait("@exec")
})

Cypress.Commands.add("refreshSchema", () => {
  // toggle between auto-refresh modes to trigger a schema refresh
  cy.getByDataHook("schema-auto-refresh-button").click()
  cy.getByDataHook("schema-auto-refresh-button").click()
})

Cypress.Commands.add("expandTables", () => {
  cy.get("body").then((body) => {
    if (body.find('[data-hook="expand-tables"]').length > 0) {
      cy.get('[data-hook="expand-tables"]').dblclick({ force: true })
    }
  })
})

Cypress.Commands.add("collapseTables", () => {
  cy.get("body").then((body) => {
    if (body.find('[data-hook="collapse-tables"]').length > 0) {
      cy.get('[data-hook="collapse-tables"]').dblclick({ force: true })
    }
  })
})

Cypress.Commands.add("expandMatViews", () => {
  cy.get("body").then((body) => {
    if (body.find('[data-hook="expand-materialized-views"]').length > 0) {
      cy.get('[data-hook="expand-materialized-views"]').dblclick({
        force: true,
      })
    }
  })
})

Cypress.Commands.add("collapseMatViews", () => {
  cy.get("body").then((body) => {
    if (body.find('[data-hook="collapse-materialized-views"]').length > 0) {
      cy.get('[data-hook="collapse-materialized-views"]').dblclick({
        force: true,
      })
    }
  })
})

Cypress.Commands.add("expandViews", () => {
  cy.get("body").then((body) => {
    if (body.find('[data-hook="expand-views"]').length > 0) {
      cy.get('[data-hook="expand-views"]').dblclick({ force: true })
    }
  })
})

Cypress.Commands.add("expandLiveViews", () => {
  cy.get("body").then((body) => {
    if (body.find('[data-hook="expand-live-views"]').length > 0) {
      cy.get('[data-hook="expand-live-views"]').dblclick({ force: true })
    }
  })
})

Cypress.Commands.add("collapseLiveViews", () => {
  cy.get("body").then((body) => {
    if (body.find('[data-hook="collapse-live-views"]').length > 0) {
      cy.get('[data-hook="collapse-live-views"]').dblclick({ force: true })
    }
  })
})

Cypress.Commands.add("openDetailsDrawer", (name, kind = "table") => {
  const titleHook = `schema-${kind}-title`
  cy.getByDataHook(titleHook).contains(name).click()
  cy.getByDataHook(titleHook)
    .contains(name)
    .closest('[data-hook="schema-row"]')
    .should("be.focused")
  cy.realPress("Enter")
  cy.getByDataHook("table-details-drawer").should("be.visible")
  cy.getByDataHook("table-details-name").should("have.value", name)
})

// Radix arms a tooltip only on a trigger pointermove, and realHover emits a
// single move event. That one armed intent can be silently lost to the
// provider's pointer-in-transit gate or to boundary events fired when the DOM
// re-renders under the stationary pointer (e.g. right after a tab switch while
// its data fetches land). Nothing re-arms it without another pointermove, so
// nudge the pointer after hovering: the first move lets Radix clear stale
// transit state, the second re-arms the tooltip.
// Takes a factory rather than an element so every action re-queries the
// trigger: a wrapped node that detaches on re-render keeps a zeroed rect, and
// realMouseMove would then aim at the viewport corner instead of the trigger.
Cypress.Commands.add("hoverForTooltip", (getTrigger) => {
  getTrigger().realHover()
  getTrigger().realMouseMove(2, 2, { position: "center" })
  getTrigger().realMouseMove(0, 0, { position: "center" })
})

Cypress.Commands.add("getEditorTabs", () => {
  return cy.get(".chrome-tab")
})

Cypress.Commands.add("getEditorTabByTitle", (title) => {
  return cy.get(`.chrome-tab[data-tab-title="${title}"]`)
})

// Right after a load the editor is first laid out over the side panel and
// then beside it, and its tabs take their widths a frame or two later. A drag
// measured in between misses its target. Waits until the tab bar is beside
// the open side panel (`panelHook`: "schema-tree" or "tabs-panel") and the
// tab titled `title` has kept its place for five animation frames.
Cypress.Commands.add("waitForTabBarLayout", (title, panelHook) => {
  cy.get(".chrome-tabs-ready").should("be.visible")
  cy.getByDataHook(panelHook).should(($panel) => {
    const tabBar = $panel[0].ownerDocument.querySelector(".chrome-tabs")
    expect(tabBar.getBoundingClientRect().left).to.be.at.least(
      $panel[0].getBoundingClientRect().right,
    )
  })
  cy.window().then(
    (win) =>
      new Cypress.Promise((resolve) => {
        let previous = null
        let stableFrames = 0
        const check = () => {
          const rect = JSON.stringify(
            win.document
              .querySelector(
                `.chrome-tab[data-tab-title="${title}"] .chrome-tab-drag-handle`,
              )
              .getBoundingClientRect(),
          )
          stableFrames = rect === previous ? stableFrames + 1 : 0
          previous = rect
          if (stableFrames === 5) resolve()
          else win.requestAnimationFrame(check)
        }
        check()
      }),
  )
})

Cypress.Commands.add("openSearchPanel", () => {
  cy.getByDataHook("search-panel-button").then(($btn) => {
    if ($btn.attr("data-selected") === "false") {
      cy.wrap($btn).click()
    }
  })
  cy.getByDataHook("search-input").should("be.visible")
})

Cypress.Commands.add("closeSearchPanel", () => {
  cy.getByDataHook("search-panel-button").then(($btn) => {
    if ($btn.attr("data-selected") === "true") {
      cy.wrap($btn).click()
    }
  })
  cy.getByDataHook("search-input").should("not.be.visible")
})

Cypress.Commands.add("ensureDataSourcesPanel", () => {
  cy.getByDataHook("tables-panel-button").then(($btn) => {
    if ($btn.attr("data-selected") === "false") {
      cy.wrap($btn).click()
    }
  })
  cy.getByDataHook("schema-tree").should("be.visible")
})

Cypress.Commands.add("searchFor", (query) => {
  cy.getByDataHook("search-input").clear().type(query, { delay: 0 })
})

Cypress.Commands.add("toggleSearchOption", (option) => {
  const hooks = {
    caseSensitive: "search-option-case-sensitive",
    wholeWord: "search-option-whole-word",
    useRegex: "search-option-regex",
    includeDeleted: "search-option-include-closed",
  }
  cy.getByDataHook(hooks[option]).realHover()
  cy.getByDataHook(hooks[option]).click({ force: true })
})

Cypress.Commands.add("getSearchResults", () => {
  return cy.getByDataHook("search-result-match")
})

Cypress.Commands.add("getSearchResultGroups", () => {
  return cy.getByDataHook("search-result-buffer-group")
})

Cypress.Commands.add("addEditorTab", () => {
  cy.getByDataHook("new-tab-button").click()
  cy.getByDataHook("new-tab-editor").click()
})

Cypress.Commands.add("createTabWithContent", (content, title) => {
  cy.addEditorTab()
  cy.get(".chrome-tab-was-just-added").should("be.visible")
  cy.get(".chrome-tab-was-just-added").should("not.exist")
  cy.typeQueryDirectly(content)

  if (title) {
    cy.get(".chrome-tab[active] .chrome-tab-drag-handle").dblclick()
    cy.get(".chrome-tab[active] .chrome-tab-rename")
      .should("be.visible")
      .type(title + "{enter}")
    cy.get(".chrome-tab[active] .chrome-tab-rename").should("not.be.visible")
  }
})

Cypress.Commands.add("getActiveTabName", () => {
  return cy.get(".chrome-tab[active]").get(".chrome-tab-title").invoke("text")
})

Cypress.Commands.add("waitForStreamingComplete", (timeout = 10000) => {
  return cy.get("body").then(($body) => {
    if ($body.find('[data-hook="streaming-cursor"]').length > 0) {
      cy.getByDataHook("streaming-cursor", { timeout }).should("not.exist")
    }
    return cy.wait(100)
  })
})

Cypress.Commands.add("waitForAIResponse", (alias) => {
  cy.wait(alias)
  cy.waitForStreamingComplete()
})

Cypress.Commands.add("setupCustomProvider", (config = {}) => {
  const { getCustomProviderConfiguredSettings } = require("./utils/aiAssistant")
  const settings = getCustomProviderConfiguredSettings(config)
  cy.loadConsoleWithAuth(false, settings)
})

Cypress.Commands.add("setSqlInput", (dataHook, value) => {
  cy.getByDataHook(dataHook).within(() => {
    cy.getEditorHitbox().click()
  })
  cy.withFocusedEditor((editor) => editor.setValue(value))
})

Cypress.Commands.add(
  "addNotebookVariable",
  ({ name, kind, value, scope = "notebook", multi = false, allValue }) => {
    cy.getByDataHook("variable-add").click()
    cy.getByDataHook("variable-name").clear().type(name)
    cy.getByDataHook("variable-type").click()
    cy.getByDataHook(`variable-type-${kind}`).click()
    if (scope === "global") {
      cy.getByDataHook("variable-scope").click()
      cy.getByDataHook("variable-scope-global").click()
    }
    if (kind === "custom") {
      cy.setSqlInput("variable-query", value)
      cy.getByDataHook("variable-run-query").click()
      cy.getByDataHook("variable-run-query").should("contain", "Run query")
      if (multi) cy.getByDataHook("variable-multi").check({ force: true })
      else cy.getByDataHook("variable-multi").uncheck({ force: true })
      if (allValue !== undefined) {
        cy.getByDataHook("variable-all-mode").click()
        cy.getByDataHook("variable-all-mode-custom").click()
        cy.getByDataHook("variable-all-value").clear().type(allValue)
      }
    } else {
      cy.getByDataHook(
        kind === "text" ? "variable-text-value" : "variable-expression-value",
      )
        .clear()
        .type(value)
    }
  },
)

Cypress.Commands.add("applyNotebookVariables", () => {
  cy.getByDataHook("variables-apply").should("not.be.disabled").click()
  cy.getByDataHook("variables-dialog").should("not.exist")
  cy.getByDataHook("notebook-variables")
    .should("be.focused")
    .and("have.attr", "aria-busy", "false")
})

Cypress.Commands.add("closeNotebookVariables", () => {
  cy.getByDataHook("variables-dialog").type("{esc}")
  cy.getByDataHook("variables-dialog").should("not.exist")
  cy.getByDataHook("notebook-variables").should("be.focused")
})

Cypress.Commands.add("moveNotebookVariableBefore", (name, beforeName) => {
  const dataTransfer = new DataTransfer()
  cy.containsByDataHook("variable-row", `@${name}`).within(() => {
    cy.getByDataHook("drag-handle").trigger("dragstart", { dataTransfer })
  })
  cy.containsByDataHook("variable-row", `@${beforeName}`).trigger(
    "dragover",
    "topLeft",
    { dataTransfer },
  )
  cy.containsByDataHook("variable-row", `@${name}`).within(() => {
    cy.getByDataHook("drag-handle").trigger("dragend", { dataTransfer })
  })
})

Cypress.Commands.add("selectNotebookVariable", (name, label) => {
  cy.getByDataHook(`variable-list-${name}`).click()
  cy.containsByDataHook(
    "variable-list-option",
    new RegExp(`^${escapeRegExp(label)}$`),
  ).click()
})

Cypress.Commands.add("runNotebookQuery", (query) => {
  cy.focusNotebookCell()
  cy.withFocusedEditor((editor) => editor.setValue(query))
  cy.getEditorContent().type(`${ctrlOrCmd}{shift}{enter}`)
})

Cypress.Commands.add("getNotebookVariableState", () => {
  const Dexie = require("dexie").default
  return cy.window().then(async (win) => {
    const database = new Dexie("web-console", {
      indexedDB: win.indexedDB,
      IDBKeyRange: win.IDBKeyRange,
    })
    try {
      await database.open()
      return await database.transaction(
        "r",
        ["editor_settings", "buffers", "notebook_options"],
        async () => {
          const active = await database
            .table("editor_settings")
            .where("key")
            .equals("activeBufferId")
            .first()
          const notebook = await database.table("buffers").get(active.value)
          const options = await database
            .table("notebook_options")
            .where("owner")
            .equals(`buffer:${active.value}`)
            .toArray()
          return { settings: notebook.notebookViewState.settings, options }
        },
      )
    } finally {
      database.close()
    }
  })
})

Cypress.Commands.add("connectMcpBridge", () => {
  const {
    installFakeWebSocket,
    TEST_BRIDGE_TOKEN,
    TEST_BRIDGE_URL,
  } = require("./utils/mcpFakeWebSocket")
  const url = `${baseUrl}/?mcp-pair=1&mcp-ws=${encodeURIComponent(TEST_BRIDGE_URL)}&mcp-token=${encodeURIComponent(TEST_BRIDGE_TOKEN)}`
  cy.handleStorageAndVisit(
    url,
    false,
    {
      "mcp:permissions": JSON.stringify({
        grantSchemaAccess: true,
        read: true,
        write: true,
      }),
    },
    installFakeWebSocket,
  )
  cy.getByDataHook("mcp-pair-consent-connect").click()
  cy.window().should((win) => {
    expect(win.__mcpFakeWS.framesOfType("hello")).not.to.be.empty
  })
  cy.window().then((win) => win.__mcpFakeWS.helloAck())
  cy.getByDataHook("mcp-status-pill").should("contain", "Agent connected")
})

Cypress.Commands.add("callMcpTool", (name, args) => {
  return cy.window().then((win) => {
    const id = win.__mcpFakeWS.toolCall(name, args)
    const result = () =>
      win.__mcpFakeWS
        .framesOfType("tool_result")
        .find((frame) => frame.requestId === id)
    return cy
      .window()
      .should(() => {
        expect(result(), `result for ${name}`).to.exist
      })
      .then(() => {
        const response = result()
        expect(response.isError, response.content[0].text).not.to.equal(true)
        const payload = response.content[0].text
          .split("\n")
          .find((line) => line.trimStart().startsWith("{"))
        return JSON.parse(payload)
      })
  })
})

Cypress.Commands.add("holdQueryResponse", (query, alias) => {
  let release
  const responseGate = new Cypress.Promise((resolve) => {
    release = resolve
  })
  const pending = { release, received: false }
  cy.intercept("**/exec*", (req) => {
    if (!(new URL(req.url).searchParams.get("query") ?? "").includes(query))
      return
    req.alias = alias
    req.continue(() => {
      pending.received = true
      return responseGate
    })
  })
  Cypress.once("test:after:run", () => release())
  return cy.wrap(pending, { log: false })
})

Cypress.Commands.add("selectNotebook", (title) => {
  cy.getEditorTabByTitle(title).find(".chrome-tab-content").click()
  cy.getEditorTabByTitle(title).should("have.attr", "active")
  cy.getByDataHook("notebook-toolbar-name").should("have.text", title)
  cy.getByDataHook("cell-editor-shimmer").should("not.exist")
})
