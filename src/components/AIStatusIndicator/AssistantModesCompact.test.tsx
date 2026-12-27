// @vitest-environment jsdom
import React from "react"
import { act, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../test/component"
import {
  AIOperationStatus,
  type OperationHistory,
  type StatusEntry,
} from "../../providers/AIStatusProvider"
import { AssistantMessageContent } from "../../scenes/Editor/AIChatWindow/AssistantMessageContent"
import { AssistantModes } from "./AssistantModes"
import { AssistantModesCompact } from "./AssistantModesCompact"

const { copyToClipboard } = vi.hoisted(() => ({
  copyToClipboard: vi.fn(() => Promise.resolve()),
}))
vi.mock("../../utils/copyToClipboard", () => ({ copyToClipboard }))

const failedTableLookup: OperationHistory = [
  { type: AIOperationStatus.Processing, timestamp: 1 },
  {
    type: AIOperationStatus.InvestigatingTable,
    args: {
      name: "trades",
      tableOpType: "details",
      failed: "Table details not found",
    },
    timestamp: 2,
  },
  { type: AIOperationStatus.RetrievingTables, timestamp: 3 },
]

const stepState = (hook: string) =>
  document
    .querySelector(`[data-hook="${hook}"] [data-state]`)
    ?.getAttribute("data-state")

describe("AssistantModesCompact", () => {
  it("shows a failed step as failed, with its reason, even while it is the latest", () => {
    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={[
          ...failedTableLookup.slice(0, 2),
          {
            type: AIOperationStatus.RetrievingTables,
            args: { failed: "Schema access is not granted" },
            timestamp: 3,
          },
        ]}
        status={AIOperationStatus.RetrievingTables}
        isLive
      />,
    )

    // Then
    expect(
      screen.getByText("Reviewing tables failed: Schema access is not granted"),
    ).toBeVisible()
    expect(stepState("assistant-mode-reviewing-tables")).toBe("failed")
  })

  it("shows a cancelled cell run as unfinished, not failed or successful", () => {
    // Given a run cancelled while validating the cell
    const cancelled = "Cell run cancelled before it started."
    const type = AIOperationStatus.RunningCell

    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={[
          { type, args: { cellId: "c", cancelled }, timestamp: 1, endedAt: 2 },
        ]}
        status={type}
        isLive
      />,
    )

    // Then
    expect(stepState("assistant-mode-running-cell")).toBe("open")
    expect(screen.getByText(cancelled)).toBeVisible()
  })

  it("keeps a failed step's reason under the step once the answer has moved on", () => {
    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={failedTableLookup}
        status={AIOperationStatus.RetrievingTables}
        isLive
      />,
    )

    // Then
    expect(
      screen.getByText("Table details not found", { exact: false }),
    ).toBeInTheDocument()
    expect(stepState("assistant-mode-investigating-table")).toBe("failed")
    expect(stepState("assistant-mode-reviewing-tables")).toBe("running")
  })

  it("shows a plan as done only once every item is", () => {
    // Given
    const plan = (status: string) => [
      { type: AIOperationStatus.Processing, timestamp: 1 },
      {
        type: AIOperationStatus.Planning,
        args: {
          plan: [
            { content: "Read the schema", status: "completed" },
            { content: "Write the query", status },
          ],
          callId: "plan",
        },
        timestamp: 2,
        endedAt: 2,
      },
      {
        type: AIOperationStatus.UsingAgentTools,
        args: { name: "ls" },
        timestamp: 3,
      },
    ]

    // When the agent still works on it
    const { rerender } = renderComponent(
      <AssistantModesCompact
        operationHistory={plan("in_progress")}
        status={AIOperationStatus.UsingAgentTools}
        isLive
      />,
    )

    // Then
    expect(stepState("assistant-mode-plan")).toBe("running")
    expect(screen.getByText("1/2")).toBeVisible()

    // When the answer ends with an item open, and when every item is done
    rerender(
      <AssistantModesCompact
        operationHistory={plan("pending")}
        status={null}
        isLive={false}
      />,
    )
    expect(stepState("assistant-mode-plan")).toBe("open")
    rerender(
      <AssistantModesCompact
        operationHistory={plan("completed")}
        status={null}
        isLive={false}
      />,
    )
    expect(stepState("assistant-mode-plan")).toBe("done")
  })

  it("keeps a plan the user collapsed closed at each new step, while another step they opened closes", async () => {
    // Given a live answer with a plan
    const steps: OperationHistory = [
      { type: AIOperationStatus.Thinking, content: "Hm", timestamp: 1 },
      {
        type: AIOperationStatus.Planning,
        args: {
          plan: [{ content: "Read the schema", status: "in_progress" }],
          callId: "plan",
        },
        timestamp: 2,
        endedAt: 2,
      },
      {
        type: AIOperationStatus.UsingAgentTools,
        args: { name: "ls", callId: "c1" },
        timestamp: 3,
        endedAt: 4,
      },
      {
        type: AIOperationStatus.InvestigatingTable,
        args: { name: "trades", callId: "c2" },
        timestamp: 5,
      },
    ]
    const answer = (count: number, isLive = true) => (
      <AssistantModesCompact
        operationHistory={steps.slice(0, count)}
        status={isLive ? steps[count - 1].type : null}
        isLive={isLive}
      />
    )
    const header = (name: RegExp) => screen.getByRole("button", { name })
    const openSteps = () =>
      [/Thinking/, /Plan/, /Using agent tools/i, /Investigating table/i].map(
        (name) =>
          screen.queryByRole("button", { name, expanded: true }) !== null,
      )
    const { rerender } = renderComponent(answer(2))
    expect(openSteps()).toEqual([false, true, false, false])

    // When the user closes the plan and opens the thoughts
    await userEvent.click(header(/Plan/))
    await userEvent.click(header(/Thinking/))
    expect(openSteps()).toEqual([true, false, false, false])

    // Then each new step opens alone
    rerender(answer(3))
    expect(openSteps()).toEqual([false, false, true, false])
    rerender(answer(4))
    expect(openSteps()).toEqual([false, false, false, true])

    // And a plan the user opened again stays open until the answer ends
    await userEvent.click(header(/Plan/))
    expect(openSteps()).toEqual([false, true, false, true])
    rerender(answer(4, false))
    expect(openSteps()).toEqual([false, false, false, false])
  })

  it("opens a saved answer that holds a step without a type, as an earlier build saved a tool it did not have", () => {
    // Given the steps saved after the model called a tool named "constructor"
    const saved = [
      { type: AIOperationStatus.Processing, timestamp: 1 },
      {
        args: { failed: "Unknown tool: constructor" },
        timestamp: 2,
        endedAt: 2,
      },
      { type: AIOperationStatus.RetrievingTables, timestamp: 3, endedAt: 4 },
    ] as OperationHistory

    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={saved}
        status={null}
        isLive={false}
      />,
    )

    // Then the steps it can name show, and the one it cannot does not
    expect(stepState("assistant-mode-processing-request")).toBe("done")
    expect(stepState("assistant-mode-reviewing-tables")).toBe("done")
    expect(screen.queryByText(/Unknown tool/)).not.toBeInTheDocument()
  })

  it("shows how long each step's own tool took, and how long the answer worked in all", async () => {
    // Given a query that ran for 300ms, then the model worked for 9.7s
    const history: OperationHistory = [
      { type: AIOperationStatus.Processing, timestamp: 10_000 },
      {
        type: AIOperationStatus.RunningQuery,
        args: { content: "select 1" },
        content: "select 1",
        timestamp: 11_000,
        endedAt: 11_300,
      },
      { type: AIOperationStatus.Thinking, timestamp: 21_000 },
    ]

    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={history}
        status={null}
        isLive={false}
        collapsed
        endTimestamp={22_000}
      />,
    )

    // Then
    await userEvent.click(screen.getByText("Worked for 12s"))
    expect(screen.getByText("(300ms)")).toBeVisible()
  })

  it("shows an agent's command whole, line breaks and all, in a box that scrolls", () => {
    // Given
    const command = "node -e 'const p=1\nconsole.log(p)'"

    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={[
          { type: AIOperationStatus.Processing, timestamp: 1 },
          {
            type: AIOperationStatus.UsingAgentTools,
            args: { name: command, toolKind: "execute", callId: "c1" },
            timestamp: 2,
          },
        ]}
        status={AIOperationStatus.UsingAgentTools}
        isLive
      />,
    )

    // Then
    const box = document.querySelector(
      '[data-hook="assistant-mode-command"]',
    ) as HTMLElement
    expect(box.textContent).toBe(command)
    expect(getComputedStyle(box).whiteSpace).toBe("pre")
    expect(getComputedStyle(box).overflow).toBe("auto")
  })

  it("shows each validated query in the editor's font, with why it is invalid", () => {
    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={[
          {
            type: AIOperationStatus.ValidatingQuery,
            args: { content: "SELECT 1" },
            content: "SELECT 1",
            timestamp: 1,
          },
          {
            type: AIOperationStatus.ValidatingQuery,
            args: { content: "SELECT prices", failed: "unknown column" },
            content: "SELECT prices",
            timestamp: 2,
          },
        ]}
        status={AIOperationStatus.ValidatingQuery}
        isLive
      />,
    )

    // Then
    const queries = document.querySelectorAll(
      '[data-hook="assistant-mode-query"]',
    )
    expect(Array.from(queries, (query) => query.textContent)).toEqual([
      "SELECT 1",
      "SELECT prices",
    ])
    expect(screen.getByText("unknown column")).toBeInTheDocument()
    expect(stepState("assistant-mode-validating-query")).toBe("failed")
  })

  it("copies each query on its own", async () => {
    // Given two queries the assistant ran
    renderComponent(
      <AssistantModesCompact
        operationHistory={[
          {
            type: AIOperationStatus.RunningQuery,
            args: { content: "SELECT 1" },
            content: "SELECT 1",
            timestamp: 1,
          },
          {
            type: AIOperationStatus.RunningQuery,
            args: { content: "SELECT count() FROM trades" },
            content: "SELECT count() FROM trades",
            timestamp: 2,
          },
        ]}
        status={AIOperationStatus.RunningQuery}
        isLive
      />,
    )

    // When
    const [, second] = screen.getAllByRole("button", { name: "Copy query" })
    await userEvent.click(second)

    // Then
    expect(copyToClipboard).toHaveBeenCalledWith("SELECT count() FROM trades")
  })

  it("shows the collapsed header as failed, and a call without an end as not finished, when the turn fails", async () => {
    // Given a failed turn whose last tool step never ended
    const history: OperationHistory = [
      { type: AIOperationStatus.Processing, timestamp: 1_000 },
      {
        type: AIOperationStatus.UsingAgentTools,
        args: { name: "ls", callId: "c1" },
        timestamp: 2_000,
      },
    ]

    // When
    renderComponent(
      <AssistantModesCompact
        operationHistory={history}
        status={null}
        isLive={false}
        collapsed
        turnFailed
        endTimestamp={3_000}
      />,
    )

    // Then the summary shows failed, and the call has no known outcome
    const collapsedHeader = document.querySelector(
      '[data-hook="assistant-mode-processing-collapsed"]',
    ) as HTMLElement
    expect(stepState("assistant-mode-processing-collapsed")).toBe("failed")
    expect(
      within(collapsedHeader).getByRole("img", { name: "Failed" }),
    ).toBeInTheDocument()
    await userEvent.click(screen.getByText("Worked for 2s"))
    expect(stepState("assistant-mode-processing-request")).toBe("done")
    expect(stepState("assistant-mode-using-agent-tools")).toBe("open")
    expect(
      within(
        document.querySelector(
          '[data-hook="assistant-mode-processing-request"]',
        ) as HTMLElement,
      ).getByRole("img", { name: "Completed" }),
    ).toBeInTheDocument()
    expect(
      within(
        document.querySelector(
          '[data-hook="assistant-mode-using-agent-tools"]',
        ) as HTMLElement,
      ).getByRole("img", { name: "Not finished" }),
    ).toBeInTheDocument()
  })

  it("renders execute command text as a sibling of its details toggle and labels its status icon", async () => {
    // Given an execute tool step with output
    const history: OperationHistory = [
      { type: AIOperationStatus.Processing, timestamp: 1_000 },
      {
        type: AIOperationStatus.UsingAgentTools,
        args: {
          name: "cat app.log",
          toolKind: "execute",
          callId: "c1",
          output: "line 1\nline 2",
        },
        timestamp: 2_000,
        endedAt: 2_500,
      },
    ]
    const { rerender } = renderComponent(
      <AssistantModesCompact
        operationHistory={history}
        status={AIOperationStatus.UsingAgentTools}
        isLive
      />,
    )

    // Then the scrollable command box is not nested inside the toggle button
    const command = document.querySelector(
      '[data-hook="assistant-mode-command"]',
    ) as HTMLElement
    const toggle = screen.getByRole("button", {
      name: "Show what cat app.log did",
    })
    expect(toggle.contains(command)).toBe(false)

    // Clicking or selecting text in the command does not toggle details
    await userEvent.click(command)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("line 1")).not.toBeInTheDocument()

    // Clicking the sibling toggle expands the details
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText(/line 1/)).toBeVisible()

    // And the collapsed header of a reply cut off after the step says that the
    // step completed
    rerender(
      <AssistantModesCompact
        operationHistory={history}
        status={null}
        isLive={false}
        collapsed
        interrupted
        endTimestamp={3_000}
      />,
    )
    expect(
      within(
        document.querySelector(
          '[data-hook="assistant-mode-processing-collapsed"]',
        ) as HTMLElement,
      ).getByRole("img", { name: "Completed" }),
    ).toBeInTheDocument()
  })

  const tool = (
    callId: string,
    timestamp: number,
    endedAt?: number,
    outcome?: { failed: string } | { cancelled: string },
  ): StatusEntry => ({
    type: AIOperationStatus.UsingAgentTools,
    args: { name: callId, callId, ...outcome },
    timestamp,
    endedAt,
  })
  const failed = { failed: "exit status 1" }
  const cancelled = { cancelled: "Cancelled." }
  const query: StatusEntry = {
    type: AIOperationStatus.RunningQuery,
    args: { callId: "query" },
    timestamp: 20,
    endedAt: 30,
  }
  const text: StatusEntry = {
    type: AIOperationStatus.GeneratingResponse,
    timestamp: 20,
    content: "Meanwhile",
  }

  type State = "running" | "failed" | "open" | "done"

  it.each<{
    label: string
    history: OperationHistory
    turn: "live" | "completed" | "failed"
    step?: string
    state: State
    icon?: string
    duration?: string
    // The header of a block that text follows, where it differs.
    header?: { state: State; title: string }
  }>([
    {
      label: "running while a parallel call that succeeded was started later",
      history: [tool("a", 10), tool("b", 12, 15)],
      turn: "live",
      state: "running",
    },
    {
      label: "running while a parallel call that failed was started later",
      history: [tool("a", 10), tool("b", 12, 15, failed)],
      turn: "live",
      state: "running",
    },
    {
      label: "running while an earlier section's tool is",
      history: [tool("a", 10), query],
      turn: "live",
      state: "running",
    },
    {
      label: "running while text follows its tool",
      history: [tool("a", 10), text],
      turn: "live",
      state: "running",
    },
    {
      label: "failed when a call fails after a parallel one succeeded",
      history: [tool("a", 10, 40, failed), tool("b", 12, 15)],
      turn: "completed",
      state: "failed",
      icon: "Failed",
      duration: "(30ms)",
    },
    {
      label:
        "cancelled when a call is cancelled after a parallel one succeeded",
      history: [tool("a", 10, 40, cancelled), tool("b", 12, 15)],
      turn: "completed",
      state: "open",
      icon: "Cancelled",
      duration: "(30ms)",
    },
    {
      label: "completed when a retry succeeds after the failure",
      history: [tool("a", 10, 15, failed), tool("b", 15, 40)],
      turn: "completed",
      state: "done",
      icon: "Completed",
      duration: "(30ms)",
    },
    {
      label:
        "not finished when the turn fails with an earlier section's tool open",
      history: [tool("a", 10), query],
      turn: "failed",
      state: "open",
      icon: "Not finished",
      header: { state: "failed", title: "Failed after 20ms" },
    },
    {
      label: "failed when the turn fails in a thought",
      history: [{ type: AIOperationStatus.Thinking, timestamp: 10 }],
      turn: "failed",
      step: "thinking",
      state: "failed",
      icon: "Failed",
    },
    {
      label: "failed when the turn fails before its first step ended",
      history: [{ type: AIOperationStatus.Processing, timestamp: 10 }],
      turn: "failed",
      step: "processing-request",
      state: "failed",
      icon: "Failed",
      header: { state: "failed", title: "Failed" },
    },
    {
      label: "completed when the turn completes in a thought",
      history: [{ type: AIOperationStatus.Thinking, timestamp: 10 }],
      turn: "completed",
      step: "thinking",
      state: "done",
      icon: "Completed",
    },
    {
      label: "not finished when the turn completes with a parallel call open",
      history: [tool("a", 10), tool("b", 12, 15)],
      turn: "completed",
      state: "open",
      icon: "Not finished",
    },
    {
      label: "not finished when a call outlasts the text the turn ends with",
      history: [tool("a", 10), text],
      turn: "completed",
      state: "open",
      icon: "Not finished",
      header: { state: "open", title: "Worked for 10ms" },
    },
    {
      label: "completed when the turn fails in the text after its thoughts",
      history: [{ type: AIOperationStatus.Thinking, timestamp: 10 }, text],
      turn: "failed",
      step: "thinking",
      state: "done",
      icon: "Completed",
      duration: "(10ms)",
      header: { state: "failed", title: "Worked for 10ms" },
    },
    {
      label: "running while the agent works on its plan after some text",
      history: [
        {
          type: AIOperationStatus.Planning,
          args: {
            plan: [{ content: "Read the schema", status: "in_progress" }],
            callId: "plan",
          },
          timestamp: 10,
          endedAt: 10,
        },
        text,
        tool("a", 30),
      ],
      turn: "live",
      step: "plan",
      state: "running",
      header: { state: "done", title: "Worked for 10ms" },
    },
    {
      label:
        "completed, in a block as long as its tool that outlasted the text",
      history: [tool("a", 10, 40), text],
      turn: "completed",
      state: "done",
      icon: "Completed",
      duration: "(30ms)",
      header: { state: "done", title: "Worked for 30ms" },
    },
  ])(
    "shows a section as $label, in the chat and in the activity list",
    ({
      history,
      turn,
      step = "using-agent-tools",
      state,
      icon,
      duration,
      header,
    }) => {
      // Given
      vi.useFakeTimers()
      const isLive = turn === "live"
      const status = isLive ? history[history.length - 1].type : null
      const message = {
        id: "answer",
        role: "assistant" as const,
        content: "",
        timestamp: 1,
        operationHistory: history,
        ...(turn === "failed" && { error: "Connection lost" }),
      }

      // When the answer stays quiet for longer than "Working" waits
      renderComponent(
        <>
          <AssistantMessageContent
            turnMessages={[message]}
            anchorMessage={message}
            status={status}
            isLiveOperation={isLive}
            isMessageStreaming={isLive}
            onScrollNeeded={vi.fn()}
            onOpenInEditor={vi.fn()}
          />
          <AssistantModes
            operationHistory={history}
            status={status}
            isLive={isLive}
            turnFailed={turn === "failed"}
          />
        </>,
      )
      act(() => {
        vi.advanceTimersByTime(5_000)
      })

      // Then both name the same state and time, and only one spinner shows
      const sections = document.querySelectorAll<HTMLElement>(
        `[data-hook="assistant-mode-${step}"]`,
      )
      const chat = sections[0]
      const list = sections[sections.length - 1]
      expect(chat.querySelector("[data-state]")).toHaveAttribute(
        "data-state",
        state,
      )
      for (const section of [chat, list]) {
        expect(
          section.querySelector('[role="img"]')?.getAttribute("aria-label"),
        ).toBe(icon)
        expect(section.textContent?.match(/\(.*\)/)?.[0]).toBe(duration)
      }
      expect(document.querySelector('[data-hook="assistant-working"]')).toBe(
        null,
      )
      const summary = document.querySelector(
        '[data-hook="assistant-mode-processing-collapsed"]',
      )
      if (summary)
        expect(summary.querySelector("[data-state]")).toHaveAttribute(
          "data-state",
          header?.state ?? state,
        )
      if (header) expect(summary).toHaveTextContent(header.title)
    },
  )
})
