import { describe, it, expect, vi } from "vitest"
import { buildDeclareEntries, expressions } from "../../../test/variables"
import { variablesParameterFor } from "../Notebook/declareUtils"
import {
  TYPE_OPTIONS,
  withVariableType,
} from "../Notebook/variables/editor/variableTypes"
import { inlineReferencedGlobals } from "../Notebook/variables/inlineGlobals"
import { normalizeVariable } from "../Notebook/variables/normalizeVariables"
import { createListVariable } from "../Notebook/variables/variableDrafts"
import {
  MAX_CELL_NAME_LENGTH,
  MAX_NOTEBOOK_CELLS,
} from "../../../store/notebook"
import {
  formatValue,
  MAX_FORMAT_AFFIX,
  MAX_FORMAT_DECIMALS,
} from "../../../utils/formats/columnFormat"
import {
  MetricType,
  MetricViewMode,
  SampleBy,
  RefreshRate,
} from "../Metrics/utils"

// Mock the buffers module to avoid React dependencies
vi.mock("../../../store/buffers", () => ({
  defaultEditorViewState: {
    cursorState: [
      { inSelectionMode: false, position: { lineNumber: 1, column: 1 } },
    ],
  },
}))

// Mock the Monaco index to avoid editor dependencies
vi.mock("./index", () => ({
  LINE_NUMBER_HARD_LIMIT: 99999,
}))

// Import after mocks
import {
  validateBufferSchema,
  sanitizeBuffer,
  DEFAULT_METRIC_COLOR,
  createBufferContentKey,
  importNotebookVariables,
} from "./importTabs"

// Imports a tab into a console without globals.
const importBuffer = (item: Record<string, unknown>) =>
  sanitizeBuffer(item, []).buffer

