import { describe, expect, it } from "vitest"
import {
  ENTERPRISE_RELEASE,
  OSS_RELEASE,
  getReleaseDefinition,
  readDevReleasePreview,
  serverMatchesRelease,
  shouldAutoShowReleaseIntro,
} from "./releaseIntroData"
import { Q_SEGMENTS, segmentDispersionAt } from "./prism3d"

describe("releaseIntroData", () => {
  it("resolves EE 5.0.0+ and OSS 10.3.0+ releases and returns null for all other servers", () => {
    const ee = getReleaseDefinition({
      "release.type": "EE",
      "release.version": "5.0.0",
    })
    expect(ee).toBe(ENTERPRISE_RELEASE)
    expect(ee?.title).toBe("QuestDB Enterprise 5.0.0")
    expect(ee?.releaseNotesUrl).toBe(
      "https://questdb.com/release-notes#enterprise-5.0.0",
    )
    expect(ee?.features.map((f) => f.tab)).toEqual([
      "Cold Storage v2",
      "Merge-Append Partitions",
      "Notebook dashboards",
      "14.5× Faster Queries",
    ])

    const oss = getReleaseDefinition({
      "release.type": "OSS",
      "release.version": "10.3.0",
    })
    expect(oss).toBe(OSS_RELEASE)
    expect(oss?.title).toBe("QuestDB 10.3.0")
    expect(oss?.releaseNotesUrl).toBe(
      "https://questdb.com/release-notes#oss-10.3.0",
    )
    expect(oss?.features.map((f) => f.tab)).toEqual([
      "Merge-Append Partitions",
      "Notebook dashboards",
      "14.5× Faster Queries",
    ])

    // Older or mismatched servers receive nothing
    expect(
      getReleaseDefinition({
        "release.type": "OSS",
        "release.version": "10.2.1-SNAPSHOT",
      }),
    ).toBeNull()
    expect(
      getReleaseDefinition({
        "release.type": "EE",
        "release.version": "4.2.2",
      }),
    ).toBeNull()
    expect(getReleaseDefinition({})).toBeNull()
  })

  it("matches target release versions and rejects older servers", () => {
    expect(serverMatchesRelease("10.2.1-SNAPSHOT", "10.3.0")).toBe(false)
    expect(serverMatchesRelease("10.3.0", "10.3.0")).toBe(true)
    expect(serverMatchesRelease("10.3.0-SNAPSHOT", "10.3.0")).toBe(true)
    expect(serverMatchesRelease("5.0.0", "5.0.0")).toBe(true)
    expect(serverMatchesRelease("4.2.2", "5.0.0")).toBe(false)
    expect(serverMatchesRelease(undefined, "10.3.0")).toBe(false)
  })

  it("allows dev preview query flag only in development mode", () => {
    expect(readDevReleasePreview("?releaseIntro=ee", "development")).toBe("EE")
    expect(readDevReleasePreview("?releaseIntro=oss", "development")).toBe(
      "OSS",
    )
    expect(readDevReleasePreview("", "development")).toBeNull()
    expect(readDevReleasePreview("?releaseIntro=ee", "production")).toBeNull()
    expect(readDevReleasePreview("?releaseIntro=oss", "production")).toBeNull()

    expect(
      getReleaseDefinition(
        { "release.type": "OSS", "release.version": "10.2.1-SNAPSHOT" },
        "EE",
      ),
    ).toBe(ENTERPRISE_RELEASE)
    expect(
      getReleaseDefinition(
        { "release.type": "OSS", "release.version": "10.2.1-SNAPSHOT" },
        "OSS",
      ),
    ).toBe(OSS_RELEASE)
  })

  it("auto-shows only when eligible, once per release, without colliding with onboarding", () => {
    const onboardingDone = {
      mcpEverConnected: true,
      showNotebookPromo: false,
      showMcpPromo: false,
      collapseMcpPromo: false,
    }

    // Non-matching server (release === null) never auto-shows
    expect(
      shouldAutoShowReleaseIntro({
        seenVersion: null,
        release: null,
        consoleConfig: {},
        notebookOnboarding: onboardingDone,
      }),
    ).toBe(false)

    // Matching server auto-shows once
    expect(
      shouldAutoShowReleaseIntro({
        seenVersion: null,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
        notebookOnboarding: onboardingDone,
      }),
    ).toBe(true)

    expect(
      shouldAutoShowReleaseIntro({
        seenVersion: "EE:5.0.0",
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
        notebookOnboarding: onboardingDone,
      }),
    ).toBe(false)

    // Dev preview flag auto-shows immediately for local testing
    expect(
      shouldAutoShowReleaseIntro({
        seenVersion: "EE:5.0.0",
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
        notebookOnboarding: onboardingDone,
        devPreview: "EE",
      }),
    ).toBe(true)

    // Skips when showcase dashboards are configured
    expect(
      shouldAutoShowReleaseIntro({
        seenVersion: null,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {
          exampleDashboards: [{ id: "m", title: "Markets", path: "a.json" }],
        },
        notebookOnboarding: onboardingDone,
      }),
    ).toBe(false)

    // Skips when NotebookOnboardingModal is going to show on the same load
    expect(
      shouldAutoShowReleaseIntro({
        seenVersion: null,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
        notebookOnboarding: {
          mcpEverConnected: false,
          showNotebookPromo: true,
          showMcpPromo: true,
          collapseMcpPromo: false,
        },
      }),
    ).toBe(false)
  })
})

describe("prism3d Q segments", () => {
  it("builds 22 sculpted segments that fully settle to zero dispersion after landing", () => {
    expect(Q_SEGMENTS).toHaveLength(22)
    for (const seg of Q_SEGMENTS) {
      expect(segmentDispersionAt(seg, 0)).toBeCloseTo(0, 6)
      expect(segmentDispersionAt(seg, 2.4)).toBeCloseTo(0, 6)
    }
  })
})
