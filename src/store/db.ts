/*******************************************************************************
 *     ___                  _   ____  ____
 *    / _ \ _   _  ___  ___| |_|  _ \| __ )
 *   | | | | | | |/ _ \/ __| __| | | |  _ \
 *   | |_| | |_| |  __/\__ \ |_| |_| | |_) |
 *    \__\_\\__,_|\___||___/\__|____/|____/
 *
 *  Copyright (c) 2014-2019 Appsicle
 *  Copyright (c) 2019-2022 QuestDB
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 ******************************************************************************/

import { Dexie } from "dexie"
import type { Table } from "dexie"
import type { Buffer } from "./buffers"
import { makeBuffer, fallbackBuffer } from "./buffers"
import { StoreKey } from "../utils/localStorage/types"
import { getValue } from "../utils/localStorage"
import type { AIConversation } from "../providers/AIConversationProvider/types"
import type { MessagePayloads } from "./messagePayloads"
import type { NotebookResultSnapshot } from "./notebookResults"
import type { NotebookGlobals } from "./notebookGlobals"
import type { StoredVariableOptions } from "./notebookOptions"

type EditorSettings = {
  key: string
  value: string | number
}

export type ConversationMeta = Omit<AIConversation, "messages"> & {
  hasMessages: boolean
}

export type PersistedMessages = {
  conversationId: string
  data: Uint8Array
}

export type PersistedMessagePayloads = MessagePayloads & {
  conversationId: string
  messageId: string
}

export class Storage extends Dexie {
  buffers!: Table<Buffer, number>
  editor_settings!: Table<EditorSettings, number>
  read_notifications!: Table<{ newsId: string }, number>
  ai_conversations!: Table<ConversationMeta, string>
  ai_conversation_messages!: Table<PersistedMessages, string>
  ai_message_images!: Table<PersistedMessagePayloads, [string, string]>
  events!: Table<
    { id?: number; created: number; name: string; props?: string },
    number
  >
  notebook_results!: Table<NotebookResultSnapshot, [number, string]>
  notebook_globals!: Table<NotebookGlobals, string>
  notebook_options!: Table<StoredVariableOptions, [string, string]>
  ready: boolean = false

  constructor() {
    super("web-console")
    this.version(1).stores({
      buffers: "++id, label",
      editor_settings: "++id, key",
    })
    this.version(2).stores({
      read_notifications: "++id, newsId",
    })
    this.version(3)
      .stores({
        buffers: "++id, label, position, archived, archivedAt",
      })
      .upgrade((tx) => {
        let counter = 0
        void tx
          .table("buffers")
          .toCollection()
          .modify((buffer: Buffer) => {
            buffer.position = counter
            counter++
          })
      })
    this.version(4).stores({
      ai_conversations: "id, bufferId, tableId, updatedAt, queryKey",
      ai_conversation_messages: "conversationId",
    })
    this.version(5).upgrade((tx) =>
      tx
        .table<Buffer & { isDiffBuffer?: boolean }, number>("buffers")
        .filter((buffer) => buffer.isDiffBuffer === true)
        .delete(),
    )
    this.version(6).stores({
      events: "++id, created",
    })
    this.version(7).upgrade(async (tx) => {
      const primaryKeys = await tx
        .table<{ conversationId: string }, string>("ai_conversation_messages")
        .toCollection()
        .primaryKeys()
      const conversationIdsWithMessages = new Set<string>(primaryKeys)
      await tx
        .table<{ id: string; hasMessages?: boolean }, string>(
          "ai_conversations",
        )
        .toCollection()
        .modify((meta) => {
          meta.hasMessages = conversationIdsWithMessages.has(meta.id)
        })
    })
    this.version(8).stores({
      ai_conversations:
        "id, bufferId, tableId, updatedAt, queryKey, notebookBufferId",
    })
    // Persisted, bounded per-cell result snapshots (compound key bufferId+cellId).
    // Separate from `buffers` so the hot persist path stays light and the
    // import/export buffer compatibility below is unaffected.
    this.version(9).stores({
      notebook_results: "[bufferId+cellId], bufferId, savedAt",
    })
    // A chat message's large payloads (the images the user attached, the
    // images an agent sent, what its tools printed and changed), outside its
    // compressed transcript, so that saving the chat does not recompress
    // them. It keeps the name it had when it held only images: a new name
    // would leave the images chats already stored there behind.
    this.version(10).stores({
      ai_message_images: "[conversationId+messageId], conversationId",
      notebook_globals: "id",
      notebook_options: "[owner+name], owner",
    })
    this.version(11).stores({})
    this.version(12).stores({})
    // ──────────────────────────────────────────────────────────────────
    // ⚠️ IMPORTANT — Import/Export compatibility (https://github.com/dexie/Dexie.js/issues/1337)
    // If you add a new version here that changes the "buffers" table:
    //   1. Add a matching migration step in src/store/migrations.ts
    //   2. If needed, update validateBufferItem() in src/scenes/Editor/Monaco/importTabs.ts
    //      if the new field needs validation on import
    //   3. If needed, update sanitizeBuffer() in importTabs.ts if the field should
    //      be stripped or defaulted during import
    // ──────────────────────────────────────────────────────────────────

    // add initial buffer on db creation
    // this is only called once, when DB is not available yet
    this.on("populate", async () => {
      // populate initial buffer with value from localStorage, then clear it.
      // this is to migrate from localStorage to indexedDB
      const valueFromDeprecatedStorage = getValue(StoreKey.QUERY_TEXT)
      if (typeof valueFromDeprecatedStorage !== "undefined") {
        localStorage.removeItem(StoreKey.QUERY_TEXT)
      }

      await this.buffers.add(
        makeBuffer({
          label: "SQL",
          value: valueFromDeprecatedStorage ?? "",
          position: 0,
        }),
      )

      await this.editor_settings.add({
        key: "activeBufferId",
        value: fallbackBuffer.id,
      })

      await this.editor_settings.add({
        key: "returnTo",
        value: "",
      })

      await this.editor_settings.add({
        key: "returnToLabel",
        value: "",
      })
    })

    // ensure `buffers` table is not empty when DB is ready
    // user should always have at least one buffer.
    this.on("ready", async () => {
      if ((await this.buffers.count()) === 0) {
        await this.buffers.add(
          makeBuffer({
            label: "SQL",
            value: "",
            position: 0,
          }),
        )
      }

      const url = new URL(window.location.href)
      const keys = ["returnTo", "returnToLabel"]

      await Promise.all(
        keys.map(async (key) => {
          if (url.searchParams.has(key)) {
            const value = url.searchParams.get(key) ?? ""

            const hasValue =
              (await this.editor_settings.where("key").equals(key).count()) !==
              0

            if (hasValue) {
              await this.editor_settings
                .where("key")
                .equals(key)
                .modify({ value })
            } else {
              await this.editor_settings.add({
                key,
                value,
              })
            }

            url.searchParams.delete(key)
          }
        }),
      )

      // clear search params from the address bar
      window.history.replaceState({}, "", url)
      this.ready = true
    })
  }
}

// singleton
export const db = new Storage()
