export const parameterRows = (
  completelyOff: boolean | string = false,
  prefix = "sys.",
  telemetryEnabled: boolean | string = true,
) => [
  { property_path: "cairo.system.table.prefix", value: prefix },
  {
    property_path: "telemetry.disable.completely",
    value: String(completelyOff),
  },
  {
    property_path: "telemetry.enabled",
    value: String(telemetryEnabled),
  },
  { property_path: "cairo.sql.copy.root", value: "import" },
]

export const parameterResponse = (
  completelyOff: boolean | string = false,
  prefix = "sys.",
  telemetryEnabled: boolean | string = true,
) => {
  const dataset = parameterRows(completelyOff, prefix, telemetryEnabled).map(
    ({ property_path, value }) => [property_path, value],
  )
  return Response.json({
    columns: ["property_path", "value"].map((name) => ({
      name,
      type: "STRING",
    })),
    dataset,
    count: dataset.length,
  })
}