describe("validateBufferSchema", () => {
  describe("array validation", () => {
    it("should reject non-array data", () => {
      expect(validateBufferSchema(null)).toBe("Data must be an array")
      expect(validateBufferSchema(undefined)).toBe("Data must be an array")
      expect(validateBufferSchema({})).toBe("Data must be an array")
      expect(validateBufferSchema("string")).toBe("Data must be an array")
      expect(validateBufferSchema(123)).toBe("Data must be an array")
    })

    it("should reject empty array", () => {
      expect(validateBufferSchema([])).toBe("File contains no tabs")
    })
  })

  describe("buffer item validation", () => {
    it("should reject non-object items", () => {
      expect(validateBufferSchema([null])).toBe("Item [0]: must be an object")
      expect(validateBufferSchema(["string"])).toBe(
        "Item [0]: must be an object",
      )
      expect(validateBufferSchema([123])).toBe("Item [0]: must be an object")
    })

    it("should reject missing label", () => {
      expect(
        validateBufferSchema([
          { value: "SELECT 1", position: 0, editorViewState: {} },
        ]),
      ).toBe("Item [0]: label must be a string")
    })

    it("should reject non-string label", () => {
      expect(
        validateBufferSchema([
          { label: 123, value: "SELECT 1", position: 0, editorViewState: {} },
        ]),
      ).toBe("Item [0]: label must be a string")
    })

    it("should reject missing value", () => {
      expect(
        validateBufferSchema([
          { label: "Tab 1", position: 0, editorViewState: {} },
        ]),
      ).toBe("Item [0]: value must be a string")
    })

    it("should reject non-string value", () => {
      expect(
        validateBufferSchema([
          { label: "Tab 1", value: 123, position: 0, editorViewState: {} },
        ]),
      ).toBe("Item [0]: value must be a string")
    })

    it("should reject missing position", () => {
      expect(
        validateBufferSchema([
          { label: "Tab 1", value: "SELECT 1", editorViewState: {} },
        ]),
      ).toBe("Item [0]: position must be a number")
    })

    it("should reject non-number position", () => {
      expect(
        validateBufferSchema([
          {
            label: "Tab 1",
            value: "SELECT 1",
            position: "0",
            editorViewState: {},
          },
        ]),
      ).toBe("Item [0]: position must be a number")
    })

    it("should reject tabs without editorViewState, metricsViewState, or notebookViewState", () => {
      expect(
        validateBufferSchema([
          { label: "Tab 1", value: "SELECT 1", position: 0 },
        ]),
      ).toBe(
        "Item [0]: must have editorViewState, metricsViewState, or notebookViewState",
      )
    })

    it("should accept tab with editorViewState", () => {
      expect(
        validateBufferSchema([
          {
            label: "Tab 1",
            value: "SELECT 1",
            position: 0,
            editorViewState: {},
          },
        ]),
      ).toBe(true)
    })

    it("should accept tab with metricsViewState", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: {},
          },
        ]),
      ).toBe(true)
    })

    it("should accept tab with a well-formed notebookViewState", () => {
      expect(
        validateBufferSchema([
          {
            label: "Notebook",
            value: "",
            position: 0,
            notebookViewState: {
              cells: [
                { id: "c1", position: 0, value: "SELECT 1" },
                { id: "c2", position: 1, value: "SELECT 2", mode: "draw" },
              ],
            },
          },
        ]),
      ).toBe(true)
    })
  })

  describe("notebookViewState validation", () => {
    const notebookTab = (notebookViewState: unknown) => [
      { label: "Notebook", value: "", position: 0, notebookViewState },
    ]

    it.each(["settings", "cells[0]"])(
      "rejects sub-microsecond %s bounds instead of losing the range",
      (path) => {
        // Given
        const timeRange = { from: "2026-01-01T10:00:00.1234567Z", to: "now" }
        const tab = notebookTab(
          path === "settings"
            ? { cells: [], settings: { timeRange } }
            : { cells: [{ id: "c1", value: "SELECT 1", timeRange }] },
        )

        // When / Then
        expect(validateBufferSchema(tab)).toBe(
          `Item [0]: notebookViewState.${path}.timeRange: use at most six fractional digits`,
        )
      },
    )

    it("rejects a non-object notebookViewState", () => {
      expect(validateBufferSchema(notebookTab("nope"))).toContain(
        "notebookViewState: must be an object",
      )
    })

    it("rejects a missing/non-array cells field", () => {
      expect(validateBufferSchema(notebookTab({}))).toContain(
        "notebookViewState.cells: must be an array",
      )
      expect(validateBufferSchema(notebookTab({ cells: {} }))).toContain(
        "notebookViewState.cells: must be an array",
      )
    })

    it("rejects non-object and malformed cells", () => {
      expect(validateBufferSchema(notebookTab({ cells: [null] }))).toContain(
        "cells[0]: must be an object",
      )
      expect(
        validateBufferSchema(notebookTab({ cells: [{ id: 1, value: "x" }] })),
      ).toContain("cells[0].id: must be a non-empty string")
      expect(
        validateBufferSchema(notebookTab({ cells: [{ id: "a", value: 5 }] })),
      ).toContain("cells[0].value: must be a string")
      expect(
        validateBufferSchema(
          notebookTab({ cells: [{ id: "a", value: "x", mode: "chart" }] }),
        ),
      ).toContain("cells[0].mode: invalid value")
    })

    it("rejects duplicate cell ids", () => {
      expect(
        validateBufferSchema(
          notebookTab({
            cells: [
              { id: "a", value: "x" },
              { id: "a", value: "y" },
            ],
          }),
        ),
      ).toContain('cells[1].id: duplicate "a"')
    })

    it("rejects a notebook over the cell limit", () => {
      const cells = Array.from({ length: MAX_NOTEBOOK_CELLS + 1 }, (_, i) => ({
        id: `c${i}`,
        value: "SELECT 1",
      }))
      expect(validateBufferSchema(notebookTab({ cells }))).toContain(
        `notebookViewState.cells: exceeds cell limit (${MAX_NOTEBOOK_CELLS + 1} > ${MAX_NOTEBOOK_CELLS})`,
      )
    })

    it("accepts a notebook at exactly the cell limit", () => {
      const cells = Array.from({ length: MAX_NOTEBOOK_CELLS }, (_, i) => ({
        id: `c${i}`,
        value: "SELECT 1",
      }))
      expect(validateBufferSchema(notebookTab({ cells }))).toBe(true)
    })

    it("rejects a cell value exceeding the line limit", () => {
      const hugeValue = Array(100001).fill("line").join("\n")
      expect(
        validateBufferSchema(
          notebookTab({ cells: [{ id: "a", value: hugeValue }] }),
        ),
      ).toContain("cells[0].value: exceeds line limit")
    })

    it("exempts markdown cells from the line limit", () => {
      const hugeValue = Array(100001).fill("line").join("\n")
      expect(
        validateBufferSchema(
          notebookTab({
            cells: [{ id: "a", value: hugeValue, type: "markdown" }],
          }),
        ),
      ).toBe(true)
    })
  })

  describe("line count limit", () => {
    it("should reject value exceeding line limit", () => {
      const hugeValue = Array(100001).fill("line").join("\n")
      const result = validateBufferSchema([
        { label: "Tab 1", value: hugeValue, position: 0, editorViewState: {} },
      ])
      expect(result).toContain("exceeds line limit")
    })

    it("should accept value within line limit", () => {
      const largeValue = Array(1000).fill("line").join("\n")
      expect(
        validateBufferSchema([
          {
            label: "Tab 1",
            value: largeValue,
            position: 0,
            editorViewState: {},
          },
        ]),
      ).toBe(true)
    })
  })

  describe("prototype pollution protection", () => {
    it("should reject __proto__ key", () => {
      const maliciousObj = Object.create(null) as Record<string, unknown>
      maliciousObj.label = "Tab 1"
      maliciousObj.value = "SELECT 1"
      maliciousObj.position = 0
      maliciousObj.editorViewState = {}
      maliciousObj.__proto__ = { malicious: true }

      expect(validateBufferSchema([maliciousObj])).toBe(
        'Item [0]: contains forbidden key "__proto__"',
      )
    })

    it("should reject constructor key", () => {
      const maliciousObj = Object.create(null) as Record<string, unknown>
      maliciousObj.label = "Tab 1"
      maliciousObj.value = "SELECT 1"
      maliciousObj.position = 0
      maliciousObj.editorViewState = {}
      // @ts-expect-error - we want to test the constructor key
      maliciousObj.constructor = { malicious: true }

      expect(validateBufferSchema([maliciousObj])).toBe(
        'Item [0]: contains forbidden key "constructor"',
      )
    })

    it("should reject prototype key", () => {
      const maliciousObj = Object.create(null) as Record<string, unknown>
      maliciousObj.label = "Tab 1"
      maliciousObj.value = "SELECT 1"
      maliciousObj.position = 0
      maliciousObj.editorViewState = {}
      maliciousObj.prototype = { malicious: true }

      expect(validateBufferSchema([maliciousObj])).toBe(
        'Item [0]: contains forbidden key "prototype"',
      )
    })
  })

  describe("metricsViewState validation", () => {
    it("should reject non-object metricsViewState", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: "invalid",
          },
        ]),
      ).toBe("Item [0]: metricsViewState: must be an object")
    })

    it("should reject non-string dateFrom", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { dateFrom: 123 },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.dateFrom: must be a string")
    })

    it("should reject non-string dateTo", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { dateTo: 123 },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.dateTo: must be a string")
    })

    it("should reject invalid refreshRate", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { refreshRate: "invalid" },
          },
        ]),
      ).toBe('Item [0]: metricsViewState.refreshRate: invalid value "invalid"')
    })

    it("should accept valid refreshRate values", () => {
      Object.values(RefreshRate).forEach((rate) => {
        expect(
          validateBufferSchema([
            {
              label: "Metrics",
              value: "",
              position: 0,
              metricsViewState: { refreshRate: rate },
            },
          ]),
        ).toBe(true)
      })
    })

    it("should reject invalid sampleBy", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { sampleBy: "2h" },
          },
        ]),
      ).toBe('Item [0]: metricsViewState.sampleBy: invalid value "2h"')
    })

    it("should accept valid sampleBy values", () => {
      Object.values(SampleBy).forEach((sample) => {
        expect(
          validateBufferSchema([
            {
              label: "Metrics",
              value: "",
              position: 0,
              metricsViewState: { sampleBy: sample },
            },
          ]),
        ).toBe(true)
      })
    })

    it("should reject invalid viewMode", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { viewMode: "Table" },
          },
        ]),
      ).toBe('Item [0]: metricsViewState.viewMode: invalid value "Table"')
    })

    it("should accept valid viewMode values", () => {
      Object.values(MetricViewMode).forEach((mode) => {
        expect(
          validateBufferSchema([
            {
              label: "Metrics",
              value: "",
              position: 0,
              metricsViewState: { viewMode: mode },
            },
          ]),
        ).toBe(true)
      })
    })

    it("should reject non-array metrics", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { metrics: "not-array" },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.metrics: must be an array")
    })
  })

  describe("metric validation", () => {
    const validMetric = {
      metricType: MetricType.WAL_ROW_THROUGHPUT,
      position: 0,
      color: DEFAULT_METRIC_COLOR,
      removed: false,
    }

    it("should reject non-object metric", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { metrics: ["invalid"] },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.metrics[0]: must be an object")
    })

    it("should reject non-number tableId", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: {
              metrics: [{ ...validMetric, tableId: "not-number" }],
            },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.metrics[0].tableId: must be a number")
    })

    it("should accept metric without tableId", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { metrics: [validMetric] },
          },
        ]),
      ).toBe(true)
    })

    it("should accept metric with valid tableId", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: { metrics: [{ ...validMetric, tableId: 123 }] },
          },
        ]),
      ).toBe(true)
    })

    it("should reject invalid metricType", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: {
              metrics: [{ ...validMetric, metricType: "INVALID_TYPE" }],
            },
          },
        ]),
      ).toBe(
        'Item [0]: metricsViewState.metrics[0].metricType: invalid value "INVALID_TYPE"',
      )
    })

    it("should accept all valid metricType values", () => {
      Object.values(MetricType).forEach((type) => {
        expect(
          validateBufferSchema([
            {
              label: "Metrics",
              value: "",
              position: 0,
              metricsViewState: {
                metrics: [{ ...validMetric, metricType: type }],
              },
            },
          ]),
        ).toBe(true)
      })
    })

    it("should reject non-number position in metric", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: {
              metrics: [{ ...validMetric, position: "0" }],
            },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.metrics[0].position: must be a number")
    })

    it("should reject non-string color", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: {
              metrics: [{ ...validMetric, color: 123 }],
            },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.metrics[0].color: must be a string")
    })

    it("should reject non-boolean removed when present", () => {
      expect(
        validateBufferSchema([
          {
            label: "Metrics",
            value: "",
            position: 0,
            metricsViewState: {
              metrics: [{ ...validMetric, removed: "false" }],
            },
          },
        ]),
      ).toBe("Item [0]: metricsViewState.metrics[0].removed: must be a boolean")
    })
  })

  describe("multiple tabs validation", () => {
    it("should validate all tabs and report first error", () => {
      expect(
        validateBufferSchema([
          {
            label: "Tab 1",
            value: "SELECT 1",
            position: 0,
            editorViewState: {},
          },
          { label: "Tab 2", value: 123, position: 1, editorViewState: {} },
        ]),
      ).toBe("Item [1]: value must be a string")
    })

    it("should accept multiple valid tabs", () => {
      expect(
        validateBufferSchema([
          {
            label: "Tab 1",
            value: "SELECT 1",
            position: 0,
            editorViewState: {},
          },
          {
            label: "Tab 2",
            value: "SELECT 2",
            position: 1,
            editorViewState: {},
          },
          {
            label: "Metrics",
            value: "",
            position: 2,
            metricsViewState: { viewMode: MetricViewMode.GRID },
          },
        ]),
      ).toBe(true)
    })
  })
})

