import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
} from "react"
import {
  createResultGridViewportStore,
  ResultGridViewportContext,
  type ResultGridViewportStore,
} from "./resultGridViewportStore"

const NotebookViewports = createContext<Map<
  string,
  ResultGridViewportStore
> | null>(null)

// A cell can lose its view without leaving the notebook (e.g. under spotlight).
// Keep the scroll stores at notebook scope, keyed by the live cell IDs.
export const NotebookViewportScope = ({
  cells,
  children,
}: React.PropsWithChildren<{ cells: readonly { id: string }[] }>) => {
  const stores = useMemo(() => new Map<string, ResultGridViewportStore>(), [])
  // The view saves its last offset during layout cleanup; prune afterwards.
  useEffect(() => {
    const liveIds = new Set(cells.map(({ id }) => id))
    for (const [id, store] of stores) {
      if (!liveIds.has(id)) {
        store.clear()
        stores.delete(id)
      }
    }
  }, [cells, stores])
  useEffect(
    () => () => {
      for (const store of stores.values()) store.clear()
      stores.clear()
    },
    [stores],
  )

  return (
    <NotebookViewports.Provider value={stores}>
      {children}
    </NotebookViewports.Provider>
  )
}

export const CellViewportScope = ({
  cellId,
  children,
}: React.PropsWithChildren<{ cellId: string }>) => {
  const stores = useContext(NotebookViewports)
  const store = useMemo(
    () => stores?.get(cellId) ?? createResultGridViewportStore(),
    [stores, cellId],
  )
  useLayoutEffect(() => {
    stores?.set(cellId, store)
  }, [stores, cellId, store])
  useEffect(() => {
    if (!stores) return () => store.clear()
  }, [stores, store])
  return (
    <ResultGridViewportContext.Provider value={store}>
      {children}
    </ResultGridViewportContext.Provider>
  )
}
