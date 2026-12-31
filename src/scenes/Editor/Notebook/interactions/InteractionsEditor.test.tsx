// @vitest-environment jsdom
import { renderComponent } from "../../../../test/component"
import { expressions } from "../../../../test/variables"
import { withCreatedVariables } from "../variables/variableSelection"
import React, { useState } from "react"
import { fireEvent, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"
import {
  InteractionsEditor,
  interactionErrors,
  newVariablesInUse,
  serverInteractionErrors,
  type InteractionsDraft,
} from "./InteractionsEditor"

const variables = expressions({ symbol: "'BTC'" })

let latest: InteractionsDraft = { created: {} }

const Editor = ({
  initial = { created: {} },
  declared = variables,
}: {
  initial?: InteractionsDraft
  declared?: typeof variables
}) => {
  const [draft, setDraft] = useState(initial)
  latest = draft
  return (
    <InteractionsEditor
      draft={draft}
      onChange={setDraft}
      variables={declared}
      columns={[{ name: "ts" }, { name: "symbol" }]}
      clickTarget="item"
      errors={interactionErrors(draft, variables)}
    />
  )
}

const pickNew = async (label: RegExp) => {
  await userEvent.click(screen.getByRole("button", { name: label }))
  await userEvent.click(
    screen.getByRole("menuitemradio", { name: "New variable…" }),
  )
}

describe("interactions editor", () => {
  it("sets a click to an existing variable from a column", async () => {
    // Given
    renderComponent(<Editor />)

    // When
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Set a variable on click" }),
    )
    await userEvent.click(screen.getByRole("button", { name: /^Variable:/ }))
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: /^@symbol/ }),
    )
    await userEvent.click(screen.getByRole("button", { name: /^Set it to:/ }))
    await userEvent.click(
      screen.getByRole("menuitemradio", {
        name: "symbol",
      }),
    )

    // Then
    expect(latest.interactions).toEqual({
      click: { variable: "symbol", column: "symbol" },
    })
    expect(interactionErrors(latest, variables)).toBeNull()
  })

  it("shows the declared spelling of a bound variable after a case-only rename", () => {
    // Given a saved binding with another spelling of a declared name
    const initial = {
      created: {},
      interactions: { click: { variable: "Symbol" } },
    }
    // When the settings open
    renderComponent(<Editor initial={initial} />)
    // Then the selected option is the authored variable
    expect(
      screen.getByRole("button", { name: /^Variable:/ }),
    ).toHaveTextContent("@symbol")
  })

  it("offers a name once, with the value that cells read", async () => {
    // Given a @symbol of the notebook next to a shared one
    const own = expressions({ side: "'BUY'", symbol: "'SOL'" })
    const shared = expressions({ Symbol: "'XRP'", venue: "'NYSE'" })
    const initial = {
      created: {},
      interactions: { click: { variable: "symbol" } },
    }
    renderComponent(<Editor initial={initial} declared={[...own, ...shared]} />)

    // When the user opens the list of variables
    await userEvent.click(screen.getByRole("button", { name: /^Variable:/ }))

    // Then it has the one of the notebook, and it is the picked one
    const options = screen.getAllByRole("menuitemradio")
    expect(options.map(({ textContent }) => textContent)).toEqual([
      "@side'BUY'",
      "@symbol'SOL'",
      "@venue'NYSE'",
      "New variable…",
    ])
    expect(screen.getByRole("menuitemradio", { checked: true })).toBe(
      options[1],
    )
  })

  it("creates a variable for the click and discards the draft when turned off", async () => {
    // Given a chart with one available interaction
    renderComponent(<Editor />)
    const toggle = screen.getByRole("checkbox", {
      name: "Set a variable on click",
    })
    expect(screen.getAllByRole("checkbox")).toEqual([toggle])
    expect(screen.queryByRole("button", { name: /^Variable:/ })).toBeNull()

    // When enabling the interaction and choosing a new variable
    await userEvent.click(toggle)
    await pickNew(/^Variable:/)
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "@desk" },
    })
    expect(interactionErrors(latest, variables)).toEqual({
      click: "Give the new variable a value to start with.",
    })
    fireEvent.change(screen.getByLabelText("Starts as (SQL)"), {
      target: { value: "'rates'" },
    })

    // Then the new variable is ready to save until the interaction is turned off
    expect(newVariablesInUse(latest)).toEqual([
      { name: "desk", value: "'rates'" },
    ])
    expect(screen.queryByText(/Text is quoted for SQL/)).toBeNull()
    await userEvent.click(toggle)
    expect(latest).toEqual({ interactions: undefined, created: {} })
  })

  it("refuses a starting value that is not one expression", () => {
    // Given / When / Then
    expect(
      interactionErrors(
        {
          interactions: { click: { variable: "pair" } },
          created: { click: { name: "pair", value: "'BTC', 'ETH'" } },
        },
        variables,
      ),
    ).toEqual({
      click:
        "Must be a single expression: wrap it in parentheses if it needs commas.",
    })
  })

  it("refuses a variable the time range declares", () => {
    expect(
      interactionErrors(
        { interactions: { click: { variable: "TimeFrom" } }, created: {} },
        variables,
      ),
    ).toEqual({ click: "@TimeFrom is declared by the time range." })
  })

  it("shows a variable a click creates on first use", () => {
    // Given / When
    renderComponent(
      <Editor
        initial={{
          interactions: { click: { variable: "level" } },
          created: {},
        }}
      />,
    )

    // Then
    expect(
      screen.getByRole("button", { name: /^Variable: @level/ }),
    ).toBeVisible()
    expect(interactionErrors(latest, variables)).toBeNull()
  })

  it("adds new variables without replacing existing ones or each other", () => {
    // Given / When / Then
    expect(
      withCreatedVariables(variables, expressions({ desk: "'rates'" }), [
        { name: "symbol", value: "'ETH'" },
        { name: "Desk", value: "'fx'" },
        { name: "t0", value: "now()" },
        { name: "t0", value: "now() - 1" },
      ]),
    ).toEqual([
      ...variables,
      { name: "t0", kind: "expression", value: "now()", valueAuthored: true },
    ])
    expect(
      interactionErrors(
        {
          interactions: { click: { variable: "symbol" } },
          created: { click: { name: "symbol", value: "'X'" } },
        },
        variables,
      ),
    ).toEqual({ click: "@symbol already exists: pick it from the list." })
  })

  it("treats a name that differs only in case as the existing variable", () => {
    // Given a notebook variable @symbol: QuestDB reads @Symbol as the same one
    // When / Then a new @Symbol is refused, and an existing @SYMBOL is
    // not shown as undeclared or added again
    expect(
      interactionErrors(
        {
          interactions: { click: { variable: "Symbol" } },
          created: { click: { name: "Symbol", value: "'X'" } },
        },
        variables,
      ),
    ).toEqual({ click: "@Symbol already exists: pick it from the list." })
    expect(
      withCreatedVariables(variables, [], [{ name: "SYMBOL", value: "'ETH'" }]),
    ).toEqual(variables)
  })

  it("checks a new variable with only what it reads, and reports the error on its slot", async () => {
    // Given a new variable the server rejects, and one it does not read
    const entries = [
      ...variables,
      ...expressions({ limit: "(SELECT max(x) FROM dropped)" }),
    ]
    const draft: InteractionsDraft = {
      interactions: { click: { variable: "bad" } },
      created: { click: { name: "bad", value: "nope(@symbol)" } },
    }
    const queries: string[] = []

    // When
    const errors = await serverInteractionErrors(draft, entries, (query) => {
      queries.push(query)
      return Promise.resolve({ error: "unknown function: nope" })
    })

    // Then
    expect(queries).toEqual([
      "DECLARE\n  @symbol := 'BTC',\n  @bad := nope(@symbol)\nSELECT 1",
    ])
    expect(errors).toEqual({ click: "unknown function: nope" })
  })
})
