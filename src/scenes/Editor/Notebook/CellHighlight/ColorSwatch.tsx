import React, { useState } from "react"
import { useTheme } from "styled-components"
import { ColorPalette, Popover } from "../../../../components"
import {
  highlightColorTokens,
  hueOfToken,
  type HighlightColorToken,
} from "../../../../components/ResultGrid/highlight"
import { SwatchButton } from "./highlightSettingsStyles"

const defaultToken = "contentPrimary"
const tokensWithDefault = [defaultToken, ...highlightColorTokens] as const

type Props = {
  value?: HighlightColorToken
  onDefault?: () => void
  savedColour?: string
  label: string
  onChange: (token: HighlightColorToken) => void
}

export const ColorSwatch: React.FC<Props> = ({
  value,
  label,
  onChange,
  onDefault,
  savedColour,
}) => {
  const theme = useTheme()
  const [open, setOpen] = useState(false)

  const colourName = value
    ? hueOfToken(value)
    : savedColour
      ? "Saved colour"
      : "Default color"
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      trigger={
        <SwatchButton
          type="button"
          aria-label={`${label}: ${colourName}`}
          title={`${label}: ${colourName}`}
          $color={
            value
              ? theme.color[value]
              : (savedColour ?? theme.color.contentPrimary)
          }
        />
      }
    >
      <ColorPalette
        tokens={onDefault ? tokensWithDefault : highlightColorTokens}
        labelFor={(token) =>
          token === defaultToken ? "Default color" : hueOfToken(token)
        }
        selectedToken={
          value ?? (onDefault && !savedColour ? defaultToken : undefined)
        }
        onSelect={(token) => {
          if (token === defaultToken) onDefault?.()
          else onChange(token)
          setOpen(false)
        }}
      />
    </Popover>
  )
}
