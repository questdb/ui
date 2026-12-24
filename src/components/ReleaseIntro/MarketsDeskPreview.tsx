import React, { useEffect, useMemo, useRef, useState } from "react"
import styled, { useTheme } from "styled-components"
import type { EChartsOption } from "echarts"
import {
  StatTiles,
  statTiles,
} from "../../scenes/Editor/Notebook/visuals/StatTiles"
import {
  OrderBook,
  orderBookRead,
} from "../../scenes/Editor/Notebook/visuals/OrderBook"
import {
  liquidityHeatmapOption,
  treemapOption,
  volumeProfileOption,
} from "../../scenes/Editor/Notebook/visuals/visualOptions"
import { ChartRenderer } from "../../scenes/Editor/Notebook/CellChart/ChartRenderer"
import type { StatementRows } from "../../scenes/Editor/Notebook/visuals/statementRows"
import type { Pick } from "../../scenes/Editor/Notebook/interactions/selection"
import type { VisualConfig } from "../../scenes/Editor/Notebook/CellChart/chartTypes"
import type { ColumnFormats } from "../../utils/formats/columnFormat"

const MIN_VIRTUAL_W = 860
const VIRTUAL_H = 660

type SymbolMeta = {
  symbol: string
  basePrice: number
  step: number
  baseChange: number
  sector: string
  cap: number
}

const SYMBOLS: readonly SymbolMeta[] = [
  {
    symbol: "BTC-USD",
    basePrice: 94218.5,
    step: 42,
    baseChange: 0.0284,
    sector: "Crypto",
    cap: 1840,
  },
  {
    symbol: "ETH-USD",
    basePrice: 3412.8,
    step: 6.4,
    baseChange: 0.0192,
    sector: "Crypto",
    cap: 412,
  },
  {
    symbol: "SOL-USD",
    basePrice: 218.4,
    step: 1.2,
    baseChange: -0.0074,
    sector: "Crypto",
    cap: 108,
  },
  {
    symbol: "NVDA",
    basePrice: 148.9,
    step: 0.75,
    baseChange: 0.0341,
    sector: "Equities",
    cap: 960,
  },
]

const Viewport = styled.div`
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: ${({ theme }) => theme.color.surfaceInset};
`

const ScaledStage = styled.div<{
  $scale: number
  $width: number
  $height: number
}>`
  position: absolute;
  top: 0;
  left: 0;
  width: ${({ $width }) => `${$width}px`};
  height: ${({ $height }) => `${$height}px`};
  transform: scale(${({ $scale }) => $scale});
  transform-origin: top left;
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  grid-template-rows: 24fr 42fr 31fr;
  gap: 8px;
  padding: 10px;
  pointer-events: none;
  user-select: none;
  font-family: ${({ theme }) => theme.font};
`

const CellFrame = styled.div<{ $col: string; $row: string; $active?: boolean }>`
  grid-column: ${({ $col }) => $col};
  grid-row: ${({ $row }) => $row};
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-radius: 6px;
  overflow: hidden;
  background: ${({ theme }) => theme.color.surfaceInset};
  border: 1px solid
    ${({ theme, $active }) =>
      $active ? theme.color.borderAccent : theme.color.borderDefault};
  box-shadow: 0 4px 14px ${({ theme }) => theme.color.shadowSoft};
  transition: border-color 220ms ease;
`

const CellHeader = styled.div`
  flex: 0 0 auto;
  height: 28px;
  padding: 0 11px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: ${({ theme }) => theme.color.gridHeader};
  border-bottom: 1px solid ${({ theme }) => theme.color.borderSubtle};
  font-size: 11.5px;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const LivePill = styled.span`
  font-size: 10.5px;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentAccent};
