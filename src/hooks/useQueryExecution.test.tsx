// @vitest-environment jsdom
import React from "react"
import { beforeEach, describe, it, expect, vi } from "vitest"
import { renderComponent } from "../test/component"
import type { NotebookVariable } from "../store/notebook"
import { executeSingleRaw } from "../utils/executeSingleRaw"
import { useQueryExecution } from "./useQueryExecution"
import { setDefaultQueryTimeoutMs } from "../utils/queryTimeout"

vi.mock("../utils/executeSingleRaw", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/executeSingleRaw")>()),
  executeSingleRaw: vi.fn(),
}))

let variables: NotebookVariable[] = []
const probe: {
  executorForRun?: ReturnType<typeof useQueryExecution>["executorForRun"]
} = {}

const Probe = () => {
  probe.executorForRun = useQueryExecution(() => variables).executorForRun
  return null
}

const sentVariables = () =>
  vi.mocked(executeSingleRaw).mock.calls.map((call) => call[2])

beforeEach(() => {
  vi.mocked(executeSingleRaw).mockClear()
})

describe("useQueryExecution", () => {
  it("captures the editor timeout for each notebook run and refresh", async () => {
    // Given a run started after changing the editor timeout
    renderComponent(<Probe />)
    setDefaultQueryTimeoutMs(90_000)
    const run = probe.executorForRun?.()

    // When the default changes before the next refresh, then resets
    setDefaultQueryTimeoutMs(300_000)
    const refresh = probe.executorForRun?.()
    setDefaultQueryTimeoutMs(undefined)
    await run?.("SELECT 1")
    await refresh?.("SELECT 1", undefined, undefined, { background: true })
    await probe.executorForRun?.()("SELECT 1")

    // Then each request uses its own run's default, not the latest setting
    const options = vi
      .mocked(executeSingleRaw)
      .mock.calls.map((call) => call[5])
    expect(options.map((option) => option?.statementTimeoutMs)).toEqual([
      90_000,
      300_000,
      undefined,
    ])
    expect(options[1]?.background).toBe(true)
  })

  it("sends variables added after the last render", async () => {
    // Given a hook rendered while the notebook had no variables
    variables = []
    renderComponent(<Probe />)

    // When a paste adds a variable and runs the cell before the next render
    variables = [{ name: "x", value: "1" }]
    await probe.executorForRun?.()("SELECT @x")

    // Then the query is sent with the new variable
    expect(sentVariables()).toEqual([[{ name: "x", value: "1" }]])
  })

  it("sends every statement of a run with the variables read at its start", async () => {
    // Given a run started while x = 1
    variables = [{ name: "x", value: "1" }]
    renderComponent(<Probe />)
    const executeSingle = probe.executorForRun?.()
    await executeSingle?.("SELECT @x AS a")

    // When x changes to 2 before the run's next statement is sent
    variables = [{ name: "x", value: "2" }]
    await executeSingle?.("SELECT @x AS b")

    // Then both statements are sent with x = 1, and the next run with x = 2
    await probe.executorForRun?.()("SELECT @x AS c")
    expect(sentVariables()).toEqual([
      [{ name: "x", value: "1" }],
      [{ name: "x", value: "1" }],
      [{ name: "x", value: "2" }],
    ])
  })
})
