import React from "react"
import styled, { useTheme } from "styled-components"
import * as RadixDropdownMenu from "@radix-ui/react-dropdown-menu"
import { CheckIcon } from "@phosphor-icons/react"
import { SelectMenu } from "../../../../components"
import { ButtonBase } from "../../../../components/Button"
import { menuItemStyles } from "../../../../components/menuStyles"
import { pickReadableTextColor } from "../../../../utils/readableTextColor"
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

const ColorItem = styled(RadixDropdownMenu.RadioItem)`
  ${menuItemStyles}
  justify-content: center;
  min-height: 2.8rem;
  padding: 0.4rem;
`

const ColorTile = styled(ColorOptionSwatch)`
  display: grid;
  place-items: center;
  width: 1.8rem;
  height: 1.8rem;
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
  const hue = value ?? defaultColor ?? highlightHues[0]
  return (
    <SelectMenu.Root>
      <SelectMenu.CustomTrigger asChild>
        <Swatch
          type="button"
          aria-label={`${label}: ${paletteLabel(hue)}`}
          title={label}
          $color={theme[tokenOfHue(hue)]}
        />
      </SelectMenu.CustomTrigger>
      <SelectMenu.Portal>
        <SelectMenu.Content align="end" sideOffset={4} minWidth="3.6rem">
          <SelectMenu.RadioGroup value={hue}>
            {highlightHues.map((choice) => {
              const color = theme[tokenOfHue(choice)]
              const label = paletteLabel(choice)
              return (
                <ColorItem
                  key={choice}
                  value={choice}
                  aria-label={label}
                  textValue={label}
                  onSelect={() => {
                    if (choice !== value) onChange(choice)
                  }}
                >
                  <ColorTile $color={color}>
                    <RadixDropdownMenu.ItemIndicator asChild>
                      <CheckIcon
                        size={12}
                        weight="bold"
                        color={pickReadableTextColor(color, [
                          theme.contentInverse,
                          theme.neutralInk,
                        ])}
                      />
                    </RadixDropdownMenu.ItemIndicator>
                  </ColorTile>
                </ColorItem>
              )
            })}
          </SelectMenu.RadioGroup>
        </SelectMenu.Content>
      </SelectMenu.Portal>
    </SelectMenu.Root>
  )
}
