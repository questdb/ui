// @vitest-environment jsdom
import React from "react"
import { screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import { SettingContext } from "../../providers/SettingsProvider/context"
import {
  clearPendingPair,
  writePendingPair,
} from "../../utils/mcp/mcpBridgeStorage"
import { OSS_RELEASE } from "./releaseIntroData"
import { ReleaseIntroProvider, useReleaseIntro } from "./ReleaseIntroProvider"

const PAIR = {
  url: "ws://127.0.0.1:9876",
  token: "tok",
  receivedAt: 0,
}

const trackEventMock = vi.fn()
vi.mock("../../modules/ConsoleEventTracker", () => ({
  trackEvent: (...args: unknown[]) => {
    trackEventMock(...args)
  },
}))
vi.mock("./ReleaseIntroOverlay", () => ({
  default: () => <div data-testid="release-intro-overlay" />,
}))

const Probe = () => {
  const { isOpen, isAvailable } = useReleaseIntro()
  return (
    <div
      data-testid="probe"
      data-open={String(isOpen)}
      data-available={String(isAvailable)}
    />
  )
}

const renderProvider = () =>
  renderComponent(
    <SettingContext.Provider
      value={{
        settings: {
          "release.type": "OSS",
          "release.version": "10.3.0",
        },
        consoleConfig: {},
        preferences: {},
        warnings: [],
        refreshSettingsAndPreferences: () =>
          Promise.resolve({ settings: {}, preferences: {} }),
      }}
    >
      <ReleaseIntroProvider>
        <Probe />
      </ReleaseIntroProvider>
    </SettingContext.Provider>,
  )

beforeEach(() => {
  clearPendingPair()
  trackEventMock.mockReset()
  window.history.replaceState(null, "", "/")
})

afterEach(() => {
  window.history.replaceState(null, "", "/")
})

describe("ReleaseIntroProvider", () => {
  it.each([
    ["an MCP pair waiting for consent", () => writePendingPair(PAIR)],
    [
      "a share link that runs its query",
      () =>
        window.history.replaceState(
          null,
          "",
          "/?query=DROP%20TABLE%20t&executeQuery=true",
        ),
    ],
  ])(
    "skips auto-open without marking seen when %s can open a dialog",
    (_, arrange) => {
      // Given
      arrange()

      // When
      renderProvider()

      // Then
      const probe = screen.getByTestId("probe")
      expect(probe.getAttribute("data-available")).toBe("true")
      expect(probe.getAttribute("data-open")).toBe("false")
      expect(localStorage.getItem(OSS_RELEASE.storageKey)).toBeNull()
      expect(trackEventMock).not.toHaveBeenCalled()
    },
  )

  it.each([
    ["on a normal visit", () => undefined],
    [
      "on a reload of an already paired tab",
      () => writePendingPair({ ...PAIR, consented: true }),
    ],
  ])("auto-opens and marks seen %s", async (_, arrange) => {
    // Given
    arrange()

    // When
    renderProvider()

    // Then
    const probe = screen.getByTestId("probe")
    expect(probe.getAttribute("data-open")).toBe("true")
    expect(
      await screen.findByTestId("release-intro-overlay"),
    ).toBeInTheDocument()
    expect(localStorage.getItem(OSS_RELEASE.storageKey)).toBe("true")
    expect(trackEventMock).toHaveBeenCalledTimes(1)
  })
})
