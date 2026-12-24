import { describe, expect, it } from "vitest"
import {
  ENTERPRISE_RELEASE,
  OSS_RELEASE,
  getReleaseDefinition,
  readReleasePreviewParam,
  serverMatchesRelease,
  shouldAutoShowReleaseIntro,
} from "./releaseIntroData"
import { Q_SEGMENTS, segmentDispersionAt } from "./prism3d"

describe("releaseIntroData", () => {
  it("resolves EE 5.0.0+ and OSS 10.3.0+ releases with dedicated storage keys and returns null for other servers", () => {
    const ee = getReleaseDefinition({
      "release.type": "EE",
      "release.version": "5.0.0",
    })
    expect(ee).toBe(ENTERPRISE_RELEASE)
    expect(ee?.storageKey).toBe("releaseIntro.ent-5.0")
    expect(ee?.title).toBe("QuestDB Enterprise 5.0")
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
    expect(oss?.storageKey).toBe("releaseIntro.oss-10.3")
    expect(oss?.title).toBe("QuestDB 10.3")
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
    expect(serverMatchesRelease("10.3.1-SNAPSHOT", "10.3.0")).toBe(true)
    expect(serverMatchesRelease("5.0.0", "5.0.0")).toBe(true)
    expect(serverMatchesRelease("5.0.0-rc1", "5.0.0")).toBe(true)
    expect(serverMatchesRelease("5.0.1+build.42", "5.0.0")).toBe(true)
    expect(serverMatchesRelease("4.2.2", "5.0.0")).toBe(false)
    expect(serverMatchesRelease(undefined, "10.3.0")).toBe(false)
  })

  it("parses ?releaseIntro preview query flag across all environments", () => {
    expect(readReleasePreviewParam("?releaseIntro=ee")).toBe("EE")
    expect(readReleasePreviewParam("?releaseIntro=enterprise")).toBe("EE")
    expect(readReleasePreviewParam("?releaseIntro=oss")).toBe("OSS")
    expect(readReleasePreviewParam("")).toBeNull()
    expect(readReleasePreviewParam("?releaseIntro=invalid")).toBeNull()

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

  it("auto-shows only when eligible and not yet seen via its per-release flag", () => {
    // Non-matching server (release === null) never auto-shows
    expect(
      shouldAutoShowReleaseIntro({
        seen: false,
        release: null,
        consoleConfig: {},
      }),
    ).toBe(false)

    // Matching server auto-shows once
    expect(
      shouldAutoShowReleaseIntro({
        seen: false,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
      }),
    ).toBe(true)

    expect(
      shouldAutoShowReleaseIntro({
        seen: true,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
      }),
    ).toBe(false)

    // Preview flag auto-shows immediately for testing / deploy previews
    expect(
      shouldAutoShowReleaseIntro({
        seen: true,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
        previewOverride: "EE",
      }),
    ).toBe(true)

    // Skips when showcase dashboards are configured
    expect(
      shouldAutoShowReleaseIntro({
        seen: false,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {
          exampleDashboards: [{ id: "m", title: "Markets", path: "a.json" }],
        },
      }),
    ).toBe(false)

    // Skips when another dialog can open on load
    expect(
      shouldAutoShowReleaseIntro({
        seen: false,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
        dialogPending: true,
      }),
    ).toBe(false)

    // Explicit preview query still wins over a pending dialog
    expect(
      shouldAutoShowReleaseIntro({
        seen: false,
        release: ENTERPRISE_RELEASE,
        consoleConfig: {},
        previewOverride: "EE",
        dialogPending: true,
      }),
    ).toBe(true)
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
