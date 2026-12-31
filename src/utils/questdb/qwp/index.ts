// What the console needs from QWP when it starts. It imports nothing from the
// QWP client, which loadQwpTransport() loads as a chunk of its own.
import { getValue } from "../../localStorage"
import { StoreKey } from "../../localStorage/types"
import type { QwpQueryTransport } from "./transport"

/** QWP is on unless this browser turned it off, to use HTTP only. */
export const isQwpEnabled = () => getValue(StoreKey.USE_QWP) !== "false"

/**
 * Loads the QWP client and creates the QWP transport of the console's page,
 * whose connections authenticate with what `authorization` returns: the
 * `Authorization` value this tab's SQL carries over HTTP.
 */
export const loadQwpTransport = async (
  authorization: () => string | undefined,
): Promise<QwpQueryTransport> => {
  const { createBrowserQwpTransport } = await import("./browser")
  return createBrowserQwpTransport(authorization)
}
