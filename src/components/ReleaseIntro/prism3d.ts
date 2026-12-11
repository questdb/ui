import type { ColorShape } from "../../types/styled"
import { withAlpha } from "../../theme"
import type { LogoOrigin } from "./types"

export type Rgb = readonly [number, number, number]

export const clamp = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, v))

export const clamp01 = (v: number): number => clamp(v, 0, 1)

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t

export const smooth = (u: number): number => {
  const t = clamp01(u)
  return t * t * (3 - 2 * t)
}

export const easeOutExpo = (u: number): number => {
  const t = clamp01(u)
  return t === 1 ? 1 : 1 - Math.pow(2, -10 * t)
}

export const easeOutCubic = (u: number): number => {
  const t = clamp01(u)
  return 1 - Math.pow(1 - t, 3)
}

export const easeInOutCubic = (u: number): number => {
  const t = clamp01(u)
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

export const easeOutBack = (u: number, overshoot = 1.35): number => {
  const t = clamp01(u) - 1
  return 1 + (overshoot + 1) * t * t * t + overshoot * t * t
}

export const span = (t: number, a: number, b: number): number =>
  clamp01((t - a) / (b - a))

export const hash = (n: number): number => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123
  return x - Math.floor(x)
}

export const parseColorToRgb = (value: string, fallback: Rgb): Rgb => {
  const trimmed = value.trim()
  const longHex = trimmed.match(/^#([0-9a-f]{6})/i)
  if (longHex) {
    const hex = longHex[1]
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ]
  }
  const rgbMatch = trimmed.match(
    /(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/,
  )
  if (rgbMatch) {
    return [
      Math.round(Number(rgbMatch[1])),
      Math.round(Number(rgbMatch[2])),
      Math.round(Number(rgbMatch[3])),
    ]
  }
  return fallback
}

const mixRgb = (a: Rgb, b: Rgb, u: number): Rgb => [
  lerp(a[0], b[0], u),
  lerp(a[1], b[1], u),
  lerp(a[2], b[2], u),
]

const normalize3 = (
  v: readonly [number, number, number],
): [number, number, number] => {
  const m = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / m, v[1] / m, v[2] / m]
}

const rotMatrix = (yaw: number, pitch: number, roll: number): number[] => {
  const cy = Math.cos(yaw)
  const sy = Math.sin(yaw)
  const cp = Math.cos(pitch)
  const sp = Math.sin(pitch)
  const cr = Math.cos(roll)
  const sr = Math.sin(roll)
  return [
    cy * cr + sy * sp * sr,
    -cy * sr + sy * sp * cr,
    sy * cp,
    cp * sr,
    cp * cr,
    -sp,
    -sy * cr + cy * sp * sr,
    sy * sr + cy * sp * cr,
    cy * cp,
  ]
}

export type QSegment = {
  group: "main" | "topright" | "tail"
  outline: Array<readonly [number, number]>
  cx: number
  cy: number
  scatter: readonly [number, number, number]
  spinAxis: readonly [number, number, number]
  snapStart: number
  snapEnd: number
  lift: number
  depth: number
  tintU: number
}

const R_OUT = 1.0
const R_IN = 0.625

const buildArcSegment = (
  a0: number,
  a1: number,
  rIn = R_IN,
  rOut = R_OUT,
  steps = 3,
): Array<readonly [number, number]> => {
  const pts: Array<readonly [number, number]> = []
  for (let i = 0; i <= steps; i++) {
    const a = lerp(a0, a1, i / steps)
    pts.push([Math.cos(a) * rOut, Math.sin(a) * rOut])
  }
  for (let i = steps; i >= 0; i--) {
    const a = lerp(a0, a1, i / steps)
    pts.push([Math.cos(a) * rIn, Math.sin(a) * rIn])
  }
  return pts
}

const centroid2 = (
  pts: ReadonlyArray<readonly [number, number]>,
): [number, number] => {
  let x = 0
  let y = 0
  for (const p of pts) {
    x += p[0]
    y += p[1]
  }
  return [x / pts.length, y / pts.length]
}

