import "../test/stubBrowserGlobals"
import { Dexie } from "dexie"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { db, Storage, type PersistedMessagePayloads } from "./db"
import type { Buffer } from "./buffers"
import type { NotebookGlobals } from "./notebookGlobals"
import type { StoredVariableOptions } from "./notebookOptions"
import type { NotebookResultSnapshot } from "./notebookResults"

const V9_STORES: Record<string, string> = {
  buffers: "++id, label, position, archived, archivedAt",
  editor_settings: "++id, key",
  read_notifications: "++id, newsId",
  ai_conversations:
    "id, bufferId, tableId, updatedAt, queryKey, notebookBufferId",
  ai_conversation_messages: "conversationId",
  events: "++id, created",
  notebook_results: "[bufferId+cellId], bufferId, savedAt",
}

const ALL_V12_STORES = [
  "ai_conversation_messages",
  "ai_conversations",
  "ai_message_images",
  "buffers",
  "editor_settings",
  "events",
  "notebook_globals",
  "notebook_options",
  "notebook_results",
  "read_notifications",
]

const BASE_BUFFER: Buffer = {
  id: 1,
  label: "Orders",
  value: "",
  position: 0,
  notebookViewState: {
    cells: [{ id: "c1", position: 0, value: "SELECT 1" }],
  },
}

const BASE_RESULT: NotebookResultSnapshot = {
  bufferId: 1,
  cellId: "c1",
  savedAt: 1_700_000_000_000,
  results: [],
}

const SEEDED_MESSAGE_PAYLOAD: PersistedMessagePayloads = {
  conversationId: "conv-636",
  messageId: "msg-1",
  images: [{ mimeType: "image/png", data: "aW1hZ2UtZGF0YQ==" }],
}

const SEEDED_GLOBALS: NotebookGlobals = {
  id: "globals",
  revision: 3,
  variables: [
    { name: "env", kind: "text", value: "'prod'", valueAuthored: true },
  ],
}

const SEEDED_OPTIONS: StoredVariableOptions = {
  owner: "buffer:1",
  name: "symbol",
  options: [{ value: "'BTC-USD'", label: "BTC-USD" }],
  fetchedAt: 1_700_000_001_000,
}

const openDbs: Dexie[] = []

const track = <T extends Dexie>(instance: T): T => {
  openDbs.push(instance)
  return instance
}

const cleanupDatabases = async () => {
  for (const instance of openDbs.splice(0)) {
    instance.close()
  }
  db.close()
  await Dexie.delete(db.name)
}

const seedBaseRecords = async (prior: Dexie) => {
  await prior.table("buffers").put(BASE_BUFFER)
  await prior.table("editor_settings").add({ key: "activeBufferId", value: 1 })
  await prior.table("notebook_results").put(BASE_RESULT)
}

const objectStoreNamesOf = (storage: Storage): string[] =>
  Array.from(storage.backendDB().objectStoreNames).sort()

const reopenWithCurrentSchema = async (): Promise<Storage> => {
  const upgraded = track(new Storage())
  await upgraded.open()
  return upgraded
}

const expectBaseRecordsPreserved = async (upgraded: Storage) => {
  expect(upgraded.verno).toBe(12)
  expect(upgraded.ready).toBe(true)
  expect(objectStoreNamesOf(upgraded)).toEqual(ALL_V12_STORES)
  expect(await upgraded.buffers.get(1)).toEqual(BASE_BUFFER)
  expect(
    await upgraded.editor_settings
      .where("key")
      .equals("activeBufferId")
      .first(),
  ).toMatchObject({ key: "activeBufferId", value: 1 })
  expect(await upgraded.notebook_results.get([1, "c1"])).toEqual(BASE_RESULT)
}

const expectV12TablesWritable = async (upgraded: Storage) => {
  const payload: PersistedMessagePayloads = {
    conversationId: "conv-new",
    messageId: "msg-new",
    images: [{ mimeType: "image/png", data: "bmV3" }],
  }
  await upgraded.ai_message_images.put(payload)
  expect(
    await upgraded.ai_message_images
      .where("conversationId")
      .equals("conv-new")
      .toArray(),
  ).toEqual([payload])

  const globals: NotebookGlobals = {
    id: "globals-new",
    revision: 1,
    variables: [
      { name: "venue", kind: "text", value: "'NYSE'", valueAuthored: true },
    ],
  }
  await upgraded.notebook_globals.put(globals)
  expect(await upgraded.notebook_globals.get("globals-new")).toEqual(globals)

  const options: StoredVariableOptions = {
    owner: "global",
    name: "pair",
    options: [{ value: "'EURUSD'", label: "EURUSD" }],
    fetchedAt: 1_700_000_002_000,
  }
  await upgraded.notebook_options.put(options)
  expect(
    await upgraded.notebook_options.where("owner").equals("global").toArray(),
  ).toEqual([options])
}

