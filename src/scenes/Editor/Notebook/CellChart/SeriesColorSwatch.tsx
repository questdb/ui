import React from "react"
import styled, { useTheme } from "styled-components"
import { SelectMenu } from "../../../../components"
import { ButtonBase } from "../../../../components/Button"
import {
  highlightHues,
  tokenOfHue,
  type HighlightHue,
} from "../../../../components/ResultGrid/highlight/types"
import { paletteLabel } from "../../../../theme/chartPalette"
import { ColorOptionSwatch } from "./chartSettingsStyles"

const Swatch = styled(ButtonBase)<{ $color: string }>`
  flex: none;
  width: 1.8rem;
  height: 1.8rem;
  padding: 0;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.3rem;
  background: ${({ $color }) => $color};
`

type Props = {
  label: string
  defaultColor?: HighlightHue
  value?: HighlightHue
  onChange: (hue: HighlightHue) => void
}

export const SeriesColorSwatch = ({
  label,
  defaultColor,
  value,
  onChange,
}: Props) => {
  const { color: theme } = useTheme()
  const hue = value ?? defaultColor
  const name = hue ? paletteLabel(hue) : undefined
  return (
    <SelectMenu.Root>
      <SelectMenu.CustomTrigger asChild>
        <Swatch
          type="button"
          aria-label={name ? `${label}: ${name}` : label}
          title={label}
          $color={hue ? theme[tokenOfHue(hue)] : theme.surfaceInput}
        />
      </SelectMenu.CustomTrigger>
      <SelectMenu.Portal>
        <SelectMenu.Content align="start" sideOffset={4} minWidth="6.4rem">
          <SelectMenu.RadioGroup value={hue ?? ""}>
            {highlightHues.map((choice) => (
              <SelectMenu.Item
                key={choice}
                value={choice}
                aria-label={paletteLabel(choice)}
                textValue={paletteLabel(choice)}
                onSelect={() => {
                  if (choice !== value) onChange(choice)
                }}
              >
                <ColorOptionSwatch $color={theme[tokenOfHue(choice)]} />
              </SelectMenu.Item>
            ))}
          </SelectMenu.RadioGroup>
        </SelectMenu.Content>
      </SelectMenu.Portal>
    </SelectMenu.Root>
  )
}
