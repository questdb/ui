import { describe, it, expect } from "vitest"
import { aiTools, bridgeTools } from "./tools"

type SchemaNode = {
  type?: unknown
  properties?: Record<string, SchemaNode>
  required?: string[]
  additionalProperties?: unknown
  items?: SchemaNode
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

// A chat agent lists the tools the console sends the bridge in its hello. No
// AI Assistant tool needs what only an API model's answer has: suggest_query
// goes to the chat agent's answer. An agent may leave out the settings an API
// model must send as null, so the two differ in `required` only.
const withoutRequired = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(withoutRequired)
  if (node === null || typeof node !== "object") return node
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== "required")
      .map(([key, value]) => [key, withoutRequired(value)]),
  )
}

describe("the tools the console offers chat agents", () => {
  it.each(aiTools.map(({ name }) => name))(
    "include the AI Assistant's %s",
    (name) => {
      // Given the AI Assistant's tool
      const tool = aiTools.find((t) => t.name === name)

      // When chat agents list their tools
      const offered = bridgeTools.find((t) => t.name === name)

      // Then they get it with the parameters the AI Assistant has
      expect(withoutRequired(offered)).toEqual(withoutRequired(tool))
    },
  )
})