beforeEach(cleanupDatabases)
afterEach(cleanupDatabases)

describe("Storage Dexie upgrades to v12", () => {
  it("upgrades a seeded main v9 database to v12 and creates all v10-v12 stores", async () => {
    // Given a database seeded on main's v9 schema
    const prior = track(new Dexie(db.name))
    prior.version(9).stores(V9_STORES)
    await prior.open()
    await seedBaseRecords(prior)
    expect(prior.verno).toBe(9)
    prior.close()

    // When reopened with the current Storage schema
    const upgraded = await reopenWithCurrentSchema()

    // Then all v12 tables exist, v9 records survive, and new tables work
    await expectBaseRecordsPreserved(upgraded)
    await expectV12TablesWritable(upgraded)
  })

  it("upgrades a seeded #636 v10 database with ai_message_images to v12", async () => {
    // Given a database seeded on #636's v10 schema with message payloads
    const prior = track(new Dexie(db.name))
    prior.version(9).stores(V9_STORES)
    prior.version(10).stores({
      ai_message_images: "[conversationId+messageId], conversationId",
    })
    await prior.open()
    await seedBaseRecords(prior)
    await prior.table("ai_message_images").put(SEEDED_MESSAGE_PAYLOAD)
    expect(prior.verno).toBe(10)
    prior.close()

    // When reopened with the current Storage schema
    const upgraded = await reopenWithCurrentSchema()

    // Then ai_message_images and base records survive, and notebook_globals and notebook_options exist
    await expectBaseRecordsPreserved(upgraded)
    expect(await upgraded.ai_message_images.get(["conv-636", "msg-1"])).toEqual(
      SEEDED_MESSAGE_PAYLOAD,
    )
    expect(
      await upgraded.ai_message_images
        .where("conversationId")
        .equals("conv-636")
        .toArray(),
    ).toEqual([SEEDED_MESSAGE_PAYLOAD])
    await expectV12TablesWritable(upgraded)
  })

  it("upgrades a seeded intermediate #611 v10 database with notebook_globals to v12", async () => {
    // Given a database seeded on intermediate #611's v10 schema with global variables
    const prior = track(new Dexie(db.name))
    prior.version(9).stores(V9_STORES)
    prior.version(10).stores({
      notebook_globals: "id",
    })
    await prior.open()
    await seedBaseRecords(prior)
    await prior.table("notebook_globals").put(SEEDED_GLOBALS)
    expect(prior.verno).toBe(10)
    prior.close()

    // When reopened with the current Storage schema
    const upgraded = await reopenWithCurrentSchema()

    // Then notebook_globals and base records survive, and ai_message_images and notebook_options exist
    await expectBaseRecordsPreserved(upgraded)
    expect(await upgraded.notebook_globals.get("globals")).toEqual(
      SEEDED_GLOBALS,
    )
    await expectV12TablesWritable(upgraded)
  })

  it("upgrades a seeded #611 v11 database with notebook_globals and notebook_options to v12", async () => {
    // Given a database seeded on #611's v11 schema with globals and cached variable options
    const prior = track(new Dexie(db.name))
    prior.version(9).stores(V9_STORES)
    prior.version(10).stores({
      notebook_globals: "id",
    })
    prior.version(11).stores({
      notebook_options: "[owner+name], owner",
    })
    await prior.open()
    await seedBaseRecords(prior)
    await prior.table("notebook_globals").put(SEEDED_GLOBALS)
    await prior.table("notebook_options").put(SEEDED_OPTIONS)
    expect(prior.verno).toBe(11)
    prior.close()

    // When reopened with the current Storage schema
    const upgraded = await reopenWithCurrentSchema()

    // Then notebook_globals, notebook_options, and base records survive, and ai_message_images exists
    await expectBaseRecordsPreserved(upgraded)
    expect(await upgraded.notebook_globals.get("globals")).toEqual(
      SEEDED_GLOBALS,
    )
    expect(await upgraded.notebook_options.get(["buffer:1", "symbol"])).toEqual(
      SEEDED_OPTIONS,
    )
    expect(
      await upgraded.notebook_options
        .where("owner")
        .equals("buffer:1")
        .toArray(),
    ).toEqual([SEEDED_OPTIONS])
    await expectV12TablesWritable(upgraded)
  })
})