export const buildQSegments = (): QSegment[] => {
  const segs: QSegment[] = []

  // 14 faceted wedges for the left/bottom/top 3/4 C-arc
  const nMain = 14
  for (let i = 0; i < nMain; i++) {
    const overlap = 0.012
    const a0 =
      lerp(Math.PI * 0.5, Math.PI * 1.7, i / nMain) - (i > 0 ? overlap : 0)
    const a1 =
      lerp(Math.PI * 0.5, Math.PI * 1.7, (i + 1) / nMain) +
      (i < nMain - 1 ? overlap : 0)
    const outline = buildArcSegment(a0, a1)
    const [cx, cy] = centroid2(outline)
    const ang = (a0 + a1) / 2
    segs.push({
      group: "main",
      outline,
      cx,
      cy,
      scatter: [
        Math.cos(ang - 0.9) * (3.1 + hash(i * 11.3) * 1.8),
        Math.sin(ang - 0.9) * (2.6 + hash(i * 19.7) * 1.6) - 0.4,
        -2.4 + (hash(i * 31.1) - 0.35) * 4.2,
      ],
      spinAxis: [
        (hash(i * 7.1) - 0.5) * 5.2,
        (hash(i * 13.7) - 0.5) * 5.2,
        (hash(i * 23.9) - 0.5) * 4.0,
      ],
      snapStart: 0.34 + i * 0.028,
      snapEnd: 0.86 + i * 0.022,
      lift: 0.85 + hash(i * 41.3) * 0.9,
      depth: 0.36,
      tintU: i / (nMain - 1),
    })
  }

  // 4 faceted wedges for the upper-right quarter arc
  const nTop = 4
  for (let i = 0; i < nTop; i++) {
    const overlap = 0.012
    const a0 =
      lerp(Math.PI * 1.76, Math.PI * 2.0, i / nTop) - (i > 0 ? overlap : 0)
    const a1 =
      lerp(Math.PI * 1.76, Math.PI * 2.0, (i + 1) / nTop) +
      (i < nTop - 1 ? overlap : 0)
    const outline = buildArcSegment(a0, a1)
    const [cx, cy] = centroid2(outline)
    segs.push({
      group: "topright",
      outline,
      cx,
      cy,
      scatter: [3.4 + i * 0.55, -2.2 - hash(i * 17.1) * 1.2, 1.6 - i * 0.65],
      spinAxis: [3.2, -4.4, 2.5],
      snapStart: 0.62 + i * 0.035,
      snapEnd: 1.1 + i * 0.03,
      lift: 1.45,
      depth: 0.36,
      tintU: 1 - i / (nTop - 1),
    })
  }

  // 4 interlocking blades forming the diagonal Q tail
  const nTail = 4
  const tTopL: readonly [number, number] = [-0.24, 0.03]
  const tTopR: readonly [number, number] = [0.31, 0.03]
  const tBotL: readonly [number, number] = [0.72, 0.99]
  const tBotR: readonly [number, number] = [1.26, 0.99]
  for (let i = 0; i < nTail; i++) {
    const f0 = Math.max(0, i / nTail - (i > 0 ? 0.025 : 0))
    const f1 = Math.min(1, (i + 1) / nTail + (i < nTail - 1 ? 0.025 : 0))
    const outline: Array<readonly [number, number]> = [
      [lerp(tTopL[0], tBotL[0], f0), lerp(tTopL[1], tBotL[1], f0)],
      [lerp(tTopR[0], tBotR[0], f0), lerp(tTopR[1], tBotR[1], f0)],
      [lerp(tTopR[0], tBotR[0], f1), lerp(tTopR[1], tBotR[1], f1)],
      [lerp(tTopL[0], tBotL[0], f1), lerp(tTopL[1], tBotL[1], f1)],
    ]
    const [cx, cy] = centroid2(outline)
    segs.push({
      group: "tail",
      outline,
      cx,
      cy,
      scatter: [-2.4 - i * 0.65, -2.2 - i * 0.45, 2.8 + i * 0.45],
      spinAxis: [-1.8, 2.2, -0.9],
      snapStart: 0.86 + i * 0.028,
      snapEnd: 1.28 + i * 0.025,
      lift: 1.75,
      depth: 0.4,
      tintU: 1 - i / (nTail - 1),
    })
  }

  return segs
}

