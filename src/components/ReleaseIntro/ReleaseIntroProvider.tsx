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
import { readShareLinkParams } from "../../scenes/Editor/Monaco/utils"
import { isPairAwaitingConsent } from "../../utils/mcp/mcpBridgeStorage"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import {
  getReleaseDefinition,
  hasSeenReleaseIntro,
  markReleaseIntroSeen,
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
  const previewOverride = useMemo(() => readReleasePreviewParam(), [])
  const release = useMemo(
    () => getReleaseDefinition(settings, previewOverride),
    [previewOverride, settings],
  )
  const isAvailable = release !== null

  const [autoOpen] = useState(() => {
    if (!release) return false
    return shouldAutoShowReleaseIntro({
      seen: hasSeenReleaseIntro(release.storageKey),
      release,
      consoleConfig,
      previewOverride,
      dialogPending:
        isPairAwaitingConsent() || Boolean(readShareLinkParams().executeQuery),
    })
  })
  const [isOpen, setIsOpen] = useState(autoOpen)
  const [origin, setOrigin] = useState<LogoOrigin | undefined>(undefined)
  const autoCheckedRef = useRef(false)

  useEffect(() => {
    if (autoCheckedRef.current || !release || !autoOpen) return
    autoCheckedRef.current = true
    if (!previewOverride) {
      markReleaseIntroSeen(release.storageKey)
    }
    void trackEvent(ConsoleEvent.RELEASE_INTRO_OPEN, {
      release: release.storageKey,
      trigger: previewOverride ? "preview" : "auto",
    })
  }, [autoOpen, previewOverride, release])

  const openIntro = useCallback(
    (nextOrigin?: LogoOrigin) => {
      if (!release) return
      if (!previewOverride) {
        markReleaseIntroSeen(release.storageKey)
      }
      void trackEvent(ConsoleEvent.RELEASE_INTRO_OPEN, {
        release: release.storageKey,
        trigger: "help",
      })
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
