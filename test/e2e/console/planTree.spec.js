/// <reference types="cypress" />
const { seedConsoleStorage } = require("../utils/consoleStorage")

it("fits a wide plan, zooms at the pointer, pans and resets to the whole tree", () => {
  const query = "EXPLAIN SELECT x FROM long_sequence(80) WHERE x % 5 = 0"
  const columns = [{ name: "QUERY PLAN", type: "STRING" }]
  const lines = [
    "Union",
    "    Filter",
    "        long_sequence(80)",
    ...Array(7).fill("    Scan"),
  ]
  cy.intercept("GET", "**/settings", {
    config: { "release.type": "OSS" },
    preferences: {},
  })
  cy.intercept("GET", "**/api/v1/sql/validate*", { columns })
  cy.intercept({ method: "GET", pathname: "/exec" }, (req) => {
    const dataset = req.query.query === query ? lines.map((line) => [line]) : []
    req.reply({
      query: req.query.query,
      columns,
      dataset,
      count: dataset.length,
    })
  })
  cy.handleStorageAndVisit(Cypress.config("baseUrl"), true, {}, (win) =>
    seedConsoleStorage(win, {
      buffers: [
        {
          label: "Query plan",
          notebookViewState: {
            focusedCellId: "plan",
            cells: [
              {
                id: "plan",
                position: 0,
                value: query,
                mode: "draw",
                paneView: "result",
                bottomHeight: 360,
                bottomResized: true,
                chartConfig: {
                  xColumn: null,
                  queries: [],
                  visual: { type: "planTree", columns: { text: "QUERY PLAN" } },
                },
              },
            ],
          },
        },
      ],
    }),
  )
  const viewport = '[data-hook="plan-tree"]'
  const geometry = (root) => {
    const tree = root.firstElementChild
    const bounds = tree.getBoundingClientRect()
    const stage = root.getBoundingClientRect()
    return {
      x: bounds.left - stage.left,
      y: bounds.top - stage.top,
      w: bounds.width,
      h: bounds.height,
      scale: bounds.width / tree.offsetWidth,
    }
  }
  let fitted, zoomed
  cy.get(viewport).should(($root) => {
    const root = $root[0]
    fitted = geometry(root)
    expect(fitted.scale).to.be.lessThan(1)
    expect(fitted.x * 2 + fitted.w).to.be.closeTo(root.clientWidth, 1)
    expect(fitted.y * 2 + fitted.h).to.be.closeTo(root.clientHeight, 1)
    expect(fitted.x).to.be.at.least(11)
    expect(fitted.y).to.be.at.least(11)
    const branch = root.querySelector(":scope > ul > li > ul > li")
    const children = branch.lastElementChild
    const parent = branch.firstElementChild.getBoundingClientRect()
    const child =
      children.firstElementChild.firstElementChild.getBoundingClientRect()
    const stem = root.ownerDocument.defaultView.getComputedStyle(
      children,
      "::before",
    )
    const x =
      children.getBoundingClientRect().left +
      fitted.scale * parseFloat(stem.left)
    expect(x).to.be.closeTo(parent.left + parent.width / 2, 0.5)
    expect(x).to.be.closeTo(child.left + child.width / 2, 0.5)
    expect(fitted.scale * parseFloat(stem.height)).to.be.closeTo(
      child.top - parent.bottom,
      0.5,
    )
  })
  cy.get(viewport)
    .click("center")
    .trigger("wheel", 90, 100, { eventConstructor: "WheelEvent", deltaY: -240 })
  cy.get(viewport).should(($root) => {
    zoomed = geometry($root[0])
    expect(zoomed.w).to.be.greaterThan(fitted.w * 1.1)
    const ratio = zoomed.w / fitted.w
    expect(zoomed.x).to.be.closeTo(90 + (fitted.x - 90) * ratio, 2)
    expect(zoomed.y).to.be.closeTo(100 + (fitted.y - 100) * ratio, 2)
  })
  cy.get(viewport).realMouseDown({ x: 100, y: 110 })
  cy.get(viewport).realMouseMove(145, 140, { position: "topLeft" })
  cy.get(viewport).realMouseUp({ x: 145, y: 140 })
  cy.get(viewport).should(($root) => {
    const panned = geometry($root[0])
    expect(panned.x).to.be.closeTo(zoomed.x + 45, 2)
    expect(panned.y).to.be.closeTo(zoomed.y + 30, 2)
  })
  cy.get('[data-cell-id="plan"] button[aria-label="Reset zoom"]').click()
  cy.get(viewport).should(($root) => {
    const reset = geometry($root[0])
    expect(reset.w).to.be.closeTo(fitted.w, 1)
    expect(reset.x).to.be.closeTo(fitted.x, 1)
    expect(reset.y).to.be.closeTo(fitted.y, 1)
  })
  // The same controls work from the keyboard, including after a cell resize.
  cy.get(viewport)
    .focus()
    .trigger("keydown", { key: "+" })
    .trigger("keydown", { key: "ArrowRight" })
  cy.get(viewport).should(($root) => {
    expect(geometry($root[0]).w).to.be.closeTo(fitted.w * 1.25, 1)
  })
  cy.viewport(960, 740)
  cy.get(viewport)
    .trigger("keydown", { key: "Home" })
    .should(($root) => {
      const root = $root[0],
        reset = geometry(root)
      expect(reset.w).to.be.at.most(root.clientWidth - 23)
      expect(reset.x * 2 + reset.w).to.be.closeTo(root.clientWidth, 1)
      expect(reset.y * 2 + reset.h).to.be.closeTo(root.clientHeight, 1)
    })
})
