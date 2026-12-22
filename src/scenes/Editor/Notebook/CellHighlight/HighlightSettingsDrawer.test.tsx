// @vitest-environment jsdom
import { renderComponent } from "../../../../test/component"
import React, { useState } from "react"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { VirtuosoMockContext } from "react-virtuoso"
import { questClient } from "../../../../utils/questdb/queryClient"
import { describe, expect, it, vi } from "vitest"
import { Button } from "../../../../components/Button"
import type { HighlightConfig } from "../../../../components/ResultGrid/highlight"
import type { ColumnFormats } from "../../../../utils/formats/columnFormat"
import {
  HighlightSettingsDrawer,
  highlightToSave,
  type GridSettingsSave,
} from "./HighlightSettingsDrawer"
import {
  CellOverlayProvider,
  CellOverlaySlot,
} from "../settingsDrawer/CellOverlayContext"
import { hasOpenModalIn } from "../cellEditing/cellShortcut"

const configuration = {
  identityColumns: ["k"],
  rules: [
    {
      id: "change",
      kind: "previous",
      enabled: true,
      target: { kind: "column", name: "v" },
      condition: { op: "changedBy", threshold: 0, unit: "percent" },
      appliesTo: "cell",
      display: "temporary",
      color: "dataSeries2",
    },
  ],
} satisfies HighlightConfig
const Fixture = ({
  onSave,
  saved = configuration,
  stored,
  formats = { v: { decimals: 1 } },
  focus,
  defaultIdentity = ["k"],
  columns = [
    { name: "k", type: "STRING" },
    { name: "v", type: "LONG" },
  ],
}: {
  onSave: (next: GridSettingsSave) => void
  saved?: HighlightConfig
  // The cell's saved highlight settings; none when `saved` is the default.
  stored?: HighlightConfig
  formats?: ColumnFormats
  focus?: { section: string; column?: string }
  defaultIdentity?: string[]
  columns?: { name: string; type: string }[]
}) => {
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)}>Grid settings</Button>
      <CellOverlaySlot ref={setOverlay} />
      <CellOverlayProvider value={overlay}>
        <HighlightSettingsDrawer
          open={open}
          appearInPlace
          initialDraft={
            saved === configuration
              ? {
                  config: configuration,
                  expandedRuleId: "change",
                  formats: { v: { decimals: 1 } },
                }
              : null
          }
          onDraftChange={() => undefined}
          columns={columns}
          columnRange={() => null}
          config={saved}
          savedConfig={stored}
          formats={formats}
          samples={{ v: 12 }}
          focus={focus}
          defaultIdentity={defaultIdentity}
          variables={[{ name: "sym", kind: "expression", value: "'BTC'" }]}
          duplicateCountOf={() => 0}
          onSave={onSave}
          onCancel={() => setOpen(false)}
        />
      </CellOverlayProvider>
    </>
  )
}

