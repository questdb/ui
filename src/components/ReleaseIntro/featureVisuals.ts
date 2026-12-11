import type { ColorShape } from "../../types/styled"
import { withAlpha } from "../../theme"
import {
  clamp01,
  easeInOutCubic,
  easeOutBack,
  easeOutExpo,
  lerp,
  smooth,
  span,
} from "./prism3d"
import type { FeatureVisualKind } from "./types"

const roundRectPath = (
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) => {
  const rr = Math.min(r, w / 2, h / 2)
  c.beginPath()
  c.moveTo(x + rr, y)
  c.arcTo(x + w, y, x + w, y + h, rr)
  c.arcTo(x + w, y + h, x, y + h, rr)
  c.arcTo(x, y + h, x, y, rr)
  c.arcTo(x, y, x + w, y, rr)
  c.closePath()
}

// ── 1. COLD STORAGE 2.0 (Fact-checked against Enterprise 5.0.0) ─────────────
// - External Ingestion / WAL routes normal writes -> Hot NVMe and late/dedup
//   writes directly -> Cold Storage v2 Feb Delta layer (explicitly "Opt-in")
// - Compaction sweeps Delta + Base into fresh Parquet while retaining the
//   replaced base under a visible "Pinned" backup badge
// - PITR timeline clearly shows Backup Snapshot -> Restore Point
const drawColdStorageViz = (
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  colors: ColorShape,
  font: string,
) => {
  c.fillStyle = colors.surfaceInset
  c.fillRect(0, 0, w, h)

  const cycle = t % 7.2
  const pad = 16
  const fontBody = `500 10.5px ${font}`
  const fontBold = `700 11px ${font}`
  const fontSmall = `700 9.5px ${font}`

  // Top Ingestion / WAL entry bar
  const walY = pad
  const walH = 26
  const walW = w - pad * 2
  roundRectPath(c, pad, walY, walW, walH, 7)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = colors.borderDefault
  c.lineWidth = 1
  c.stroke()

  c.fillStyle = colors.contentPrimary
  c.font = fontBold
  c.fillText("Ingestion / WAL apply", pad + 11, walY + 17)
  c.fillStyle = colors.contentMuted
  c.font = fontBody
  c.textAlign = "right"
  c.fillText(
    "Routes live rows to Hot · late / dedup rows to Cold Delta",
    pad + walW - 11,
    walY + 17,
  )
  c.textAlign = "left"

  // Two tiers below WAL bar
  const tierY = walY + walH + 14
  const tierH = h - tierY - 52
  const hotX = pad
  const hotW = w * 0.25
  const coldX = hotX + hotW + 14
  const coldW = w - coldX - pad

  // Hot NVMe Tier
  roundRectPath(c, hotX, tierY, hotW, tierH, 9)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = colors.borderDefault
  c.stroke()

  c.fillStyle = colors.contentSecondary
  c.font = fontBold
  c.fillText("Hot NVMe", hotX + 10, tierY + 18)

  const hotLabels = ["Today · Active", "Yesterday", "2 days ago"]
  for (let i = 0; i < 3; i++) {
    const by = tierY + 28 + i * 34
    if (by + 24 > tierY + tierH - 6) break
    roundRectPath(c, hotX + 8, by, hotW - 16, 26, 5)
    c.fillStyle =
      i === 0 ? withAlpha(colors.contentAccent, 0.16) : colors.surfaceBase
    c.fill()
    c.strokeStyle = i === 0 ? colors.borderAccent : colors.borderSubtle
    c.stroke()
    c.fillStyle = colors.contentPrimary
    c.font = fontBody
    c.fillText(hotLabels[i], hotX + 15, by + 17)
  }

  // Cold Storage v2 Bucket
  roundRectPath(c, coldX, tierY, coldW, tierH, 9)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = withAlpha(colors.statusInfo, 0.36)
  c.lineWidth = 1.2
  c.stroke()

  c.fillStyle = colors.statusInfo
  c.font = fontBold
  c.fillText("Object Storage · Cold v2", coldX + 12, tierY + 18)

  // Explicit "Delta · Opt-in" pill
  const pillW = 78
  const pillX = coldX + coldW - pillW - 10
  roundRectPath(c, pillX, tierY + 6, pillW, 18, 9)
  c.fillStyle = withAlpha(colors.contentAccent, 0.15)
  c.fill()
  c.strokeStyle = withAlpha(colors.contentAccent, 0.4)
  c.lineWidth = 1
  c.stroke()
  c.fillStyle = colors.contentAccent
  c.font = fontSmall
  c.textAlign = "center"
  c.fillText("Delta · Opt-in", pillX + pillW / 2, tierY + 18.5)
  c.textAlign = "left"

  // 3 Cold Parquet Partitions (Jan, Feb, Mar)
  const partGap = 8
  const partW = (coldW - 24 - partGap * 2) / 3
  const partY = tierY + 30
  const partH = tierH - 40
  const months = ["Jan", "Feb", "Mar"]

  const lateFly = easeInOutCubic(span(cycle, 0.35, 1.55))
  const deltaIn = smooth(span(cycle, 1.45, 1.95))
  const compactP = easeInOutCubic(span(cycle, 3.4, 4.75))
  const pinHighlight = smooth(span(cycle, 4.6, 5.2))

  for (let i = 0; i < 3; i++) {
    const px = coldX + 12 + i * (partW + partGap)
    const isTarget = i === 1
    const compacted = isTarget && compactP > 0.55

    roundRectPath(c, px, partY, partW, partH, 7)
    c.fillStyle =
      isTarget && compactP > 0 && compactP < 1
        ? withAlpha(colors.contentAccent, 0.12)
        : compacted
          ? withAlpha(colors.chartUp, 0.12)
          : colors.surfaceBase
    c.fill()
    c.strokeStyle =
      isTarget && compactP > 0 && compactP < 1
        ? colors.contentAccent
        : compacted
          ? colors.chartUp
          : withAlpha(colors.statusInfo, 0.28)
    c.lineWidth = isTarget ? 1.4 : 1
    c.stroke()

    c.fillStyle = colors.contentSecondary
    c.font = fontBold
    c.fillText(`${months[i]} Parquet`, px + 8, partY + 16)

    // Pinned badge (always visible on backup-protected cold partitions)
    const badgeW = 42
    roundRectPath(c, px + partW - badgeW - 6, partY + 5, badgeW, 14, 7)
    c.fillStyle = withAlpha(
      colors.statusInfo,
      isTarget && pinHighlight > 0.1 ? 0.26 : 0.14,
    )
    c.fill()
    c.fillStyle = colors.statusInfo
    c.font = `700 8.5px ${font}`
    c.textAlign = "center"
    c.fillText("Pinned", px + partW - badgeW / 2 - 6, partY + 15)
    c.textAlign = "left"

    // Parquet stripe rows
    for (let r = 0; r < 3; r++) {
      const ry = partY + 25 + r * 13
      roundRectPath(c, px + 8, ry, partW - 16, 7, 3)
      c.fillStyle = compacted
        ? withAlpha(colors.chartUp, 0.32)
        : withAlpha(colors.statusInfo, 0.22)
      c.fill()
    }

    // Late / Dedup Delta layer on Feb partition
    if (isTarget && deltaIn > 0.01 && compactP < 0.98) {
      const dAlpha = deltaIn * (1 - compactP)
      const dy = lerp(partY + partH - 31, partY + 46, compactP)
      c.save()
      c.globalAlpha = dAlpha
      roundRectPath(c, px + 6, dy, partW - 12, 23, 5)
      c.fillStyle = colors.actionPrimary
      c.fill()
      c.fillStyle = colors.contentInverse
      c.font = fontSmall
      c.textAlign = "center"
      c.fillText("Delta (late / dedup)", px + partW / 2, dy + 15)
      c.restore()
    }

    // Compaction beam sweep
    if (isTarget && compactP > 0.02 && compactP < 0.98) {
      const beamY = lerp(partY + 8, partY + partH - 8, compactP)
      const bg = c.createLinearGradient(px, beamY - 12, px, beamY + 12)
      bg.addColorStop(0, withAlpha(colors.contentAccent, 0))
      bg.addColorStop(0.5, withAlpha(colors.contentAccent, 0.72))
      bg.addColorStop(1, withAlpha(colors.contentAccent, 0))
      c.fillStyle = bg
      c.fillRect(px + 2, beamY - 12, partW - 4, 24)
    }

    // Compacted status + backup retention note
    if (isTarget && compactP > 0.82) {
      c.fillStyle = colors.chartUp
      c.font = fontSmall
      c.fillText("Compacted (pinned)", px + 8, partY + partH - 10)
    }
  }

  // Flying "Late / Dedup write" directly from WAL bar -> Cold Feb Delta layer
  if (cycle > 0.3 && cycle < 1.65) {
    const startX = coldX + coldW * 0.48
    const startY = walY + walH
    const targetX = coldX + 12 + partW + partGap + partW * 0.5
    const targetY = partY + partH - 20
    const fx = lerp(startX, targetX, lateFly)
    const fy = lerp(startY, targetY, lateFly)

    // Faint trajectory guide
    c.save()
    c.strokeStyle = withAlpha(colors.contentAccent, 0.45)
    c.setLineDash([3, 3])
    c.beginPath()
    c.moveTo(startX, startY)
    c.lineTo(fx, fy)
    c.stroke()
    c.setLineDash([])

    roundRectPath(c, fx - 44, fy - 10, 88, 20, 10)
    c.fillStyle = colors.actionPrimary
    c.fill()
    c.fillStyle = colors.contentInverse
    c.font = fontSmall
    c.textAlign = "center"
    c.fillText("Late / dedup row", fx, fy + 3.5)
    c.restore()
  }

  // Bottom PITR Timeline with explicit Backup Snapshot -> Restore Point
  const barX = pad
  const barY = h - 38
  const barW = w - pad * 2
  const barH = 26
  roundRectPath(c, barX, barY, barW, barH, 7)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = colors.borderDefault
  c.stroke()

  c.fillStyle = colors.contentSecondary
  c.font = fontBold
  c.fillText("PITR", barX + 10, barY + 17)

  const trackX = barX + 48
  const trackW = barW - 64
  const trackY = barY + 13
  c.strokeStyle = colors.borderDefault
  c.lineWidth = 3
  c.lineCap = "round"
  c.beginPath()
  c.moveTo(trackX, trackY)
  c.lineTo(trackX + trackW, trackY)
  c.stroke()

  const backupU = 0.24
  const restoreU = lerp(0.32, 0.78, easeInOutCubic(span(cycle, 4.7, 6.6)))
  const bx = trackX + trackW * backupU
  const rx = trackX + trackW * restoreU

  c.strokeStyle = colors.statusInfo
  c.beginPath()
  c.moveTo(bx, trackY)
  c.lineTo(rx, trackY)
  c.stroke()

  // Backup snapshot marker
  c.fillStyle = colors.statusInfo
  c.beginPath()
  c.arc(bx, trackY, 4.5, 0, Math.PI * 2)
  c.fill()
  c.font = `700 9px ${font}`
  c.fillText("Backup", bx + 8, barY + 11)

  // Restore target marker
  c.fillStyle = colors.contentAccent
  c.beginPath()
  c.arc(rx, trackY, 5, 0, Math.PI * 2)
  c.fill()
  c.fillStyle = colors.contentPrimary
  c.fillText("Restore point", Math.min(rx + 8, barX + barW - 72), barY + 21)
}

