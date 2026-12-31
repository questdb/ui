import React, { lazy, Suspense, useEffect, useState } from "react"
import { createPortal } from "react-dom"
import styled from "styled-components"
import { useSelector } from "react-redux"
import { selectors } from "../../../store"
import { AIChatErrorBoundary } from "./AIChatErrorBoundary"
import { CircleNotchSpinner } from "../Monaco/icons"

const AIChatWindow = lazy(() => import("./index"))

const LoaderContainer = styled.div`
  display: flex;
  align-items: center;
  background: ${({ theme }) => theme.color.surfaceRaised};
  justify-content: center;
  height: 100%;
  width: 100%;
`

const LoaderFallback = () => {
  const container = document.getElementById("side-panel-right")
  if (!container) return null

  return createPortal(
    <LoaderContainer>
      <CircleNotchSpinner size={24} />
    </LoaderContainer>,
    container,
  )
}

export const AIChatWindowLazy = () => {
  const activeSidebar = useSelector(selectors.console.getActiveSidebar)

  const isOpen = activeSidebar?.type === "aiChat"
  const [hasOpened, setHasOpened] = useState(isOpen)
  useEffect(() => {
    if (isOpen) setHasOpened(true)
  }, [isOpen])

  if (!isOpen && !hasOpened) return null

  return (
    <AIChatErrorBoundary isOpen={isOpen} onDismiss={() => setHasOpened(false)}>
      <Suspense fallback={isOpen ? <LoaderFallback /> : null}>
        <AIChatWindow />
      </Suspense>
    </AIChatErrorBoundary>
  )
}
