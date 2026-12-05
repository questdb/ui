import { describe, expect, it } from "vitest"
import { QWP_STATUS } from "@questdb/browser-client"
import { QWP_STATUS_SECURITY_ERROR } from "./errors"

describe("QWP_STATUS_SECURITY_ERROR", () => {
  it("is the status the QWP client reports a refused permission with", () => {
    expect(QWP_STATUS_SECURITY_ERROR).toBe(QWP_STATUS.SECURITY_ERROR)
  })
})
