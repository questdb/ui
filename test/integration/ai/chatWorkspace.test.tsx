// @vitest-environment jsdom
import {
  renderChat,
  openChat,
  sendMessage,
  chatServer,
  fixtures,
  getAllByHook,
} from "./support/chatHarness"
import React from "react"
import { describe, expect, it, vi } from "vitest"
import { waitFor } from "@testing-library/react"
import { db } from "../../../src/store/db"
import { bufferStore, makeBuffer } from "../../../src/store/buffers"
import {
  useEditor,
  type EditorContext,
} from "../../../src/providers/EditorProvider"
import { NotebookWorkspaceBridge } from "../../../src/scenes/Editor/Notebook/NotebookWorkspaceBridge"

let editor: EditorContext | undefined
const CaptureEditor = () => {
  editor = useEditor()
  return null
}

// The text of the last user message in a request to the provider.
const lastUserMessage = (body: Record<string, unknown>) => {
  const message = (
    body.input as Array<{
      role?: string
      content?: string | Array<{ text: string }>
    }>
  )
    .filter((item) => item.role === "user")
    .at(-1)
  return Array.isArray(message?.content)
    ? message.content.map((part) => part.text).join("")
    : message?.content
}

describe("the AI chat's <workspace> after the agent renames the tab on screen", () => {
  it.each(["sql", "notebook"] as const)(
    "names the %s tab on screen by its new label",
    async (kind) => {
      // Given the tab "Alpha" on screen and the SQL tab "Beta"
      await db.buffers.clear()
      if (!(await bufferStore.getActiveId())) {
        await db.editor_settings.add({ key: "activeBufferId", value: 0 })
      }
      const alpha = await db.buffers.add(
        makeBuffer({
          label: "Alpha",
          position: 0,
          ...(kind === "notebook"
            ? { notebookViewState: { cells: [] } }
            : { value: "select 1" }),
        }),
      )
      const beta = await db.buffers.add(
        makeBuffer({ label: "Beta", value: "select 2", position: 1 }),
      )
      await bufferStore.setActiveId(alpha)
      const server = chatServer("openai", [
        fixtures.createToolCallResponse("openai", "rename_tab", {
          buffer_id: alpha,
          label: "Renamed",
        }),
        fixtures.createFinalResponse("openai", "Renamed it."),
        fixtures.createFinalResponse("openai", "It is called Renamed."),
      ])
      renderChat(
        "openai",
        <>
          <NotebookWorkspaceBridge />
          <CaptureEditor />
        </>,
        undefined,
        { withEditor: true },
      )
      await waitFor(() => expect(editor?.activeBuffer.id).toBe(alpha))
      await openChat()

      // When the agent renames the tab on screen, and the user asks about it
      await sendMessage("Rename this tab to Renamed")
      await waitFor(() =>
        expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
          "Renamed it.",
        ),
      )
      await waitFor(() =>
        expect(editor?.buffers.find((b) => b.id === alpha)?.label).toBe(
          "Renamed",
        ),
      )
      vi.setSystemTime(Date.now() + 3000)
      await sendMessage("What is this tab called?")
      await waitFor(() =>
        expect(getAllByHook("chat-message-assistant").at(-1)).toHaveTextContent(
          "It is called Renamed.",
        ),
      )

      // Then the agent's <workspace> names the tab on screen by its new label,
      // as its tab list does
      expect(lastUserMessage(server.requests[2].body)).toBe(
        [
          "<workspace>",
          `  active: { buffer_id: ${alpha}, label: "Renamed", kind: ${kind} }`,
          "  tabs:",
          `    - { buffer_id: ${alpha}, label: "Renamed", kind: ${kind} }`,
          `    - { buffer_id: ${beta}, label: "Beta", kind: sql }`,
          "</workspace>",
          "",
          "What is this tab called?",
        ].join("\n"),
      )
    },
  )
})
