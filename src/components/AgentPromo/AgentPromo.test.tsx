// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getHook, queryHook, renderComponent } from "../../test/component"
import { NEVER_SAID, wordingOf } from "../../test/wording"
import { CHAT_AGENTS } from "../../utils/localAgent/chatAgents"
import { EXPECTED_MCP_VERSION } from "../../utils/mcp/protocolVersion"
import { StoreKey } from "../../utils/localStorage/types"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { SettingContext } from "../../providers/SettingsProvider/context"
import type { ConsoleConfig } from "../../providers/SettingsProvider/types"
import { ReleaseIntroProvider } from "../ReleaseIntro"
import { consumePendingPairFromUrl } from "../../utils/mcp/consumePendingPair"
import type { Flow } from "./demo/scene"
import { AgentPromoModal, AGENT_PROMO_TITLE } from "./index"

const bridge = vi.hoisted(() => ({ status: "disconnected" }))
const scene = vi.hoisted(() => ({
  created: 0,
  destroyed: 0,
  jumps: [] as string[],
  onFlow: null as null | ((flow: Flow) => void),
}))

vi.mock("../../modules/ConsoleEventTracker", () => ({ trackEvent: vi.fn() }))
vi.mock("../../providers/MCPBridgeProvider", () => ({
  useMCPBridge: () => ({ status: bridge.status }),
}))
// The dashboard preview needs a browser chart renderer, not used on the first slide.
vi.mock("../ReleaseIntro/MarketsDeskPreview", () => ({
  MarketsDeskPreview: () => null,
}))
// The demo draws to a layout jsdom does not have; its own test covers it.
vi.mock("./demo/scene", () => ({
  createScene: (_root: HTMLElement, options: { onFlow: (f: Flow) => void }) => {
    scene.created += 1
    scene.onFlow = options.onFlow
    return {
      jump: (flow: string) => scene.jumps.push(flow),
      relayout: () => undefined,
      time: () => 0,
      destroy: () => {
        scene.destroyed += 1
        scene.onFlow = null
      },
    }
  },
}))

const featureNames = [
  "Build dashboards",
  "Analyze data",
  "Monitor your instance",
]
const command = `npx @questdb/mcp-server-questdb@${EXPECTED_MCP_VERSION}`
const genericCommand = `${command} connect http://localhost:3000`
const connectCommand = () => getHook("agent-promo-connect-command")
const terminalOption = () => getHook("agent-promo-terminal-option")
const preview = () => getHook("agent-promo-works-with").textContent
const expectPreviewOnly = (label: string) => {
  expect(preview()).toBe(label)
  expect(connectCommand().textContent).toBe(genericCommand)
}
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms)
  })

const renderFirstVisit = (consoleConfig: ConsoleConfig = {}) =>
  renderComponent(
    <SettingContext.Provider
      value={{
        settings: { "release.type": "OSS", "release.version": "10.3.0" },
        preferences: {},
        consoleConfig,
        warnings: [],
        refreshSettingsAndPreferences: () =>
          Promise.resolve({ settings: {}, preferences: {} }),
      }}
    >
      <ReleaseIntroProvider>
        <AgentPromoModal />
      </ReleaseIntroProvider>
    </SettingContext.Provider>,
  )

beforeEach(() => {
  bridge.status = "disconnected"
  scene.created = 0
  scene.destroyed = 0
  scene.jumps = []
  scene.onFlow = null
  vi.mocked(trackEvent).mockClear()
})

