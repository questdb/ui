import React, {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useSettings } from "../../providers/SettingsProvider"
import { useLocalStorage } from "../../providers/LocalStorageProvider"
import { getValue, setValue } from "../../utils/localStorage"
import { StoreKey } from "../../utils/localStorage/types"
import {
  getReleaseDefinition,
  readReleasePreviewParam,
  shouldAutoShowReleaseIntro,
} from "./releaseIntroData"
import type { LogoOrigin } from "./types"

const ReleaseIntroOverlayLazy = lazy(() => import("./ReleaseIntroOverlay"))

type ReleaseIntroContextValue = {
  openIntro: (origin?: LogoOrigin) => void
  closeIntro: () => void
  isOpen: boolean
  isAvailable: boolean
}

const ReleaseIntroContext = createContext<ReleaseIntroContextValue>({
  openIntro: () => {},
  closeIntro: () => {},
  isOpen: false,
  isAvailable: false,
})

export const useReleaseIntro = () => useContext(ReleaseIntroContext)

export const ReleaseIntroProvider = ({
  children,
}: {
  children: React.ReactNode
}) => {
  const { settings, consoleConfig } = useSettings()
  const { notebookOnboarding } = useLocalStorage()
  const previewOverride = useMemo(() => readReleasePreviewParam(), [])
  const release = useMemo(
    () => getReleaseDefinition(settings, previewOverride),
    [previewOverride, settings],
  )
  const isAvailable = release !== null

  const [isOpen, setIsOpen] = useState(false)
  const [origin, setOrigin] = useState<LogoOrigin | undefined>(undefined)
  const autoCheckedRef = useRef(false)

  useEffect(() => {
    if (autoCheckedRef.current) return
    autoCheckedRef.current = true
    if (!release) return
    const seenVersion = getValue(StoreKey.RELEASE_INTRO_VERSION) || null
    if (
      shouldAutoShowReleaseIntro({
        seenVersion,
        release,
        consoleConfig,
        notebookOnboarding,
        previewOverride,
      })
    ) {
      if (!previewOverride) {
        setValue(StoreKey.RELEASE_INTRO_VERSION, release.versionKey)
      }
      setIsOpen(true)
    }
  }, [consoleConfig, notebookOnboarding, previewOverride, release])

  const openIntro = useCallback(
    (nextOrigin?: LogoOrigin) => {
      if (!release) return
      if (!previewOverride) {
        setValue(StoreKey.RELEASE_INTRO_VERSION, release.versionKey)
      }
      setOrigin(nextOrigin)
      setIsOpen(true)
    },
    [previewOverride, release],
  )

  const closeIntro = useCallback(() => {
    setIsOpen(false)
  }, [])

  const value = useMemo(
    () => ({ openIntro, closeIntro, isOpen, isAvailable }),
    [openIntro, closeIntro, isOpen, isAvailable],
  )

  return (
    <ReleaseIntroContext.Provider value={value}>
      {children}
      {isOpen && release && (
        <Suspense fallback={null}>
          <ReleaseIntroOverlayLazy
            release={release}
            origin={origin}
            onClose={closeIntro}
          />
        </Suspense>
      )}
    </ReleaseIntroContext.Provider>
  )
}