describe("sanitizeBuffer", () => {
  describe("basic field sanitization", () => {
    it("should copy label, value, and position", () => {
      const input = {
        label: "Test Tab",
        value: "SELECT 1",
        position: 5,
        editorViewState: {},
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.label).toBe("Test Tab")
      expect(result.value).toBe("SELECT 1")
      expect(result.position).toBe(5)
    })

    it("should use defaultEditorViewState for SQL tabs", () => {
      const input = {
        label: "Test Tab",
        value: "SELECT 1",
        position: 0,
        editorViewState: { malicious: "data" },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.editorViewState).toBeDefined()
      expect(
        (result.editorViewState as unknown as Record<string, unknown>)
          .malicious,
      ).toBeUndefined()
    })
  })

  describe("optional field handling", () => {
    it("should copy archived when true", () => {
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        archived: true,
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.archived).toBe(true)
    })

    it("should not copy archived when false or missing", () => {
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        archived: false,
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.archived).toBeUndefined()
    })

    it("should copy archivedAt when number", () => {
      const timestamp = Date.now()
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        archivedAt: timestamp,
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.archivedAt).toBe(timestamp)
    })

    it("should not copy archivedAt when not a number", () => {
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        archivedAt: "2024-01-01",
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.archivedAt).toBeUndefined()
    })
  })

  describe("internal state fields exclusion", () => {
    it("should NOT copy isTemporary", () => {
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        isTemporary: true,
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.isTemporary).toBeUndefined()
    })

    it("should NOT copy isPreviewBuffer", () => {
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        isPreviewBuffer: true,
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.isPreviewBuffer).toBeUndefined()
    })

    it("should NOT copy previewContent", () => {
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        previewContent: { type: "diff", original: "", modified: "" },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.previewContent).toBeUndefined()
    })
  })

  describe("unexpected field exclusion", () => {
    it("should NOT copy arbitrary extra fields", () => {
      const input = {
        label: "Test",
        value: "",
        position: 0,
        editorViewState: {},
        maliciousField: "evil",
        anotherField: { nested: "data" },
      }
      const result = sanitizeBuffer(input, []).buffer as Record<string, unknown>
      expect(result.maliciousField).toBeUndefined()
      expect(result.anotherField).toBeUndefined()
    })
  })

  describe("notebookViewState sanitization", () => {
    it("round-trips the saved numeric format for a constructor column", () => {
      // Given a notebook that formats two numeric result columns
      const input = {
        label: "Race results",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "race",
              position: 0,
              value: 'SELECT 7 AS "constructor", 7 AS team_id',
              formats: {
                constructor: { kind: "number", decimals: 3 },
                team_id: { kind: "number", decimals: 1 },
              },
            },
          ],
        },
      }

      // When the notebook is serialized and imported
      const exported = JSON.parse(JSON.stringify(input)) as typeof input
      expect(validateBufferSchema([exported])).toBe(true)
      const formats =
        importBuffer(exported).notebookViewState?.cells[0]?.formats

      // Then both saved column formats still apply their precision
      expect(
        Object.entries(formats ?? {}).map(([column, format]) => [
          column,
          formatValue(7, format),
        ]),
      ).toEqual([
        ["constructor", "7.000"],
        ["team_id", "7.0"],
      ])
    })

    it("preserves every treemap path column saved in an exported notebook", () => {
      const path = Array.from({ length: 9 }, (_, index) => `level_${index}`)
      const imported = importBuffer({
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "chart",
              value: "SELECT * FROM levels",
              mode: "draw",
              chartConfig: {
                xColumn: null,
                queries: [null],
                visual: { type: "treemap", columns: { path } },
              },
            },
          ],
        },
      })
      expect(
        imported.notebookViewState?.cells[0]?.chartConfig?.visual?.columns
          ?.path,
      ).toEqual(path)
    })

    it("imports one preferred view and maps main's legacy boolean", () => {
      // Given cells with a preferred view, main's legacy boolean, and a markdown cell
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            { id: "preferred", value: "SELECT 1", paneView: "result" },
            { id: "legacy-editor", value: "SELECT 2", paneView: "editor" },
            { id: "legacy-on", value: "SELECT 3", isViewMaximized: true },
            { id: "legacy-off", value: "SELECT 4", isViewMaximized: false },
            {
              id: "markdown",
              value: "# Title",
              type: "markdown",
              paneView: "result",
            },
          ],
        },
      }

      // When the buffer is sanitized
      const cells = sanitizeBuffer(input, []).buffer.notebookViewState?.cells

      // Then each cell carries one preferred view and the legacy boolean is gone
      expect(cells?.map((cell) => cell.paneView)).toEqual([
        "result",
        "editor_result",
        "result",
        "editor_result",
        undefined,
      ])
      expect(cells?.every((cell) => !("isViewMaximized" in cell))).toBe(true)
    })

    it("folds a legacy maximized cell's editor height into its result pane", () => {
      // Given an export from main with a maximized chart and a split grid
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "chart",
              value: "SELECT 1",
              mode: "draw",
              topHeight: 152,
              bottomHeight: 350,
              isViewMaximized: true,
            },
            {
              id: "grid",
              value: "SELECT 2",
              topHeight: 152,
              bottomHeight: 350,
              paneView: "result",
            },
            {
              id: "agent-chart",
              value: "SELECT 3",
              mode: "draw",
              topHeight: 152,
              isViewMaximized: true,
            },
          ],
        },
      }

      // When it is imported
      const cells = sanitizeBuffer(input, []).buffer.notebookViewState?.cells

      // Then only the legacy cells keep their former size — a chart with no
      // stored result height folds its default; a head export with a stored
      // pane view passes through untouched
      expect(cells?.map((cell) => cell.bottomHeight)).toEqual([502, 350, 502])
    })

    it("folds a legacy maximized chart's raw heights before the chart floor, as the in-place read does", () => {
      // Given a legacy export of a maximized chart whose result pane was
      // shrunk below the chart floor
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "chart",
              value: "SELECT 1",
              mode: "draw",
              topHeight: 72,
              bottomHeight: 150,
              isViewMaximized: true,
            },
          ],
        },
      }

      // When it is imported
      const cells = sanitizeBuffer(input, []).buffer.notebookViewState?.cells

      // Then the fold sums the raw heights and the floor applies once
      expect(cells?.[0].bottomHeight).toBe(296)
    })

    it("strips run/draw sub-state from markdown cells", () => {
      // Given a hand-crafted import smuggling SQL sub-state onto markdown
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "md",
              value: "# Title",
              type: "markdown",
              mode: "draw",
              autoRefresh: true,
              chartConfig: { name: "Legacy title", xColumn: "ts", queries: [] },
              highlightConfig: { identityColumns: ["symbol"], rules: [] },
            },
          ],
        },
      }
      // When the buffer is sanitized
      const cell = sanitizeBuffer(input, []).buffer.notebookViewState?.cells[0]
      // Then the legacy chart name still becomes the cell name, but the
      // run/draw sub-state apply_notebook_state would reject is gone
      expect(cell).toMatchObject({ type: "markdown", name: "Legacy title" })
      expect(cell && "mode" in cell).toBe(false)
      expect(cell && "chartConfig" in cell).toBe(false)
      expect(cell && "highlightConfig" in cell).toBe(false)
      expect(cell && "autoRefresh" in cell).toBe(false)
    })

    it("normalizes legacy SQL run mode to the implicit default", () => {
      // Given a legacy export that stores mode "run" explicitly
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            { id: "run", value: "SELECT 1", mode: "run" },
            { id: "draw", value: "SELECT 2", mode: "draw" },
          ],
        },
      }

      // When the buffer is sanitized
      const cells = sanitizeBuffer(input, []).buffer.notebookViewState?.cells

      // Then run mode is dropped and draw mode is preserved
      expect(cells?.[0].mode).toBeUndefined()
      expect(cells?.[1].mode).toBe("draw")
    })

    it("clamps imported pane heights to the floors and ceiling the UI enforces", () => {
      // Given a hand-authored file pinning out-of-range heights
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "sql",
              value: "SELECT 1",
              topHeight: 0,
              topResized: true,
              bottomHeight: -500,
              bottomResized: true,
            },
            { id: "chart", value: "SELECT 1", mode: "draw", bottomHeight: 100 },
            { id: "md", value: "# t", type: "markdown", topHeight: 10 },
            { id: "huge", value: "SELECT 1", topHeight: 99999 },
            { id: "ok", value: "SELECT 1", topHeight: 300, bottomHeight: 250 },
          ],
        },
      }
      // When the buffer is sanitized
      const cells = sanitizeBuffer(input, []).buffer.notebookViewState?.cells
      // Then every height lands inside its pane's floor and ceiling, and
      // in-range values pass through untouched
      expect(cells?.[0]).toMatchObject({ topHeight: 72, bottomHeight: 100 })
      expect(cells?.[1].bottomHeight).toBe(296)
      expect(cells?.[2].topHeight).toBe(56)
      expect(cells?.[3].topHeight).toBe(2400)
      expect(cells?.[4]).toMatchObject({ topHeight: 300, bottomHeight: 250 })
    })

    it("whitelists cell fields, reindexes positions, drops session state", () => {
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "c1",
              position: 7,
              value: "SELECT 1",
              mode: "draw",
              autoRefresh: true,
              result: { results: "garbage" },
              editorViewState: { broken: true },
              extraField: "should not be copied",
            },
            { id: "c2", position: 2, value: "SELECT 2" },
          ],
          focusedCellId: "c1",
          maximizedCellId: "missing-cell",
          settings: {
            layoutMode: "grid",
            layout: [
              { i: "c1", x: 0, y: 0, w: 6, h: 4 },
              { i: "bad", x: "0", y: 0, w: 6, h: 4 },
              null,
            ],
            variables: [
              { name: "v", value: "1" },
              { name: 5, value: "x" },
            ],
          },
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      const state = result.notebookViewState
      expect(state).toBeDefined()
      expect(state?.cells.map((c) => [c.id, c.position, c.value])).toEqual([
        ["c1", 0, "SELECT 1"],
        ["c2", 1, "SELECT 2"],
      ])
      expect(state?.cells[0].mode).toBe("draw")
      expect(state?.cells[0].autoRefresh).toBe(true)
      const cell = state?.cells[0] as unknown as Record<string, unknown>
      expect(cell.result).toBeUndefined()
      expect(cell.editorViewState).toBeUndefined()
      expect(cell.extraField).toBeUndefined()
      // maximizedCellId referencing a non-existent cell is dropped
      expect(state?.maximizedCellId).toBeUndefined()
      expect(state?.settings?.layoutMode).toBe("grid")
      expect(state?.settings?.layout).toEqual([
        { i: "c1", x: 0, y: 0, w: 6, h: 4 },
      ])
      expect(state?.settings?.variables).toMatchObject([
        { name: "v", kind: "expression", value: "1" },
      ])
    })

    it("keeps a cell's time override and shift, drops invalid ones, and strips them from markdown", () => {
      // Given
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "c1",
              position: 0,
              value: "SELECT 1",
              timeRange: { from: "now-15m", to: "now" },
              timeShift: "-1d",
            },
            {
              id: "c2",
              position: 1,
              value: "SELECT 2",
              timeRange: { from: "yesterday", to: "now" },
              timeShift: "1d",
            },
            {
              id: "c3",
              position: 2,
              value: "# note",
              type: "markdown",
              timeRange: { from: "now-15m", to: "now" },
              timeShift: "-1d",
            },
          ],
        },
      }

      // When
      const { buffer } = sanitizeBuffer(input, [])
      const cells = buffer.notebookViewState?.cells ?? []

      // Then
      expect(cells[0]).toMatchObject({
        timeRange: { from: "now-15m", to: "now" },
        timeShift: "-1d",
      })
      expect(cells[1].timeRange).toBeUndefined()
      expect(cells[1].timeShift).toBeUndefined()
      expect(cells[2].timeRange).toBeUndefined()
      expect(cells[2].timeShift).toBeUndefined()
    })

    it("strips extra properties from settings.timeRange and keeps duplicate keys aligned", () => {
      // Given an exported notebook whose settings.timeRange carries an extra key
      const clean = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
          settings: { timeRange: { from: "now-1h", to: "now" } },
        },
      }
      const withExtra = {
        ...clean,
        notebookViewState: {
          ...clean.notebookViewState,
          settings: {
            timeRange: { from: "now-1h", to: "now", extraField: "foo" },
          },
        },
      }

      // When both are sanitized and keyed for duplicate detection
      const imported = importBuffer(withExtra)
      const cleanImported = importBuffer(clean)

      // Then only from and to survive, and both notebooks produce the same content key
      expect(imported.notebookViewState?.settings?.timeRange).toStrictEqual({
        from: "now-1h",
        to: "now",
      })
      expect(createBufferContentKey(imported)).toBe(
        createBufferContentKey(cleanImported),
      )
      expect(
        createBufferContentKey(
          withExtra as unknown as Parameters<typeof createBufferContentKey>[0],
        ),
      ).toBe(createBufferContentKey(cleanImported))
    })

    it("keeps the notebook mode and drops fullscreen", () => {
      // Given an exported notebook that was in Preview and Fullscreen
      const input = {
        label: "Dashboard",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
          notebookMode: "preview",
          fullscreen: true,
        },
      }

      // When the buffer is sanitized
      const state = importBuffer(input).notebookViewState

      // Then the notebook opens in Preview, outside Fullscreen
      expect(state?.notebookMode).toBe("preview")
      expect(state?.fullscreen).toBeUndefined()
    })

    it("drops an unknown notebook mode", () => {
      // Given an exported notebook with a mode this console does not know
      const input = {
        label: "Dashboard",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
          notebookMode: "present",
        },
      }

      // When the buffer is sanitized
      const state = importBuffer(input).notebookViewState

      // Then the notebook opens in its default mode
      expect(state?.notebookMode).toBeUndefined()
    })

    it("lets an imported transferred chart load because its source result is absent", () => {
      const { notebookViewState } = importBuffer({
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "chart",
              value: "select 1",
              mode: "draw",
              autoRefresh: false,
              deferInitialDraw: true,
            },
          ],
        },
      })
      const chart = notebookViewState?.cells[0]
      expect(chart?.mode).toBe("draw")
      expect(chart?.autoRefresh).toBe(false)
      expect(chart?.deferInitialDraw).toBeUndefined()
    })

    it("round-trips settings.autoRefreshDefault and drops an invalid token", () => {
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [{ id: "c1", value: "SELECT 1" }],
          settings: { autoRefreshDefault: "30s" },
        },
      }
      // A valid token survives import…
      expect(
        sanitizeBuffer(input, []).buffer.notebookViewState?.settings
          ?.autoRefreshDefault,
      ).toBe("30s")
      // …Off (false) is a valid value, not an absent one…
      input.notebookViewState.settings = { autoRefreshDefault: false as never }
      expect(
        sanitizeBuffer(input, []).buffer.notebookViewState?.settings
          ?.autoRefreshDefault,
      ).toBe(false)
      // …and an unknown token is dropped.
      input.notebookViewState.settings = { autoRefreshDefault: "10ms" }
      expect(
        sanitizeBuffer(input, []).buffer.notebookViewState?.settings
          ?.autoRefreshDefault,
      ).toBeUndefined()
    })

    it("keeps a fixed-interval autoRefresh token and bottomResized, drops a malformed interval", () => {
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "interval",
              value: "SELECT 1",
              autoRefresh: "5s",
              bottomResized: true,
            },
            { id: "bad-token", value: "SELECT 2", autoRefresh: "10ms" },
            { id: "bad-type", value: "SELECT 3", autoRefresh: 5000 },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      const cells = result.notebookViewState?.cells
      // A valid interval token survives the round-trip…
      expect(cells?.[0].autoRefresh).toBe("5s")
      expect(cells?.[0].bottomResized).toBe(true)
      // …while an unknown token or a non-AutoRefresh value is dropped.
      expect(cells?.[1].autoRefresh).toBeUndefined()
      expect(cells?.[2].autoRefresh).toBeUndefined()
    })

    it("imports supported chart colors and uses Default for unknown palette IDs", () => {
      // Given exported chart settings with dormant bindings and a future hue
      const chartConfig = {
        xColumn: "ts",
        singleQuery: 0,
        leftAxis: { min: -20, max: 20 },
        // Earlier notebook exports could intentionally reverse the right scale.
        rightAxis: { name: "Load", min: 100, max: 0 },
        queries: [
          { type: "heatmap", yColumns: [], colorScale: "purple" },
          {
            type: "line",
            yColumns: ["v"],
            colorScale: "amber",
            seriesColors: [
              { column: "v", color: "red" },
              { column: "__proto__", color: "amber" },
              { column: "unknown", color: "future" },
            ],
            roleColors: { band: "purple", range: "future", pie: "olive" },
          },
          { type: "heatmap", yColumns: [], colorScale: "future" },
        ],
        scatterColorScales: [
          { column: "__proto__", color: "teal" },
          { column: "Humidity %", color: "pink" },
          { column: "future", color: "future" },
        ],
        visual: {
          type: "map",
          mapMode: "points",
          colorScale: "olive",
          pointColor: "teal",
        },
      }
      const exported = JSON.stringify({
        label: "Charts",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "a",
              position: 0,
              mode: "draw",
              value: "SELECT 1; SELECT 2; SELECT 3",
              chartConfig,
            },
          ],
        },
      })

      // When importing and re-exporting the notebook
      const input = JSON.parse(exported) as Record<string, unknown>
      const first = importBuffer(input)
      const second = importBuffer(
        JSON.parse(JSON.stringify(first)) as Record<string, unknown>,
      )

      // Then the stored choices survive, and unsupported choices alone fall back
      const saved = second.notebookViewState?.cells[0].chartConfig
      expect(saved).toEqual(first.notebookViewState?.cells[0].chartConfig)
      expect(saved).toMatchObject({
        leftAxis: chartConfig.leftAxis,
        rightAxis: chartConfig.rightAxis,
      })
      expect(saved?.queries).toEqual([
        { type: "heatmap", yColumns: [], colorScale: "purple" },
        {
          type: "line",
          yColumns: ["v"],
          colorScale: "amber",
          seriesColors: [
            { column: "v", color: "red" },
            { column: "__proto__", color: "amber" },
          ],
          roleColors: { band: "purple" },
        },
        { type: "heatmap", yColumns: [] },
      ])
      expect(saved?.scatterColorScales).toEqual(
        chartConfig.scatterColorScales.slice(0, 2),
      )
      expect(saved?.visual).toEqual(chartConfig.visual)
    })

    it("imports Gauge and Bullet base hues with independent column formats", () => {
      // Given a notebook export with supported, future, and inapplicable base hues
      const formats = {
        value: { decimals: 1, thresholds: [{ value: 80, tone: "warning" }] },
      }
      const visuals = [
        { type: "gauge", baseColor: "teal" },
        { type: "bullet", baseColor: "orange" },
        { type: "gauge", baseColor: "future" },
        { type: "stat", baseColor: "pink" },
      ]
      const input = {
        label: "Readings",
        value: "",
        position: 0,
        notebookViewState: {
          cells: visuals.map((visual, position) => ({
            id: String(position),
            position,
            mode: "draw",
            value: "SELECT 81 AS value",
            chartConfig: { xColumn: null, queries: [null], visual },
            formats,
          })),
        },
      }

      // When importing and reading the next serialized copy
      const first = importBuffer(input)
      const second = importBuffer(
        JSON.parse(JSON.stringify(first)) as Record<string, unknown>,
      )

      // Then valid base hues and existing formats survive independently
      const cells = second.notebookViewState?.cells ?? []
      expect(cells.map((cell) => cell.chartConfig?.visual)).toEqual([
        visuals[0],
        visuals[1],
        { type: "gauge" },
        { type: "stat" },
      ])
      expect(cells.map((cell) => cell.formats)).toEqual(
        visuals.map(() => formats),
      )
    })

    it("round-trips explicit category text, grouping columns and per-source visual colors", () => {
      // Given an export with dormant choices and future unsupported hues
      const bySymbol = [
        { column: "asset type", value: "", color: "teal" },
        { column: "asset type", value: "NULL", color: "orange" },
        {
          column: "asset type",
          metric: "amount USD",
          value: "  BTC  ",
          color: "purple",
        },
      ]
      const bySource = [
        { source: 0, column: "asset type", value: "", color: "green" },
        { source: 1, column: "asset type", value: null, color: "olive" },
        { source: 1, column: "asset type", value: "(NULL)", color: "amber" },
      ]
      const barColors = [{ source: 0, color: "pink" }]
      const input = {
        label: "Charts",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "a",
              position: 0,
              mode: "draw",
              value: "SELECT 1; SELECT 2",
              chartConfig: {
                xColumn: "asset type",
                queries: [
                  {
                    type: "pie",
                    yColumns: ["amount USD"],
                    categoryColors: [
                      ...bySymbol,
                      {
                        column: "asset type",
                        value: "amount",
                        color: "future",
                      },
                    ],
                  },
                  null,
                ],
                visual: {
                  type: "volumeProfile",
                  source: 0,
                  columns: { price: "amount USD", value: "volume" },
                  categoryColors: [
                    ...bySource,
                    {
                      source: -1,
                      column: "asset type",
                      value: null,
                      color: "olive",
                    },
                  ],
                  barColors,
                },
              },
            },
          ],
        },
      }

      // When importing a re-exported notebook
      const first = importBuffer(input)
      const second = importBuffer(
        JSON.parse(JSON.stringify(first)) as Record<string, unknown>,
      )

      // Then explicit text and SQL NULL survive, with future IDs and unusable bindings discarded
      const saved = second.notebookViewState?.cells[0].chartConfig
      expect(saved).toEqual(first.notebookViewState?.cells[0].chartConfig)
      expect(saved?.queries[0]?.categoryColors).toEqual(bySymbol)
      expect(saved?.visual).toMatchObject({
        categoryColors: bySource,
        barColors,
      })
    })

    it("drops legacy chartConfig (non-array queries) and keeps valid ones", () => {
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "c1",
              value: "SELECT 1",
              chartConfig: { type: "line", series: "legacy-shape" },
            },
            {
              id: "c2",
              value: "SELECT 2",
              chartConfig: {
                xColumn: "ts",
                leftAxis: { min: 0, max: 100 },
                queries: [{ type: "line", yColumns: ["price"] }, "junk"],
              },
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.notebookViewState?.cells[0].chartConfig).toBeUndefined()
      expect(result.notebookViewState?.cells[1].chartConfig).toEqual({
        xColumn: "ts",
        leftAxis: { min: 0, max: 100 },
        queries: [{ type: "line", yColumns: ["price"] }, null],
      })
    })

    it("keeps valid chart options and drops malformed ones", () => {
      // Given chart options, some of them malformed
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "c1",
              value: "SELECT 1",
              chartConfig: {
                xColumn: "ts",
                horizontal: true,
                references: [
                  { type: "line", value: 20 },
                  {
                    type: "band",
                    axis: "x",
                    kind: "category",
                    from: "P2",
                    to: "P1",
                  },
                  {
                    type: "band",
                    axis: "x",
                    kind: "time",
                    source: 1,
                    from: "start",
                    to: null,
                    labelColumn: "release",
                  },
                ],
                queries: [
                  {
                    type: "pie",
                    yColumns: ["v"],
                    pieShape: "halfDonut",
                    percentStack: true,
                    scatter: { size: "n", color: 7 },
                  },
                ],
              },
            },
            {
              id: "c2",
              value: "SELECT 2",
              chartConfig: {
                xColumn: "ts",
                horizontal: "yes",
                thresholds: "zebra",
                queries: [
                  { type: "pie", yColumns: ["v"], pieShape: "star" },
                  { type: "toString", yColumns: ["v"] },
                ],
              },
            },
          ],
        },
      }

      // When
      const result = importBuffer(input)

      // Then
      expect(result.notebookViewState?.cells[0].chartConfig).toEqual({
        xColumn: "ts",
        horizontal: true,
        references: [
          { type: "line", value: 20 },
          { type: "band", axis: "x", kind: "category", from: "P2", to: "P1" },
          {
            type: "band",
            axis: "x",
            kind: "time",
            source: 1,
            from: "start",
            to: null,
            labelColumn: "release",
          },
        ],
        queries: [
          {
            type: "pie",
            yColumns: ["v"],
            pieShape: "halfDonut",
            percentStack: true,
            scatter: { size: "n" },
          },
        ],
      })
      // An unknown type is dropped, not looked up by name later
      expect(result.notebookViewState?.cells[1].chartConfig).toEqual({
        xColumn: "ts",
        queries: [{ type: "pie", yColumns: ["v"] }, null],
      })
    })

    it("keeps valid highlight rules through pane migration and drops malformed rules", () => {
      // Given a legacy maximized cell with valid rules and another with an unknown rule kind
      const valid = {
        identityColumns: ["symbol"],
        rules: [
          {
            id: "r1",
            kind: "previous",
            enabled: true,
            target: { kind: "column", name: "price" },
            display: "temporary",
            appliesTo: "cell",
            condition: { op: "gt" },
            color: "dataPositive",
          },
        ],
      }
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "c1",
              value: "SELECT 1",
              highlightConfig: valid,
              isViewMaximized: true,
              topHeight: 152,
              bottomHeight: 350,
            },
            {
              id: "c2",
              value: "SELECT 2",
              highlightConfig: {
                identityColumns: [],
                rules: [{ kind: "nope" }],
              },
            },
          ],
        },
      }

      // When the buffer is sanitized
      const { buffer: result } = sanitizeBuffer(input, [])

      // Then the rules survive alongside migrated dimensions, and malformed rules drop
      expect(result.notebookViewState?.cells[0].highlightConfig).toEqual(valid)
      expect(result.notebookViewState?.cells[0]).toMatchObject({
        paneView: "result",
        bottomHeight: 502,
      })
      expect(result.notebookViewState?.cells[0]).not.toHaveProperty(
        "isViewMaximized",
      )
      expect(result.notebookViewState?.cells[1].highlightConfig).toBeUndefined()
    })

    it("migrates a legacy chartConfig.name to the cell name and preserves an explicit cell name", () => {
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [
            {
              id: "legacy",
              value: "SELECT 1",
              chartConfig: {
                xColumn: "ts",
                name: "BTC price",
                queries: [{ type: "line", yColumns: ["price"] }],
              },
            },
            { id: "named", value: "SELECT 2", name: "My cell" },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      const cells = result.notebookViewState?.cells
      // Legacy chart title becomes the cell name; chartConfig keeps no name.
      expect(cells?.[0].name).toBe("BTC price")
      expect(
        (cells?.[0].chartConfig as Record<string, unknown> | undefined)?.name,
      ).toBeUndefined()
      // An explicit cell name survives the round-trip.
      expect(cells?.[1].name).toBe("My cell")
    })

    it("truncates an over-long cell name to the length limit", () => {
      // Given an import whose cell name exceeds the 100-character cap
      const input = {
        label: "Notebook",
        value: "",
        position: 0,
        notebookViewState: {
          cells: [{ id: "long", value: "SELECT 1", name: "a".repeat(150) }],
        },
      }
      // When sanitized
      const { buffer: result } = sanitizeBuffer(input, [])
      // Then the name is capped to 100 characters (the UI/MCP limit)
      expect(result.notebookViewState?.cells?.[0].name).toBe("a".repeat(100))
    })
  })

  describe("metricsViewState sanitization", () => {
    it("should sanitize metricsViewState fields", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          dateFrom: "now-1h",
          dateTo: "now",
          refreshRate: RefreshRate.FIVE_SECONDS,
          sampleBy: SampleBy.ONE_MINUTE,
          viewMode: MetricViewMode.GRID,
          extraField: "should not be copied",
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState).toBeDefined()
      expect(result.metricsViewState?.dateFrom).toBe("now-1h")
      expect(result.metricsViewState?.dateTo).toBe("now")
      expect(result.metricsViewState?.refreshRate).toBe(
        RefreshRate.FIVE_SECONDS,
      )
      expect(result.metricsViewState?.sampleBy).toBe(SampleBy.ONE_MINUTE)
      expect(result.metricsViewState?.viewMode).toBe(MetricViewMode.GRID)
      // Extra fields should NOT be copied due to sanitization
      expect(
        (result.metricsViewState as Record<string, unknown>).extraField,
      ).toBeUndefined()
    })
  })

  describe("metric color sanitization (CSS injection prevention)", () => {
    it("should accept valid hex colors", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: DEFAULT_METRIC_COLOR,
              removed: false,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].color).toBe(
        DEFAULT_METRIC_COLOR,
      )
    })

    it.each([
      ["dataSeries1", "dataNegative"],
      ["#FF6B6B", "dataNegative"],
      ["#d51515", "dataNegative"],
      ["dataSeries7", "dataPositive"],
      ["#50fa7b", "dataPositive"],
      ["#0c7b37", "dataPositive"],
      ["dataSeries3", "dataSeries3"],
    ])("reads a saved metric color %s as %s", (color, expected) => {
      // Given a buffer with a token or hex value from an older palette
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color,
              removed: false,
            },
          ],
        },
      }

      // When importing the saved buffer
      const { buffer: result } = sanitizeBuffer(input, [])

      // Then the metric uses the matching hue in the shared palette
      expect(result.metricsViewState?.metrics?.[0].color).toBe(expected)
    })

    it("should replace a hex outside the palette with the default token", () => {
      // Given a buffer holding a color that belongs to no series slot
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: "#aabbcc",
              removed: false,
            },
          ],
        },
      }

      // When the buffer is sanitized
      const { buffer: result } = sanitizeBuffer(input, [])

      // Then no arbitrary value survives into the persisted metric
      expect(result.metricsViewState?.metrics?.[0].color).toBe(
        DEFAULT_METRIC_COLOR,
      )
    })

    it("should replace invalid color with default", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: "statusDanger",
              removed: false,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].color).toBe(
        DEFAULT_METRIC_COLOR,
      )
    })

    it("should replace CSS injection attempt with default", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: "red; background: url(evil.com)",
              removed: false,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].color).toBe(
        DEFAULT_METRIC_COLOR,
      )
    })

    it("should replace rgb() color with default", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: "rgb(255, 0, 0)",
              removed: false,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].color).toBe(
        DEFAULT_METRIC_COLOR,
      )
    })

    it("should replace short hex color with default", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: "#F00",
              removed: false,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].color).toBe(
        DEFAULT_METRIC_COLOR,
      )
    })

    it("should replace hex color with alpha with default", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: "#FF6B6BFF",
              removed: false,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].color).toBe(
        DEFAULT_METRIC_COLOR,
      )
    })
  })

  describe("metric field sanitization", () => {
    it("should copy tableId when present", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              tableId: 123,
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: DEFAULT_METRIC_COLOR,
              removed: false,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].tableId).toBe(123)
    })

    it("should default removed to false when undefined", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: DEFAULT_METRIC_COLOR,
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(result.metricsViewState?.metrics?.[0].removed).toBe(false)
    })

    it("should NOT copy extra fields from metric objects", () => {
      const input = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          metrics: [
            {
              metricType: MetricType.WAL_ROW_THROUGHPUT,
              position: 0,
              color: DEFAULT_METRIC_COLOR,
              removed: false,
              extraField: "malicious",
            },
          ],
        },
      }
      const { buffer: result } = sanitizeBuffer(input, [])
      expect(
        (result.metricsViewState?.metrics?.[0] as Record<string, unknown>)
          .extraField,
      ).toBeUndefined()
    })
  })
})

