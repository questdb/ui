import { describe, it, expect } from "vitest"
import { toolInputValidator } from "../../test/toolSchema"
import { ALL_DEFINITIONS, aiTools, mcpTools } from "./tools"

type SchemaNode = {
  type?: unknown
  properties?: Record<string, SchemaNode>
  required?: string[]
  additionalProperties?: unknown
  items?: SchemaNode
  anyOf?: SchemaNode[]
  oneOf?: SchemaNode[]
  allOf?: SchemaNode[]
}

const isObjectNode = (node: SchemaNode): boolean =>
  node.type === "object" ||
  (Array.isArray(node.type) && node.type.includes("object"))

const collectViolations = (
  path: string,
  node: SchemaNode | undefined,
  out: string[],
): void => {
  if (!node || typeof node !== "object") return

  if (isObjectNode(node) && node.properties) {
    const props = Object.keys(node.properties)
    const required = node.required ?? []
    const missing = props.filter((p) => !required.includes(p))
    if (missing.length > 0) {
      out.push(`${path}: required missing [${missing.join(", ")}]`)
    }
    if (node.additionalProperties !== false) {
      out.push(`${path}: additionalProperties is not false`)
    }
  }

  if (node.items) collectViolations(`${path}.items`, node.items, out)
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    node[keyword]?.forEach((branch, i) =>
      collectViolations(`${path}.${keyword}[${i}]`, branch, out),
    )
  }
  for (const key of Object.keys(node.properties ?? {})) {
    collectViolations(`${path}.${key}`, node.properties![key], out)
  }
}

describe("AI tool schemas satisfy OpenAI strict mode", () => {
  it("every object node lists all properties in required and forbids extras", () => {
    const violations: string[] = []
    for (const tool of aiTools) {
      collectViolations(tool.name, tool.inputSchema as SchemaNode, violations)
    }
    expect(violations).toEqual([])
  })
})

describe("tool input schemas", () => {
  it.each(ALL_DEFINITIONS.map((tool) => tool.name))(
    "%s compiles under strict JSON Schema validation",
    (name) => {
      // Strict mode throws on any keyword the validator does not implement, so
      // tests that validate inputs against these schemas never skip a rule.
      expect(() => toolInputValidator(name)).not.toThrow()
    },
  )
})

describe("tool descriptions", () => {
  it.each([
    { agent: "the assistant", tools: aiTools },
    { agent: "an MCP client", tools: mcpTools },
  ])("tell $agent only of tools it has", ({ tools }) => {
    // Given the tools of the other agents
    const offered = tools.map(({ name }) => name)
    const lacking = ALL_DEFINITIONS.filter(
      ({ name }) => !offered.includes(name),
    )

    // When they are looked for in what this one reads
    const wrong = tools.flatMap(({ name, description }) =>
      lacking
        .filter((other) => new RegExp(`\\b${other.name}\\b`).test(description))
        .map((other) => `${name} names ${other.name}`),
    )

    // Then none is there
    expect(wrong).toEqual([])
  })
})
