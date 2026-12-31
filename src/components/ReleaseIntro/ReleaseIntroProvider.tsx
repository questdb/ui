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
import { useSettings } from "../../providers/SettingsProvider/context"
import { readPendingPair } from "../../utils/mcp/mcpBridgeStorage"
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

  // Decide before children mount so the agent promo sees the initial state.
  const [autoIntro] = useState(() => {
    if (
      !release ||
      !shouldAutoShowReleaseIntro({
        seen: hasSeenReleaseIntro(release.storageKey),
        release,
        consoleConfig,
        previewOverride,
      })
    ) {
      return null
    }
    // An approved connection reconnects without a dialog of its own.
    const pair = readPendingPair()
    return pair && !pair.consented ? "skip" : "show"
  })
  const [isOpen, setIsOpen] = useState(autoIntro === "show")
  const [origin, setOrigin] = useState<LogoOrigin | undefined>(undefined)
  const autoCheckedRef = useRef(false)

  useEffect(() => {
    if (autoCheckedRef.current || !release || !autoIntro) return
    autoCheckedRef.current = true
    // Pairing uses up this release's first visit without recording an open.
    if (!previewOverride) {
      markReleaseIntroSeen(release.storageKey)
    }
    if (autoIntro === "skip") return
    void trackEvent(ConsoleEvent.RELEASE_INTRO_OPEN, {
      release: release.storageKey,
      trigger: previewOverride ? "preview" : "auto",
    })
  }, [autoIntro, previewOverride, release])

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
