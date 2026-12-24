import { compareVersions, validate } from "compare-versions"
import type {
  ConsoleConfig,
  Settings,
} from "../../providers/SettingsProvider/types"
import { hasExampleDashboards } from "../../utils/examples/hasExampleDashboards"
import type { ReleaseDefinition, ReleaseEdition, ReleaseFeature } from "./types"

// Authored release highlights sourced directly from the QuestDB 10.3.0 and
// QuestDB Enterprise 5.0.0 release notes.

const COLD_STORAGE_FEATURE: ReleaseFeature = {
  id: "cold-storage",
  tab: "Cold Storage v2",
  badge: "Enterprise",
  heading: "Late writes, safer backups, and PITR",
  description:
    "Cold partitions can accept opt-in late writes, including on deduplicated tables, and query them merged in timestamp order.",
  points: [
    "Background and on-demand compaction merges late writes into updated Parquet files on object storage",
    "Backups protect dependent cold partitions until expiry and support point-in-time recovery",
    "DROP LOCAL never removes partitions that exist only in cold storage",
  ],
  visual: "coldStorage",
}

const MERGE_APPENDS_FEATURE: ReleaseFeature = {
  id: "merge-append-partitions",
  tab: "Merge-Append Partitions",
  badge: "On by Default",
  heading: "Lower disk I/O for out-of-order writes",
  description:
    "On by default for partitioned WAL tables. Appends only the affected time ranges instead of rewriting entire partitions.",
  points: [
    "Cuts disk I/O for late data, backfills, and deduplicated updates",
    "Background compaction reclaims unused space once partitions go idle",
    "SHOW PARTITIONS and table_partitions() expose pieceCount, deadRows, and lastWriteTimestamp",
  ],
  visual: "mergeAppend",
}

const DASHBOARDS_FEATURE: ReleaseFeature = {
  id: "notebook-dashboards",
  tab: "Notebook dashboards",
  badge: "Interactive Dashboards",
  heading: "Turn notebooks into interactive dashboards",
  description:
    "Includes Preview and Fullscreen modes, built-in monitoring dashboards, and one-click handoff from the SQL editor.",
  points: [
    "Built-in stat tiles, order books, liquidity heatmaps, volume profiles, treemaps, and gauges",
    "Custom ECharts 6 options let you or AI agents render any chart, even beyond built-in types",
    "Cross-filtering, synced zoom and crosshairs, and live WAL and materialized view monitoring",
  ],
  visual: "dashboards",
}

const SAMPLE_BY_FEATURE: ReleaseFeature = {
  id: "faster-queries",
  tab: "14.5× Faster Queries",
  badge: "Up to 14.5× Faster",
  heading: "Up to 14x faster SAMPLE BY and time-bucket GROUP BY",
  description:
    "Time-bucket queries run up to 14.5x faster by default, returning deterministic FLOAT and DOUBLE sums across reruns.",
  points: [
    "14.5x faster basic SAMPLE BY (6.31 ms to 0.43 ms) and 11.2x faster gapped FILL(PREV)",
    "9.2x faster ORDER BY DESC LIMIT n and up to 4x faster over UNION, joins, and subqueries",
    "Slow or paused parallel queries no longer stall other running queries",
  ],
  visual: "sampleBy",
}

const OSS_FEATURES: readonly ReleaseFeature[] = [
  MERGE_APPENDS_FEATURE,
  DASHBOARDS_FEATURE,
  SAMPLE_BY_FEATURE,
]

const ENTERPRISE_FEATURES: readonly ReleaseFeature[] = [
  COLD_STORAGE_FEATURE,
  MERGE_APPENDS_FEATURE,
  DASHBOARDS_FEATURE,
  SAMPLE_BY_FEATURE,
]

export const ENTERPRISE_RELEASE: ReleaseDefinition = {
  edition: "EE",
  targetVersion: "5.0.0",
  storageKey: "releaseIntro.ent-5.0",
  title: "QuestDB Enterprise 5.0",
  releaseNotesUrl: "https://questdb.com/release-notes#enterprise-5.0.0",
  features: ENTERPRISE_FEATURES,
}

export const OSS_RELEASE: ReleaseDefinition = {
  edition: "OSS",
  targetVersion: "10.3.0",
  storageKey: "releaseIntro.oss-10.3",
  title: "QuestDB 10.3",
  releaseNotesUrl: "https://questdb.com/release-notes#oss-10.3.0",
  features: OSS_FEATURES,
}

export const hasSeenReleaseIntro = (storageKey: string): boolean => {
  try {
    return localStorage.getItem(storageKey) === "true"
  } catch {
    return false
  }
}

export const markReleaseIntroSeen = (storageKey: string): void => {
  try {
    localStorage.setItem(storageKey, "true")
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

const stripPrereleaseSuffix = (version: string) =>
  version.trim().replace(/[-+].*$/, "")

export const serverMatchesRelease = (
  serverVersion: string | undefined,
  targetVersion: string,
): boolean => {
  if (!serverVersion) return false
  const normalized = stripPrereleaseSuffix(serverVersion)
  if (!validate(normalized) || !validate(targetVersion)) return false
  return compareVersions(normalized, targetVersion) >= 0
}

// URL preview flag (?releaseIntro=ee | ?releaseIntro=oss) for testing and
// deploy previews regardless of the connected server version.
export const readReleasePreviewParam = (
  search: string = typeof window !== "undefined" ? window.location.search : "",
): ReleaseEdition | null => {
  const value = new URLSearchParams(search).get("releaseIntro")?.toLowerCase()
  if (value === "ee" || value === "enterprise") return "EE"
  if (value === "oss") return "OSS"
  return null
}

// Single source of truth for release intro eligibility.
// Returns the authored release when the connected server matches
// EE >= 5.0.0 or OSS >= 10.3.0, or when overridden via ?releaseIntro=.
// Returns null for all other servers.
export const getReleaseDefinition = (
  settings: Pick<Settings, "release.type" | "release.version">,
  previewOverride: ReleaseEdition | null = null,
): ReleaseDefinition | null => {
  if (previewOverride === "EE") return ENTERPRISE_RELEASE
  if (previewOverride === "OSS") return OSS_RELEASE

  const edition = settings["release.type"]
  const serverVersion = settings["release.version"]

  if (
    edition === "EE" &&
    serverMatchesRelease(serverVersion, ENTERPRISE_RELEASE.targetVersion)
  ) {
    return ENTERPRISE_RELEASE
  }

  if (
    edition === "OSS" &&
    serverMatchesRelease(serverVersion, OSS_RELEASE.targetVersion)
  ) {
    return OSS_RELEASE
  }

  return null
}

export const shouldAutoShowReleaseIntro = ({
  seen,
  release,
  consoleConfig,
  previewOverride = null,
  dialogPending = false,
}: {
  seen: boolean
  release: ReleaseDefinition | null
  consoleConfig: Pick<ConsoleConfig, "exampleDashboards">
  previewOverride?: ReleaseEdition | null
  dialogPending?: boolean
}): boolean => {
  if (!release) return false
  if (previewOverride) return true
  if (dialogPending) return false
  if (hasExampleDashboards(consoleConfig)) return false
  return !seen
}
