import { afterEach, describe, expect, it, vi } from "vitest"
import { authSessionState } from "../../../src/modules/OAuth2/authSessionState"
import { clearLoginDataOnSessionEnd } from "../../../src/store/clearLoginDataOnSessionEnd"
import queryReducer, { initialState } from "../../../src/store/Query/reducers"
import queryActions from "../../../src/store/Query/actions"
import telemetryReducer, {
  initialState as telemetryInitialState,
} from "../../../src/store/Telemetry/reducers"
import telemetryActions from "../../../src/store/Telemetry/actions"
import type { QueryAction, TelemetryAction } from "../../../src/types"
import type {
  InformationSchemaColumn,
  QueryRawResult,
  Table,
} from "../../../src/utils/questdb/types"
import { Type } from "../../../src/utils/questdb/types"

let stop: (() => void) | undefined

afterEach(() => {
  stop?.()
  stop = undefined
  authSessionState.endSession()
})

const lastResult = {
  type: Type.DQL,
  query: "select * from payroll",
  columns: [{ name: "salary", type: "INT" }],
  dataset: [[1000]],
  count: 1,
  timings: { compiler: 0, count: 0, execute: 0, fetch: 0 },
} as unknown as QueryRawResult

const payroll = { table_name: "payroll" } as Table
const salary: InformationSchemaColumn = {
  table_name: "payroll",
  ordinal_position: 1,
  column_name: "salary",
  data_type: "INT",
}

const telemetryConfig = {
  enabled: true,
  id: "0x01",
  version: "1.0.0",
  os: "linux",
  package: "docker",
  instance_name: "",
  instance_type: "",
  instance_desc: "",
}

describe("clearLoginDataOnSessionEnd", () => {
  it("clears the last query result, schema, and telemetry config when the session ends, but keeps the query log", () => {
    // Given what a login read: a result, the schema, telemetry config, and the query's outcome
    let queryState = [
      queryActions.setResult(lastResult),
      queryActions.recordQueryExecution(lastResult.query),
      queryActions.setTables([payroll]),
      queryActions.setColumns([salary]),
      queryActions.addNotification(
        { query: "select * from payroll@0-0", content: "1 row" },
        1,
      ),
    ].reduce(queryReducer, initialState)
    let telemetryState = telemetryReducer(
      telemetryInitialState,
      telemetryActions.setConfig(telemetryConfig, "sys.telemetry_wal"),
    )
    const dispatch = vi.fn((action: QueryAction | TelemetryAction) => {
      queryState = queryReducer(queryState, action as QueryAction)
      telemetryState = telemetryReducer(
        telemetryState,
        action as TelemetryAction,
      )
    })
    stop = clearLoginDataOnSessionEnd(dispatch)
    authSessionState.markNonSSOAuthenticated()
    expect(dispatch).not.toHaveBeenCalled()

    // When the session ends
    authSessionState.endSession()

    // Then whoever signs in next sees none of the data, as in a new console
    expect(queryState.result).toBeUndefined()
    expect(queryState.executionCounts).toBeUndefined()
    expect(queryState.tables).toEqual(initialState.tables)
    expect(queryState.columns).toEqual(initialState.columns)
    expect(telemetryState.config).toBeUndefined()
    expect(telemetryState.disableReason).toBeUndefined()
    // And the log still reports what the end of the session interrupted
    expect(queryState.notifications).toHaveLength(1)
  })

  it("leaves the store to the reload when logging out reloads the page", () => {
    // Given what a login read, on screen in the console
    let state = [
      queryActions.setResult(lastResult),
      queryActions.setTables([payroll]),
      queryActions.setColumns([salary]),
    ].reduce(queryReducer, initialState)
    const dispatch = vi.fn((action: QueryAction | TelemetryAction) => {
      state = queryReducer(state, action as QueryAction)
    })
    stop = clearLoginDataOnSessionEnd(dispatch)
    authSessionState.markNonSSOAuthenticated()

    // When logging out from the toolbar reloads the page
    authSessionState.endSession({ reload: true })

    // Then the console keeps showing it until the new document replaces it
    expect(dispatch).not.toHaveBeenCalled()
    expect(state.result).toBe(lastResult)
    expect(state.tables).toEqual([payroll])
  })

  it("stops when unsubscribed", () => {
    const dispatch = vi.fn()
    clearLoginDataOnSessionEnd(dispatch)()

    authSessionState.endSession()

    expect(dispatch).not.toHaveBeenCalled()
  })
})