describe("the coding agent promo", () => {
  it("opens for someone who closed the notebook onboarding before, says what an agent does, and offers both ways", () => {
    // Given the notebook onboarding was closed and an agent once connected
    localStorage.setItem(
      StoreKey.NOTEBOOK_ONBOARDING,
      JSON.stringify({ showNotebookPromo: false, mcpEverConnected: true }),
    )

    // When
    renderComponent(<AgentPromoModal />)

    // Then it opens, and it is marked seen
    expect(
      screen.getByRole("dialog", { name: AGENT_PROMO_TITLE }),
    ).toBeVisible()
    expect(localStorage.getItem(StoreKey.AGENT_PROMO_SEEN)).toBe("true")
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.AGENT_PROMO_OPEN)
    const dialog = getHook("agent-promo")
    expect(wordingOf(dialog)).not.toMatch(NEVER_SAID)
    expect(dialog).toHaveTextContent(
      "Analyze your data, monitor your instance and build dashboards with the coding agent you already have.",
    )
    for (const feature of featureNames)
      expect(dialog).toHaveTextContent(feature)
    // The AI Assistant way first; neither names an agent yet
    const assistant = getHook("agent-promo-ai-assistant-option")
    expect(assistant.compareDocumentPosition(terminalOption())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(connectCommand()).toHaveTextContent(
      `${command} connect http://localhost:3000`,
    )
    expect(connectCommand()).not.toHaveTextContent("--agent")
    expect(terminalOption()).toHaveTextContent(`${command} setup`)
  })

  it("does not open again once seen", () => {
    // Given
    localStorage.setItem(StoreKey.AGENT_PROMO_SEEN, "true")

    // When
    renderComponent(<AgentPromoModal />)

    // Then
    expect(queryHook("agent-promo")).toBeNull()
  })

  it("does not open over a link that connects an agent", () => {
    // Given
    history.replaceState(null, "", "/?mcp-pair=1")

    // When
    renderComponent(<AgentPromoModal />)

    // Then it stays closed and stays unseen
    expect(queryHook("agent-promo")).toBeNull()
    expect(localStorage.getItem(StoreKey.AGENT_PROMO_SEEN)).toBeNull()
  })

  it.each(["normal", "pairing"])(
    "gives the release intro priority only on a normal visit (first visit: %s)",
    async (visit) => {
      // Given an upgrade and, for pairing, a link consumed before React mounts
      if (visit === "pairing") {
        history.replaceState(
          null,
          "",
          "/?mcp-pair=1&mcp-ws=ws://127.0.0.1:9001&mcp-token=abcdefghijklmnopqrst1234",
        )
        expect(consumePendingPairFromUrl().kind).toBe("consumed")
      }
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)

      // When both dialogs are new
      renderFirstVisit()
      await act(() => vi.dynamicImportSettled())

      // Then pairing skips this release, and neither visit consumes the promo
      expect(localStorage.getItem("releaseIntro.oss-10.3")).toBe("true")
      expect(localStorage.getItem(StoreKey.AGENT_PROMO_SEEN)).toBeNull()
      expect(queryHook("agent-promo")).toBeNull()
      if (visit === "pairing") {
        expect(trackEvent).not.toHaveBeenCalledWith(
          ConsoleEvent.RELEASE_INTRO_OPEN,
          expect.anything(),
        )
        expect(screen.queryByRole("dialog")).toBeNull()
      } else {
        expect(
          screen.getByRole("dialog", {
            name: "What's new in QuestDB 10.3",
          }),
        ).toBeVisible()
      }
    },
  )

  it("does not open on a deployment that ships example dashboards", () => {
    // Given a showcase deployment, on a first visit
    const example = { id: "x", title: "X", path: "assets/examples/x.json" }

    // When
    renderFirstVisit({ exampleDashboards: [example] })

    // Then the examples take its place, and it stays unseen
    expect(queryHook("agent-promo")).toBeNull()
    expect(localStorage.getItem(StoreKey.AGENT_PROMO_SEEN)).toBeNull()
  })

  it("closes once an agent connects", () => {
    // Given
    const { rerender } = renderComponent(<AgentPromoModal />)
    expect(getHook("agent-promo")).toBeVisible()

    // When
    bridge.status = "connected"
    rerender(<AgentPromoModal />)

    // Then
    expect(queryHook("agent-promo")).toBeNull()
  })

  it.each(CHAT_AGENTS)(
    "offers $id in the AI Assistant connect command only while selected",
    ({ id, label }) => {
      // Given
      renderComponent(<AgentPromoModal />)
      const badge = screen.getByRole("button", { name: label })
      const flag = id === "antigravity" ? "agy" : id

      // When an agent is chosen from the keyboard
      fireEvent.click(badge)

      // Then
      expect(badge).toHaveAttribute("aria-pressed", "true")
      expect(preview()).toBe(label)
      expect(connectCommand().textContent).toBe(
        `${genericCommand}--agent ${flag}`,
      )
      expect(terminalOption()).not.toHaveTextContent("--agent")
      expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.AGENT_PROMO_AGENT, {
        agent: id,
      })

      // When it is chosen again, it lets go
      fireEvent.click(badge)

      // Then
      expect(badge).toHaveAttribute("aria-pressed", "false")
      expectPreviewOnly(label)
    },
  )

  it("copies the keyboard choice while the pointer rests over another agent", async () => {
    // Given a stationary pointer previewing a different agent
    vi.stubGlobal("isSecureContext", true)
    const user = userEvent.setup()
    renderComponent(<AgentPromoModal />)
    const row = getHook("agent-promo-agents")
    await user.hover(row)
    expectPreviewOnly("Gemini CLI")

    // When the keyboard selects Codex and copies the command
    const codex = screen.getByRole("button", { name: "Codex" })
    act(() => codex.focus())
    await user.keyboard("{Enter}")
    const copy = within(connectCommand()).getByRole("button")
    act(() => copy.focus())
    await user.keyboard("{Enter}")

    // Then the pressed badge, preview and clipboard agree
    expect(codex).toHaveAttribute("aria-pressed", "true")
    expect(preview()).toBe("Codex")
    expect(connectCommand()).toHaveTextContent("--agent codex")
    expect(await navigator.clipboard.readText()).toBe(
      `${genericCommand} --agent codex`,
    )

    // Clicking without moving still selects the agent under the pointer
    await user.pointer({ keys: "[MouseLeft]" })
    expect(codex).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByRole("button", { name: "Gemini CLI" })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(connectCommand()).toHaveTextContent("--agent gemini")
    act(() => copy.focus())
    await user.keyboard("{Enter}")
    expect(await navigator.clipboard.readText()).toBe(
      `${genericCommand} --agent gemini`,
    )

    // Moving again after a keyboard choice restores only the hover preview
    act(() => codex.focus())
    await user.keyboard("{Enter}")
    fireEvent.pointerMove(row)
    expect(preview()).toBe("Gemini CLI")
    expect(connectCommand()).toHaveTextContent("--agent codex")
  })

  it("flattens newlines when manually copying across the command and selected agent flag", () => {
    // Given an agent is selected so --agent renders beside CommandText
    renderComponent(<AgentPromoModal />)
    fireEvent.click(screen.getByRole("button", { name: "Codex" }))
    const flag = within(connectCommand()).getByText("--agent")
    vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => `${genericCommand}\n--agent codex`,
    } as Selection)
    const setData = vi.fn()

    // When the user copies a selection that spans into the --agent sibling
    fireEvent.copy(flag, { clipboardData: { setData } })

    // Then the embedded newline is flattened to a single space
    expect(setData).toHaveBeenCalledWith(
      "text/plain",
      `${genericCommand} --agent codex`,
    )
  })

  it("lists all eight agents in the gallery order", () => {
    renderComponent(<AgentPromoModal />)
    const badges = within(getHook("agent-promo-agents")).getAllByRole("button")
    expect(badges.map((badge) => badge.getAttribute("aria-label"))).toEqual([
      "Claude Code",
      "Codex",
      "Cursor",
      "Antigravity",
      "OpenCode",
      "Pi",
      "GitHub Copilot",
      "Gemini CLI",
    ])
  })

  it("shows the agents in turn while nobody points at them", () => {
    // Given
    vi.useFakeTimers()
    renderComponent(<AgentPromoModal />)
    expectPreviewOnly("Claude Code, Codex and more")

    // When the gallery starts
    advance(1200)

    // Then it shows Claude Code, then Codex, without selecting either
    expectPreviewOnly("Claude Code")
    advance(2000)
    expectPreviewOnly("Codex")
  })

  it("starts rotating after a pause interrupts the first turn", () => {
    // Given the pointer stays at the commands through the startup delay
    vi.useFakeTimers()
    renderComponent(<AgentPromoModal />)
    const ways = getHook("agent-promo-ways")
    advance(600)
    fireEvent.pointerEnter(ways)
    advance(1200)
    expectPreviewOnly("Claude Code, Codex and more")

    // When the pointer leaves
    fireEvent.pointerLeave(ways)

    // Then the gallery starts and takes its next turn
    advance(1200)
    expectPreviewOnly("Claude Code")
    advance(2000)
    expectPreviewOnly("Codex")
  })

  it("keeps the command still after a badge is released with reduced motion", () => {
    // Given the gallery is still and the user picks Codex by keyboard
    vi.useFakeTimers()
    const preference = Object.assign(new EventTarget(), { matches: true })
    vi.stubGlobal("matchMedia", () => preference)
    renderComponent(<AgentPromoModal />)
    const badge = screen.getByRole("button", { name: "Codex" })
    act(() => badge.focus())
    expectPreviewOnly("Codex")
    fireEvent.click(badge)
    expect(badge).toHaveAttribute("aria-pressed", "true")
    expect(connectCommand()).toHaveTextContent("--agent codex")

    // When they release the badge without leaving it
    fireEvent.click(badge)
    advance(6000)

    // Then the preview stays on Codex but the command is generic again
    expect(badge).toHaveAttribute("aria-pressed", "false")
    expectPreviewOnly("Codex")

    // When focus leaves under reduced motion, it stays still until motion is allowed
    act(() => badge.blur())
    advance(6000)
    expectPreviewOnly("Codex")

    // When the system preference changes, it starts and stops the interval
    for (const matches of [false, true]) {
      act(() => {
        preference.matches = matches
        preference.dispatchEvent(new Event("change"))
      })
      advance(2000)
      expectPreviewOnly("Cursor")
    }
  })

  it("holds the gallery while the pointer is at the commands", () => {
    // Given the gallery shows Claude Code
    vi.useFakeTimers()
    renderComponent(<AgentPromoModal />)
    advance(1200)
    expectPreviewOnly("Claude Code")

    // When the pointer is at the commands for a while
    fireEvent.pointerEnter(getHook("agent-promo-ways"))
    advance(6000)

    // Then the gallery holds until the pointer leaves
    expectPreviewOnly("Claude Code")
    fireEvent.pointerLeave(getHook("agent-promo-ways"))
    advance(2000)
    expectPreviewOnly("Codex")
  })

  it("pauses the preview on copy focus and copies no preset without a choice", () => {
    // Given the gallery shows Claude Code without a selection
    vi.useFakeTimers()
    vi.stubGlobal("isSecureContext", true)
    userEvent.setup() // Install the clipboard stub.
    const writeText = vi.spyOn(navigator.clipboard, "writeText")
    renderComponent(<AgentPromoModal />)
    advance(1450)
    expect(preview()).toBe("Claude Code")

    // When the user copies during that turn and stays on the button
    const copy = within(connectCommand()).getByRole("button")
    act(() => copy.focus())
    fireEvent.click(copy)
    advance(6000)

    // Then the turn is paused, but only the generic command is copied
    expect(writeText.mock.calls).toEqual([[genericCommand]])
    expectPreviewOnly("Claude Code")
    act(() => copy.blur())
    advance(2000)
    expectPreviewOnly("Codex")
  })

  it("previews the focused badge and pauses rotation until focus leaves", () => {
    // Given auto-rotation is running on Claude Code
    vi.useFakeTimers()
    renderComponent(<AgentPromoModal />)
    advance(1200)
    expectPreviewOnly("Claude Code")

    // When keyboard focus moves onto an icon-only badge
    const pi = screen.getByRole("button", { name: "Pi" })
    const claude = screen.getByRole("button", { name: "Claude Code" })
    act(() => pi.focus())

    // Then the caption and active logo follow focus without selecting or rotating
    expectPreviewOnly("Pi")
    expect(pi).toHaveAttribute("aria-pressed", "false")
    expect(pi.querySelector("svg path")).toHaveAttribute("fill", "#F09082")
    expect(claude.querySelector("svg g")).toHaveAttribute(
      "fill",
      "currentColor",
    )
    advance(6000)
    expectPreviewOnly("Pi")

    // When focus moves to another badge, the preview follows and stays paused
    const cursor = screen.getByRole("button", { name: "Cursor" })
    act(() => cursor.focus())
    expectPreviewOnly("Cursor")
    advance(6000)
    expectPreviewOnly("Cursor")

    // When focus leaves the badge
    act(() => cursor.blur())

    // Then auto-rotation resumes from where it paused
    expectPreviewOnly("Claude Code")
    advance(2000)
    expectPreviewOnly("Codex")
  })

  it("drops the copied check when another agent changes the command", () => {
    // Given the Codex command was just copied
    vi.useFakeTimers()
    vi.stubGlobal("isSecureContext", true)
    userEvent.setup() // Install the clipboard stub.
    const writeText = vi.spyOn(navigator.clipboard, "writeText")
    renderComponent(<AgentPromoModal />)
    fireEvent.click(screen.getByRole("button", { name: "Codex" }))
    const copy = within(connectCommand()).getByRole("button")
    fireEvent.click(copy)
    expect(copy).toHaveAttribute("data-copied", "true")

    // When Claude Code is chosen before the check would fade
    advance(500)
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }))

    // Then its command, which was not copied, shows no check
    expect(connectCommand()).toHaveTextContent("--agent claude")
    expect(writeText.mock.calls).toEqual([[`${genericCommand} --agent codex`]])
    expect(copy).not.toHaveAttribute("data-copied")
    expect(
      connectCommand().querySelector("[data-copy-check]"),
    ).not.toBeInTheDocument()
  })

  it("offers the examples as buttons only when the demo fits", async () => {
    // Given a narrow screen and reduced motion
    const narrow = Object.assign(new EventTarget(), { matches: true })
    const reducedMotion = Object.assign(new EventTarget(), { matches: true })
    vi.stubGlobal("matchMedia", (query: string) =>
      query === "(max-width: 960px)" ? narrow : reducedMotion,
    )
    const user = userEvent.setup()

    // When the promo opens without room for the demo
    renderComponent(<AgentPromoModal />)

    // Then all examples remain readable without adding buttons to tab through
    for (const name of featureNames) {
      expect(screen.getByText(name)).toBeVisible()
      expect(screen.queryByRole("button", { name })).toBeNull()
    }

    // When the demo fits, the keyboard can choose a flow again
    act(() => {
      narrow.matches = false
      narrow.dispatchEvent(new Event("change"))
    })
    const analysis = screen.getByRole("button", { name: "Analyze data" })
    act(() => analysis.focus())
    await user.keyboard("{Enter}")

    // Then the demo responds even with reduced motion
    expect(scene.jumps).toEqual(["analysis"])
    expect(analysis).toHaveAttribute("aria-pressed", "true")
  })

  it("jumps the demo to a feature, and follows the demo when it moves on", () => {
    // Given
    renderComponent(<AgentPromoModal />)
    const analysis = getHook("agent-promo-feature-analysis")
    const monitoring = getHook("agent-promo-feature-monitoring")

    // When a feature is chosen
    fireEvent.click(analysis)

    // Then the demo jumps to it
    expect(scene.jumps).toEqual(["analysis"])
    expect(analysis).toHaveAttribute("aria-pressed", "true")
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.AGENT_PROMO_FLOW, {
      flow: "analysis",
    })

    // When the demo moves on by itself
    act(() => scene.onFlow?.("monitoring"))

    // Then the feature list follows
    expect(monitoring).toHaveAttribute("aria-pressed", "true")
    expect(analysis).toHaveAttribute("aria-pressed", "false")
  })

  it("does not mount the demo or report a flow when closed on a narrow viewport", () => {
    // Given a narrow viewport with motion enabled
    const narrow = Object.assign(new EventTarget(), { matches: true })
    const reducedMotion = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal("matchMedia", (query: string) =>
      query === "(max-width: 960px)" ? narrow : reducedMotion,
    )
    const raf = vi.spyOn(window, "requestAnimationFrame")

    // When the promo opens without room for the demo
    renderComponent(<AgentPromoModal />)

    // Then the demo is not mounted and starts no scene or animation frames
    expect(queryHook("agent-promo-demo")).toBeNull()
    expect(scene.created).toBe(0)
    expect(scene.onFlow).toBeNull()
    expect(raf).not.toHaveBeenCalled()

    // When the user closes the promo while narrow
    fireEvent.click(screen.getByRole("button", { name: "Close" }))

    // Then close telemetry reports no active demo flow
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.AGENT_PROMO_CLOSE, {
      flow: null,
    })
  })

  it("unmounts the demo when shrinking to narrow and tracks the active flow when closing wide", () => {
    // Given a wide viewport where the demo has moved on to analysis
    const narrow = Object.assign(new EventTarget(), { matches: false })
    const reducedMotion = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal("matchMedia", (query: string) =>
      query === "(max-width: 960px)" ? narrow : reducedMotion,
    )
    renderComponent(<AgentPromoModal />)
    expect(queryHook("agent-promo-demo")).toBeInTheDocument()
    expect(scene.created).toBe(1)
    act(() => scene.onFlow?.("analysis"))
    expect(getHook("agent-promo-feature-analysis")).toHaveAttribute(
      "aria-pressed",
      "true",
    )

    // When the viewport shrinks below the demo breakpoint
    act(() => {
      narrow.matches = true
      narrow.dispatchEvent(new Event("change"))
    })

    // Then the demo unmounts cleanly
    expect(queryHook("agent-promo-demo")).toBeNull()
    expect(scene.destroyed).toBe(1)

    // When the viewport widens again, the demo restarts from dashboards
    act(() => {
      narrow.matches = false
      narrow.dispatchEvent(new Event("change"))
    })
    expect(scene.created).toBe(2)
    expect(getHook("agent-promo-feature-dashboards")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    fireEvent.click(getHook("agent-promo-feature-monitoring"))
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expect(trackEvent).toHaveBeenCalledWith(ConsoleEvent.AGENT_PROMO_CLOSE, {
      flow: "monitoring",
    })
  })
})
