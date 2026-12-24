import React from "react"
import styled, { css } from "styled-components"

export type CommandTokenRole =
  | "launcher"
  | "package"
  | "subcommand"
  | "argument"
  | "flag"
  | "value"

export type CommandToken = { text: string; role: CommandTokenRole }

const LINE_BREAK_RE = /[\r\n\u2028\u2029]+/g

// A terminal command is always one line so what is rendered and what is copied
// can never hide extra commands behind embedded line breaks.
export const singleLineCommandOf = (command: string): string =>
  command.replace(LINE_BREAK_RE, " ").trim()

// A shell command split into the parts a reader scans for: what runs it
// (`npx @questdb/mcp-server-questdb@1.0.0`), what it does (`connect <url>`),
// and each option with its value (`--agent codex`).
export const commandSegmentsOf = (command: string): CommandToken[][] => {
  // The console quotes workspace paths as one value, spaces included.
  let rest: string[] = singleLineCommandOf(command).match(/"[^"]*"|\S+/g) ?? []
  const segments: CommandToken[][] = []
  if (rest.length >= 2) {
    segments.push([
      { text: rest[0], role: "launcher" },
      { text: rest[1], role: "package" },
    ])
    rest = rest.slice(2)
  }
  const action: CommandToken[] = []
  while (rest.length > 0 && !rest[0].startsWith("-")) {
    action.push({
      text: rest[0],
      role: action.length === 0 ? "subcommand" : "argument",
    })
    rest = rest.slice(1)
  }
  if (action.length > 0) segments.push(action)
  while (rest.length > 0) {
    const option: CommandToken[] = [{ text: rest[0], role: "flag" }]
    rest = rest.slice(1)
    if (rest.length > 0 && !rest[0].startsWith("-")) {
      option.push({ text: rest[0], role: "value" })
      rest = rest.slice(1)
    }
    segments.push(option)
  }
  return segments
}

// Shared horizontal-scroll containment for command boxes rendering CommandText.
// Matches PathText's thin horizontal scrollbar so long paths or URLs scroll
// inside the box instead of overflowing the box or its host popover/dialog.
export const commandScrollStyles = css`
  display: block;
  flex: 1;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  /* Some hosts, like popovers, set nowrap; a command wraps between its parts. */
  white-space: normal;
  scrollbar-width: thin;
  scrollbar-color: ${({ theme }) => theme.color.scrollbarThumb} transparent;

  &::-webkit-scrollbar {
    height: 0.4rem;
  }

  &::-webkit-scrollbar-thumb {
    background: ${({ theme }) => theme.color.scrollbarThumb};
    border-radius: 0.2rem;
  }
`

const Root = styled.span`
  display: block;
`

// A part stays on one line when it fits; when it does not, it wraps between
// its words, never inside one.
// The first part starts with a shell prompt, which marks a terminal command.
// It is not part of the text, so copying leaves it out; it sits inside the
// part so it never stays alone on a line.
const Segment = styled.span<{ $prompt: boolean }>`
  display: inline-block;
  max-width: 100%;
  vertical-align: top;

  ${({ $prompt, theme }) =>
    $prompt &&
    `
    &::before {
      content: "$ ";
      color: ${theme.color.contentDisabled};
    }
  `}
`

// Tokens never break mid-value; arguments and quoted values such as a
// workspace path use `pre` so consecutive spaces survive both display and
// selection while long values scroll horizontally inside their command box.
const Token = styled.span<{ $role: CommandTokenRole }>`
  white-space: ${({ $role }) =>
    $role === "argument" || $role === "value" ? "pre" : "nowrap"};
  overflow-wrap: normal;
  color: ${({ theme, $role }) =>
    $role === "launcher"
      ? theme.color.contentSecondary
      : $role === "package"
        ? theme.color.statusInfo
        : $role === "flag"
          ? theme.color.contentAccent
          : $role === "argument"
            ? theme.color.contentSecondary
            : theme.color.contentPrimary};
  font-weight: ${({ $role }) => ($role === "subcommand" ? 600 : "inherit")};
`

// Shows a command for the user to copy and run. Copying gives the plain
// one-line command.
export const CommandText = ({ command }: { command: string }) => {
  const singleLine = singleLineCommandOf(command)
  const onCopy = (event: React.ClipboardEvent) => {
    const selected = window.getSelection()?.toString()
    if (!selected) return
    event.preventDefault()
    event.clipboardData.setData(
      "text/plain",
      selected.replace(LINE_BREAK_RE, " "),
    )
  }

  return (
    <Root onCopy={onCopy} data-command={singleLine}>
      {commandSegmentsOf(singleLine).map((segment, i) => (
        <React.Fragment key={segment.map((token) => token.text).join(" ")}>
          {i > 0 && " "}
          <Segment $prompt={i === 0}>
            {segment.map((token, j) => (
              <React.Fragment key={`${token.role}:${token.text}`}>
                {j > 0 && " "}
                <Token $role={token.role}>{token.text}</Token>
              </React.Fragment>
            ))}
          </Segment>
        </React.Fragment>
      ))}
    </Root>
  )
}
