import { singleLineCommandOf } from "../../../components/CommandText"

// Reconnect commands come only from a structured console-authored field,
// never by parsing untrusted provider or agent error text.
export const chatErrorPartsOf = (
  error: string,
  errorCommand?: string,
): { text: string; command: string | null } => {
  const command = errorCommand
    ? singleLineCommandOf(errorCommand) || null
    : null
  return { text: error, command }
}
