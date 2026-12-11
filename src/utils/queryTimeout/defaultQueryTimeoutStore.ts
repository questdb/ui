import { useSyncExternalStore } from "react"
import { authSessionState } from "../../modules/OAuth2/authSessionState"

let defaultQueryTimeoutMs: number | undefined
const listeners = new Set<() => void>()

export const getDefaultQueryTimeoutMs = (): number | undefined =>
  defaultQueryTimeoutMs

export const setDefaultQueryTimeoutMs = (ms: number | undefined): void => {
  if (defaultQueryTimeoutMs === ms) return
  defaultQueryTimeoutMs = ms
  listeners.forEach((listener) => listener())
}

authSessionState.onEnd(() => setDefaultQueryTimeoutMs(undefined))

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useDefaultQueryTimeoutMs = (): number | undefined =>
  useSyncExternalStore(subscribe, getDefaultQueryTimeoutMs)
