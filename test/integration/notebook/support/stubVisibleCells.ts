import { vi } from "vitest"

// Deliver visibility asynchronously, after the virtualization engine registers
// the cell, and skip cells unmounted before the callback.
export const stubVisibleCells = () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private observed = new Set<Element>()

      constructor(
        private callback: (
          entries: Partial<IntersectionObserverEntry>[],
        ) => void,
      ) {}
      observe(target: Element) {
        this.observed.add(target)
        queueMicrotask(() => {
          if (this.observed.has(target) && target.isConnected) {
            this.callback([{ target, isIntersecting: true }])
          }
        })
      }
      unobserve(target: Element) {
        this.observed.delete(target)
      }
      disconnect() {
        this.observed.clear()
      }
    },
  )
}
