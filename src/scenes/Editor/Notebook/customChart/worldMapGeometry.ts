import { geoEquirectangular } from "d3-geo"
import { geoProject } from "d3-geo-projection"
import { feature } from "topojson-client"
import type { GeometryCollection, Topology } from "topojson-specification"
import atlas from "world-atlas/countries-110m.json"

export function worldMapGeometry() {
  const topology = atlas as unknown as Topology<{
    countries: GeometryCollection
  }>
  const world = feature(topology, topology.objects.countries)
  // Keep coordinates in degrees. D3 cuts spherical rings at ±180° and
  // groups the resulting islands and holes before ECharts draws straight edges.
  const projection = geoEquirectangular()
    .scale(180 / Math.PI)
    .translate([0, 0])
    .precision(0)
  for (const country of world.features) {
    const geometry = country.geometry
    if (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon")
      continue
    const polygons =
      geometry.type === "Polygon"
        ? [geometry.coordinates]
        : geometry.coordinates
    const crossesDateline = polygons.some((polygon) =>
      polygon.some((ring) =>
        ring.some(([lon], i) => i > 0 && Math.abs(lon - ring[i - 1][0]) > 180),
      ),
    )
    if (!crossesDateline) continue
    const clipped = geoProject(geometry, projection)
    // D3's projected y increases southwards. The registered resource uses latitude.
    const pieces =
      clipped.type === "Polygon" ? [clipped.coordinates] : clipped.coordinates
    for (const polygon of pieces) {
      for (const ring of polygon) {
        for (const point of ring) point[1] = -point[1]
      }
    }
    country.geometry = clipped
  }
  return world
}