// ── 2. MERGE-APPENDS BY DEFAULT (Fact-checked apples-to-apples 10-chunk bar) ─
// - Simultaneous O3 / Dedup write hits interior chunks 3-4 in BOTH lanes
// - Before: entire 10 chunks flash & rewrite (100% rewritten, high I/O)
// - Now: unaffected chunks untouched; chunks 3-4 become hatched deadRows while
//   a new piece appends (pieces: 2); on idle, compaction reclaims deadRows ->
//   compact 10-chunk partition (pieces: 1, deadRows: 0)
const drawMergeAppendViz = (
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  colors: ColorShape,
  font: string,
) => {
  c.fillStyle = colors.surfaceInset
  c.fillRect(0, 0, w, h)

  const cycle = t % 6.2
  const pad = 16
  const laneW = w - pad * 2
  const laneH = (h - pad * 3) / 2
  const fontBold = `700 11px ${font}`
  const fontSmall = `700 9.5px ${font}`

  const hitP = smooth(span(cycle, 0.35, 0.95))
  const rewriteSweep = easeInOutCubic(span(cycle, 1.0, 3.1))
  const appendIn = easeOutBack(span(cycle, 1.0, 1.6), 1.05)
  const compactIdle = easeInOutCubic(span(cycle, 3.85, 5.15))

  const nChunks = 10
  const gap = 3
  const blocksX = pad + 12
  const blocksMaxW = laneW - 104
  const meterX = pad + laneW - 78
  const meterW = 66

  // TOP LANE: BEFORE (Full partition rewrite)
  const topY = pad
  roundRectPath(c, pad, topY, laneW, laneH, 9)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = colors.borderDefault
  c.lineWidth = 1
  c.stroke()

  c.fillStyle = colors.contentSecondary
  c.font = fontBold
  c.fillText("Before · Full partition rewrite", pad + 12, topY + 20)

  const rewriting = cycle >= 1.0 && cycle < 3.4
  c.fillStyle = rewriting ? colors.chartDown : colors.contentMuted
  c.font = fontSmall
  c.textAlign = "right"
  c.fillText(
    rewriting ? "Rewriting all 10 ranges…" : "High write amplification",
    pad + laneW - 12,
    topY + 20,
  )
  c.textAlign = "left"

  const blockH = laneH - 48
  const topBlockY = topY + 34
  const fullCw = (blocksMaxW - gap * (nChunks - 1)) / nChunks

  for (let i = 0; i < nChunks; i++) {
    const bx = blocksX + i * (fullCw + gap)
    const isHitRange = i === 3 || i === 4
    const lit = rewriteSweep > i / nChunks && cycle < 3.6
    roundRectPath(c, bx, topBlockY, fullCw, blockH, 4)
    c.fillStyle = lit
      ? withAlpha(colors.chartDown, 0.38)
      : isHitRange && hitP > 0.2
        ? withAlpha(colors.contentAccent, 0.28)
        : colors.surfaceBase
    c.fill()
    c.strokeStyle = lit
      ? colors.chartDown
      : isHitRange && hitP > 0.2
        ? colors.contentAccent
        : colors.borderSubtle
    c.stroke()
  }

  // Top I/O meter
  roundRectPath(c, meterX, topBlockY, meterW, blockH, 6)
  c.fillStyle = colors.surfaceBase
  c.fill()
  const topMeterH =
    blockH *
    lerp(
      0.16,
      0.94,
      smooth(span(cycle, 1.0, 1.7)) * (1 - smooth(span(cycle, 3.2, 4.0))),
    )
  roundRectPath(c, meterX, topBlockY + blockH - topMeterH, meterW, topMeterH, 6)
  c.fillStyle = withAlpha(colors.chartDown, 0.62)
  c.fill()
  c.fillStyle = colors.contentPrimary
  c.font = fontSmall
  c.textAlign = "center"
  c.fillText("Disk I/O", meterX + meterW / 2, topBlockY + blockH / 2 + 3)
  c.textAlign = "left"

  // BOTTOM LANE: NOW (Merge-Append by Default)
  const botY = pad * 2 + laneH
  roundRectPath(c, pad, botY, laneW, laneH, 9)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = colors.borderAccent
  c.lineWidth = 1.2
  c.stroke()

  c.fillStyle = colors.contentPrimary
  c.font = fontBold
  c.fillText("Now · Merge-append (default)", pad + 12, botY + 20)

  const pieces = cycle >= 1.1 && compactIdle < 0.85 ? 2 : 1
  const hasDead = cycle >= 1.1 && compactIdle < 0.85
  c.fillStyle = compactIdle > 0.8 ? colors.chartUp : colors.statusInfo
  c.font = fontSmall
  c.textAlign = "right"
  c.fillText(
    compactIdle > 0.8
      ? "Idle compacted · pieces: 1 · dead rows: 0"
      : hasDead
        ? `pieces: ${pieces} · dead rows reclaimed on idle`
        : "pieces: 1 · dead rows: 0",
    pad + laneW - 12,
    botY + 20,
  )
  c.textAlign = "left"

  const botBlockY = botY + 34
  // Space shrinks slightly while appended piece sits alongside, then expands back as dead chunks collapse!
  const pieceSpace = 2.4 * clamp01(appendIn) * (1 - compactIdle)
  const effCw =
    (blocksMaxW - gap * (nChunks + (pieceSpace > 0.05 ? 1 : -1))) /
    (nChunks + pieceSpace)

  let cursorX = blocksX
  for (let i = 0; i < nChunks; i++) {
    const isSuperseded = i === 3 || i === 4
    // During compaction, dead chunks collapse seamlessly as the appended piece merges in
    const chunkW = isSuperseded ? effCw * (1 - compactIdle * 0.0) : effCw
    roundRectPath(c, cursorX, botBlockY, chunkW, blockH, 4)

    if (isSuperseded && hasDead) {
      c.fillStyle = withAlpha(colors.statusWarning, 0.16)
      c.fill()
      c.strokeStyle = withAlpha(colors.statusWarning, 0.55)
      c.setLineDash([3, 2])
      c.stroke()
      c.setLineDash([])
    } else if (isSuperseded && compactIdle >= 0.85) {
      c.fillStyle = withAlpha(colors.chartUp, 0.28)
      c.fill()
      c.strokeStyle = colors.chartUp
      c.stroke()
    } else {
      c.fillStyle = withAlpha(colors.statusInfo, 0.16)
      c.fill()
      c.strokeStyle = withAlpha(colors.statusInfo, 0.36)
      c.stroke()
    }
    cursorX += chunkW + gap
  }

  // Label dead rows briefly over chunks 3-4 while active
  if (hasDead) {
    const deadMidX = blocksX + 3.5 * (effCw + gap) + effCw / 2
    c.fillStyle = colors.statusWarning
    c.font = `700 8.5px ${font}`
    c.textAlign = "center"
    c.fillText("dead", deadMidX, botBlockY + blockH / 2 + 3)
    c.textAlign = "left"
  }

  // Appended piece for affected range (collapses smoothly during idle compaction)
  if (pieceSpace > 0.06) {
    const pieceW = Math.max(12, effCw * 2.1 * (1 - compactIdle))
    const px = cursorX + 3
    roundRectPath(c, px, botBlockY, pieceW, blockH, 5)
    c.fillStyle = withAlpha(colors.contentAccent, 0.34)
    c.fill()
    c.strokeStyle = colors.contentAccent
    c.lineWidth = 1.4
    c.stroke()
    if (pieceW > 36) {
      c.fillStyle = colors.contentPrimary
      c.font = fontSmall
      c.textAlign = "center"
      c.fillText("+Piece", px + pieceW / 2, botBlockY + blockH / 2 + 3)
      c.textAlign = "left"
    }
  }

  // Bottom I/O meter (minimal!)
  roundRectPath(c, meterX, botBlockY, meterW, blockH, 6)
  c.fillStyle = colors.surfaceBase
  c.fill()
  const botMeterH =
    blockH *
    lerp(
      0.1,
      0.24,
      smooth(span(cycle, 1.0, 1.55)) * (1 - smooth(span(cycle, 1.9, 2.6))),
    )
  roundRectPath(c, meterX, botBlockY + blockH - botMeterH, meterW, botMeterH, 6)
  c.fillStyle = colors.chartUp
  c.fill()
  c.fillStyle = colors.contentPrimary
  c.font = fontSmall
  c.textAlign = "center"
  c.fillText("Low I/O", meterX + meterW / 2, botBlockY + blockH / 2 + 3)
  c.textAlign = "left"

  // Simultaneous O3 / Dedup arrival markers hitting chunks 3-4 in BOTH lanes
  if (cycle > 0.2 && cycle < 1.15) {
    const markerX = blocksX + 4 * (fullCw + gap)
    const a = Math.sin(span(cycle, 0.2, 1.15) * Math.PI)
    c.save()
    c.globalAlpha = a
    for (const ly of [topBlockY - 4, botBlockY - 4]) {
      c.fillStyle = colors.contentAccent
      c.beginPath()
      c.arc(markerX, ly, 4.5, 0, Math.PI * 2)
      c.fill()
    }
    c.restore()
  }
}

