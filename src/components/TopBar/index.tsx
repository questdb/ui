import React, { useRef } from "react"
import styled from "styled-components"
import Menu from "../../scenes/Editor/Menu"
import { Box } from ".."
import { ButtonBase } from "../Button"
import { useReleaseIntro } from "../ReleaseIntro"
import { Toolbar } from "./toolbar"
import QuestDBLogo from "../../providers/SettingsProvider/QuestDBLogo"
import { TOP_BAR_HEIGHT } from "../../consts"

const Root = styled(Box).attrs({
  align: "center",
  justifyContent: "space-between",
})`
  width: 100%;
  height: ${TOP_BAR_HEIGHT};
  min-height: ${TOP_BAR_HEIGHT};
  gap: 0;
  background: ${({ theme }) => theme.color.surfaceBase};
  border-bottom: 1px solid ${({ theme }) => theme.color.borderDefault};
  box-shadow: 0 6px 18px ${({ theme }) => theme.color.shadowSubtle};
  z-index: 30;
`

const Brand = styled.div`
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 0;
  gap: 1.2rem;
  padding: 0 2rem;
  height: 100%;
  overflow: hidden;
  border-right: 1px solid ${({ theme }) => theme.color.borderSubtle};
`

const Logo = styled.div`
  width: 9.5rem;
  flex: 0 0 9.5rem;
  line-height: 0;
  color: ${({ theme }) => theme.color.contentPrimary};

  svg {
    display: block;
    width: 100%;
    height: auto;
  }
`

const LogoButton = styled(ButtonBase)`
  width: 9.5rem;
  flex: 0 0 9.5rem;
  padding: 0;
  border: 0;
  background: transparent;
  line-height: 0;
  color: ${({ theme }) => theme.color.contentPrimary};
  cursor: pointer;
  border-radius: 0.4rem;
  transition: opacity 150ms ease;

  &:hover {
    opacity: 0.85;
  }

  svg {
    display: block;
    width: 100%;
    height: auto;
  }
`

export const TopBar = () => {
  const { openIntro, isAvailable } = useReleaseIntro()
  const logoRef = useRef<HTMLButtonElement>(null)

  const handleLogoClick = () => {
    const rect = logoRef.current?.getBoundingClientRect()
    openIntro(
      rect ? { x: rect.left + 13, y: rect.top + rect.height / 2 } : undefined,
    )
  }

  return (
    <Root>
      <Brand>
        {isAvailable ? (
          <LogoButton
            ref={logoRef}
            type="button"
            title="What's new in QuestDB"
            aria-label="What's new in QuestDB"
            data-hook="topbar-logo-button"
            onClick={handleLogoClick}
          >
            <QuestDBLogo />
          </LogoButton>
        ) : (
          <Logo>
            <QuestDBLogo />
          </Logo>
        )}
        <Toolbar />
      </Brand>
      <Menu />
    </Root>
  )
}
