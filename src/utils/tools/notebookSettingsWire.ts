import definitions from "../../consts/shared-definitions.json"

type Schema = {
  $ref?: string
  type?: string | string[]
  properties?: Record<string, Schema>
  items?: Schema
  anyOf?: Schema[]
  required?: string[]
}

const applySchema = definitions.find(
  ({ name }) => name === "apply_notebook_state",
)!.inputSchema as unknown as Schema
const settings = applySchema.properties!.cells.items!.properties!

const resolve = (schema: Schema): Schema =>
  schema.$ref
    ? (schema.$ref
        .slice(2)
        .split("/")
        .reduce<unknown>(
          (node, key) =>
            (node as Record<string, unknown>)[
              key.replace(/~1/g, "/").replace(/~0/g, "~")
            ],
          applySchema,
        ) as Schema)
    : schema

// Tool writes require nullable fields even when unused. Use their schema to
// complete readbacks, while the saved config and prompt context stay sparse.
const complete = (schema: Schema, value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value
  schema = resolve(schema)
  if (Array.isArray(value)) {
    const { items } = schema
    return items ? value.map((item) => complete(items, item)) : value
  }
  const record = value as Record<string, unknown>
  const branch =
    schema.anyOf?.find(
      ({ properties }) =>
        properties && Object.keys(record).every((key) => key in properties),
    ) ?? schema
  const completed = { ...record }
  for (const [key, field] of Object.entries(branch.properties ?? {})) {
    if (record[key] !== undefined) completed[key] = complete(field, record[key])
    else if (
      branch.required?.includes(key) &&
      resolve(field).type?.includes("null")
    )
      completed[key] = null
  }
  return completed
}

export const writableSetting = <T>(
  key: "chart_config" | "highlight_config",
  value: T,
): T => complete(settings[key], value) as T
