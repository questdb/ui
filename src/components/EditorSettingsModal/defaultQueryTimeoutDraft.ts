import {
  parseQueryTimeoutMs,
  QUERY_TIMEOUT_PRESETS_MS,
  SERVER_DEFAULT_TIMEOUT,
} from "../../utils/queryTimeout"

export const CUSTOM_TIMEOUT = "custom"

export type DefaultQueryTimeoutDraft = {
  choice: string
  customText: string
}

export const draftFromDefaultQueryTimeout = (
  timeoutMs: number | undefined,
): DefaultQueryTimeoutDraft => {
  if (timeoutMs === undefined)
    return { choice: SERVER_DEFAULT_TIMEOUT, customText: "" }
  if (QUERY_TIMEOUT_PRESETS_MS.includes(timeoutMs))
    return { choice: String(timeoutMs), customText: "" }
  return { choice: CUSTOM_TIMEOUT, customText: String(timeoutMs) }
}

export type DraftResolution =
  | { valid: true; timeoutMs: number | undefined }
  | { valid: false }

export const resolveDefaultQueryTimeoutDraft = ({
  choice,
  customText,
}: DefaultQueryTimeoutDraft): DraftResolution => {
  if (choice === SERVER_DEFAULT_TIMEOUT)
    return { valid: true, timeoutMs: undefined }
  if (choice !== CUSTOM_TIMEOUT)
    return { valid: true, timeoutMs: Number(choice) }
  const timeoutMs = parseQueryTimeoutMs(customText)
  return timeoutMs === undefined ? { valid: false } : { valid: true, timeoutMs }
}
