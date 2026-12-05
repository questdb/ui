import * as QuestDB from "./questdb"
import { questClient } from "./questdb/queryClient"
import { authSessionState } from "../modules/OAuth2/authSessionState"
import { toast } from "../components/Toast"
import { API_VERSION } from "../consts"

// Streams a query's full result from the server's `/exp` endpoint into a file
// download. Uses a hidden iframe GET, which authenticates with the cookie
// session alone — no header token needed. Shared by the console Result toolbar
// and notebook cells.
export const downloadQueryResult = async (
  query: string,
  format: "csv" | "parquet",
  // the notebook variables, see renderVariablesParameter()
  variables?: string,
): Promise<void> => {
  const session = authSessionState.capture()
  // SQL over QWP does not keep the cookie session alive. If it cannot be
  // renewed, the download still starts, and reports its own error.
  await questClient.ensureCookieSession().catch(() => undefined)
  // The login that asked for the download has ended.
  if (!session.isCurrent()) return

  const url = `exp?${QuestDB.Client.encodeParams({
    query,
    variables,
    version: API_VERSION,
    fmt: format,
    filename: `questdb-query-${Date.now().toString()}`,
    ...(format === "parquet" ? { rmode: "nodelay" } : {}),
  })}`

  const iframe = document.createElement("iframe")
  iframe.style.display = "none"
  document.body.appendChild(iframe)

  iframe.onerror = (e) => {
    toast.error(
      typeof e === "string"
        ? `An error occurred while downloading the file: ${e}`
        : "An error occurred while downloading the file",
    )
    iframe.remove()
  }

  iframe.onload = () => {
    const content = iframe.contentDocument?.body?.textContent
    if (content) {
      let error = "An error occurred while downloading the file"
      try {
        const contentJson = JSON.parse(content) as { error?: string }
        error += `: ${contentJson.error ?? content}`
      } catch (_) {
        error += `: ${content}`
      }
      toast.error(error)
    }
    iframe.remove()
  }

  iframe.src = url
}
