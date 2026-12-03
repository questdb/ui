/*******************************************************************************
 *     ___                  _   ____  ____
 *    / _ \ _   _  ___  ___| |_|  _ \| __ )
 *   | | | | | | |/ _ \/ __| __| | | |  _ \
 *   | |_| | |_| |  __/\__ \ |_| |_| | |_) |
 *    \__\_\\__,_|\___||___/\__|____/|____/
 *
 *  Copyright (c) 2014-2019 Appsicle
 *  Copyright (c) 2019-2022 QuestDB
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 ******************************************************************************/

import type { DefaultTheme as DefaultThemeShape } from "styled-components"
import type { ColorShape, FontSizeShape, ThemeMode } from "types"

/**
 * Roles whose visual identity must not change with application luminance.
 * Spreading this source into both palettes keeps the runtime color object flat
 * without allowing light mode to inherit arbitrary dark-mode additions.
 */
const invariantColors = {
  // Utility
  transparent: "transparent",

  // Content on fixed saturated surfaces
  contentInverse: "#f8f8f2",

  // Opaque black anchor for masks, picker gradients, and glyphs that sit on
  // arbitrary fills rather than on themed surfaces
  neutralInk: "#000000",

  // AI pink gradient
  aiPinkStart: "#d14671",
  aiPinkEnd: "#892c6c",

  // Fixed-purpose colors
  instancePreset1: "rgb(199, 7, 45)",
  instancePreset2: "rgb(0, 170, 59)",
  instancePreset3: "rgb(0, 122, 255)",
  windowControlClose: "#ff5f57",
  windowControlMinimize: "#febc2e",
  windowControlExpand: "#28c840",
  pickerHue0: "#ff0000",
  pickerHue1: "#ffff00",
  pickerHue2: "#00ff00",
  pickerHue3: "#00ffff",
  pickerHue4: "#0000ff",
  pickerHue5: "#ff00ff",
} satisfies Partial<ColorShape>

const darkSurfaceInset = "#121317"