describe("highlight settings validation", () => {
  it("retains an explicit identity matching the active statement's default", () => {
    expect(highlightToSave(["k"], [])).toEqual({
      identityColumns: ["k"],
      rules: [],
    })
    expect(highlightToSave(null, [])).toBeNull()
  })

  it("keeps invalid thresholds editable and only submits a valid correction", async () => {
    // Given
    const onSave = vi.fn()
    renderComponent(<Fixture stored={configuration} onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    const input = await screen.findByLabelText("Change threshold")
    // When / Then
    fireEvent.change(input, { target: { value: "-5" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(screen.getByText("Should be non-negative")).toBeVisible()
    expect(input).toHaveValue(-5)
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(screen.getByText("Should be a number")).toBeVisible()
    expect(input).toHaveValue(null)
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "2" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith({
      highlight: {
        ...configuration,
        rules: [
          {
            ...configuration.rules[0],
            condition: { op: "changedBy", threshold: 2, unit: "percent" },
          },
        ],
      },
      formats: { v: { decimals: 1 } },
      newVariables: [],
    })
  })

  it("clears the rules without submitting the edited rules", async () => {
    // Given
    const onSave = vi.fn()
    renderComponent(<Fixture onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    const input = await screen.findByLabelText("Change threshold")
    fireEvent.change(input, { target: { value: "99" } })
    // When
    fireEvent.click(screen.getByRole("button", { name: "Clear rules" }))
    // Then
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith({
      highlight: null,
      formats: { v: { decimals: 1 } },
      newVariables: [],
    })
  })

  it("keeps a chosen identity when the rules are cleared", async () => {
    // Given rules matched by a non-default identity
    const onSave = vi.fn()
    const saved = { ...configuration, identityColumns: ["v"] }
    renderComponent(<Fixture saved={saved} stored={saved} onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))

    // When
    fireEvent.click(await screen.findByRole("button", { name: "Clear rules" }))

    // Then
    expect(onSave).toHaveBeenCalledWith({
      highlight: { identityColumns: ["v"], rules: [] },
      formats: { v: { decimals: 1 } },
      newVariables: [],
    })
  })

  it("opens on the column a header asked for and saves no highlight settings for a formats-only change", async () => {
    // Given a grid without highlight settings
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ identityColumns: ["k"], rules: [] }}
        focus={{ section: "formats", column: "v" }}
        onSave={onSave}
      />,
    )

    // When the drawer opens from the header and the user saves
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    expect(
      await screen.findByRole("button", { name: /^v: show as/ }),
    ).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    // Then only the formats are saved
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith({
      highlight: null,
      formats: { v: { decimals: 1 } },
      newVariables: [],
    })
  })

  it("edits new-row marking and keeps its appearance when disabled", async () => {
    // Given a saved new-row rule alongside an ordinary highlight rule
    const onSave = vi.fn()
    const marker = {
      id: "new",
      kind: "newRow",
      enabled: false,
      color: "dataSeries9",
      display: "always",
    } as const
    const saved: HighlightConfig = {
      ...configuration,
      rules: [...configuration.rules, marker],
    }
    const formats: ColumnFormats = { v: { kind: "number" }, k: {} }
    renderComponent(
      <Fixture
        saved={saved}
        stored={saved}
        formats={formats}
        onSave={onSave}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    const list = await screen.findByRole("list", { name: "Highlight rules" })
    const [first] = within(list).getAllByRole("listitem")
    const mark = within(first).getByRole("checkbox", { name: "Mark new rows" })
    expect(mark).not.toBeChecked()
    expect(
      within(first).queryByRole("button", { name: /^Rule color/ }),
    ).toBeNull()

    // When the user expands the first rule, and edits and disables it
    await userEvent.click(
      within(first).getByRole("button", { name: "Edit Mark new rows" }),
    )
    await userEvent.click(mark)
    await userEvent.click(
      within(first).getByRole("button", { name: /^Rule color/ }),
    )
    await userEvent.click(screen.getByRole("button", { name: "Color 2" }))
    const display = screen.getByRole("button", {
      name: /^Display: Until next refresh/,
    })
    await userEvent.click(display)
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Flash" }))
    await userEvent.click(mark)
    await userEvent.click(
      within(first).getByRole("button", { name: "Collapse Mark new rows" }),
    )
    expect(
      within(first).queryByRole("button", { name: /^Rule color/ }),
    ).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    // Then the same rule is disabled, with its appearance and other settings intact
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    const next = (onSave.mock.calls[0] as [GridSettingsSave])[0]
    expect(next.formats).toBe(formats)
    expect(next.highlight?.rules).toEqual([
      ...configuration.rules,
      { ...marker, display: "temporary", color: "dataNegative" },
    ])
  })

  it.each([false, true])(
    "keeps every arrival rule after toggling the group (undo: %s)",
    async (undo) => {
      // Given an enabled arrival rule behind a disabled rule, with an enabled fallback
      const rules: HighlightConfig["rules"] = [
        {
          id: "old",
          kind: "newRow",
          enabled: false,
          color: "dataSeries2",
          display: "temporary",
        },
        ...configuration.rules,
        {
          id: "shown",
          kind: "newRow",
          enabled: true,
          color: "dataSeries9",
          display: "always",
        },
        {
          id: "fallback",
          kind: "newRow",
          enabled: true,
          color: "dataSeries4",
          display: "temporary",
        },
      ]
      const saved = { identityColumns: ["k"], rules }
      const onSave = vi.fn()
      const { unmount } = renderComponent(
        <Fixture saved={saved} stored={saved} onSave={onSave} />,
      )
      fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))

      // When marking is turned off, optionally undoing it in the same draft
      const mark = await screen.findByRole("checkbox", {
        name: "Mark new rows",
      })
      fireEvent.click(mark)
      expect(mark).not.toBeChecked()
      if (undo) fireEvent.click(mark)
      fireEvent.click(screen.getByRole("button", { name: "Save" }))

      // Then undo restores the full list. A saved Off retains the shown style for reopen.
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
      const [next] = onSave.mock.calls[0] as [GridSettingsSave]
      const disabled = [rules[2], rules[1], rules[0], rules[3]].map((rule) =>
        rule.kind === "newRow" ? { ...rule, enabled: false } : rule,
      )
      expect(next.highlight).toEqual({
        identityColumns: ["k"],
        rules: undo ? rules : disabled,
      })

      if (!undo && next.highlight) {
        // A later editing session still re-enables the last displayed appearance.
        unmount()
        onSave.mockClear()
        renderComponent(
          <Fixture
            saved={next.highlight}
            stored={next.highlight}
            onSave={onSave}
          />,
        )
        fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
        fireEvent.click(
          await screen.findByRole("checkbox", { name: "Mark new rows" }),
        )
        fireEvent.click(screen.getByRole("button", { name: "Save" }))
        await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
        const [reopened] = onSave.mock.calls[0] as [GridSettingsSave]
        expect(
          reopened.highlight?.rules.filter(
            (rule) => rule.kind === "newRow" && rule.enabled,
          ),
        ).toEqual([rules[2]])
      }
    },
  )

  it("clears the saved new-row rule along with other rules", async () => {
    // Given a saved marker with a non-default appearance
    const saved: HighlightConfig = {
      ...configuration,
      rules: [
        {
          kind: "newRow",
          id: "new",
          enabled: true,
          color: "dataSeries9",
          display: "always",
        },
        ...configuration.rules,
      ],
    }
    const onSave = vi.fn()
    renderComponent(<Fixture saved={saved} stored={saved} onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))

    // When the user clears the rules
    fireEvent.click(await screen.findByRole("button", { name: "Clear rules" }))

    // Then the identity remains and there is no saved mark or column rule
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        highlight: { identityColumns: ["k"], rules: [] },
      }),
    )
  })

  it("keeps the migrated automatic identity when editing only the mark", async () => {
    // Given a migrated mark whose suggested identity is k
    const rules: HighlightConfig["rules"] = [
      {
        id: "arrivals",
        kind: "newRow",
        enabled: true,
        color: "dataSeries2",
        display: "temporary",
      },
    ]
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ identityColumns: ["k"], rules }}
        stored={{ identityColumns: null, rules }}
        onSave={onSave}
      />,
    )

    // When the user disables the mark and saves without touching row matching
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Mark new rows" }),
    )
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    // Then a later query can still choose its own default identity
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    const [next] = onSave.mock.calls[0] as [GridSettingsSave]
    expect(next.highlight).toEqual({
      identityColumns: null,
      rules: [{ ...rules[0], enabled: false }],
    })
  })

  it("saves an enabled new-row rule with the same row identity as other highlights", async () => {
    // Given a cell with matching columns and no rules
    const onSave = vi.fn()
    const identity = { identityColumns: ["k"], rules: [] }
    renderComponent(<Fixture saved={identity} onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))

    // When the user enables marking and saves
    await userEvent.click(
      await screen.findByRole("checkbox", { name: "Mark new rows" }),
    )
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    // Then the setting saves through the existing new-row rule
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        highlight: {
          identityColumns: null,
          rules: [
            expect.objectContaining({
              kind: "newRow",
              enabled: true,
              color: "dataSeries2",
              display: "temporary",
            }),
          ],
        },
      }),
    )
  })

  it.each([false, true])(
    "only saves a new disabled marker if its appearance changed (custom: %s)",
    async (custom) => {
      // Given a numeric-only result with no inferred or saved identity
      const onSave = vi.fn()
      renderComponent(
        <Fixture
          saved={{ identityColumns: [], rules: [] }}
          defaultIdentity={[]}
          columns={[{ name: "v", type: "LONG" }]}
          onSave={onSave}
        />,
      )
      fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))

      // When the user toggles the marker on and back off before saving
      const mark = await screen.findByRole("checkbox", {
        name: "Mark new rows",
      })
      await userEvent.click(mark)
      if (custom) {
        await userEvent.click(
          screen.getByRole("button", { name: "Edit Mark new rows" }),
        )
        await userEvent.click(
          screen.getByRole("button", { name: /^Display: Flash/ }),
        )
        await userEvent.click(
          screen.getByRole("menuitemradio", { name: "Until next refresh" }),
        )
      }
      await userEvent.click(mark)
      fireEvent.click(screen.getByRole("button", { name: "Save" }))

      // Then only an intentional appearance change becomes saved settings
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
      const { highlight } = (onSave.mock.calls[0] as [GridSettingsSave])[0]
      if (custom) {
        expect(highlight).toMatchObject({
          identityColumns: null,
          rules: [{ kind: "newRow", enabled: false, display: "always" }],
        })
      } else {
        expect(highlight).toBeNull()
      }
    },
  )

  it("requires an identity when first enabling comparison on a numeric-only result", async () => {
    // Given no saved identity and no inferable key in the active query
    const onSave = vi.fn()
    renderComponent(
      <Fixture
        saved={{ identityColumns: [], rules: [] }}
        defaultIdentity={[]}
        columns={[{ name: "v", type: "LONG" }]}
        onSave={onSave}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))

    // When marking is enabled and saved
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Mark new rows" }),
    )
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    // Then the editor asks the user for a usable key
    expect(await screen.findByText("Needed for comparison rules")).toBeVisible()
    expect(onSave).not.toHaveBeenCalled()
  })

  it("checks a new variable edited during validation again before it saves", async () => {
    // Given a drawer with a new variable and a database that answers late
    const onSave = vi.fn()
    type Answer = Awaited<ReturnType<typeof questClient.validateQuery>>
    let answer: (value: Answer) => void = () => undefined
    const validate = vi
      .spyOn(questClient, "validateQuery")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve
        }),
      )
      .mockResolvedValueOnce({} as Answer)
    try {
      renderComponent(<Fixture onSave={onSave} />)
      fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
      await userEvent.click(
        await screen.findByRole("tab", { name: "Interactions" }),
      )
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Set a variable on click" }),
      )
      await userEvent.click(screen.getByRole("button", { name: /^Variable/ }))
      await userEvent.click(
        screen.getByRole("menuitemradio", { name: "New variable…" }),
      )
      fireEvent.change(screen.getByPlaceholderText("e.g. symbol"), {
        target: { value: "station" },
      })
      const value = screen.getByPlaceholderText("e.g. 'BTC'")
      fireEvent.change(value, { target: { value: "'east'" } })
      const save = screen.getByRole("button", { name: "Save" })

      // When the user edits the starting value before the check answers
      fireEvent.click(save)
      fireEvent.change(value, { target: { value: "'west'" } })
      await act(() => {
        answer({} as Answer)
        return Promise.resolve()
      })

      // Then the old validation result cannot save that edit: the edit is
      // checked, then saved
      await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
      expect(validate).toHaveBeenCalledTimes(2)
      expect(validate).toHaveBeenLastCalledWith(
        expect.stringContaining("'west'"),
      )
      const saved = (onSave.mock.calls[0] as [GridSettingsSave])[0]
      expect(saved.newVariables).toEqual([{ name: "station", value: "'west'" }])
    } finally {
      validate.mockRestore()
    }
  })

  it("saves a click on the grid, and Clear rules waits for an unfinished one", async () => {
    // Given
    const onSave = vi.fn()
    renderComponent(<Fixture onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))

    // When the user turns clicks on without a variable and clears the rules
    await userEvent.click(
      await screen.findByRole("tab", { name: "Interactions" }),
    )
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Set a variable on click" }),
    )
    await userEvent.click(screen.getByRole("tab", { name: "Highlights" }))
    fireEvent.click(screen.getByRole("button", { name: "Clear rules" }))

    // Then nothing is saved and Interactions shows what is missing
    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("Choose a variable.")
    // And focus, which was on the removed Clear rules button, is on that tab
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Interactions" })).toHaveFocus(),
    )

    // When the user picks the variable and the column, then saves
    await userEvent.click(screen.getByRole("button", { name: /^Variable/ }))
    await userEvent.click(screen.getByRole("menuitemradio", { name: /^@sym/ }))
    await userEvent.click(screen.getByRole("button", { name: /^Set it to/ }))
    await userEvent.click(screen.getByRole("menuitemradio", { name: "k" }))
    expect(screen.getByText(/stays highlighted/)).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    // Then the click is saved with the rest
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        interactions: { click: { variable: "sym", column: "k" } },
        newVariables: [],
      }),
    )
  })

  it("moves focus to Format a column after the last format is removed by keyboard", async () => {
    // Given the Formats section with one formatted column
    renderComponent(<Fixture onSave={vi.fn()} focus={{ section: "formats" }} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    const drawer = await screen.findByRole("dialog", { name: "Grid settings" })
    const remove = await screen.findByRole("button", {
      name: "Remove the format of v",
    })

    // When the keyboard user removes it
    remove.focus()
    await userEvent.keyboard("{Enter}")

    // Then focus stays in the drawer, on the control that adds a format
    await waitFor(() =>
      expect(document.activeElement).toHaveAccessibleName(
        expect.stringContaining("Format a column"),
      ),
    )
    expect(drawer).toContainElement(document.activeElement as HTMLElement)
  })

  it("hands focus back to an opener that shows only while focused", async () => {
    // Given an opener that is hidden once focus leaves it, like a column
    // header's Format button
    vi.stubGlobal("matchMedia", () => ({ matches: false }))
    renderComponent(<Fixture onSave={vi.fn()} />)
    const opener = screen.getByRole("button", { name: "Grid settings" })
    await userEvent.click(opener)
    await screen.findByRole("dialog", { name: "Grid settings" })
    opener.style.visibility = "hidden"
    const shownWhenFocused: string[] = []
    const focus = opener.focus.bind(opener)
    vi.spyOn(opener, "focus").mockImplementation((options) => {
      shownWhenFocused.push(getComputedStyle(opener).visibility)
      focus(options)
    })

    // When the drawer is cancelled and has slid out
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    const panel = screen.queryByRole("dialog", { name: "Grid settings" })
    if (panel) fireEvent.animationEnd(panel)
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Grid settings" }),
      ).not.toBeInTheDocument(),
    )

    // Then the opener was shown while it took focus back
    expect(shownWhenFocused).toEqual(["visible"])
    expect(opener).toHaveFocus()
    vi.unstubAllGlobals()
  })

  it("keeps focus in the drawer when the last format removed cannot be added back", async () => {
    // Given a format left on a column that no longer holds numbers
    renderComponent(
      <Fixture
        onSave={vi.fn()}
        saved={{ identityColumns: ["k"], rules: [] }}
        focus={{ section: "formats" }}
        columns={[{ name: "k", type: "STRING" }]}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    const drawer = await screen.findByRole("dialog", { name: "Grid settings" })
    const remove = await screen.findByRole("button", {
      name: "Remove the format of v",
    })

    // When the keyboard user removes it
    remove.focus()
    await userEvent.keyboard("{Enter}")

    // Then focus stays in the drawer, on its title
    await waitFor(() =>
      expect(drawer).toContainElement(document.activeElement as HTMLElement),
    )
    expect(document.activeElement?.tagName).toBe("H3")
  })

  it("moves focus to the next threshold after one is removed by keyboard", async () => {
    // Given a format coloured by three thresholds
    renderComponent(
      <Fixture onSave={vi.fn()} focus={{ section: "formats", column: "v" }} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    const drawer = await screen.findByRole("dialog", { name: "Grid settings" })
    await userEvent.click(screen.getByRole("button", { name: /^v: colour/ }))
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: /thresholds/i }),
    )
    for (let i = 0; i < 2; i++)
      await userEvent.click(
        within(drawer).getByRole("button", { name: /Add threshold/ }),
      )
    expect(
      screen.getAllByRole("button", { name: /^Remove threshold/ }),
    ).toHaveLength(3)

    // When the keyboard user removes the second one
    screen.getByRole("button", { name: "Remove threshold 2" }).focus()
    await userEvent.keyboard("{Enter}")

    // Then focus is on the threshold that took its place
    await waitFor(() =>
      expect(screen.getByLabelText("v: threshold 2")).toHaveFocus(),
    )
  })

  it("moves focus to Add rule after the last rule is removed from its menu", async () => {
    // Given the drawer with one rule
    renderComponent(<Fixture onSave={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    const drawer = await screen.findByRole("dialog")

    // When the user removes the rule from its actions menu
    await userEvent.click(
      within(drawer).getByRole("button", { name: "Rule 1 actions" }),
    )
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Remove rule" }),
    )

    // Then focus stays in the drawer, on Add rule
    await waitFor(() =>
      expect(
        within(drawer).getByRole("button", { name: "+ Add rule" }),
      ).toHaveFocus(),
    )
  })

  it("moves focus to Interactions when the database rejects a new variable on Clear rules", async () => {
    // Given a click interaction creating a variable the database rejects
    const validate = vi
      .spyOn(questClient, "validateQuery")
      .mockResolvedValue({ error: "table does not exist" } as Awaited<
        ReturnType<typeof questClient.validateQuery>
      >)
    const onSave = vi.fn()
    renderComponent(<Fixture onSave={onSave} />)
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    await userEvent.click(
      await screen.findByRole("tab", { name: "Interactions" }),
    )
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Set a variable on click" }),
    )
    await userEvent.click(screen.getByRole("button", { name: /^Variable/ }))
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "New variable…" }),
    )
    fireEvent.change(screen.getByPlaceholderText("e.g. symbol"), {
      target: { value: "station" },
    })
    fireEvent.change(screen.getByPlaceholderText("e.g. 'BTC'"), {
      target: { value: "(select x from nosuchtable)" },
    })
    await userEvent.click(screen.getByRole("tab", { name: "Highlights" }))

    // When the keyboard user presses Clear rules
    screen.getByRole("button", { name: "Clear rules" }).focus()
    await userEvent.keyboard("{Enter}")

    // Then nothing is saved and focus is on the tab that shows the problem
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Interactions" })).toHaveFocus(),
    )
    expect(validate).toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    validate.mockRestore()
  })
})

