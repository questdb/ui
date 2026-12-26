import React, { useEffect, useState } from "react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { vi } from "vitest"

import { useEditor } from "../../../../src/providers/EditorProvider"
import { QuestContext } from "../../../../src/providers/QuestProvider"
import {
  NotebookProvider,
  useNotebookActions,
  type NotebookActions,
} from "../../../../src/scenes/Editor/Notebook/NotebookProvider"
import { rootReducer } from "../../../../src/store"
import type { NotebookViewState } from "../../../../src/store/notebook"
import {
  beginNotebookMount,
  cancelNotebookMount,
} from "../../../../src/utils/notebooks/notebookController"
import { questExecution } from "../../../../src/utils/questdb/queryExecution"
import { Client, type QueryId } from "../../../../src/utils/questdb/client"
import { CANCELLED_BY_USER } from "../../../../src/utils/questdb/cancellation"
import * as QuestDB from "../../../../src/utils/questdb/types"

// The console's open notebook, mounted the way scenes/Editor/Notebook mounts
// it: the active, open notebook tab claims its buffer, seeds a real
// NotebookProvider from storage and registers its live controller. Switching
// tabs, or closing or deleting the tab, unmounts it. Only its cells' UI is
// left out. The server is a stub that holds every request until the test
// answers it.

const aborted = () => new DOMException("Aborted", "AbortError")

export type HeldServer = {
  quest: Client
  // SQL checks the server has received and not answered yet.
  validations: string[]
  // Statements the server is running.
  queries: string[]
  // Answers every SQL check sent so far, and every later one at once.
  answerValidations: () => void
  // Completes the statement at `index` with one row or a SQL error.
  completeQuery: (index: number, error?: string) => void
}

export const holdServer = (
  mapResult?: (
    result: QuestDB.QueryRawResult,
    index: number,
  ) => QuestDB.QueryRawResult,
): HeldServer => {
  const validationAnswers: Array<() => void> = []
  const queryAnswers: Array<(error?: string) => void> = []
  const queryFailures = new Map<QueryId, () => void>()
  const validations: string[] = []
  const queries: string[] = []
  let validationsAnswered = false
  const dql = (sql: string) => ({
    query: sql,
    columns: [{ name: "x", type: "INT" }],
    timestamp: -1,
  })
  const quest = new Client()
  quest.validateQuery = (sql, signal) =>
    new Promise((resolve, reject) => {
      validations.push(sql)
      if (validationsAnswered) {
        resolve(dql(sql))
        return
      }
      validationAnswers.push(() => resolve(dql(sql)))
      signal?.addEventListener("abort", () => reject(aborted()), {
        once: true,
      })
    })

  function queryRaw(
    sql: string,
    options: QuestDB.Options & { cancellable: true },
  ): { promise: Promise<QuestDB.QueryRawResult>; queryId: QueryId }
  function queryRaw(
    sql: string,
    options?: QuestDB.Options,
  ): Promise<QuestDB.QueryRawResult>
  function queryRaw(sql: string, options?: QuestDB.Options) {
    const index = queries.length
    const queryId: QueryId = index + 1
    queries.push(sql)
    const held = new Promise<QuestDB.QueryRawResult>((resolve, reject) => {
      queryAnswers.push((error) => {
        queryFailures.delete(queryId)
        resolve(
          error === undefined
            ? {
                type: QuestDB.Type.DQL,
                query: sql,
                columns: [{ name: "x", type: "INT" }],
                dataset: [[1]],
                count: 1,
                error: undefined,
                notice: undefined,
                timings: {
                  compiler: 0,
                  authentication: 0,
                  count: 0,
                  execute: 0,
                  fetch: 0,
                },
              }
            : { type: QuestDB.Type.ERROR, query: sql, error, position: 0 },
        )
      })
      // The client's failure of a request once it is aborted.
      queryFailures.set(queryId, () => {
        queryFailures.delete(queryId)
        reject({
          type: QuestDB.Type.ERROR,
          query: sql,
          error: CANCELLED_BY_USER,
          position: -1,
        })
      })
    })
    const promise = mapResult
      ? held.then((result) => mapResult(result, index))
      : held
    return options?.cancellable ? { promise, queryId } : promise
  }
  quest.queryRaw = queryRaw
  quest.abort = vi.fn((queryId?: QueryId) => {
    if (queryId === undefined) queryFailures.forEach((fail) => fail())
    else queryFailures.get(queryId)?.()
  })
  return {
    quest,
    validations,
    queries,
    answerValidations: () => {
      validationsAnswered = true
      validationAnswers.splice(0).forEach((answer) => answer())
    },
    completeQuery: (index, error) => queryAnswers[index](error),
  }
}

// The open notebook's actions, for the cell controls a test presses (Stop).
export const openNotebookActions: { current: NotebookActions | null } = {
  current: null,
}

const NotebookControls = () => {
  const actions = useNotebookActions()
  useEffect(() => {
    openNotebookActions.current = actions
    return () => {
      openNotebookActions.current = null
    }
  }, [actions])
  return null
}

const MountedNotebook = ({
  bufferId,
  children,
}: {
  bufferId: number
  children?: React.ReactNode
}) => {
  const [seed, setSeed] = useState<NotebookViewState | null>(null)
  useEffect(() => {
    let cancelled = false
    void beginNotebookMount(bufferId).then((view) => {
      if (!cancelled && !(view instanceof Error)) setSeed(view)
    })
    return () => {
      cancelled = true
      cancelNotebookMount(bufferId)
    }
  }, [bufferId])
  if (!seed) return null
  return (
    <NotebookProvider initialState={seed} bufferId={bufferId}>
      <NotebookControls />
      {children}
    </NotebookProvider>
  )
}

export const OpenNotebook = ({ children }: { children?: React.ReactNode }) => {
  const { activeBuffer } = useEditor()
  if (
    typeof activeBuffer.id !== "number" ||
    !activeBuffer.notebookViewState ||
    activeBuffer.archived
  ) {
    return null
  }
  return (
    <MountedNotebook key={activeBuffer.id} bufferId={activeBuffer.id}>
      {children}
    </MountedNotebook>
  )
}

// The console's connection to the server, as QuestProvider supplies it,
// inside the console's Redux store, as the app root supplies it (the open
// notebook adds its script run summary to the query log).
export const ServerConnection = ({
  quest,
  children,
}: {
  quest: Client
  children?: React.ReactNode
}) => {
  const [store] = useState(() => createStore(rootReducer))
  return (
    <Provider store={store}>
      <QuestContext.Provider
        value={{
          quest,
          questExecution,
          buildVersion: { type: "oss", version: "" },
          commitHash: "",
        }}
      >
        {children}
      </QuestContext.Provider>
    </Provider>
  )
}