// ── 3. POST-QUANTUM TLS (Fact-checked: X25519 + ML-KEM-768 on incoming only) ─
const drawPqTlsViz = (
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  colors: ColorShape,
  font: string,
) => {
  c.fillStyle = colors.surfaceInset
  c.fillRect(0, 0, w, h)

  const pad = 16
  const fontBold = `700 11px ${font}`
  const fontBody = `500 10.5px ${font}`
  const fontSmall = `700 9.5px ${font}`

  // Left: Incoming clients column (HTTP / QWP, PGWire, ILP / TCP)
  const leftX = pad
  const clientW = 92
  const clients = ["HTTP / QWP", "PGWire", "ILP / TCP"]
  const cTop = 34
  const cGap = 14
  const cH = 38

  c.fillStyle = colors.contentMuted
  c.font = fontSmall
  c.fillText("INCOMING CLIENTS", leftX, 22)

  clients.forEach((label, idx) => {
    const cy = cTop + idx * (cH + cGap)
    roundRectPath(c, leftX, cy, clientW, cH, 7)
    c.fillStyle = colors.surfaceRaised
    c.fill()
    c.strokeStyle = colors.borderDefault
    c.lineWidth = 1
    c.stroke()
    c.fillStyle = colors.contentPrimary
    c.font = fontBold
    c.textAlign = "center"
    c.fillText(label, leftX + clientW / 2, cy + 23)
  })
  c.textAlign = "left"

  // Center: Hybrid Key Exchange Shield (X25519 + ML-KEM-768)
  const shieldCx = w * 0.58
  const shieldCy = h * 0.44

  // Animated incoming encrypted streams from clients -> Shield
  for (let idx = 0; idx < clients.length; idx++) {
    const sy = cTop + idx * (cH + cGap) + cH / 2
    const sx = leftX + clientW
    const ex = shieldCx - 48
    const ey = shieldCy + (idx - 1) * 14

    c.strokeStyle = withAlpha(colors.statusInfo, 0.28)
    c.lineWidth = 1.6
    c.beginPath()
    c.moveTo(sx, sy)
    c.bezierCurveTo(lerp(sx, ex, 0.5), sy, lerp(sx, ex, 0.5), ey, ex, ey)
    c.stroke()

    // Dual packets travelling along curve: Classical X25519 (cyan) + ML-KEM-768 (pink)
    const p1 = (t * 0.48 + idx * 0.28) % 1
    const p2 = (t * 0.48 + idx * 0.28 + 0.5) % 1
    for (const [p, col] of [
      [p1, colors.statusInfo],
      [p2, colors.contentAccent],
    ] as const) {
      const px = lerp(sx, ex, p)
      const py = lerp(sy, ey, smooth(p))
      c.fillStyle = col
      c.beginPath()
      c.arc(px, py, 3.5, 0, Math.PI * 2)
      c.fill()
    }
  }

  // Orbiting hybrid rings around shield
  for (let i = 0; i < 2; i++) {
    c.save()
    c.translate(shieldCx, shieldCy)
    c.rotate(t * (i === 0 ? 0.45 : -0.35))
    c.strokeStyle =
      i === 0
        ? withAlpha(colors.contentAccent, 0.42)
        : withAlpha(colors.statusInfo, 0.42)
    c.lineWidth = 1.5
    c.setLineDash([5, 7])
    c.beginPath()
    c.ellipse(0, 0, 56 + i * 16, 36 + i * 14, i * 0.9, 0, Math.PI * 2)
    c.stroke()
    c.restore()
  }
  c.setLineDash([])

  // Shield shape
  c.save()
  c.translate(shieldCx, shieldCy)
  c.beginPath()
  c.moveTo(0, -40)
  c.lineTo(34, -26)
  c.lineTo(34, 4)
  c.bezierCurveTo(34, 26, 17, 38, 0, 46)
  c.bezierCurveTo(-17, 38, -34, 26, -34, 4)
  c.lineTo(-34, -26)
  c.closePath()
  const sg = c.createLinearGradient(-34, -40, 34, 46)
  sg.addColorStop(0, withAlpha(colors.actionPrimary, 0.34))
  sg.addColorStop(1, withAlpha(colors.statusInfo, 0.24))
  c.fillStyle = sg
  c.fill()
  c.strokeStyle = colors.contentAccent
  c.lineWidth = 2
  c.stroke()

  // Lock checkmark
  c.beginPath()
  c.moveTo(-11, 3)
  c.lineTo(-2, 12)
  c.lineTo(14, -9)
  c.strokeStyle = colors.chartUp
  c.lineWidth = 2.8
  c.lineCap = "round"
  c.lineJoin = "round"
  c.stroke()
  c.restore()

  // Explicit X25519 + ML-KEM-768 hybrid badges
  c.textAlign = "center"
  c.fillStyle = colors.contentPrimary
  c.font = fontBold
  c.fillText("X25519MLKEM768", shieldCx, shieldCy + 66)
  c.fillStyle = colors.contentSecondary
  c.font = fontBody
  c.fillText("Hybrid handshake · 64 GiB key rotation", shieldCx, shieldCy + 82)
  c.textAlign = "left"

  // Bottom accuracy footnote (outbound stays classical)
  const footY = h - 34
  roundRectPath(c, pad, footY, w - pad * 2, 22, 6)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = colors.borderSubtle
  c.stroke()
  c.fillStyle = colors.contentMuted
  c.font = fontSmall
  c.textAlign = "center"
  c.fillText(
    "Outbound object-store connections stay on classical TLS for proxy compatibility",
    w / 2,
    footY + 14.5,
  )
  c.textAlign = "left"
}

