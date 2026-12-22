// Stands in for the browser's BroadcastChannel: a message reaches every other
// open channel of the same name at once, as if from another tab of the same
// origin, so a test needs no wait. Import this FIRST, before any module that
// opens a channel on import.
const openChannels = new Set<FakeBroadcastChannel>()

export class FakeBroadcastChannel extends EventTarget {
  constructor(readonly name: string) {
    super()
    openChannels.add(this)
  }

  postMessage(data: unknown): void {
    openChannels.forEach((channel) => {
      if (channel !== this && channel.name === this.name) {
        channel.dispatchEvent(new MessageEvent("message", { data }))
      }
    })
  }

  close(): void {
    openChannels.delete(this)
  }
}

globalThis.BroadcastChannel =
  FakeBroadcastChannel as unknown as typeof BroadcastChannel