export const darkColors: ColorShape = {
  ...invariantColors,

  // Onboarding experience
  onboardingSurface: "#050505",
  onboardingDivider: "rgba(222, 222, 222, 0.04)",
  onboardingClose: "#858585",
  onboardingCommand: "#111111",
  onboardingInput: "#202020",
  onboardingPrompt: "#93adff",
  onboardingAccent: "#29c6be",

  // Surfaces
  surfaceCanvas: "#141725",
  surfaceStage: "#0c0d11",
  surfaceBase: "#17181d",
  surfaceInset: darkSurfaceInset,
  surfaceRaised: "#1d1e24",
  surfaceInput: "#21222c",
  surfaceOverlay: "#1d1e24",
  surfaceValue: "#202126",
  surfaceScrim: "rgba(7, 7, 9, 0.72)",
  surfaceTabRail: "rgba(18, 19, 23, 0.82)",

  // Content
  contentPrimary: "#f8f8f2",
  contentSecondary: "#9da1ad",
  contentMuted: "#858995",
  contentDisabled: "#747985",
  contentAccent: "#f0428b",
  contentAccentStrong: "#ee2b7c",
  brandAccent: "#81d3f9",
  brandAccentActive: "rgba(178, 231, 255, 0.075)",
  brandAccentBorder: "rgba(178, 231, 255, 0.14)",
  contentSearchMatch: "rgb(163, 127, 96)",

  // Borders
  borderSubtle: "rgba(255, 255, 255, 0.04)",
  borderDefault: "rgba(255, 255, 255, 0.13)",
  borderStrong: "#3d414d",
  borderAccent: "rgba(240, 66, 139, 0.42)",
  borderAccentStrong: "rgba(240, 66, 139, 0.52)",

  // Interaction and controls
  interactionNeutral: "#32343e",
  interactionNeutralHover: "#292b35",
  interactionHover: "#ffffff0e",
  interactionAccentActive: "rgba(240, 66, 139, 0.10)",
  interactionSelected: "#ffffff1c",
  interactionGuide: "#6272a4",
  scrollbarThumb: "rgba(255, 255, 255, 0.13)",
  controlSurface: "#262833",
  controlSurfaceHover: "#32343e",
  controlTrack: "#262833",
  controlTrackRest: "#262833",
  controlTrackStroke: "rgba(255, 255, 255, 0.15)",

  // Actions and status
  actionPrimary: "#bd0f58",
  actionPrimaryHover: "#d41162",
  brandAction: "#27723a",
  brandActionHover: "#367f47",
  brandActionBorder: "#34d55c",
  brandActionForeground: "#f8f8f2",
  statusDanger: "#ff3333",
  statusDangerStrong: "#db2424",
  statusDangerContrast: "#ff4d4d",
  statusDangerSubtle: "#ff8080",
  statusDangerMuted: "rgba(219, 36, 36, 0.72)",
  statusDangerSurface: "rgba(219, 36, 36, 0.15)",
  statusDangerSurfaceHover: "rgba(219, 36, 36, 0.4)",
  statusDangerBorder: "rgba(219, 36, 36, 0.28)",
  statusSuccess: "#66bb6a",
  statusSuccessStrong: "#188a5d",
  statusSuccessFill: "#3fa659",
  statusSuccessSurface: "rgba(102, 187, 106, 0.12)",
  statusSuccessBorder: "rgba(102, 187, 106, 0.24)",
  statusWarning: "#ffd54f",
  statusWarningSurface: "rgba(255, 213, 79, 0.10)",
  statusAttention: "#e3ce78",
  statusInfo: "#81d3f9",
  statusInfoSubtle: "#b2e7ff",
  statusInfoControl: "#0c80f3",
  statusInfoSurface: "rgba(178, 231, 255, 0.05)",
  statusInfoSurfaceStrong: "rgba(21, 156, 193, 0.30)",
  statusFeature: "#a99de8",

  // Shadows
  shadowSubtle: "rgba(0, 0, 0, 0.08)",
  shadowSoft: "rgba(0, 0, 0, 0.16)",
  shadowMedium: "rgba(0, 0, 0, 0.28)",
  shadowStrong: "rgba(0, 0, 0, 0.42)",
  shadowOverlay: "rgba(0, 0, 0, 0.58)",

  // Liquid glass
  glassSurface: "rgba(255, 255, 255, 0.075)",
  glassBorder: "rgba(255, 255, 255, 0.14)",
  glassEdge: "rgba(255, 255, 255, 0.22)",

  // Result grid
  gridRow: "#17181d",
  gridHeader: "#202126",
  gridSelection: "#252830",

  // Editor
  editorCanvas: "#17181d",
  editorBorder: "#121317",
  editorSelection: "#44475a",
  editorSelectionAccent: "#44475a",
  editorActiveLine: "#ffffff08",
  editorActiveLineBorder: "#00000000",
  editorSuggestionMatchActive: "#ff9abb",
  editorRun: "#ffffff",
  editorSyntaxString: "#f1fa8c",
  editorSyntaxNumber: "#50fa7b",
  editorSyntaxKeyword: "#ff79c6",
  editorSyntaxType: "#8be9fd",
  editorSyntaxConstant: "#bd93f9",
  editorSyntaxVariable: "#ffb86c",
  editorErrorHighlight: "rgba(255, 85, 85, 0.15)",
  editorSuccessHighlight: "rgba(80, 250, 123, 0.15)",
  editorSearchHighlight: "rgba(255, 184, 108, 0.5)",
  editorAiHighlight: "rgba(241, 250, 140, 0.5)",

  // Data visualization
  dataGrid: "rgba(157, 161, 173, 0.11)",
  dataArea: "rgba(255, 255, 255, 0.012)",
  dataSeries1: "#ff6b6b",
  dataSeries2: "#4ecdc4",
  dataSeries3: "#ffd93d",
  dataSeries4: "#95d86e",
  dataSeries5: "#ff8f40",
  dataSeries6: "#bd93f9",
  dataSeries7: "#50fa7b",
  dataSeries8: "#ff79c6",
  dataSeries9: "#8be9fd",
  dataSeries10: "#f1fa8c",
  chartSeries1: "#8be9fd",
  chartSeries2: "#d14671",
  chartSeries3: "#ffb86c",
  chartSeries4: "#bd93f9",
  chartSeries5: "#f1fa8c",
  chartSeries6: "#ff79c6",
  chartSeries7: "#50fa7b",
  chartSeries8: "#ff5555",
  chartMapWater: darkSurfaceInset,
  chartMapLand: "#3b4a58",
  chartMapBorder: "#8192a1",
  chartMapHover: "#b5a8f0",
  chartMapLow: "#905568",
  dataPositive: "#2ca875",
  dataNegative: "#d94d58",
  // Dashboard up/down: bright enough for prices, order books and heat
  // scales, on the dark surfaces.
  chartUp: "#2ebd85",
  chartDown: "#f6465d",

  // Authentication
  authBackdrop: "#1D070E",
  authAccent: "#9089fc",
  authAccentMuted: "rgba(144, 137, 252, 0.64)",
  authBorder: "#353946",
  authVersionContent: "#f5f3f0",
}

