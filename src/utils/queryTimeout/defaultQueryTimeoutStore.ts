import { useSyncExternalStore } from "react"
import {
  getValue,
  onQueryTimeoutChanged,
  removeValue,
  setValue,
} from "../localStorage"
import { StoreKey } from "../localStorage/types"
import { parseQueryTimeoutMs } from "./queryTimeout"

export const getDefaultQueryTimeoutMs = (): number | undefined =>
  parseQueryTimeoutMs(getValue(StoreKey.QUERY_TIMEOUT_MS))

export const getDefaultQueryTimeoutOptions = () => ({
  statementTimeoutMs: getDefaultQueryTimeoutMs(),
})

export const setDefaultQueryTimeoutMs = (ms: number | undefined): void => {
  if (ms === undefined) {
    removeValue(StoreKey.QUERY_TIMEOUT_MS)
  } else {
    setValue(StoreKey.QUERY_TIMEOUT_MS, String(ms))
  }
}

export const useDefaultQueryTimeoutMs = (): number | undefined =>
  useSyncExternalStore(onQueryTimeoutChanged, getDefaultQueryTimeoutMs)
