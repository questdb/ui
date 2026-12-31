export type AgentEdit = { bufferId: number; cellId?: string; author?: string }

type Listener = (edit: AgentEdit) => void

const listeners = new Set<Listener>()

// The request's signal follows its notebook operations, even if another agent
// connects before the write completes. API-model calls have no bridge author.
const authors = new WeakMap<AbortSignal, string>()
export const setAgentEditAuthor = (
  signal: AbortSignal,
  author: string,
): void => {
  authors.set(signal, author)
}

export const emitAgentEdit = (edit: AgentEdit, signal?: AbortSignal): void => {
  const author = signal && authors.get(signal)
  const event = author ? { ...edit, author } : edit
  for (const cb of Array.from(listeners)) {
    try {
      cb(event)
    } catch (err) {
      // One bad subscriber must not break the others.
      console.warn("agent-edit listener failed", err)
    }
  }
}

export const onAgentEdit = (cb: Listener): (() => void) => {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export const __resetAgentActivityForTests = (): void => {
  listeners.clear()
}