export const Q_SEGMENTS = buildQSegments()

export const segmentDispersionAt = (
  seg: QSegment,
  morphTime: number,
): number => {
  const scatterOut = easeOutCubic(span(morphTime, 0.06, 0.38))
  const snapRaw = span(morphTime, seg.snapStart, seg.snapEnd)
  const snapIn =
    snapRaw >= 1 ? 1 : easeOutBack(snapRaw, seg.group === "tail" ? 1.15 : 0.9)
  return clamp(scatterOut * (1 - snapIn), -0.16, 1.25)
}

export type Spark = {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  maxLife: number
  size: number
  color: string
}

export type Shockwave = {
  cx: number
  cy: number
  maxR: number
  color: string
  width: number
  life: number
  duration: number
}

export type SpeedSlash = {
  delay: number
  life: number
  duration: number
  lane: number
  width: number
  color: string
}

export type DissolveShard = {
  rx: number
  ry: number
  size: number
  speed: number
  rot: number
  rotV: number
  tint: 0 | 1 | 2
}

export const DISSOLVE_SHARDS: readonly DissolveShard[] = Array.from(
  { length: 130 },
  (_, i) => ({
    rx: hash(i * 13.7),
    ry: hash(i * 29.3),
    size: 2.5 + hash(i * 47.1) * 7.2,
    speed: 1.2 + hash(i * 71.9) * 2.5,
    rot: hash(i * 83.1) * Math.PI * 2,
    rotV: (hash(i * 97.7) - 0.5) * 9,
    tint: (i % 3) as 0 | 1 | 2,
  }),
)

const LIGHT = normalize3([-0.38, -0.58, 0.82])
const HALF_V = normalize3([LIGHT[0], LIGHT[1], LIGHT[2] + 1])

const shadeFace = (
  rgb: Rgb,
  nx: number,
  ny: number,
  nz: number,
  isLight: boolean,
  flashBoost: number,
): string => {
  const diff = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2])
  const rim = Math.max(0, nx * 0.85 - nz * 0.25)
  const spec = isLight
    ? Math.pow(
        Math.max(0, nx * HALF_V[0] + ny * HALF_V[1] + nz * HALF_V[2]),
        18,
      ) * 65
    : Math.pow(
        Math.max(0, nx * HALF_V[0] + ny * HALF_V[1] + nz * HALF_V[2]),
        16,
      ) * 185
  const mult = isLight
    ? Math.min(1.06, 0.62 + diff * 0.44 + rim * 0.1)
    : 0.4 + diff * 0.86 + rim * 0.28
  const boost = flashBoost * 150
  const r = Math.min(255, Math.round(rgb[0] * mult + spec + boost))
  const g = Math.min(255, Math.round(rgb[1] * mult + spec + boost * 0.72))
  const b = Math.min(255, Math.round(rgb[2] * mult + spec + boost * 0.85))
  return `rgb(${r},${g},${b})`
}