/**
 * Light mode preserves the same spatial story as dark mode: stages recede,
 * stationary chrome forms the base, and controls or overlays rise above it.
 */
export const lightColors: ColorShape = {
  ...invariantColors,

  // Onboarding experience: existing light-palette surface and status values.
  onboardingSurface: "#e3e5e9",
  onboardingDivider: "rgba(28, 32, 41, 0.07)",
  onboardingClose: "#565f6e",
  onboardingCommand: "#fbfcfd",
  onboardingInput: "#eceef1",
  onboardingPrompt: "#6553aa",
  onboardingAccent: "#176f87",

  // Surfaces
  surfaceCanvas: "#e8eaee",
  surfaceStage: "#e2e5ea",
  surfaceBase: "#eef0f3",
  surfaceInset: "#f7f8f9",
  surfaceRaised: "#f4f5f7",
  surfaceInput: "#fafbfc",
  surfaceOverlay: "#fafbfc",
  surfaceValue: "#ffffff",
  surfaceScrim: "rgba(27, 31, 39, 0.32)",
  surfaceTabRail: "rgba(244, 245, 247, 0.94)",

  // Content
  contentPrimary: "#1c2029",
  contentSecondary: "#505968",
  contentMuted: "#565f6e",
  contentDisabled: "#596271",
  contentAccent: "#bd0f58",
  contentAccentStrong: "#8e0b42",
  brandAccent: "#176f87",
  brandAccentActive: "rgba(21, 156, 193, 0.075)",
  brandAccentBorder: "rgba(21, 156, 193, 0.14)",
  contentSearchMatch: "rgba(202, 139, 44, 0.32)",

  // Borders
  borderSubtle: "rgba(28, 32, 41, 0.07)",
  borderDefault: "rgba(28, 32, 41, 0.15)",
  borderStrong: "#b0b7c2",
  borderAccent: "rgba(189, 15, 88, 0.42)",
  borderAccentStrong: "rgba(189, 15, 88, 0.56)",

  // Interaction and controls
  interactionNeutral: "#e8eaee",
  interactionNeutralHover: "#e2e5ea",
  interactionHover: "#1c202913",
  interactionAccentActive: "rgba(189, 15, 88, 0.13)",
  interactionSelected: "#1c202926",
  interactionGuide: "#56657f",
  scrollbarThumb: "#d7dbe3",
  controlSurface: "#f6f7f8",
  controlSurfaceHover: "#e7e9ed",
  controlTrack: "#e8eaee",
  controlTrackRest: "#c9cdd4",
  controlTrackStroke: "rgba(28, 32, 41, 0.25)",

  // Actions and status
  actionPrimary: "#8e0b42",
  actionPrimaryHover: "#bd0f58",
  brandAction: "#b3e5c1",
  brandActionHover: "#88dda0",
  brandActionBorder: "#27723c",
  brandActionForeground: "#1c2029",
  statusDanger: "#ce1717",
  statusDangerStrong: "#ce1717",
  statusDangerContrast: "#b81414",
  statusDangerSubtle: "#8a0f0f",
  statusDangerMuted: "rgba(206, 23, 23, 0.72)",
  statusDangerSurface: "rgba(189, 40, 40, 0.15)",
  statusDangerSurfaceHover: "rgba(219, 36, 36, 0.4)",
  statusDangerBorder: "rgba(189, 40, 40, 0.28)",
  statusSuccess: "#067047",
  statusSuccessStrong: "#05603e",
  statusSuccessFill: "#1f7a39",
  statusSuccessSurface: "rgba(8, 122, 80, 0.16)",
  statusSuccessBorder: "rgba(8, 122, 80, 0.28)",
  statusWarning: "#8a570f",
  statusWarningSurface: "rgba(145, 82, 15, 0.14)",
  statusAttention: "#745c00",
  statusInfo: "#176f87",
  statusInfoSubtle: "#159cc1",
  statusInfoControl: "#0a88db",
  statusInfoSurface: "rgba(21, 156, 193, 0.10)",
  statusInfoSurfaceStrong: "rgba(21, 156, 193, 0.10)",
  statusFeature: "#6553aa",

  // Shadows
  shadowSubtle: "rgba(27, 31, 39, 0.035)",
  shadowSoft: "rgba(27, 31, 39, 0.055)",
  shadowMedium: "rgba(27, 31, 39, 0.08)",
  shadowStrong: "rgba(27, 31, 39, 0.16)",
  shadowOverlay: "rgba(27, 31, 39, 0.22)",

  // Liquid glass
  glassSurface: "rgba(255, 255, 255, 0.58)",
  glassBorder: "rgba(28, 32, 41, 0.14)",
  glassEdge: "rgba(28, 32, 41, 0.22)",

  // Result grid
  gridRow: "#f4f5f7",
  gridHeader: "#e7eaee",
  gridSelection: "#d8dce3",

  // Editor
  editorCanvas: "#eef0f3",
  editorBorder: "#e2e5ea",
  editorSelection: "#aec8ec",
  editorSelectionAccent: "#7a99c4",
  editorActiveLine: "#1c202909",
  editorActiveLineBorder: "#1c202900",
  editorSuggestionMatchActive: "#8a0f35",
  editorRun: "#067047",
  editorSyntaxString: "#695f00",
  editorSyntaxNumber: "#056c45",
  editorSyntaxKeyword: "#b81447",
  editorSyntaxType: "#0a6a80",
  editorSyntaxConstant: "#6553aa",
  editorSyntaxVariable: "#8e500a",
  editorErrorHighlight: "rgba(189, 40, 56, 0.13)",
  editorSuccessHighlight: "rgba(8, 122, 80, 0.13)",
  editorSearchHighlight: "rgba(202, 139, 44, 0.32)",
  editorAiHighlight: "rgba(180, 154, 33, 0.28)",

  // Data visualization
  dataGrid: "rgba(80, 89, 104, 0.16)",
  dataArea: "rgba(28, 32, 41, 0.018)",
  dataSeries1: "#d51515",
  dataSeries2: "#0c7966",
  dataSeries3: "#80690d",
  dataSeries4: "#357b0c",
  dataSeries5: "#ac5111",
  dataSeries6: "#6415d5",
  dataSeries7: "#0c7b37",
  dataSeries8: "#cc147e",
  dataSeries9: "#1072a5",
  dataSeries10: "#61740b",
  chartSeries1: "#1590aa",
  chartSeries2: "#e42560",
  chartSeries3: "#c16f18",
  chartSeries4: "#7425e4",
  chartSeries5: "#728d11",
  chartSeries6: "#e425ac",
  chartSeries7: "#139842",
  chartSeries8: "#e42525",
  chartMapWater: "#f3f7fa",
  chartMapLand: "#bac7d1",
  chartMapBorder: "#7e8d9a",
  chartMapHover: "#4d4191",
  chartMapLow: "#e7abc1",
  dataPositive: "#05603e",
  dataNegative: "#a81f2e",
  chartUp: "#0f9f7a",
  chartDown: "#e0364a",

  // Authentication
  authBackdrop: "#c7cbd2",
  authAccent: "#7d2948",
  authAccentMuted: "rgba(68, 75, 88, 0.46)",
  authBorder: "#a8b0bd",
  authVersionContent: "#e7e3e5",
}

