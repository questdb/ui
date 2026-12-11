import { describe, expect, it } from "vitest"
import {
  CUSTOM_TIMEOUT,
  draftFromDefaultQueryTimeout,
  resolveDefaultQueryTimeoutDraft,
} from "./defaultQueryTimeoutDraft"
import { SERVER_DEFAULT_TIMEOUT } from "../../utils/queryTimeout"

describe("default query timeout draft", () => {
  it.each([
    [undefined, { choice: SERVER_DEFAULT_TIMEOUT, customText: "" }],
    [300_000, { choice: "300000", customText: "" }],
    [90_000, { choice: CUSTOM_TIMEOUT, customText: "90000" }],
  ])("shows a default of %s ms as %j", (timeoutMs, expected) => {
    expect(draftFromDefaultQueryTimeout(timeoutMs)).toEqual(expected)
  })

  it.each([
    [{ choice: SERVER_DEFAULT_TIMEOUT, customText: "42" }, undefined],
    [{ choice: "1800000", customText: "" }, 1_800_000],
    [{ choice: CUSTOM_TIMEOUT, customText: "7200000" }, 7_200_000],
  ])("saves %j as %s ms", (draft, timeoutMs) => {
    expect(resolveDefaultQueryTimeoutDraft(draft)).toEqual({
      valid: true,
      timeoutMs,
    })
  })

  it.each(["", "0", "15m", "2147483648"])(
    "refuses a custom value of %j",
    (customText) => {
      expect(
        resolveDefaultQueryTimeoutDraft({ choice: CUSTOM_TIMEOUT, customText }),
      ).toEqual({ valid: false })
    },
  )
})
