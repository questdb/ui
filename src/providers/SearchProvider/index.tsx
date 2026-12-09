import React, {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"
import { useLocalStorage } from "../LocalStorageProvider"
import { LeftPanelType } from "../LocalStorageProvider/types"
import type { SearchPanelRef } from "../../scenes/Search/SearchPanel"
import {
  useFullscreen,
  useRevealSelectedPanel,
} from "../../scenes/Layout/fullscreen"

export type SearchState = {
  isSearchPanelOpen: boolean
  setSearchPanelOpen: (open: boolean) => void
  toggleSearchPanel: () => void
  searchPanelRef: React.RefObject<SearchPanelRef | null>
}

const defaultValues: SearchState = {
  isSearchPanelOpen: false,
  setSearchPanelOpen: () => {},
  toggleSearchPanel: () => {},
  searchPanelRef: { current: null },
}

const SearchContext = createContext<SearchState>(defaultValues)

export const SearchProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { leftPanelState, updateLeftPanelState } = useLocalStorage()
  const isSearchPanelOpen = leftPanelState.type === LeftPanelType.SEARCH
  const fullscreen = useFullscreen()
  const revealSelectedPanel = useRevealSelectedPanel()
  const searchPanelRef = useRef<SearchPanelRef>(null)
  const wasSearchPanelOpen = useRef(isSearchPanelOpen)
  const [keyboardFocusRequested, setKeyboardFocusRequested] = useState(false)

  useEffect(() => {
    const justOpened = isSearchPanelOpen && !wasSearchPanelOpen.current
    wasSearchPanelOpen.current = isSearchPanelOpen

    // A selected panel can still be hidden until the Fullscreen exit commits.
    // Retain the shortcut's focus request while hidden, unless Search closes.
    if (isSearchPanelOpen && fullscreen) return
    if (keyboardFocusRequested) setKeyboardFocusRequested(false)
    if (isSearchPanelOpen && (justOpened || keyboardFocusRequested)) {
      searchPanelRef.current?.focusSearchInput()
    }
  }, [fullscreen, isSearchPanelOpen, keyboardFocusRequested])

  const setSearchPanelOpen = useCallback(
    (open: boolean) => {
      if (open) {
        updateLeftPanelState({
          type: LeftPanelType.SEARCH,
          width: leftPanelState.width,
        })
        // A changed selection already ends Fullscreen. Reselecting Search
        // needs an explicit request to reveal it.
        if (isSearchPanelOpen) revealSelectedPanel?.()
      } else {
        updateLeftPanelState({
          type: null,
          width: leftPanelState.width,
        })
      }
    },
    [
      isSearchPanelOpen,
      leftPanelState.width,
      revealSelectedPanel,
      updateLeftPanelState,
    ],
  )

  // From the panel on screen: the showcase default or another console window
  // can leave a different panel stored.
  const toggleSearchPanel = useCallback(
    () => setSearchPanelOpen(!isSearchPanelOpen),
    [isSearchPanelOpen, setSearchPanelOpen],
  )

  const handleGlobalSearch = useCallback(
    (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        (event.key === "f" || event.key === "F")
      ) {
        event.preventDefault()
        setKeyboardFocusRequested(true)
        setSearchPanelOpen(true)
      }
    },
    [setSearchPanelOpen],
  )

  useEffect(() => {
    document.addEventListener("keydown", handleGlobalSearch)
    return () => {
      document.removeEventListener("keydown", handleGlobalSearch)
    }
  }, [handleGlobalSearch])

  return (
    <SearchContext.Provider
      value={{
        isSearchPanelOpen,
        setSearchPanelOpen,
        toggleSearchPanel,
        searchPanelRef,
      }}
    >
      {children}
    </SearchContext.Provider>
  )
}

export const useSearch = () => useContext(SearchContext)
