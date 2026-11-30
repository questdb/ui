import React, { useEffect, useMemo } from "react"
import {
  createResultGridViewportStore,
  ResultGridViewportContext,
} from "./resultGridViewportStore"

// Holds one grid viewport store per cell, above its Edit and Preview views, so
// switching the mode keeps each grid where the user scrolled it.
export const CellViewportScope = ({
  children,
}: {
  children: React.ReactNode
}) => {
  const store = useMemo(() => createResultGridViewportStore(), [])
  useEffect(() => () => store.clear(), [store])
  return (
    <ResultGridViewportContext.Provider value={store}>
      {children}
    </ResultGridViewportContext.Provider>
  )
}