describe("deduplication", () => {
  describe("createBufferContentKey", () => {
    it("does not identify a saved visual as the same notebook as a preset", () => {
      const spec = { type: "stat", columns: { value: "total" } }
      const key = (visual?: typeof spec) =>
        createBufferContentKey({
          label: "Totals",
          notebookViewState: {
            cells: [
              {
                value: "select 1 as total",
                chartConfig: { xColumn: null, queries: [], visual },
              },
            ],
          },
        } as unknown as Parameters<typeof createBufferContentKey>[0])
      expect(key(spec)).not.toEqual(key())
      expect(key(spec)).toEqual(
        key({ columns: { value: "total" }, type: "stat" }),
      )
    })
    it("matches a stored notebook with its exported and re-imported copy", () => {
      // Given a stored cell whose format the editor saved in edit order, and
      // an empty interaction
      const stored = {
        label: "Desk",
        value: "",
        notebookViewState: {
          cells: [
            {
              id: "a",
              position: 0,
              value: "select 1 as pnl",
              formats: {
                pnl: {
                  thresholds: [
                    { value: 10, tone: "positive" as const },
                    { value: -10, tone: "negative" as const },
                  ],
                  signTone: false,
                },
              },
              interactions: {},
            },
          ],
        },
      }

      // When the same notebook is exported and imported again
      const imported = importBuffer(
        JSON.parse(JSON.stringify({ ...stored, position: 0 })) as Record<
          string,
          unknown
        >,
      )

      // Then both have the same content key, so the import is a duplicate
      expect(createBufferContentKey(imported)).toEqual(
        createBufferContentKey(stored as never),
      )
    })

    it("distinguishes a gauge whose column threshold changed", () => {
      const key = (threshold: number) =>
        createBufferContentKey({
          label: "Notebook",
          value: "",
          notebookViewState: {
            cells: [
              {
                id: "a",
                position: 0,
                value: "select 85 as load",
                mode: "draw",
                chartConfig: {
                  xColumn: null,
                  queries: [],
                  visual: { type: "gauge" },
                },
                formats: {
                  load: {
                    thresholds: [{ value: threshold, tone: "negative" }],
                  },
                },
              },
            ],
          },
        })
      expect(key(80)).not.toEqual(key(90))
    })

    it("distinguishes saved interaction settings from the otherwise identical notebook", () => {
      const plain = {
        label: "Dashboard",
        value: "",
        notebookViewState: {
          cells: [
            { id: "grid", position: 0, value: "select value from signals" },
          ],
        },
      }
      const key = createBufferContentKey(plain)
      expect(
        createBufferContentKey({
          ...plain,
          notebookViewState: {
            cells: [
              {
                ...plain.notebookViewState.cells[0],
                interactions: { click: { variable: "target" } },
              },
            ],
          },
        }),
      ).not.toEqual(key)
      expect(
        createBufferContentKey({
          ...plain,
          notebookViewState: {
            ...plain.notebookViewState,
            settings: { chartSync: { zoom: false, crosshair: "line" } },
          },
        }),
      ).not.toEqual(key)
      expect(
        createBufferContentKey({
          ...plain,
          notebookViewState: {
            ...plain.notebookViewState,
            settings: { chartSync: { zoom: false, crosshair: "off" } },
          },
        }),
      ).toEqual(key)
    })

    it.each([[null], [["symbol"]], [[]]] as const)(
      "preserves legacy Flash new rows on import with identity %j",
      (identity) => {
        // Given a notebook export with the original Stream setting
        const file = (gridMode?: "stable" | "stream") => ({
          label: "Dashboard",
          value: "",
          notebookViewState: {
            cells: [
              {
                id: "grid",
                position: 0,
                value: "select 1",
                gridMode,
                ...(identity === null
                  ? {}
                  : {
                      highlightConfig: {
                        identityColumns: [...identity],
                        rules: [],
                      },
                    }),
              },
            ],
          },
        })

        // When it is imported
        const imported = importBuffer(file("stream"))
        const cell = imported.notebookViewState?.cells[0]

        // Then Flash survives as a rule, with inferred or saved identity intact
        expect(cell).not.toHaveProperty("gridMode")
        expect(cell?.highlightConfig).toEqual({
          identityColumns: identity,
          rules:
            identity?.length === 0
              ? []
              : [
                  {
                    id: expect.any(String) as string,
                    kind: "newRow",
                    enabled: true,
                    display: "temporary",
                    color: "dataSeries2",
                  },
                ],
        })
        expect(createBufferContentKey(file("stable"))).toEqual(
          createBufferContentKey(file()),
        )
        expect(createBufferContentKey(file("stream"))).toEqual(
          createBufferContentKey(imported),
        )
        const originalKey = createBufferContentKey(file())
        if (identity?.length === 0) {
          expect(createBufferContentKey(imported)).toEqual(originalKey)
        } else {
          expect(createBufferContentKey(imported)).not.toEqual(originalKey)
        }
      },
    )

    it("distinguishes preserved preset settings in an otherwise identical notebook", () => {
      const key = (horizontal?: boolean, percentStack?: boolean) =>
        createBufferContentKey({
          label: "Dashboard",
          value: "",
          notebookViewState: {
            cells: [
              {
                id: "chart",
                position: 0,
                value: "select 1",
                chartConfig: {
                  xColumn: "venue",
                  horizontal,
                  queries: [
                    { type: "stackedBar", yColumns: ["amount"], percentStack },
                  ],
                },
              },
            ],
          },
        })
      expect(key(true)).not.toEqual(key())
      expect(key(undefined, true)).not.toEqual(key())
      expect(key(false, false)).toEqual(key())
    })

    it("creates key from label and value for editor tabs", () => {
      const buffer = { label: "Tab1", value: "SELECT 1" }
      expect(createBufferContentKey(buffer)).toBe("Tab1|SELECT 1")
    })

    it("deduplicates a legacy Metrics export against an unopened saved tab", () => {
      // Given a tab saved by the old importer and the original export
      const legacyColors = ["dataSeries1", "dataSeries7"]
      const exported = {
        label: "Metrics",
        value: "",
        position: 0,
        metricsViewState: {
          viewMode: MetricViewMode.LIST,
          metrics: legacyColors.map((color, position) => ({
            metricType: MetricType.WAL_ROW_THROUGHPUT,
            position,
            color,
            removed: false,
          })),
        },
      }
      const stored = { ...structuredClone(exported), id: 1 }

      // When comparing the saved tab with the sanitized import
      const imported = importBuffer(exported)
      const key = createBufferContentKey(stored)

      // Then the keys match, the saved colors survive, and different settings
      // still distinguish otherwise identical tabs
      expect(key).toBe(createBufferContentKey(imported))
      expect(stored.metricsViewState.metrics.map(({ color }) => color)).toEqual(
        legacyColors,
      )
      expect(
        createBufferContentKey({
          ...stored,
          metricsViewState: {
            ...stored.metricsViewState,
            viewMode: MetricViewMode.GRID,
          },
        }),
      ).not.toBe(key)
    })

    it("uses value when metricsViewState is undefined", () => {
      const buffer = {
        label: "Tab",
        value: "SELECT * FROM t",
        metricsViewState: undefined,
      }
      expect(createBufferContentKey(buffer)).toBe("Tab|SELECT * FROM t")
    })

    it("keeps every setting the editor and the agent tools can save", () => {
      // Given a notebook with each content field at the limits the format
      // editor and the agent tools accept
      const thresholds = Array.from({ length: 60 }, (_, i) => ({
        value: i,
        tone: i % 2 === 0 ? ("positive" as const) : ("negative" as const),
      }))
      const formats = Object.fromEntries(
        Array.from({ length: 250 }, (_, i) => [
          `c${i}`,
          {
            kind: "price" as const,
            decimals: MAX_FORMAT_DECIMALS,
            prefix: "p".repeat(MAX_FORMAT_AFFIX),
            suffix: "s".repeat(MAX_FORMAT_AFFIX),
            thresholds,
          },
        ]),
      )
      const alias = "a".repeat(250)
      const cells = [
        {
          id: "grid",
          position: 0,
          value: "SELECT 1 x",
          name: "n".repeat(MAX_CELL_NAME_LENGTH),
          autoRefresh: "5s",
          highlightConfig: {
            identityColumns: ["x"],
            rules: [
              {
                id: "r1",
                kind: "previous",
                enabled: true,
                target: { kind: "column", name: "x" },
                display: "temporary",
                appliesTo: "cell",
                condition: { op: "gt" },
                color: "dataPositive",
              },
            ],
          },
          formats,
          interactions: { click: { variable: "sym", column: alias } },
        },
        {
          id: "draw",
          position: 1,
          value: "SELECT 1 x",
          mode: "draw",
          chartConfig: {
            xColumn: null,
            queries: [],
            visual: {
              type: "footprint",
              columns: { time: "ts", price: "lvl", buy: "b", sell: "s" },
            },
          },
          interactions: { click: { variable: "sym", column: "lvl" } },
        },
      ]
      const settings = {
        variables: [{ name: "sym", value: "'BTC'" }],
        autoRefreshDefault: "10s",
        chartSync: { crosshair: "tooltip", zoom: true },
      }
      const input = {
        label: "Desk",
        value: "",
        position: 0,
        notebookViewState: { cells, settings },
      }

      // When it is exported and imported
      const view = importBuffer(
        JSON.parse(JSON.stringify(input)) as Record<string, unknown>,
      ).notebookViewState!

      // Then every saved setting comes back as it was
      expect(view.cells).toMatchObject(cells)
      expect(view.settings).toMatchObject(settings)
    })

    it("ignores pane sizes, ids, results, layout and focus", () => {
      // Given two copies of a notebook that differ only in display state
      const notebook = (display: Record<string, unknown>, layout: unknown[]) =>
        ({
          label: "Notebook",
          value: "",
          notebookViewState: {
            focusedCellId: display.id,
            cells: [
              { id: display.id, position: 0, value: "SELECT 1", ...display },
              { id: "b", type: "markdown", position: 1, value: "# title" },
            ],
            settings: { layoutMode: "grid", layout },
          },
        }) as unknown as Parameters<typeof createBufferContentKey>[0]

      // When / Then they key the same
      expect(
        createBufferContentKey(
          notebook({ id: "a", topHeight: 120, paneView: "editor" }, []),
        ),
      ).toBe(
        createBufferContentKey(
          notebook(
            {
              id: "z",
              topHeight: 300,
              bottomHeight: 400,
              paneView: "result",
              lastRunStatus: "success",
            },
            [{ i: "z", x: 0, y: 0, w: 12, h: 8 }],
          ),
        ),
      )
    })

    it.each([
      ["a name", { name: "Prices" }, {}],
      ["draw mode", { mode: "draw" }, {}],
      [
        "highlight rules",
        { highlightConfig: { identityColumns: ["symbol"], rules: [] } },
        {},
      ],
      ["auto refresh", { autoRefresh: "5s" }, {}],
      ["variables", {}, { variables: [{ name: "s", value: "'a'" }] }],
      ["a refresh default", {}, { autoRefreshDefault: true }],
    ])(
      "tells apart notebooks that differ only in %s",
      (_, cellFields, settings) => {
        // Given a notebook and a copy with one more saved setting
        const notebook = (
          cell: Record<string, unknown>,
          extra: Record<string, unknown>,
        ) =>
          ({
            label: "Notebook",
            value: "",
            notebookViewState: {
              cells: [{ id: "a", position: 0, value: "SELECT 1", ...cell }],
              settings: extra,
            },
          }) as unknown as Parameters<typeof createBufferContentKey>[0]

        // When / Then they key differently
        expect(createBufferContentKey(notebook(cellFields, settings))).not.toBe(
          createBufferContentKey(notebook({}, {})),
        )
      },
    )

    it("notebook branch is guarded against missing cells array", () => {
      const buffer = {
        label: "Notebook",
        value: "",
        notebookViewState: {},
      } as unknown as Parameters<typeof createBufferContentKey>[0]
      expect(createBufferContentKey(buffer)).toBe(
        createBufferContentKey({
          label: "Notebook",
          value: "",
          notebookViewState: { cells: [] },
        }),
      )
    })

    it("notebook branch takes precedence over metricsViewState", () => {
      const buffer = {
        label: "Hybrid",
        value: "",
        metricsViewState: { viewMode: MetricViewMode.LIST },
        notebookViewState: { cells: [] },
      } as unknown as Parameters<typeof createBufferContentKey>[0]
      expect(createBufferContentKey(buffer)).toBe(
        createBufferContentKey({
          label: "Hybrid",
          value: "",
          notebookViewState: { cells: [] },
        }),
      )
    })
  })
})

