import React, { useState } from "react"
import { useTheme } from "styled-components"
import { ColorPalette, Popover } from "../../../../components"
import {
  highlightColorTokens,
  hueOfToken,
  type HighlightColorToken,
} from "../../../../components/ResultGrid/highlight"
import { paletteLabel } from "../../../../theme/chartPalette"
import { SwatchButton } from "./highlightSettingsStyles"

type Props = {
  value?: HighlightColorToken
  label: string
  onChange: (token: HighlightColorToken) => void
}

export const ColorSwatch: React.FC<Props> = ({ value, label, onChange }) => {
  const theme = useTheme()
  const [open, setOpen] = useState(false)

  const selection = value ? paletteLabel(hueOfToken(value)) : undefined
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      trigger={
        <SwatchButton
          type="button"
          aria-label={selection ? `${label}: ${selection}` : label}
          title={label}
          $color={value ? theme.color[value] : theme.color.surfaceInput}
        />
      }
    >
      <ColorPalette
        tokens={highlightColorTokens}
        selectedToken={value}
        onSelect={(token) => {
          onChange(token)
          setOpen(false)
        }}
      />
    </Popover>
  )
}