export const drawHorizonGrid = (
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  alpha: number,
  gridScroll: number,
  colors: ColorShape,
  isLight: boolean,
) => {
  if (alpha <= 0.01) return
  const horizonY = h * 0.42
  const floorH = h - horizonY
  const cx = w * 0.5

  ctx.save()
  ctx.globalAlpha = alpha

  const rayAngles = [
    -0.74, -0.52, -0.34, -0.18, -0.06, 0.06, 0.18, 0.34, 0.52, 0.74,
  ]
  for (let i = 0; i < rayAngles.length; i++) {
    const a = rayAngles[i]
    const isCrimson = i >= 2 && i <= 7 && i !== 4 && i !== 5
    const xTop = cx + a * w * 0.24
    const xBot = cx + a * w * 1.48
    const grad = ctx.createLinearGradient(xTop, horizonY, xBot, h)
    if (isCrimson) {
      grad.addColorStop(0, withAlpha(colors.contentAccent, 0))
      grad.addColorStop(
        0.35,
        withAlpha(colors.contentAccent, isLight ? 0.28 : 0.56),
      )
      grad.addColorStop(1, withAlpha(colors.actionPrimary, 0.12))
    } else {
      grad.addColorStop(0, withAlpha(colors.contentMuted, 0))
      grad.addColorStop(
        0.45,
        withAlpha(colors.contentMuted, isLight ? 0.14 : 0.26),
      )
      grad.addColorStop(1, withAlpha(colors.contentMuted, 0.04))
    }
    ctx.strokeStyle = grad
    ctx.lineWidth = isCrimson ? 1.5 : 1
    ctx.beginPath()
    ctx.moveTo(xTop, horizonY)
    ctx.lineTo(xBot, h)
    ctx.stroke()
  }

  const nLines = 16
  for (let i = 0; i < nLines; i++) {
    const z = (i / nLines + gridScroll) % 1
    const depthCurve = Math.pow(z, 2.35)
    const y = horizonY + depthCurve * floorH
    const halfSpan = w * (0.28 + depthCurve * 0.75)
    const lineAlpha = Math.sin(z * Math.PI) * (isLight ? 0.16 : 0.32)
    ctx.strokeStyle = withAlpha(colors.contentMuted, lineAlpha)
    ctx.lineWidth = 1 + depthCurve * 0.8
    ctx.beginPath()
    ctx.moveTo(cx - halfSpan, y)
    ctx.lineTo(cx + halfSpan, y)
    ctx.stroke()
  }

  ctx.restore()
}