describe("notebook variable round trip", () => {
  it("keeps a global Textbox used only by a click, not the column or a SQL-local name", () => {
    // Given
    const venue = {
      name: "Venue",
      kind: "text" as const,
      value: "'LSE'",
      valueAuthored: true as const,
    }
    const click = { variable: "venue", column: "market" }
    const cell = {
      id: "a",
      position: 0,
      value: "DECLARE @local := 'NYSE' SELECT @local AS market",
      interactions: { click },
    }

    // When
    const notebookViewState = inlineReferencedGlobals({ cells: [cell] }, [
      venue,
      ...expressions({ market: "1", local: "2" }),
    ])
    const view = importBuffer({ notebookViewState }).notebookViewState!

    // Then
    expect(view.cells[0].interactions?.click).toEqual(click)
    expect(view.settings?.variables).toEqual([venue])
  })

  it("keeps future choices and the inputs of a selection no longer offered, but binds only the selection", () => {
    // Given
    const globals = expressions({
      base: "7",
      rate: "@base",
      future: "3",
      fallback: "0",
      unused: "9",
    })
    const choice = {
      ...createListVariable("choice"),
      source: { type: "custom" as const, entries: "@future AS @unused" },
      all: { mode: "custom" as const, value: "@fallback" },
      selected: [{ value: "@Rate", label: "@unused" }],
    }
    const cell = { id: "a", position: 0, value: "SELECT @choice" }

    // When
    const notebookViewState = inlineReferencedGlobals(
      { cells: [cell], settings: { variables: [choice] } },
      globals,
    )
    const { settings } = importBuffer({ notebookViewState }).notebookViewState!
    const parameter = variablesParameterFor(
      cell.value,
      buildDeclareEntries(settings!),
    )

    // Then
    expect(settings?.variables?.map(({ name }) => name)).toEqual([
      "base",
      "rate",
      "future",
      "fallback",
      "choice",
    ])
    expect(parameter?.text).toBe(
      "@base := 7\n, @rate := @base\n, @future := 3\n, @fallback := 0\n, @choice := @Rate",
    )
  })
})