// ── 4. 14.5× FASTER QUERIES (Exact 5-row benchmark table from OSS 10.3.0) ───
const drawSampleByViz = (
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  colors: ColorShape,
  font: string,
) => {
  c.fillStyle = colors.surfaceInset
  c.fillRect(0, 0, w, h)

  const pad = 18
  const fontBold = `700 11.5px ${font}`
  const fontBody = `500 11px ${font}`
  const fontSmall = `500 10px ${font}`

  const cardW = w - pad * 2
  const cardH = h - pad * 2
  roundRectPath(c, pad, pad, cardW, cardH, 10)
  c.fillStyle = colors.surfaceRaised
  c.fill()
  c.strokeStyle = colors.borderDefault
  c.lineWidth = 1
  c.stroke()

  c.fillStyle = colors.contentPrimary
  c.font = fontBold
  c.fillText("SAMPLE BY & time-bucket GROUP BY speedup", pad + 16, pad + 24)
  c.fillStyle = colors.contentMuted
  c.font = fontSmall
  c.textAlign = "right"
  c.fillText(
    "2M rows · 4 workers · normalized latency",
    pad + cardW - 16,
    pad + 24,
  )
  c.textAlign = "left"

  // Exact numbers from QuestDB 10.3.0 release notes benchmark table
  const bars = [
    {
      label: "Basic SAMPLE BY aggregates",
      ms: "6.31 → 0.43 ms",
      speedup: "14.5×",
      afterFrac: 0.43 / 6.31,
    },
    {
      label: "Gapped FILL(PREV)",
      ms: "6.29 → 0.56 ms",
      speedup: "11.2×",
      afterFrac: 0.56 / 6.29,
    },
    {
      label: "ORDER BY <bucket> DESC LIMIT n",
      ms: "2.24 → 0.24 ms",
      speedup: "9.2×",
      afterFrac: 0.24 / 2.24,
    },
    {
      label: "Keyed FILL(LINEAR)",
      ms: "78.4 → 10.8 ms",
      speedup: "7.3×",
      afterFrac: 10.8 / 78.4,
    },
    {
      label: "64-symbol SAMPLE BY",
      ms: "19.3 → 6.98 ms",
      speedup: "2.8×",
      afterFrac: 6.98 / 19.3,
    },
  ]

  const animU = easeOutExpo(span(t % 5.5, 0.12, 1.35))
  const bwMax = cardW - 32
  const startY = pad + 48
  const rowStep = (cardH - 64) / bars.length

  bars.forEach((b, idx) => {
    const by = startY + idx * rowStep
    c.fillStyle = colors.contentPrimary
    c.font = fontBody
    c.fillText(b.label, pad + 16, by)

    c.fillStyle = colors.contentAccent
    c.font = fontBold
    c.textAlign = "right"
    c.fillText(`${b.speedup}  (${b.ms})`, pad + cardW - 16, by)
    c.textAlign = "left"

    // Before = 100% baseline
    roundRectPath(c, pad + 16, by + 7, bwMax, 7, 3.5)
    c.fillStyle = colors.surfaceBase
    c.fill()

    // After = exact proportional 1/speedup width
    const curW = Math.max(10, bwMax * lerp(1, b.afterFrac, animU))
    roundRectPath(c, pad + 16, by + 18, curW, 9, 4.5)
    const grad = c.createLinearGradient(pad + 16, 0, pad + 16 + bwMax, 0)
    grad.addColorStop(0, colors.contentAccent)
    grad.addColorStop(1, colors.statusInfo)
    c.fillStyle = grad
    c.fill()
  })
}