export const drawTrialWaveRibbon = (
  ctx: CanvasRenderingContext2D,
  w: number,
  cy: number,
  strength: number,
  colors: ColorShape,
  isLight: boolean,
) => {
  if (strength <= 0.01) return
  ctx.save()
  ctx.globalCompositeOperation = isLight ? "source-over" : "lighter"
  ctx.globalAlpha = strength * (isLight ? 0.45 : 0.85)
  const grad = ctx.createLinearGradient(0, cy, w, cy)
  grad.addColorStop(0, withAlpha(colors.actionPrimary, 0))
  grad.addColorStop(0.25, withAlpha(colors.actionPrimary, 0.72))
  grad.addColorStop(0.5, withAlpha(colors.contentAccent, 0.95))
  grad.addColorStop(0.75, withAlpha(colors.actionPrimaryHover, 0.72))
  grad.addColorStop(1, withAlpha(colors.actionPrimary, 0))

  const spread = 24 * strength
  ctx.fillStyle = grad
  ctx.beginPath()
  ctx.moveTo(0, cy - spread)
  ctx.quadraticCurveTo(w * 0.35, cy - 2, w * 0.5, cy - 2.5)
  ctx.quadraticCurveTo(w * 0.65, cy - 2, w, cy - spread)
  ctx.lineTo(w, cy + spread)
  ctx.quadraticCurveTo(w * 0.65, cy + 2, w * 0.5, cy + 2.5)
  ctx.quadraticCurveTo(w * 0.35, cy + 2, 0, cy + spread)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

export type CrownTarget = {
  cx: number
  cy: number
  scale: number
}

export const draw3DQEmblem = ({
  ctx,
  w,
  h,
  morphTime,
  origin,
  crownTarget,
  shake,
  dollyPunch,
  flashBoost,
  crownOpacityFade,
  colors,
  isLight,
}: {
  ctx: CanvasRenderingContext2D
  w: number
  h: number
  morphTime: number
  origin: LogoOrigin
  crownTarget?: CrownTarget
  shake: number
  dollyPunch: number
  flashBoost: number
  crownOpacityFade: number
  colors: ColorShape
  isLight: boolean
}) => {
  if (crownOpacityFade <= 0.01) return

  // Center impact at h*0.44 -> glides pixel-for-pixel onto the measured original QuestDB Q crown!
  const crownU = easeOutExpo(span(morphTime, 1.42, 1.88))
  const impactCx = w * 0.5
  const impactCy = h * 0.44
  const targetCx = crownTarget ? crownTarget.cx : w * 0.5
  const targetCy = crownTarget ? crownTarget.cy : Math.max(84, h * 0.12)

  const flyU = easeOutExpo(span(morphTime, 0.0, 0.36))
  const baseCx = lerp(lerp(origin.x, impactCx, flyU), targetCx, crownU)
  const baseCy = lerp(lerp(origin.y, impactCy, flyU), targetCy, crownU)

  const shakeX = shake > 0.1 ? (Math.random() - 0.5) * shake * 2 : 0
  const shakeY = shake > 0.1 ? (Math.random() - 0.5) * shake * 2 : 0
  const cx = baseCx + shakeX
  const cy = baseCy + shakeY

  const bankIn = easeOutCubic(span(morphTime, 0.08, 0.48))
  const bankOut = easeInOutCubic(span(morphTime, 1.14, 1.56))
  const bank = bankIn * (1 - bankOut)

  const yaw = -0.68 * bank
  const pitch = 0.56 * bank
  const roll = -0.18 * bank

  const m = rotMatrix(yaw, pitch, roll)
  const camD = 7.4
  const impactScale = Math.min(w, h) * 0.145
  const crownScale = crownTarget ? crownTarget.scale : 42
  const scale =
    lerp(lerp(13, impactScale, flyU), crownScale, crownU) * (1 + dollyPunch)

  const toCam = (x: number, y: number, z: number): [number, number, number] => [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ]
  const proj = ([x, y, z]: [number, number, number]): [
    number,
    number,
    number,
  ] => {
    const p = (scale * camD) / Math.max(1.2, camD - z)
    return [cx + x * p, cy + y * p, z]
  }

  const pinkStartRgb = parseColorToRgb(colors.aiPinkStart, [209, 70, 113])
  const pinkEndRgb = parseColorToRgb(colors.aiPinkEnd, [137, 44, 108])
  const wallRgb: Rgb = [
    Math.round(pinkEndRgb[0] * 0.72),
    Math.round(pinkEndRgb[1] * 0.65),
    Math.round(pinkEndRgb[2] * 0.78),
  ]

  ctx.save()
  ctx.globalAlpha = crownOpacityFade

  // Radiant brand-pink bloom behind emblem during 3D sequence
  const glowA =
    smooth(span(morphTime, 0.16, 1.3)) * (isLight ? 0.14 : 0.36) +
    flashBoost * 0.35
  const glowR = scale * (2.3 + flashBoost * 0.65)
  const glow = ctx.createRadialGradient(cx, cy, 4, cx, cy, glowR)
  glow.addColorStop(0, withAlpha(colors.contentAccent, glowA))
  glow.addColorStop(0.55, withAlpha(colors.actionPrimary, glowA * 0.4))
  glow.addColorStop(1, withAlpha(colors.actionPrimary, 0))
  ctx.fillStyle = glow
  ctx.beginPath()
  ctx.arc(cx, cy, glowR, 0, Math.PI * 2)
  ctx.fill()

  const faces: Array<{
    pts2: Array<[number, number, number]>
    z: number
    fill: string
  }> = []

  for (const seg of Q_SEGMENTS) {
    const disperse = segmentDispersionAt(seg, morphTime)
    const ox = seg.scatter[0] * disperse
    const oy = seg.scatter[1] * disperse
    const oz =
      seg.scatter[2] * disperse +
      3.2 * clamp01(disperse) * (1 - clamp01(disperse)) * seg.lift

    const tumble = Math.max(0, disperse)
    const lm = rotMatrix(
      seg.spinAxis[0] * tumble,
      seg.spinAxis[1] * tumble,
      seg.spinAxis[2] * tumble,
    )
    const halfD = seg.depth / 2

    const xformPt = (px: number, py: number, pz: number) => {
      const lx = px - seg.cx
      const ly = py - seg.cy
      return toCam(
        lm[0] * lx + lm[1] * ly + lm[2] * pz + seg.cx + ox,
        lm[3] * lx + lm[4] * ly + lm[5] * pz + seg.cy + oy,
        lm[6] * lx + lm[7] * ly + lm[8] * pz + oz,
      )
    }
    const xformNorm = (nx: number, ny: number, nz: number) =>
      toCam(
        lm[0] * nx + lm[1] * ny + lm[2] * nz,
        lm[3] * nx + lm[4] * ny + lm[5] * nz,
        lm[6] * nx + lm[7] * ny + lm[8] * nz,
      )

    const front3 = seg.outline.map(([x, y]) => xformPt(x, y, halfD))
    const back3 = seg.outline.map(([x, y]) => xformPt(x, y, -halfD))

    let area = 0
    for (let i = 0; i < seg.outline.length; i++) {
      const [xa, ya] = seg.outline[i]
      const [xb, yb] = seg.outline[(i + 1) % seg.outline.length]
      area += xa * yb - xb * ya
    }
    const winding = area > 0 ? 1 : -1

    const snapRaw = span(morphTime, seg.snapStart, seg.snapEnd)
    const snapFlash = snapRaw > 0.82 && snapRaw < 1 ? (1 - snapRaw) * 3.5 : 0
    const fBoost = flashBoost + snapFlash * 0.35
    const segColor = mixRgb(pinkEndRgb, pinkStartRgb, seg.tintU)

    const pushFace = (
      pts3: Array<[number, number, number]>,
      nObj: readonly [number, number, number],
      baseRgb: Rgb,
      isFront: boolean,
    ) => {
      const [nx, ny, nz] = xformNorm(nObj[0], nObj[1], nObj[2])
      const [px, py, pz] = pts3[0]
      const d = nx * px + ny * py + nz * pz
      if (nz * camD - d <= 0) return
      let zAvg = 0
      const pts2 = pts3.map((p) => {
        zAvg += p[2]
        return proj(p)
      })
      zAvg /= pts3.length
      faces.push({
        pts2,
        z: zAvg + (isFront ? 0.004 : 0),
        fill: shadeFace(
          baseRgb,
          nx,
          ny,
          nz,
          isLight,
          isFront ? fBoost : fBoost * 0.45,
        ),
      })
    }

    pushFace(front3, [0, 0, 1], segColor, true)
    pushFace(back3, [0, 0, -1], wallRgb, false)

    for (let i = 0; i < seg.outline.length; i++) {
      const j = (i + 1) % seg.outline.length
      const [xa, ya] = seg.outline[i]
      const [xb, yb] = seg.outline[j]
      const len = Math.hypot(xb - xa, yb - ya)
      if (len < 1e-5) continue
      const normal: readonly [number, number, number] = [
        ((yb - ya) / len) * winding,
        (-(xb - xa) / len) * winding,
        0,
      ]
      pushFace(
        [front3[i], front3[j], back3[j], back3[i]],
        normal,
        wallRgb,
        false,
      )
    }
  }

  faces.sort((a, b) => a.z - b.z)
  for (const f of faces) {
    ctx.beginPath()
    ctx.moveTo(f.pts2[0][0], f.pts2[0][1])
    for (let i = 1; i < f.pts2.length; i++) {
      ctx.lineTo(f.pts2[i][0], f.pts2[i][1])
    }
    ctx.closePath()
    ctx.fillStyle = f.fill
    ctx.fill()
    ctx.strokeStyle = f.fill
    ctx.lineWidth = 0.7
    ctx.stroke()
  }

  ctx.restore()
}
