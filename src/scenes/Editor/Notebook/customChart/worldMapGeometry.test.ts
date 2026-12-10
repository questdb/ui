import { expect, it } from "vitest"
import { echarts } from "../CellChart/echartsSetup"
import { ensureMaps } from "./maps"

it("keeps the atlas coastlines on both sides of the dateline without bands across other countries", async () => {
  // Given the same world resource as the country map and the point basemap
  await ensureMaps(["world"])
  const map = echarts.getMap("world") as {
    geoJSON: Parameters<typeof echarts.parseGeoJSON>[0]
  }
  const regions = echarts.parseGeoJSON(map.geoJSON, "name")
  const contains = (name: string, lon: number, lat: number) =>
    regions.find((r) => r.name === name)!.contain([lon, lat])
  // Then Siberia and Chukotka are Russian land, Alaska and Greenland are outside Russia
  expect(contains("Russia", 170, 66)).toBe(true)
  expect(contains("Russia", -176, 66)).toBe(true)
  expect(contains("Russia", -150, 66)).toBe(false)
  expect(contains("Russia", -42, 66)).toBe(false)
  // Fiji has land near the dateline, not across the Atlantic. Lesotho is a hole in South Africa.
  expect(contains("Fiji", 0, -16.3)).toBe(false)
  expect(contains("South Africa", 28.2, -29.5)).toBe(false)
  expect(contains("South Africa", 25, -30)).toBe(true)
})
