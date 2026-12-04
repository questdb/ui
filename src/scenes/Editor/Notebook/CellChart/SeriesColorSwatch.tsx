import React from "react"
import styled, { useTheme } from "styled-components"
import { SelectMenu } from "../../../../components"
import { ButtonBase } from "../../../../components/Button"
import {
  highlightHues,
  isHighlightHue,
  tokenOfHue,
  type HighlightHue,
} from "../../../../components/ResultGrid/highlight/types"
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

const hueLabel = (hue: HighlightHue) => hue[0].toUpperCase() + hue.slice(1)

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
  const hue = isHighlightHue(value) ? value : undefined
  const name = hue ? hueLabel(hue) : "Default"
  return (
    <SelectMenu.Root>
      <SelectMenu.CustomTrigger asChild>
        <Swatch
          type="button"
          aria-label={`${label}: ${name}`}
          title={hue ? `${label}: ${name}` : label}
          $color={hue ? theme[tokenOfHue(hue)] : defaultColor}
        />
      </SelectMenu.CustomTrigger>
      <SelectMenu.Portal>
        <SelectMenu.Content align="start" sideOffset={4} minWidth="13rem">
          <SelectMenu.RadioGroup value={hue ?? ""}>
            <SelectMenu.Item
              value=""
              aria-label="Default"
              textValue="Default"
              icon={<ColorOptionSwatch $color={defaultColor} />}
              onSelect={() => onChange(undefined)}
            >
              {null}
            </SelectMenu.Item>
            {highlightHues.map((choice) => (
              <SelectMenu.Item
                key={choice}
                value={choice}
                icon={<ColorOptionSwatch $color={theme[tokenOfHue(choice)]} />}
                onSelect={() => onChange(choice)}
              >
                {hueLabel(choice)}
              </SelectMenu.Item>
            ))}
          </SelectMenu.RadioGroup>
        </SelectMenu.Content>
      </SelectMenu.Portal>
    </SelectMenu.Root>
  )
}