describe("importNotebookVariables", () => {
  const venue = { name: "venue", kind: "text", value: "'LSE'" }
  const side = { name: "side", kind: "text", value: "'BUY'" }
  const pair = { name: "pair", kind: "expression", value: "'EURUSD'" }

  it("reuses a console global with the same name and kind and keeps the rest as notebook variables", () => {
    // Given
    const globals = [
      { name: "venue", kind: "text" as const, value: "'NYSE'" },
      { name: "side", kind: "expression" as const, value: "'SELL'" },
    ]

    // When
    const result = importNotebookVariables(
      { globals: [venue, side], variables: [pair] },
      globals,
    )

    // Then
    expect(result.variables.map((v) => v.name)).toEqual(["side", "pair"])
    expect(result.reusedGlobals).toEqual(["venue"])
    expect(result.localizedGlobals).toEqual(["side"])
    expect(result.dropped).toEqual([])
  })

  it("reuses a console global whose name differs only by case", () => {
    // Given
    const globals = [{ name: "venue", kind: "text" as const, value: "'NYSE'" }]

    // When
    const result = importNotebookVariables(
      { globals: [{ ...venue, name: "Venue" }], variables: [pair] },
      globals,
    )

    // Then
    expect(result.variables.map((v) => v.name)).toEqual(["pair"])
    expect(result.reusedGlobals).toEqual(["Venue"])
    expect(result.localizedGlobals).toEqual([])
  })

  it("keeps the notebook's own variable of a name, and says when a global has it too", () => {
    // Given a file whose notebook has its own @venue beside the global one
    const own = { ...venue, value: "'XPAR'" }
    const file = { globals: [venue, side], variables: [own] }

    // When it is imported where neither global exists, then there is one
    // @venue, the one its cells read
    const alone = importNotebookVariables(file, [])
    expect(alone.variables).toEqual([side, own])
    expect(alone.localizedGlobals).toEqual(["side"])
    expect(alone.sharedNames).toEqual([])

    // And where one does, the import names it
    const beside = importNotebookVariables(file, [
      { name: "Venue", kind: "expression", value: "'NYSE'" },
    ])
    expect(beside.variables).toEqual([side, own])
    expect(beside.sharedNames).toEqual(["venue"])
  })

  it.each([
    ...TYPE_OPTIONS.map(({ value, label }) => {
      const derived = normalizeVariable(
        withVariableType(expressions({ derived: "@BASE + 1" })[0], value),
      )!
      if (derived.kind === "list")
        derived.source = { type: "query", query: "SELECT @base" }
      return { label, derived }
    }),
    {
      label: "an unselected option",
      derived: {
        ...createListVariable("derived"),
        source: { type: "custom" as const, entries: "1, @base AS other" },
        selected: [{ value: "1", label: "One" }],
      },
    },
  ])("refuses to discard an earlier global input of $label", ({ derived }) => {
    // Given a global that reads @base before the notebook shadows it
    const globals = expressions({ base: "1" })
    const local = expressions({ Base: "2", after: "@base" })
    const notebookViewState = inlineReferencedGlobals(
      {
        cells: [{ id: "a", position: 0, value: "SELECT @derived" }],
        settings: { variables: local },
      },
      [...globals, derived],
    )

    // When the recipient has no matching global, the import must not write a broken notebook
    expect(() => importBuffer({ notebookViewState })).toThrow(
      "@derived needs global @base",
    )

    // Then a matching global still allows import, and later reads see the local
    expect(
      sanitizeBuffer({ notebookViewState }, globals).buffer.notebookViewState
        ?.settings?.variables,
    ).toEqual([derived, ...local])
  })

  it.each([
    ["no variable list", {}],
    // The Variables dialog stores one, also when it only changes globals.
    ["an empty variable list", { variables: [] }],
  ])("recognizes a notebook with %s that only uses globals", (_, settings) => {
    // Given a notebook without variables, whose export carries a global
    const stored = {
      label: "Trades",
      value: "",
      position: 0,
      notebookViewState: {
        cells: [{ id: "a", position: 0, value: "select @venue" }],
        settings,
      },
    }
    const globals = [{ name: "venue", kind: "text" as const, value: "'LSE'" }]
    const exported = {
      ...stored,
      notebookViewState: {
        ...stored.notebookViewState,
        settings: { globals },
      },
    }

    // When it is imported again where that global exists
    const { buffer } = sanitizeBuffer(exported, globals)

    // Then it is recognized as the same notebook
    expect(createBufferContentKey(buffer)).toEqual(
      createBufferContentKey(sanitizeBuffer(stored, globals).buffer),
    )
  })

  it("reports the entries it cannot read", () => {
    // When
    const result = importNotebookVariables(
      {
        globals: [{ name: "bad", kind: "list", source: { type: "query" } }],
        variables: [pair, { kind: "text" }, 42],
      },
      [],
    )

    // Then
    expect(result.variables.map((v) => v.name)).toEqual(["pair"])
    expect(result.dropped).toEqual(["bad", "unnamed", "unnamed"])
  })

  it("still reads an older file that inlined globals into the notebook variables", () => {
    // When
    const result = importNotebookVariables({ variables: [venue, pair] }, [
      { name: "venue", kind: "text" as const, value: "'NYSE'" },
    ])

    // Then
    expect(result.variables.map((v) => v.name)).toEqual(["venue", "pair"])
    expect(result.reusedGlobals).toEqual([])
  })
})
