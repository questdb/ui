import React from "react"
import styled, { useTheme } from "styled-components"
import {
  highlightHues,
  isHighlightHue,
  type HighlightHue,
} from "../../../../components/ResultGrid/highlight/types"
import { colorRamp, type ColorRampKind } from "./colorRamp"
import { Field, FieldLabel, SettingsSelect } from "./chartSettingsStyles"

const Preview = styled.span<{ $stops: string[] }>`
  width: 1.8rem;
  height: 1rem;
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
  const options = [undefined, ...highlightHues].map((hue) => ({
    value: hue ?? "",
    label: hue ? hue[0].toUpperCase() + hue.slice(1) : "Default",
    icon: <Preview aria-hidden="true" $stops={colorRamp(kind, color, hue)} />,
  }))
  return (
    <Field as="div">
      <FieldLabel>Color scale</FieldLabel>
      <SettingsSelect
        name="color-scale"
        ariaLabel="Color scale"
        value={isHighlightHue(value) ? value : ""}
        onValueChange={(hue) => onChange(isHighlightHue(hue) ? hue : undefined)}
        options={options}
      />
    </Field>
  )
}
