// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { getHook, renderComponent } from "../../../test/component"
import { SlashCommandMenu } from "./SlashCommandMenu"
import type { SlashCommand } from "./slashCommands"

it("scrolls only the command list for the active row", () => {
  const commands: SlashCommand[] = ["history", "compact"].map((name) => ({
    name,
    description: name,
    hint: null,
    source: "agent",
  }))
  // Provide deterministic bounds for the scroll math, not jsdom layout.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      if (this.getAttribute("data-hook") === "chat-command-menu")
        return new DOMRect(0, 106, 400, 68)
      if (this.id === "command-0") return new DOMRect(0, 110, 400, 28)
      if (this.id === "command-1") return new DOMRect(0, 160, 400, 28)
      return new DOMRect()
    },
  )
  const view = (highlighted: number) => (
    <SlashCommandMenu
      id="command"
      commands={commands}
      highlighted={highlighted}
      onHighlight={vi.fn()}
      onChoose={vi.fn()}
    />
  )
  const { rerender } = renderComponent(view(0))
  const menu = getHook("chat-command-menu")
  vi.spyOn(menu, "clientHeight", "get").mockReturnValue(68)
  menu.scrollTop = 0
  rerender(view(1))
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent(
    "/compact",
  )
  expect(menu.scrollTop).toBe(14)
  expect(menu.parentElement?.scrollTop).toBe(0)
})
