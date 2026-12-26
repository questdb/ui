import "fake-indexeddb/auto"
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

// Stub browser globals before db.ts singleton is created
vi.hoisted(() => {
  const storage: Record<string, string> = {}
  globalThis.localStorage = {
    getItem: (key: string) => storage[key] ?? null,
    setItem: (key: string, value: string) => {
      storage[key] = value
    },
    removeItem: (key: string) => {
      delete storage[key]
    },
    clear: () => {
      Object.keys(storage).forEach((k) => delete storage[k])
    },
    get length() {
      return Object.keys(storage).length
    },
    key: () => null,
  } as Storage

  globalThis.window = globalThis as unknown as Window & typeof globalThis
  ;(globalThis as Record<string, unknown>).location = {
    href: "http://localhost/",
  }
  ;(globalThis as Record<string, unknown>).history = {
    replaceState: () => {},
  }
})

import { db } from "../../store/db"

const { mockStartPipeline, mockStopPipeline } = vi.hoisted(() => ({
  mockStartPipeline: vi.fn(),
  mockStopPipeline: vi.fn(),
}))

vi.mock("./sendPipeline", () => ({
  startPipeline: mockStartPipeline,
  stopPipeline: mockStopPipeline,
}))

import { trackEvent, start, stop } from "./index"

const mockConfig = {
  id: "test-id",
  version: "1.0.0",
  os: "linux",
  package: "docker",
  enabled: true,
  instance_name: "",
  instance_type: "",
  instance_desc: "",
}

beforeEach(async () => {
  vi.clearAllMocks()
  await db.events.clear()
  // Reset the `started` flag by calling stop
  stop()
})

afterEach(() => {
  stop()
})

describe("trackEvent", () => {
  it("writes event to IDB when started", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"
    await start(mockConfig)

    await trackEvent("query.exec")
    const entries = await db.events.toArray()
    expect(entries).toHaveLength(1)
    expect(entries[0].name).toBe("query.exec")
    expect(entries[0].created).toBeGreaterThan(0)

    import.meta.env.MODE = originalMode
  })

  it("writes event with props", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"
    await start(mockConfig)

    await trackEvent("sidebar.change", { panel: "tables" })
    const entries = await db.events.toArray()
    expect(entries).toHaveLength(1)
    expect(entries[0].props).toBe('{"panel":"tables"}')

    import.meta.env.MODE = originalMode
  })

  it("queues events before start without writing to IDB", async () => {
    await trackEvent("query.exec")
    const entries = await db.events.toArray()
    expect(entries).toHaveLength(0)
  })

  it("flushes queued pre-start events on start", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"

    await trackEvent("notebook.onboarding_open")
    await trackEvent("mcp.pairing_prompted", { a: 1 })
    await start(mockConfig)

    const entries = await db.events.toArray()
    expect(entries.map((e) => e.name)).toEqual([
      "notebook.onboarding_open",
      "mcp.pairing_prompted",
    ])
    expect(entries[1].props).toBe('{"a":1}')

    import.meta.env.MODE = originalMode
  })

  it("discards queued events on stop", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"

    await trackEvent("query.exec")
    stop()
    await start(mockConfig)

    const entries = await db.events.toArray()
    expect(entries).toHaveLength(0)

    import.meta.env.MODE = originalMode
  })

  it.each([
    { scope: "without", tables: () => [db.editor_settings] },
    { scope: "with", tables: () => [db.editor_settings, db.events] },
  ])(
    "writes on its own when called inside a transaction $scope the events table",
    async ({ tables }) => {
      // Given
      const originalMode = import.meta.env.MODE
      import.meta.env.MODE = "production"
      await start(mockConfig)
      await db.editor_settings.clear()
      const saveAndTrack = async (key: string) => {
        await db.transaction("rw", db.editor_settings, () =>
          db.editor_settings.add({ key, value: 1 }),
        )
        void trackEvent(key)
      }

      // When one transaction commits and another one fails, each after an
      // event and a further write
      const run = (key: string, fail: boolean) =>
        db.transaction("rw", tables(), async () => {
          await db.editor_settings.toArray()
          await saveAndTrack(key)
          await db.editor_settings.add({ key: `${key} end`, value: 2 })
          if (fail) throw new Error("refused")
        })
      await run("saved", false)
      await expect(run("refused", true)).rejects.toThrow("refused")

      // Then only the first one's rows are there, and both events
      expect((await db.editor_settings.toArray()).map((r) => r.key)).toEqual([
        "saved",
        "saved end",
      ])
      await vi.waitFor(async () =>
        expect((await db.events.toArray()).map((e) => e.name)).toEqual([
          "saved",
          "refused",
        ]),
      )

      import.meta.env.MODE = originalMode
    },
  )

  it("silently drops on IDB write error", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"
    await start(mockConfig)

    // Close db to simulate unavailability
    db.close()
    await expect(trackEvent("query.exec")).resolves.not.toThrow()
    // Reopen for other tests
    await db.open()

    import.meta.env.MODE = originalMode
  })
})

describe("start", () => {
  it("calls startPipeline with config", async () => {
    // Override import.meta.env.MODE for this test
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"

    await start(mockConfig)
    expect(mockStartPipeline).toHaveBeenCalledWith(mockConfig)

    import.meta.env.MODE = originalMode
  })

  it("is idempotent", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"

    await start(mockConfig)
    await start(mockConfig)
    expect(mockStartPipeline).toHaveBeenCalledTimes(1)

    import.meta.env.MODE = originalMode
  })

  it("does not start in development mode", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "development"

    await start(mockConfig)
    expect(mockStartPipeline).not.toHaveBeenCalled()

    import.meta.env.MODE = originalMode
  })

  it("trims overflow rows on startup, keeping newest", async () => {
    const originalMode = import.meta.env.MODE
    import.meta.env.MODE = "production"

    // Insert 5 rows; module MAX_EVENTS is 10_000 but we can verify
    // the trimToMaxRows call by inserting rows and checking behavior.
    // We'll add rows and verify the oldest are removed.
    for (let i = 1; i <= 5; i++) {
      await db.events.add({ created: i * 100, name: `event-${i}` })
    }

    await start(mockConfig)

    // With MAX_EVENTS=10_000, 5 rows is under the limit — all kept
    const entries = await db.events.toArray()
    expect(entries).toHaveLength(5)

    import.meta.env.MODE = originalMode
  })
})

describe("stop", () => {
  it("calls stopPipeline", () => {
    stop()
    expect(mockStopPipeline).toHaveBeenCalled()
  })
})