`

const CellBody = styled.div`
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
`

const STAT_VISUAL: VisualConfig = {
  type: "stat",
  animateDigits: true,
  columns: { value: "price", label: "symbol", time: "ts" },
  statSeries: { calculation: "latest", showSparkline: true, showChange: true },
}

const BOOK_COLUMNS = { price: "price", size: "size" }
const BOOK_CONFIG = {
  side: "side",
  askValue: "sell",
  bidValue: "buy",
  total: "total",
}

const HEATMAP_VISUAL: VisualConfig = {
  type: "liquidityHeatmap",
  columns: { value: "liquidity", time: "ts", price: "price" },
}

const BUY_HUE = "green" as const
const SELL_HUE = "red" as const

const VOLUME_PROFILE_VISUAL: VisualConfig = {
  type: "volumeProfile",
  columns: { price: "price", value: "volume", group: "side" },
  categoryColors: [
    { source: 0, column: "side", value: "buy", color: BUY_HUE },
    { source: 0, column: "side", value: "sell", color: SELL_HUE },
  ],
}

const TREEMAP_VISUAL: VisualConfig = {
  type: "treemap",
  columns: { value: "cap", change: "change", path: ["sector", "coin"] },
}

const STAT_FORMATS: ColumnFormats = {
  price: { kind: "price", decimals: 2 },
}

const BOOK_FORMATS: ColumnFormats = {
  price: { kind: "number", decimals: 2 },
  size: { kind: "number", decimals: 2 },
  total: { kind: "number", decimals: 2 },
}

const EMPTY_FORMATS: ColumnFormats = {}

const BASE_EPOCH = 1765440000000
const STAT_POINTS_PER_SYMBOL = 12

const pickStatLiteral = (pick: Pick): string | undefined => {
  const rowIdx = pick.rows[0]
  if (rowIdx === undefined) return undefined
  return SYMBOLS[Math.floor(rowIdx / STAT_POINTS_PER_SYMBOL)]?.symbol
}

const noopSelect = () => {}

export const MarketsDeskPreview = () => {
  const theme = useTheme()
  const viewportRef = useRef<HTMLDivElement>(null)
  const [stageLayout, setStageLayout] = useState({
    scale: 0.6,
    width: 1040,
    height: VIRTUAL_H,
  })
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const updateLayout = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const scale = Math.min(
          rect.height / VIRTUAL_H,
          rect.width / MIN_VIRTUAL_W,
        )
        setStageLayout({
          scale,
          width: Math.round(rect.width / scale),
          height: Math.round(rect.height / scale),
        })
      }
    }
    updateLayout()
    const ro = new ResizeObserver(updateLayout)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Live 500ms tick cadence for crisp real-time market feel
  useEffect(() => {
    const prefersReduced = Boolean(
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches,
    )
    if (prefersReduced) return
    const id = window.setInterval(() => {
      setTick((prev) => prev + 1)
    }, 500)
    return () => window.clearInterval(id)
  }, [])

  // Rotate cross-filtered symbol every 5 ticks (2.5s)
  const activeSymbolIndex = Math.floor(tick / 5) % SYMBOLS.length
  const activeSymbol = SYMBOLS[activeSymbolIndex]

  // 1. REAL StatTiles rows (Prices)
  const statRead = useMemo(() => {
    const rows: StatementRows["rows"] = []
    for (let sIdx = 0; sIdx < SYMBOLS.length; sIdx++) {
      const s = SYMBOLS[sIdx]
      const points = STAT_POINTS_PER_SYMBOL
      for (let i = 0; i < points; i++) {
        const ts = new Date(BASE_EPOCH + (i + tick) * 60_000).toISOString()
        const wave =
          Math.sin((i + tick * 0.45) * 0.55 + sIdx * 1.4) * s.step * 0.8 +
          (i / (points - 1)) * s.baseChange * s.basePrice
        const price = Number(
          (s.basePrice * (1 - s.baseChange * 0.6) + wave).toFixed(2),
        )
        rows.push([ts, s.symbol, price])
      }
    }
    const stmt: StatementRows = {
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "symbol", type: "SYMBOL" },
        { name: "price", type: "DOUBLE" },
      ],
      rows,
    }
    return statTiles(STAT_VISUAL, [stmt])
  }, [tick])

  // 2. REAL OrderBook rows (@symbol)
  const bookRead = useMemo(() => {
    const mid =
      activeSymbol.basePrice +
      Math.sin(tick * 0.5 + activeSymbolIndex) * activeSymbol.step * 0.5
    const rows: StatementRows["rows"] = []
    let askCum = 0
    for (let i = 1; i <= 6; i++) {
      const price = Number((mid + i * activeSymbol.step * 0.08).toFixed(2))
      const size = Number(
        (
          1.4 +
          Math.abs(Math.sin(tick * 0.65 + i * 0.9 + activeSymbolIndex)) * 6.8
        ).toFixed(2),
      )
      askCum = Number((askCum + size).toFixed(2))
      rows.push(["sell", price, size, askCum])
    }
    let bidCum = 0
    for (let i = 1; i <= 6; i++) {
      const price = Number((mid - i * activeSymbol.step * 0.08).toFixed(2))
      const size = Number(
        (
          1.6 +
          Math.abs(Math.cos(tick * 0.6 + i * 0.8 + activeSymbolIndex)) * 6.5
        ).toFixed(2),
      )
      bidCum = Number((bidCum + size).toFixed(2))
      rows.push(["buy", price, size, bidCum])
    }
    const stmt: StatementRows = {
      columns: [
        { name: "side", type: "SYMBOL" },
        { name: "price", type: "DOUBLE" },
        { name: "size", type: "DOUBLE" },
        { name: "total", type: "DOUBLE" },
      ],
      rows,
    }
    return orderBookRead([stmt], BOOK_COLUMNS, BOOK_CONFIG)
  }, [activeSymbol, activeSymbolIndex, tick])

  // 3. REAL ECharts Candlesticks with market event markers
  const candlesOption = useMemo<EChartsOption>(() => {
    const labels: string[] = []
    const ohlc: [number, number, number, number][] = []
    const base = activeSymbol.basePrice
    const step = activeSymbol.step
    for (let i = 0; i < 18; i++) {
      const idx = i + Math.floor(tick * 0.5)
      const d = new Date(BASE_EPOCH + idx * 60_000)
      labels.push(
        `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`,
      )
      const o = base + Math.sin(idx * 0.45 + activeSymbolIndex) * step * 1.3
      const liveWiggle = i === 17 ? Math.sin(tick * 1.2) * step * 0.45 : 0
      const c =
        o +
        Math.cos(idx * 0.72 + activeSymbolIndex * 1.5) * step * 0.95 +
        (activeSymbol.baseChange > 0 ? step * 0.12 : -step * 0.12) +
        liveWiggle
      const lo = Math.min(o, c) - step * 0.35
      const hi = Math.max(o, c) + step * 0.35
      ohlc.push([
        Number(o.toFixed(2)),
        Number(c.toFixed(2)),
        Number(lo.toFixed(2)),
        Number(hi.toFixed(2)),
      ])
    }
    return {
      animation: true,
      animationDurationUpdate: 280,
      grid: { top: 14, right: 14, bottom: 24, left: 56 },
      xAxis: {
        type: "category",
        data: labels,
        axisLine: { lineStyle: { color: theme.color.borderDefault } },
        axisLabel: { color: theme.color.contentMuted, fontSize: 10 },
      },
      yAxis: {
        scale: true,
        splitLine: { lineStyle: { color: theme.color.dataGrid } },
        axisLabel: { color: theme.color.contentMuted, fontSize: 10 },
      },
      series: [
        {
          type: "candlestick",
          data: ohlc,
          itemStyle: {
            color: theme.color.chartUp,
            color0: theme.color.chartDown,
            borderColor: theme.color.chartUp,
            borderColor0: theme.color.chartDown,
          },
        },
      ],
    }
  }, [activeSymbol, activeSymbolIndex, theme.color, tick])

  // 4. REAL Liquidity Heatmap via visualOptions.liquidityHeatmapOption
  const heatmapOption = useMemo<EChartsOption | null>(() => {
    const rows: StatementRows["rows"] = []
    const times = 10
    const levels = 7
    for (let ti = 0; ti < times; ti++) {
      const ts = new Date(
        BASE_EPOCH + (ti + Math.floor(tick * 0.5)) * 60_000,
      ).toISOString()
      for (let pi = 0; pi < levels; pi++) {
        const price = Number(
          (activeSymbol.basePrice + (pi - 3) * activeSymbol.step * 0.4).toFixed(
            2,
          ),
        )
        const liq = Number(
          (
            18 +
            90 *
              Math.pow(
                0.5 + 0.5 * Math.sin(ti * 0.65 - tick * 0.35 + pi * 1.15),
                2,
              )
          ).toFixed(1),
        )
        rows.push([ts, price, liq])
      }
    }
    const stmt: StatementRows = {
      columns: [
        { name: "ts", type: "TIMESTAMP" },
        { name: "price", type: "DOUBLE" },
        { name: "liquidity", type: "DOUBLE" },
      ],
      rows,
    }
    return liquidityHeatmapOption({
      visual: HEATMAP_VISUAL,
      statements: [stmt],
      colors: theme.color,
      formats: EMPTY_FORMATS,
    }).option
  }, [activeSymbol, theme.color, tick])

  // 5. REAL Volume Profile via visualOptions.volumeProfileOption
  const volProfileOption = useMemo<EChartsOption | null>(() => {
    const rows: StatementRows["rows"] = []
    for (let i = 0; i < 8; i++) {
      const price = Number(
        (activeSymbol.basePrice + (i - 3.5) * activeSymbol.step * 0.35).toFixed(
          2,
        ),
      )
      const bell = Math.exp(-Math.pow((i - 3.5) / 2.2, 2))
      const buyVol = Number(
        (12 + 88 * bell * (0.85 + 0.15 * Math.sin(tick * 0.6 + i))).toFixed(1),
      )
      const sellVol = Number(
        (10 + 78 * bell * (0.85 + 0.15 * Math.cos(tick * 0.6 + i))).toFixed(1),
      )
      rows.push([price, buyVol, "buy"])
      rows.push([price, sellVol, "sell"])
    }
    const stmt: StatementRows = {
      columns: [
        { name: "price", type: "DOUBLE" },
        { name: "volume", type: "DOUBLE" },
        { name: "side", type: "SYMBOL" },
      ],
      rows,
    }
    return volumeProfileOption({
      visual: VOLUME_PROFILE_VISUAL,
      statements: [stmt],
      colors: theme.color,
      formats: EMPTY_FORMATS,
    }).option
  }, [activeSymbol, theme.color, tick])

  // 6. REAL Market Movers Treemap via visualOptions.treemapOption
  const moversOption = useMemo<EChartsOption | null>(() => {
    const rows: StatementRows["rows"] = SYMBOLS.map((s, idx) => [
      s.sector,
      s.symbol,
      s.cap,
      Number((s.baseChange + Math.sin(tick * 0.4 + idx) * 0.004).toFixed(4)),
    ])
    const stmt: StatementRows = {
      columns: [
        { name: "sector", type: "SYMBOL" },
        { name: "coin", type: "SYMBOL" },
        { name: "cap", type: "DOUBLE" },
        { name: "change", type: "DOUBLE" },
      ],
      rows,
    }
    return treemapOption({
      visual: TREEMAP_VISUAL,
      statements: [stmt],
      colors: theme.color,
      formats: EMPTY_FORMATS,
    }).option
  }, [theme.color, tick])

  return (
    <Viewport ref={viewportRef} data-hook="release-intro-markets-desk">
      <ScaledStage
        $scale={stageLayout.scale}
        $width={stageLayout.width}
        $height={stageLayout.height}
      >
        {/* Row 1: Real StatTiles (Prices) — tall enough for all 4 tiles & sparklines */}
        <CellFrame $col="1 / 13" $row="1 / 2" $active>
          <CellHeader>
            <span>Prices</span>
            <LivePill>Cross-filter · {activeSymbol.symbol}</LivePill>
          </CellHeader>
          <CellBody>
            <StatTiles
              read={statRead}
              visual={STAT_VISUAL}
              formats={STAT_FORMATS}
              selectedValues={[activeSymbol.symbol]}
              pickLiteral={pickStatLiteral}
              onSelect={noopSelect}
            />
          </CellBody>
        </CellFrame>

        {/* Row 2 Left: Real ECharts Candles */}
        <CellFrame $col="1 / 9" $row="2 / 3">
          <CellHeader>
            <span>Candles · {activeSymbol.symbol}</span>
          </CellHeader>
          <CellBody>
            <ChartRenderer
              option={candlesOption}
              zoomable={false}
              animateEntry={false}
            />
          </CellBody>
        </CellFrame>

        {/* Row 2 Right: Real OrderBook */}
        <CellFrame $col="9 / 13" $row="2 / 3">
          <CellHeader>
            <span>Order book · {activeSymbol.symbol}</span>
          </CellHeader>
          <CellBody>
            <OrderBook read={bookRead} formats={BOOK_FORMATS} animateDigits />
          </CellBody>
        </CellFrame>

        {/* Row 3 Left: Real Liquidity Heatmap */}
        <CellFrame $col="1 / 6" $row="3 / 4">
          <CellHeader>
            <span>Liquidity heatmap</span>
          </CellHeader>
          <CellBody>
            {heatmapOption && (
              <ChartRenderer
                option={heatmapOption}
                zoomable={false}
                animateEntry={false}
              />
            )}
          </CellBody>
        </CellFrame>

        {/* Row 3 Mid: Real Volume Profile */}
        <CellFrame $col="6 / 9" $row="3 / 4">
          <CellHeader>
            <span>Volume profile</span>
          </CellHeader>
          <CellBody>
            {volProfileOption && (
              <ChartRenderer
                option={volProfileOption}
                zoomable={false}
                animateEntry={false}
              />
            )}
          </CellBody>
        </CellFrame>

        {/* Row 3 Right: Real Market Movers Treemap */}
        <CellFrame $col="9 / 13" $row="3 / 4">
          <CellHeader>
            <span>Market movers</span>
          </CellHeader>
          <CellBody>
            {moversOption && (
              <ChartRenderer
                option={moversOption}
                zoomable={false}
                animateEntry={false}
              />
            )}
          </CellBody>
        </CellFrame>
      </ScaledStage>
    </Viewport>
  )
}
