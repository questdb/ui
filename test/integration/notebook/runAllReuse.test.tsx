// @vitest-environment jsdom
import React, { useEffect } from "react"
import { act, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderComponent } from "../../../src/test/component"
import { useNotebookTransfer } from "../../../src/hooks/useNotebookTransfer"
import {
  EditorProvider,
  useEditor,
} from "../../../src/providers/EditorProvider"
import { LocalStorageProvider } from "../../../src/providers/LocalStorageProvider"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import { bufferStore, makeBuffer } from "../../../src/store/buffers"
import { db } from "../../../src/store/db"
import { StoreKey } from "../../../src/utils/localStorage/types"
import { type NotebookActions } from "../../../src/scenes/Editor/Notebook/NotebookProvider"
import { useNotebookState } from "../../../src/test/notebookState"
import { CellBottomContent } from "../../../src/scenes/Editor/Notebook/cells/CellBottomContent"
import { useCellVirtualizationEngine } from "../../../src/scenes/Editor/Notebook/cellVirtualization/CellVirtualizationContext"
import {
  holdServer,
  OpenNotebook,
  openNotebookActions,
  ServerConnection,
} from "./support/openNotebook"

vi.mock("@monaco-editor/react", () => ({
  loader: { init: () => new Promise(() => undefined), config: () => undefined },
}))
vi.mock("../../../src/modules/ConsoleEventTracker", () => ({
  trackEvent: vi.fn(() => Promise.resolve()),
}))

const SQL = ["select x from trades", "select x from orders"]
const SCRIPT = SQL.join(";\n")
const actions = () => openNotebookActions.current!
const pane = (index: number) =>
  within(screen.getByRole("region", { name: `Query ${index + 1}` }))
const rerun = (index: number) =>
  pane(index).getByRole("button", { name: "Re-run query" })

const Panes = () => {
  const { cells, runningCellIds, batchSummary } = useNotebookState()
  const engine = useCellVirtualizationEngine()
  useEffect(() => {
    // In the browser the viewport's retain band asks to hydrate these cells.
    queueMicrotask(() => {
      cells.forEach(({ id }) => engine?.reportRetainBand(id, true))
    })
  }, [cells, engine])
  return (
    <>
      <output aria-label="Batch summary">{batchSummary}</output>
      {cells.map((cell, index) => (
        <section key={cell.id} aria-label={`Query ${index + 1}`}>
          <CellBottomContent
            cell={cell}
            contentMode="full"
            expectingResult={false}
            isFocused={index === 1}
            isRunning={runningCellIds.has(cell.id)}
            refreshIntervalMs={undefined}
            onSettingsChange={() => {}}
            onRetryUnmountWhileFocused={() => {}}
            onYieldFocus={() => {}}
          />
        </section>
      ))}
    </>
  )
}

let editor: ReturnType<typeof useEditor>
let transfer: ReturnType<typeof useNotebookTransfer>["transfer"]
const Probe = () => {
  editor = useEditor()
  transfer = useNotebookTransfer().transfer
  return null
}

const selectTab = async (id: number) => {
  await act(async () => {
    const tab = await bufferStore.getById(id)
    if (!tab) throw new Error(`Test tab ${id} is missing`)
    expect(await editor.setActiveBuffer(tab)).toBe(true)
  })
}

const mount = async () => {
  const source = await db.buffers.add(
    makeBuffer({ label: "Script", position: 0, value: SCRIPT }),
  )
  await bufferStore.setActiveId(source)
  const server = holdServer()
  renderComponent(
    <ServerConnection quest={server.quest}>
      <LocalStorageProvider>
        <EditorProvider>
          <Probe />
          <OpenNotebook>
            <Panes />
          </OpenNotebook>
        </EditorProvider>
      </LocalStorageProvider>
    </ServerConnection>,
  )
  await waitFor(() => expect(editor.getActiveBufferId()).toBe(source))
  const runAll = () =>
    act(async () => {
      await transfer({
        queries: SQL.map((sql) => ({ sql })),
        source: "editor_run",
        sourceBufferId: source,
        runAllScript: SCRIPT,
        runBatch: { stopAfterFailure: true },
      })
    })
  await runAll()
  const notebook = editor.getActiveBufferId()!
  expect(notebook).not.toBe(source)
  act(() => server.answerValidations())
  const complete = async (index: number, error?: string) => {
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(index))
    await act(async () => {
      server.completeQuery(index, error)
      await Promise.resolve()
    })
  }
  await complete(0)
  await complete(1)
  await waitFor(() => expect(rerun(1)).toBeEnabled())
  const repeat = async () => {
    await selectTab(source)
    await runAll()
    expect(editor.getActiveBufferId()).toBe(notebook)
    await waitFor(() => expect(server.queries).toEqual([...SQL, SQL[0]]))
    // The queued cell is showing the real result loaded from the first run.
    await pane(1).findByRole("grid")
  }
  return { source, notebook, server, repeat, complete }
}

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
})

