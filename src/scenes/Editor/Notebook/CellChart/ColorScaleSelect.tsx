import React from "react"
import styled, { useTheme } from "styled-components"
import {
  highlightHues,
  isHighlightHue,
  type HighlightHue,
} from "../../../../components/ResultGrid/highlight/types"
import { paletteLabel } from "../../../../theme/chartPalette"
import { colorRamp, defaultScaleHue, type ColorRampKind } from "./colorRamp"
import { Field, FieldLabel, SettingsSelect } from "./chartSettingsStyles"

const Preview = styled.span<{ $stops: string[] }>`
  display: block;
  width: 5.6rem;
  height: 1.6rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.2rem;
  background: linear-gradient(to right, ${({ $stops }) => $stops.join(", ")});
`

type Props = {
  kind: ColorRampKind
  value?: HighlightHue
  onChange: (value: HighlightHue | undefined) => void
}

export const ColorScaleSelect = ({ kind, value, onChange }: Props) => {
  const { color } = useTheme()
  const automatic = defaultScaleHue(kind)
  const options = highlightHues.map((hue) => ({
    value: hue,
    ariaLabel: paletteLabel(hue),
    label: <Preview aria-hidden="true" $stops={colorRamp(kind, color, hue)} />,
  }))
  return (
    <Field as="div">
      <FieldLabel>Color scale</FieldLabel>
      <SettingsSelect
        name="color-scale"
        ariaLabel="Color scale"
        menuMinWidth="10rem"
        value={isHighlightHue(value) ? value : automatic}
        onValueChange={(hue) => {
          if (isHighlightHue(hue)) onChange(hue === automatic ? undefined : hue)
        }}
        options={options}
      />
    </Field>
  )
}
