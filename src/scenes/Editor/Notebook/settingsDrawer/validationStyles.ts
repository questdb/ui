import styled from "styled-components"

export const FieldError = styled.span`
  font-size: 1.1rem;
  color: ${({ theme }) => theme.color.statusDanger};
`

export const ValidationSummary = styled.span`
  align-self: center;
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.statusDanger};
`