it("sizes the column picker labels to match the grid settings selects", () => {
  // Given
  renderComponent(<Fixture onSave={vi.fn()} />)
  // When
  fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
  // Then the pickers use the same label size as the neighboring condition select.
  const labelSize = (name: string | RegExp) => {
    const trigger = screen.getByRole("button", { name })
    return getComputedStyle(within(trigger).getByText(trigger.title)).fontSize
  }
  expect({
    identity: labelSize("Match rows using: k"),
    column: labelSize("Column: v"),
    condition: labelSize(/^Condition/),
  }).toEqual({ identity: "1.3rem", column: "1.3rem", condition: "1.3rem" })
})

it.each(["pointer", "keyboard", "typed"])(
  "keeps a %s pick when row matching closes on Escape",
  async (method) => {
    // Given
    const user = userEvent.setup()
    renderComponent(
      <VirtuosoMockContext.Provider
        value={{ viewportHeight: 256, itemHeight: 32 }}
      >
        <Fixture onSave={vi.fn()} />
      </VirtuosoMockContext.Provider>,
    )
    await user.click(screen.getByRole("button", { name: "Grid settings" }))
    const trigger = screen.getByRole("button", { name: "Match rows using: k" })
    if (method === "keyboard") {
      trigger.focus()
      await user.keyboard("{ArrowDown}")
    } else {
      await user.click(trigger)
    }
    // When: add the existing v, also when typed as “V”.
    if (method === "pointer") {
      await user.click(
        screen.getByRole("option", { name: "v", selected: false }),
      )
    } else {
      await user.keyboard(method === "typed" ? "V{Enter}" : "{ArrowDown} ")
    }
    await user.keyboard("{Escape}")
    // Then
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(trigger).toHaveTextContent("v, k")
  },
)

describe("highlight settings drawer", () => {
  it("is a modal of its cell, which stops the cell's shortcuts", async () => {
    // Given
    const { container } = renderComponent(<Fixture onSave={vi.fn()} />)
    expect(hasOpenModalIn(container)).toBe(false)

    // When
    fireEvent.click(screen.getByRole("button", { name: "Grid settings" }))
    await screen.findByRole("dialog")

    // Then
    expect(hasOpenModalIn(container)).toBe(true)
  })
})