export const renderCanvasFeatureVisual = (
  canvas: HTMLCanvasElement,
  kind: Exclude<FeatureVisualKind, "dashboards">,
  time: number,
  colors: ColorShape,
  font: string,
) => {
  // Fixed logical canvas dimensions so layouts NEVER overlap or break on small windows
  const logicalW = 640
  const logicalH = 380

  const parent = canvas.parentElement
  if (!parent) return
  const rect = parent.getBoundingClientRect()
  const cw = Math.max(120, Math.floor(rect.width))
  const ch = Math.max(120, Math.floor(rect.height))
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  if (
    canvas.width !== Math.floor(cw * dpr) ||
    canvas.height !== Math.floor(ch * dpr)
  ) {
    canvas.width = Math.floor(cw * dpr)
    canvas.height = Math.floor(ch * dpr)
  }
  const ctx = canvas.getContext("2d")
  if (!ctx) return

  // Fill entire physical pane cleanly, then center-scale the 640x380 logical scene
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = colors.surfaceInset
  ctx.fillRect(0, 0, cw, ch)

  const scale = Math.min(cw / logicalW, ch / logicalH)
  const offsetX = (cw - logicalW * scale) / 2
  const offsetY = (ch - logicalH * scale) / 2
  ctx.setTransform(dpr * scale, 0, 0, dpr * scale, offsetX * dpr, offsetY * dpr)

  switch (kind) {
    case "coldStorage":
      drawColdStorageViz(ctx, logicalW, logicalH, time, colors, font)
      break
    case "mergeAppend":
      drawMergeAppendViz(ctx, logicalW, logicalH, time, colors, font)
      break
    case "pqTls":
      drawPqTlsViz(ctx, logicalW, logicalH, time, colors, font)
      break
    case "sampleBy":
      drawSampleByViz(ctx, logicalW, logicalH, time, colors, font)
      break
  }
}
