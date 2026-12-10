import { expect, it } from "vitest"
import atlas from "world-atlas/countries-110m.json"
import {
  countries,
  countryMatchMessage,
  findCountry,
  matchCountryValues,
  searchCountries,
} from "./mapCountries"

it("lists exactly the regions drawn by the bundled world map", () => {
  // Given the atlas used by ECharts, when comparing its regions to the directory
  const names = atlas.objects.countries.geometries.map((g) => g.properties.name)
  // Then every searchable entry has a polygon, including regions without ISO codes
  expect(countries.map((c) => c.mapName).sort()).toEqual(names.sort())
  for (const country of countries) {
    for (const key of country.keys) expect(findCountry(key)).toBe(country)
  }
})

it("searches future values by accepted name or code and counts distinct unmatched inputs", () => {
  // Given codes, an old name, an unsupported ISO country, repeated and empty values
  const rows = [
    ["TR"],
    ["Türkiye"],
    [" turkey "],
    [" xx "],
    [" xx "],
    ["AD"],
    [null],
  ]
  // When checking a result and searching the supported directory
  const matches = matchCountryValues(rows, 0)
  // Then the country directory resolves both names and both letter codes
  expect(matches.matched).toBe(3)
  expect(matches.unmatched).toEqual([" xx ", "AD", null])
  expect(searchCountries("turk").map((c) => c.mapName)).toContain("Turkey")
  expect(findCountry("tur")).toBe(findCountry("Türkiye"))
  expect(findCountry("United States")?.mapName).toBe("United States of America")
  expect(findCountry("North")).toBeUndefined()
})

it.each([10, 11])(
  "lists the first ten distinct unmatched values out of %i",
  (count) => {
    const values = "ABCDEFGHIJK".slice(0, count).split("")
    const matches = matchCountryValues(
      [["DE"], ["A"], ...values.map((value) => [value])],
      0,
    )
    const list = '"A", "B", "C", "D", "E", "F", "G", "H", "I", "J"'
    expect(countryMatchMessage(matches)).toBe(
      `${count} of ${count + 1} distinct values couldn’t be mapped: ${list}${count === 11 ? ", ..." : "."}`,
    )
  },
)
