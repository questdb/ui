import { authSessionState } from "../../modules/OAuth2/authSessionState"
import type { Client } from "./client"
import { Type, type Options, type Parameter } from "./types"

type QueryClient = Pick<Client, "query">

const fetchParameters = async (quest: QueryClient, options: Options) => {
  const result = await quest.query<Pick<Parameter, "property_path" | "value">>(
    "SELECT property_path, value FROM (SHOW PARAMETERS) WHERE property_path IN ('cairo.sql.copy.root', 'cairo.system.table.prefix', 'telemetry.disable.completely', 'telemetry.enabled')",
    options,
  )
  if (result.type !== Type.DQL || result.count !== result.data.length)
    throw new Error("Incomplete server parameters")

  const valueOf = (path: string) => {
    const matches = result.data.filter((row) => row.property_path === path)
    return matches.length === 1 ? matches[0].value : undefined
  }
  const root = valueOf("cairo.sql.copy.root")
  return {
    copyEnabled: typeof root === "string" && root !== "null",
    systemTablePrefix: valueOf("cairo.system.table.prefix"),
    disableCompletely: valueOf("telemetry.disable.completely"),
    telemetryEnabled: valueOf("telemetry.enabled"),
  }
}

type ParameterState = {
  sessionId: number
  request?: ReturnType<typeof fetchParameters>
  noRefreshRequest?: ReturnType<typeof fetchParameters>
  copyEnabled?: boolean
}

const states = new WeakMap<QueryClient, ParameterState>()
const stateFor = (quest: QueryClient): ParameterState => {
  const sessionId = authSessionState.getSessionId()
  const current = states.get(quest)
  if (current?.sessionId === sessionId) return current
  const state = { sessionId }
  states.set(quest, state)
  return state
}

export const resetServerParameters = (quest: QueryClient) => {
  states.delete(quest)
}

export const getServerParameters = (quest: QueryClient, options: Options) => {
  const state = stateFor(quest)
  const requestKey =
    options.refreshAuth === false ? "noRefreshRequest" : "request"
  if (!state[requestKey]) {
    if (requestKey === "request") {
      state.copyEnabled = undefined
    }
    const pending = fetchParameters(quest, options)
      .then((parameters) => {
        if (states.get(quest) === state) {
          state.copyEnabled = parameters.copyEnabled
        }
        return parameters
      })
      .finally(() => {
        if (state[requestKey] === pending) {
          state[requestKey] = undefined
        }
      })
    state[requestKey] = pending
  }
  return state[requestKey]
}

// CSV can mount after startup. Only reuse its hint, never permission or prefix.
export const getCopyEnabled = async (quest: QueryClient) => {
  const state = stateFor(quest)
  if (state.request) {
    return (await state.request).copyEnabled
  }
  if (state.copyEnabled !== undefined) {
    return state.copyEnabled
  }
  return (await getServerParameters(quest, { background: true })).copyEnabled
}
