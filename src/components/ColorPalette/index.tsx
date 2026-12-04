import React from "react"
import styled, { useTheme, type DefaultTheme } from "styled-components"
import { Check } from "../icons"
import { ButtonBase } from "../Button"
import { pickReadableTextColor } from "../../utils"

export type ThemeColorToken = keyof DefaultTheme["color"]

const Root = styled.div<{ $rectangular: boolean }>`
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding: ${({ $rectangular }) => ($rectangular ? "0.8rem" : "0.5rem")};
`

const ColorBox = styled(ButtonBase)`
  position: relative;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: 0;
  cursor: pointer;
`

const RectangularColorBox = styled(ColorBox)`
  width: 2.4rem;
  height: 1.7rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.3rem;
  display: grid;
  place-items: center;
  & > svg {
    position: static;
  }
`

const CheckIcon = styled(Check)`
  position: absolute;
`

type Props<Token extends ThemeColorToken> = {
  tokens: readonly Token[]
  selectedToken?: Token
  onSelect: (token: Token) => void
  labelPrefix?: string
  labelFor?: (token: Token) => string
  automatic?: { color: string; onSelect: () => void }
}

export const ColorPalette = <Token extends ThemeColorToken>({
  tokens,
  selectedToken,
  onSelect,
  labelPrefix = "Color",
  labelFor,
  automatic,
}: Props<Token>) => {
  const theme = useTheme()

  const Choice = automatic ? RectangularColorBox : ColorBox
  const swatch = (
    label: string,
    color: string,
    selected: boolean,
    choose: () => void,
    key: string,
  ) => (
    <Choice
      key={key}
      type="button"
      aria-label={label}
      title={key !== "default" && labelFor ? label : undefined}
      aria-pressed={selected}
      style={{ backgroundColor: color }}
      onClick={choose}
    >
      {selected && (
        <CheckIcon
          size={automatic ? "12px" : "16px"}
          color={pickReadableTextColor(color, [
            theme.color.contentInverse,
            theme.color.neutralInk,
          ])}
        />
      )}
    </Choice>
  )

  return (
    <Root $rectangular={automatic !== undefined}>
      {automatic &&
        swatch(
          "Default",
          automatic.color,
          selectedToken === undefined,
          automatic.onSelect,
          "default",
        )}
      {tokens.map((token, index) =>
        swatch(
          labelFor ? labelFor(token) : `${labelPrefix} ${index + 1}`,
          theme.color[token],
          selectedToken === token,
          () => onSelect(token),
          token,
        ),
      )}
    </Root>
  )
}
