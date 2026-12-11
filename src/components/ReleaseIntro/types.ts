export type ReleaseEdition = "EE" | "OSS"

export type FeatureVisualKind =
  | "coldStorage"
  | "mergeAppend"
  | "dashboards"
  | "pqTls"
  | "sampleBy"

export type ReleaseFeature = {
  id: string
  tab: string
  badge: string
  heading: string
  description: string
  points: readonly string[]
  visual: FeatureVisualKind
}

export type ReleaseDefinition = {
  edition: ReleaseEdition
  targetVersion: string
  versionKey: string
  title: string
  releaseNotesUrl: string
  features: readonly ReleaseFeature[]
}

export type LogoOrigin = {
  x: number
  y: number
}
