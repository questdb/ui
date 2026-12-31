// @vitest-environment jsdom
import React, { useState } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { findHook, queryHook, renderComponent } from "../../../test/component"
import type { Buffer } from "../../../store/buffers"
import type { Table } from "../../../utils/questdb/types"
import { MetricType } from "./utils"
import { Metrics } from "./index"

type EditorValue = {
  activeBuffer: Buffer
  buffers: Buffer[]
  updateBuffer: (id: number, patch: Partial<Buffer>) => Promise<void>
  isNavigatingFromSearchRef: { current: boolean }
}

const mocks = vi.hoisted(() => ({
  editor: undefined as unknown as EditorValue,
  scrolls: [] as { element: Element; options: unknown }[],
  tables: [] as Partial<Table>[],
  query: vi.fn(),
  drawnTimes: [] as number[],
}))

vi.mock("../../../providers", async () => {
  const { createContext } =
    await vi.importActual<typeof import("react")>("react")
  return {
    useEditor: () => mocks.editor,
    QuestContext: createContext({ quest: { query: mocks.query } }),
  }
})
vi.mock("react-redux", async () => {
  const { selectors } =
    await vi.importActual<typeof import("../../../store")>("../../../store")
  return {
    useSelector: (selector: unknown) =>
      selector === selectors.telemetry.getConfig
        ? { enabled: true }
        : mocks.tables,
  }
})
vi.mock("../../../modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(),
}))
vi.mock("../../../hooks/useElementVisibility", () => ({
  default: () => [{ current: null }, true],
}))
vi.mock("uplot-react", () => ({
  default: ({ data }: { data: number[][] }) => {
    mocks.drawnTimes = data[0]
    return null
  },
}))
vi.mock("../Notebook/NotebookViewToggle", () => ({
  NotebookLayoutToggle: () => null,
}))

const METRICS_BUFFER_ID = 1

const metricsBuffer = (
  metricTypes: MetricType[],
  range?: { dateFrom: string; dateTo: string },
): Buffer =>
  ({
    id: METRICS_BUFFER_ID,
    label: "Metrics 1",
    value: "",
    position: 0,
    metricsViewState: {
      ...range,
      metrics: metricTypes.map((metricType, position) => ({
        metricType,
        position,
        tableId: mocks.tables[0]?.id,
        color: "metricBlue",
      })),
    },
  }) as unknown as Buffer

const MetricsTab = ({ initialBuffer }: { initialBuffer: Buffer }) => {
  const [buffer, setBuffer] = useState(initialBuffer)
  mocks.editor = {
    activeBuffer: buffer,
    buffers: [buffer],
    updateBuffer: (_id, patch) => {
      setBuffer((current) => ({ ...current, ...patch }))
      return Promise.resolve()
    },
    isNavigatingFromSearchRef: { current: false },
  }
  return <Metrics />
}

describe("Metrics", () => {
  beforeEach(() => {
    mocks.scrolls = []
    mocks.tables = []
    mocks.drawnTimes = []
    Element.prototype.scrollIntoView = function (
      this: Element,
      options?: boolean | ScrollIntoViewOptions,
    ) {
      mocks.scrolls.push({ element: this, options })
    }
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    )
  })

  it("leaves existing widgets in place with their table selectors closed", () => {
    // Given a metrics tab with a widget that has no table yet
    renderComponent(
      <MetricsTab
        initialBuffer={metricsBuffer([MetricType.WAL_TRANSACTION_THROUGHPUT])}
      />,
    )

    // Then the widget is shown without scrolling or opening its selector
    expect(screen.getByText("Transaction Throughput (txn/s)")).toBeVisible()
    expect(mocks.scrolls).toHaveLength(0)
    expect(queryHook("table-selector-dropdown")).toBeNull()
  })

  it("scrolls a newly added widget into view and opens its table selector", async () => {
    // Given a metrics tab with one widget
    renderComponent(
      <MetricsTab
        initialBuffer={metricsBuffer([MetricType.WAL_TRANSACTION_THROUGHPUT])}
      />,
    )

    // When the user adds a Write Amplification widget
    fireEvent.click(screen.getByRole("button", { name: "Add widget" }))
    await act(async () => {
      fireEvent.click(await screen.findByText("Table Write Amplification"))
    })

    // Then only the new widget scrolls to the center of the view
    expect(mocks.scrolls).toHaveLength(1)
    const [{ element: scrolledWidget, options }] = mocks.scrolls
    expect(scrolledWidget).toHaveTextContent("Write Amplification")
    expect(scrolledWidget).not.toHaveTextContent("Transaction Throughput")
    expect(options).toEqual({ block: "center" })

    // And its table selector is open, ready for typing
    expect(await findHook("table-selector-dropdown")).toBeVisible()
    const input = scrolledWidget.querySelector(
      "[data-hook='table-selector-input']",
    )
    await waitFor(() => expect(document.activeElement).toBe(input))
  })

  // Thursday 12:30. A bucket is the first sampling rate above 1/600 of the time
  // from the start of the range to its end or now, whichever is earlier.
  it.each([
    // Units that are still running: 12.5 h by 90 s, 30 min by 4 s, 84.5 h by 10 min
    ["now/d", "now/d", "2026-09-17T12:30:00Z", "2026-09-17T12:28:30Z"],
    ["now/h", "now/h", "2026-09-17T12:30:00Z", "2026-09-17T12:29:56Z"],
    ["now/w", "now/w", "2026-09-17T12:30:00Z", "2026-09-17T12:20:00Z"],
    ["now-24h", "now/d", "2026-09-17T12:30:00Z", "2026-09-17T12:27:00Z"],
    // Ranges that end by now
    ["now/d", "now", "2026-09-17T12:30:00Z", "2026-09-17T12:28:30Z"],
    ["now-1d/d", "now-1d/d", "2026-09-16T23:59:59Z", "2026-09-16T23:54:00Z"],
    [
      "2026-09-17T10:00:00Z",
      "2026-09-17T11:00:00Z",
      "2026-09-17T11:00:00Z",
      "2026-09-17T10:59:50Z",
    ],
    // A range that has not started
    ["2026-09-17T13:30:00Z", "2026-09-17T14:30:00Z", undefined, undefined],
  ])(
    "requests and draws %s to %s no further than now",
    async (dateFrom, dateTo, requestedEnd, lastDrawn) => {
      // Given a widget on a table without any transactions
      vi.useFakeTimers({
        toFake: ["Date"],
        now: Date.parse("2026-09-17T12:30:00.500Z"),
      })
      mocks.tables = [{ id: 7, table_name: "trades", walEnabled: true }]
      mocks.query.mockReset().mockResolvedValue({ type: "dql", data: [] })

      // When the metrics tab opens with the range
      renderComponent(
        <MetricsTab
          initialBuffer={metricsBuffer([MetricType.WAL_TRANSACTION_LATENCY], {
            dateFrom,
            dateTo,
          })}
        />,
      )
      await act(() => Promise.resolve())

      // Then neither the request nor the zero line goes past now
      const requestedEnds = mocks.query.mock.calls.map(
        ([sql]: string[]) =>
          /TO timestamp_floor\('\w+','(.+?)'\)/.exec(sql)?.[1],
      )
      expect([...new Set(requestedEnds)]).toEqual(
        requestedEnd ? [requestedEnd] : [],
      )
      expect(mocks.drawnTimes.at(-1)).toBe(lastDrawn && Date.parse(lastDrawn))
    },
  )
})