beforeEach(async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  authSessionState.markNonSSOAuthenticated()
  localStorage.setItem(StoreKey.EXAMPLE_DASHBOARD_AUTO_OPENED, "true")
  await db.open()
  await db.buffers.clear()
  await db.notebook_results.clear()
})

describe("Run all reusing its notebook", () => {
  it.each([
    {
      end: "a query fails",
      stop: (complete: Awaited<ReturnType<typeof mount>>["complete"]) =>
        complete(2, "table does not exist"),
      summary: "Stopped after running 1 failed query",
      reason: "Skipped: a previous query failed.",
    },
    {
      end: "the user stops the batch",
      stop: () =>
        act(async () => {
          actions().stopBatchRun()
          await Promise.resolve()
        }),
      summary: "Stopped before running any query",
      reason: "Not run: the batch stopped.",
    },
  ])(
    "labels a skipped cell's retained result when $end",
    async ({ stop, summary, reason }) => {
      // Given a completed run and a second run of the same script
      const { source, notebook, server, repeat, complete } = await mount()
      await repeat()

      // When the run ends without reaching the second query
      await stop(complete)

      // Then the later cell still has its rows, but they aren't this run's
      await waitFor(() =>
        expect(screen.getByLabelText("Batch summary")).toHaveTextContent(
          summary,
        ),
      )
      const skipped = `${reason} Showing previous results.`
      expect(
        pane(1).getByText(skipped, { selector: "span:not([role])" }),
      ).toBeVisible()
      expect(pane(1).getByRole("status")).toHaveTextContent(skipped)
      expect(server.queries).toEqual([...SQL, SQL[0]])
      await selectTab(source)
      await selectTab(notebook)
      await waitFor(() =>
        expect(pane(1).getByRole("status")).toHaveTextContent(skipped),
      )
      expect(await pane(1).findByRole("grid")).toBeVisible()
      const result = actions().getCellsSnapshot()[1].result?.results[0]
      expect(result).toMatchObject({ query: SQL[1], dataset: [[1]] })

      // A deliberate rerun replaces the skipped outcome with its own result.
      act(() => rerun(1).click())
      await complete(3)
      expect(server.queries).toEqual([...SQL, ...SQL])
      expect(pane(1).queryByText(skipped)).not.toBeInTheDocument()
      expect(pane(1).getByRole("status")).toHaveTextContent(
        "Query succeeded: 1 rows",
      )
    },
  )

  // The mounted cell's whole-cell and per-result execution entry points.
  const MANUAL_RUNS = {
    runCell: async (actions, id) => {
      expect(await actions.runCell(id)).toMatchObject({
        ok: false,
        notStarted: true,
        cancelled: "script_running",
      })
    },
    reRunResultAt: async (actions, id) => {
      expect(await actions.reRunResultAt(id, 0)).toBe(false)
    },
  } satisfies Record<
    Extract<keyof NotebookActions, "runCell" | "reRunResultAt">,
    (actions: NotebookActions, id: string) => Promise<void>
  >

  it.each(Object.entries(MANUAL_RUNS))(
    "%s cannot execute a queued cell ahead of its batch turn",
    async (name, manualRun) => {
      // Given a repeated run waiting on its first query
      const { server, repeat, complete } = await mount()
      await repeat()
      const queued = actions().getCellsSnapshot()[1]

      // When a manual entry point tries to run the queued cell
      await act(async () => {
        let settled = false
        const attempted = manualRun(actions(), queued.id).finally(() => {
          settled = true
        })
        // Settle any unexpected request so a regression can report its outcome.
        await waitFor(() =>
          expect(settled || server.queries.length > 3).toBe(true),
        )
        if (!settled) server.completeQuery(3)
        await attempted
      })

      // Then the retained grid disables rerun, and the batch owns both turns
      expect(rerun(1)).toBeDisabled()
      expect(server.queries).toEqual([...SQL, SQL[0]])
      await complete(2)
      // The first grid still belongs to the batch after its own turn.
      expect(rerun(0)).toBeDisabled()
      await complete(3)
      expect(server.queries).toEqual([...SQL, ...SQL])
      expect(rerun(0)).toBeEnabled()
      expect(rerun(1)).toBeEnabled()
    },
  )
})
