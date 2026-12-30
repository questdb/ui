// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest"
import React from "react"
import { cleanup, render } from "@testing-library/react"
import { ThemeProvider } from "styled-components"
import { afterEach, describe, expect, it } from "vitest"
import { darkTheme, lightTheme } from "../../theme"
import { CHAT_AGENTS } from "../../utils/localAgent/chatAgents"
import { AgentLogo } from "./index"

const MONOCHROME_IDS = [
  "codex",
  "copilot",
  "grok",
  "cursor",
  "opencode",
] as const

const THEMES = {
  dark: darkTheme,
  light: lightTheme,
} as const

type ThemeName = keyof typeof THEMES

const svgFillsOf = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[fill]")).map((node) =>
    node.getAttribute("fill"),
  )

afterEach(() => {
  cleanup()
})

describe("AgentLogo", () => {
  it.each(CHAT_AGENTS.map((agent) => agent.id))(
    "never uses currentColor when active for %s",
    (id) => {
      // Given
      const theme = darkTheme

      // When
      const { container } = render(
        <ThemeProvider theme={theme}>
          <AgentLogo id={id} size={20} />
        </ThemeProvider>,
      )

      // Then
      expect(svgFillsOf(container)).not.toContain("currentColor")
    },
  )

  it.each(
    (Object.keys(THEMES) as ThemeName[]).flatMap((themeName) =>
      MONOCHROME_IDS.map((id) => [id, themeName] as const),
    ),
  )(
    "uses neutral theme colors for monochrome logo %s in %s theme",
    (id, themeName) => {
      // Given
      const theme = THEMES[themeName]

      // When
      const activeRender = render(
        <ThemeProvider theme={theme}>
          <AgentLogo id={id} size={20} />
        </ThemeProvider>,
      )
      const inactiveRender = render(
        <ThemeProvider theme={theme}>
          <AgentLogo id={id} size={20} active={false} />
        </ThemeProvider>,
      )

      // Then
      expect(svgFillsOf(activeRender.container)).toEqual([
        theme.color.contentPrimary,
      ])
      expect(svgFillsOf(inactiveRender.container)).toEqual([
        theme.color.contentSecondary,
      ])
    },
  )

  it("keeps fixed brand colors for non-monochrome logos when active", () => {
    // Given / When
    const claude = render(
      <ThemeProvider theme={darkTheme}>
        <AgentLogo id="claude" size={20} />
      </ThemeProvider>,
    )
    const pi = render(
      <ThemeProvider theme={darkTheme}>
        <AgentLogo id="pi" size={20} />
      </ThemeProvider>,
    )
    const gemini = render(
      <ThemeProvider theme={darkTheme}>
        <AgentLogo id="gemini" size={20} />
      </ThemeProvider>,
    )
    const antigravity = render(
      <ThemeProvider theme={darkTheme}>
        <AgentLogo id="antigravity" size={20} />
      </ThemeProvider>,
    )

    // Then
    expect(svgFillsOf(claude.container)).toEqual(["#d97757"])
    expect(svgFillsOf(pi.container)).toEqual(["#F09082", "#4D9ABF", "#F1BE58"])
    expect(svgFillsOf(gemini.container)[0]).toMatch(/^url\(#/)
    expect(antigravity.container.querySelector("img")).toHaveStyle({
      filter: "none",
    })
  })

  it("renders the same monochrome Grok Build mark for native grok and legacy cursor ids", () => {
    // Given
    const grok = render(
      <ThemeProvider theme={darkTheme}>
        <AgentLogo id="grok" size={20} />
      </ThemeProvider>,
    )
    const cursor = render(
      <ThemeProvider theme={darkTheme}>
        <AgentLogo id="cursor" size={20} />
      </ThemeProvider>,
    )

    // Then
    expect(cursor.container.innerHTML).toBe(grok.container.innerHTML)
  })
})
