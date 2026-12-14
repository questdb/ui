import { NotebookToolError } from "../notebooks/notebookToolError"
import { inputSchemaOf } from "./tools"
import { maxOf } from "../values"

// Checks a tool call's arguments against the tool's declared input schema,
// before any handler reads them: the console agent's providers do not all
// enforce the schema, and the MCP bridge forwards whatever the client sent.
// Enforces every keyword shared-definitions.json uses, and only those.

type ArgumentType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "array"
  | "object"
  | "null"

type ArgumentSchema = {
  type?: ArgumentType | ArgumentType[]
  enum?: unknown[]
  anyOf?: ArgumentSchema[]
  properties?: Record<string, ArgumentSchema>
  required?: string[]
  items?: ArgumentSchema
  minimum?: number
  exclusiveMinimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  pattern?: string
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const typesOf = (schema: ArgumentSchema): ArgumentType[] => {
  if (schema.type === undefined) return []
  return Array.isArray(schema.type) ? schema.type : [schema.type]
}

const hasType = (type: ArgumentType, value: unknown): boolean => {
  switch (type) {
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return Number.isInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "array":
      return Array.isArray(value)
    case "object":
      return isPlainObject(value)
    case "null":
      return value === null
  }
}

const admitsTypeOf = (schema: ArgumentSchema, value: unknown): boolean => {
  const types = typesOf(schema)
  return types.length === 0 || types.some((type) => hasType(type, value))
}

const bounds = (min: number | undefined, max: number | undefined): string => {
  if (min !== undefined && max !== undefined) return ` from ${min} to ${max}`
  if (min !== undefined) return ` of at least ${min}`
  if (max !== undefined) return ` of at most ${max}`
  return ""
}

const lengthBounds = (
  min: number | undefined,
  max: number | undefined,
): string => {
  if (min !== undefined && max !== undefined) {
    return ` of ${min} to ${max} characters`
  }
  if (min !== undefined) return ` of at least ${min} characters`
  if (max !== undefined) return ` of at most ${max} characters`
  return ""
}

const describeType = (type: ArgumentType, schema: ArgumentSchema): string => {
  switch (type) {
    case "number":
      return `a number${bounds(schema.minimum, schema.maximum)}${schema.exclusiveMinimum === undefined ? "" : ` greater than ${schema.exclusiveMinimum}`}`
    case "integer":
      return `an integer${bounds(schema.minimum, schema.maximum)}`
    case "string":
      return `a string${lengthBounds(schema.minLength, schema.maxLength)}${
        schema.pattern !== undefined ? ` matching ${schema.pattern}` : ""
      }`
    case "boolean":
      return "a boolean"
    case "array":
      return "an array"
    case "object":
      return "an object"
    case "null":
      return "null"
  }
}

const describeSchema = (schema: ArgumentSchema): string => {
  if (schema.anyOf) return schema.anyOf.map(describeSchema).join(" or ")
  if (schema.enum) {
    return `one of ${schema.enum.map((value) => JSON.stringify(value)).join(", ")}`
  }
  return typesOf(schema)
    .map((type) => describeType(type, schema))
    .join(" or ")
}

const preview = (value: unknown): string => {
  if (Array.isArray(value)) return "an array"
  if (isPlainObject(value)) return "an object"
  if (typeof value === "string") {
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)
  }
  return String(value)
}

const mismatch = (
  schema: ArgumentSchema,
  value: unknown,
  path: string,
): string => `${path} must be ${describeSchema(schema)}; got ${preview(value)}.`

const outOfBounds = (schema: ArgumentSchema, value: unknown): boolean => {
  if (typeof value === "number") {
    return (
      (schema.minimum !== undefined && value < schema.minimum) ||
      (schema.exclusiveMinimum !== undefined &&
        value <= schema.exclusiveMinimum) ||
      (schema.maximum !== undefined && value > schema.maximum)
    )
  }
  if (typeof value === "string") {
    return (
      (schema.minLength !== undefined && value.length < schema.minLength) ||
      (schema.maxLength !== undefined && value.length > schema.maxLength) ||
      (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value))
    )
  }
  return false
}

function problemWith(
  schema: ArgumentSchema,
  value: unknown,
  path: string,
): string | null {
  if (schema.anyOf) {
    // A field declared by just one branch (e.g. a legacy Events mapping)
    // selects that shape without rejecting unknown bridge extensions.
    const candidates = schema.anyOf.filter((branch) =>
      admitsTypeOf(branch, value),
    )
    const score = (branch: ArgumentSchema) =>
      isPlainObject(value)
        ? Object.keys(value).filter((key) =>
            Object.hasOwn(branch.properties ?? {}, key),
          ).length
        : 0
    const max = maxOf(candidates.map(score))
    let nested: string | undefined
    for (const branch of candidates) {
      if (score(branch) !== max) continue
      const problem = problemWith(branch, value, path)
      if (problem === null) return null
      if (!problem.startsWith(`${path} `)) nested ??= problem
    }
    return nested ?? mismatch(schema, value, path)
  }
  if (
    !admitsTypeOf(schema, value) ||
    (schema.enum !== undefined && !schema.enum.includes(value)) ||
    outOfBounds(schema, value)
  ) {
    return mismatch(schema, value, path)
  }
  if (Array.isArray(value) && schema.items) {
    for (let index = 0; index < value.length; index += 1) {
      const problem = problemWith(
        schema.items,
        value[index],
        `${path}[${index}]`,
      )
      if (problem !== null) return problem
    }
  }
  if (isPlainObject(value) && schema.properties) {
    return objectProblem(schema, value, path)
  }
  return null
}

// An argument whose schema takes null may be left out: strict-mode schemas
// list every argument as required and mark the optional ones nullable, and
// the tool descriptions document null/omitted alike. An argument the schema
// does not declare is ignored, so a bridge whose catalog still sends one keeps
// working.
function objectProblem(
  schema: ArgumentSchema,
  args: Record<string, unknown>,
  prefix: string,
): string | null {
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const path = prefix === "" ? name : `${prefix}.${name}`
    const value = Object.prototype.hasOwnProperty.call(args, name)
      ? args[name]
      : undefined
    if (value === undefined) {
      if (
        schema.required?.includes(name) &&
        problemWith(property, null, path) !== null
      ) {
        return `${path} is required: ${describeSchema(property)}.`
      }
      continue
    }
    const problem = problemWith(property, value, path)
    if (problem !== null) return problem
  }
  return null
}

// The validation error for a call whose arguments the tool's schema refuses,
// or null when they fit it (or the tool is unknown: dispatch answers that).
export const toolArgumentsError = (
  toolName: string,
  args: unknown,
): NotebookToolError | null => {
  const schema = inputSchemaOf(toolName) as ArgumentSchema | undefined
  if (!schema) return null
  const value = args ?? {}
  const problem = isPlainObject(value)
    ? objectProblem(schema, value, "")
    : `arguments must be an object of the tool's parameters; got ${preview(value)}.`
  return problem === null ? null : new NotebookToolError("validation", problem)
}