const fontSize: FontSizeShape = {
  ms: "1rem",
  xs: "1.2rem",
  sm: "1.3rem",
  md: "1.4rem",
  lg: "1.5rem",
  xl: "1.7rem",
  hg: "3rem",
}

/**
 * Keyboard focus ring: `statusInfo` at 75% (Figma 1943:115217 / 1943:117006).
 * Offset rings use this wash; a 1px stroke that dies on `surfaceValue` should
 * use solid `statusInfo` instead of a fourth token.
 */
export const statusInfoFocus = (statusInfo: string): string =>
  withAlpha(statusInfo, 0.75)

/**
 * Derive translucent renderer colors from semantic opaque roles. Keeping the
 * alpha at the consumer avoids multiplying theme tokens for every opacity.
 */
export const withAlpha = (value: string, alpha: number): string => {
  const normalizedAlpha = Math.max(0, Math.min(1, alpha))
  const alphaHex = Math.round(normalizedAlpha * 255)
    .toString(16)
    .padStart(2, "0")

  const shortHex = value.match(/^#([\da-f]{3,4})$/i)
  if (shortHex) {
    const rgb = shortHex[1]
      .slice(0, 3)
      .split("")
      .map((channel) => channel.repeat(2))
      .join("")
    return `#${rgb}${alphaHex}`
  }

  const longHex = value.match(/^#([\da-f]{6})(?:[\da-f]{2})?$/i)
  if (longHex) {
    return `#${longHex[1]}${alphaHex}`
  }

  const channel = String.raw`-?(?:\d+(?:\.\d*)?|\.\d+)%?`
  const commaRgb = value.match(
    new RegExp(
      String.raw`^rgba?\(\s*(${channel})\s*,\s*(${channel})\s*,\s*(${channel})(?:\s*,\s*${channel})?\s*\)$`,
      "i",
    ),
  )
  if (commaRgb) {
    return `rgba(${commaRgb[1]}, ${commaRgb[2]}, ${commaRgb[3]}, ${normalizedAlpha})`
  }

  const spaceRgb = value.match(
    new RegExp(
      String.raw`^rgba?\(\s*(${channel})\s+(${channel})\s+(${channel})(?:\s*\/\s*${channel})?\s*\)$`,
      "i",
    ),
  )
  if (spaceRgb) {
    return `rgba(${spaceRgb[1]}, ${spaceRgb[2]}, ${spaceRgb[3]}, ${normalizedAlpha})`
  }

  return value
}

export const createTheme = (
  color: ColorShape,
  mode: ThemeMode,
): DefaultThemeShape => ({
  mode,
  baseFontSize: "10px",
  color,
  font: '"Open Sans", -apple-system, BlinkMacSystemFont, Helvetica, Roboto, sans-serif',

  fontEmoji:
    '"apple color emoji", "segoe ui emoji", "android emoji", "emojisymbols", "emojione mozilla", "twemoji mozilla", "segoe ui symbol", "noto color emoji"',
  fontMonospace:
    'SFMono-Regular, Menlo, Monaco, Consolas,"Liberation Mono", "Courier New", monospace',
  fontSize,
  borderRadius: "0.6rem",
})

export const darkTheme = createTheme(darkColors, "dark")
export const lightTheme = createTheme(lightColors, "light")
export const theme = darkTheme

export const assistantLinearGradientHorizontal = (color: ColorShape) =>
  `linear-gradient(90deg, ${color.aiPinkStart} 0%, ${color.aiPinkEnd} 100%)`
export const assistantLinearGradientVertical = (color: ColorShape) =>
  `linear-gradient(180deg, ${color.aiPinkStart} 0%, ${color.aiPinkEnd} 100%)`

export type ThemeShape = typeof theme
