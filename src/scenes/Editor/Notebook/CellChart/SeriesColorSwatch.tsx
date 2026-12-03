import React, { useState } from "react"
import styled, { useTheme } from "styled-components"
import { ColorPalette, Popover } from "../../../../components"
import { ButtonBase } from "../../../../components/Button"
import {
  highlightColorTokens,
  hueOfToken,
  isHighlightHue,
  tokenOfHue,
  type HighlightHue,
} from "../../../../components/ResultGrid/highlight/types"

const Swatch = styled(ButtonBase)<{ $color: string }>`
  flex: none;
  width: 2.2rem;
  height: 2.2rem;
  padding: 0;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  background: ${({ $color }) => $color};
`

const Palette = styled.div`
  width: 16rem;
`

const Default = styled(ButtonBase)`
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.5rem;
  width: 100%;
`

const Preview = styled.span<{ $color: string }>`
  width: 1.6rem;
  height: 1.6rem;
  border-radius: 0.2rem;
  background: ${({ $color }) => $color};
`

type Props = {
  label: string
  defaultColor: string
  value?: HighlightHue
  onChange: (hue: HighlightHue | undefined) => void
}

export const SeriesColorSwatch = ({
  label,
  defaultColor,
  value,
  onChange,
}: Props) => {
  const { color: theme } = useTheme()
  const [open, setOpen] = useState(false)
  const hue = isHighlightHue(value) ? value : undefined
  const name = hue ? hue[0].toUpperCase() + hue.slice(1) : "Default"
  const choose = (next: HighlightHue | undefined) => {
    onChange(next)
    setOpen(false)
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      trigger={
        <Swatch
          type="button"
          aria-label={`${label}: ${name}`}
          title={`${label}: ${name}`}
          $color={hue ? theme[tokenOfHue(hue)] : defaultColor}
        />
      }
    >
      <Palette>
        <Default
          type="button"
          aria-pressed={hue === undefined}
          onClick={() => choose(undefined)}
        >
          <Preview aria-hidden="true" $color={defaultColor} />
          Default
        </Default>
        <ColorPalette
          tokens={highlightColorTokens}
          selectedToken={hue && tokenOfHue(hue)}
          labelFor={(token) => {
            const color = hueOfToken(token)
            return color[0].toUpperCase() + color.slice(1)
          }}
          onSelect={(token) => choose(hueOfToken(token))}
        />
      </Palette>
    </Popover>
  )
}
