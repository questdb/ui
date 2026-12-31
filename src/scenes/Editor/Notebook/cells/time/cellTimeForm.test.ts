import { describe, expect, it } from "vitest"
import {
  cellTimeFormSchema,
  cellTimeFormValues,
  cellTimeFromForm,
  isCellTimeFormDirty,
  previewEntries,
  type CellTimeFormValues,
} from "./cellTimeForm"

const values = (
  overrides: Partial<CellTimeFormValues> = {},
): CellTimeFormValues => ({
  dateFrom: "",
  dateTo: "",
  shift: "",
  ...overrides,
})

const validate = (input: CellTimeFormValues) =>
  cellTimeFormSchema
    .validate(input, { abortEarly: false })
    .error?.details.map((detail) => detail.path.join(".")) ?? []

describe("cellTimeFormSchema", () => {
  it("accepts an empty override with a shift, and rejects a half-filled range", () => {
    // Given
    const shiftOnly = values({ shift: "-1d" })
    const halfRange = values({ dateFrom: "now-1h" })

    // When / Then
    expect(validate(shiftOnly)).toEqual([])
    expect(validate(halfRange)).toEqual(["dateTo"])
  })

  it("rejects a shift without a sign or with an unknown unit", () => {
    // Given
    const unsigned = values({ shift: "1d" })
    const badUnit = values({ shift: "-1q" })

    // When / Then
    expect(validate(unsigned)).toEqual(["shift"])
    expect(validate(badUnit)).toEqual(["shift"])
  })
})

describe("cellTimeFromForm", () => {
  it("keeps adjacent microseconds through UTC conversion, Apply and reopen", () => {
    // Given
    const draft = values({
      dateFrom: "2026-01-02T00:15:00.123455+05:45",
      dateTo: "2026-01-01 18:30:00.123456",
      shift: "-1h",
    })

    // When
    const reopened = cellTimeFormValues(cellTimeFromForm(draft))

    // Then
    expect(validate(draft)).toEqual([])
    expect(reopened.dateFrom).toBe("2026-01-01T18:30:00.123455Z")
    expect(reopened.dateTo).toBe("2026-01-01T18:30:00.123456Z")
    for (const input of [draft, reopened]) {
      expect(
        previewEntries(undefined, input).map(({ value }) => value),
      ).toEqual([
        "dateadd('h', -1, '2026-01-01T18:30:00.123456Z'::timestamp)",
        "dateadd('h', -1, '2026-01-01T18:30:00.123455Z'::timestamp)",
        "interval(@timeFrom, @timeTo)",
      ])
    }
  })

  it("stores a shift-only override cleanly", () => {
    // Given
    const shifted = values({ shift: "+2h" })

    // When
    const cell = cellTimeFromForm(shifted)

    // Then
    expect(cell).toEqual({
      timeRange: undefined,
      timeShift: "+2h",
    })
  })

  it("stores an ISO bound for an absolute date and leaves relative tokens alone", () => {
    // Given
    const mixed = values({ dateFrom: "2025-01-01 10:00:00", dateTo: "now" })

    // When
    const cell = cellTimeFromForm(mixed)

    // Then
    expect(cell.timeRange?.from).toMatch(/^2025-01-01T10:00:00/)
    expect(cell.timeRange?.to).toBe("now")
    expect(cell.timeShift).toBeUndefined()
  })
})

describe("previewEntries", () => {
  it("shows the notebook range shifted while the override fields are empty", () => {
    // Given
    const draft = values({ shift: "-1d" })

    // When
    const entries = previewEntries({ from: "now-15m", to: "now" }, draft)

    // Then
    expect(entries.map((entry) => entry.value)).toEqual([
      "dateadd('d', -1, now())",
      "dateadd('m', -15, @timeTo)",
      "interval(@timeFrom, @timeTo)",
    ])
  })

  it("ignores an invalid shift while the user is still typing", () => {
    // Given
    const draft = values({ dateFrom: "now-1h", dateTo: "now", shift: "-" })

    // When
    const entries = previewEntries(undefined, draft)

    // Then
    expect(entries[0].value).toBe("now()")
  })
})

describe("isCellTimeFormDirty", () => {
  it("tracks canonical changes and dirty invalid drafts while ignoring equivalent UTC formats", () => {
    // Given
    const empty = values()
    const storedRange = values({
      dateFrom: "2026-01-01T10:00:00.000Z",
      dateTo: "2026-01-01T11:00:00.000Z",
    })
    const storedDay = values({
      dateFrom: "2026-01-01T00:00:00.000Z",
      dateTo: "2026-01-01T23:59:59.999999Z",
    })

    // When / Then: equivalent UTC formats are not dirty
    expect(
      isCellTimeFormDirty(
        values({
          dateFrom: "2026-01-01 10:00:00",
          dateTo: "2026-01-01 11:00:00",
        }),
        storedRange,
      ),
    ).toBe(false)
    expect(
      isCellTimeFormDirty(
        values({
          dateFrom: "2026-01-01 00:00:00",
          dateTo: "2026-01-01 23:59:59.999999",
        }),
        storedDay,
      ),
    ).toBe(false)

    // While invalid edits stay dirty so Apply can surface schema validation errors
    expect(isCellTimeFormDirty(values({ dateFrom: "now-1h" }), empty)).toBe(
      true,
    )
    expect(
      isCellTimeFormDirty(
        values({ dateFrom: "not-a-date", dateTo: "now" }),
        empty,
      ),
    ).toBe(true)
    expect(isCellTimeFormDirty(values({ shift: "1d" }), empty)).toBe(true)

    // And genuine valid changes are dirty
    expect(
      isCellTimeFormDirty(
        { ...storedRange, dateFrom: "2026-01-01 09:00:00" },
        storedRange,
      ),
    ).toBe(true)
    expect(isCellTimeFormDirty(empty, storedRange)).toBe(true)
  })
})
