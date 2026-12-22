import styled, { css } from "styled-components"
import {
  SearchableSelect,
  SelectMenuControl,
  TOOLBAR_CONTROL_HEIGHT,
} from "../../../../components"
import { WarningIcon } from "@phosphor-icons/react"

export const SETTINGS_CONTROL_HEIGHT = TOOLBAR_CONTROL_HEIGHT

const settingsSelectHeight = css`
  && {
    height: ${SETTINGS_CONTROL_HEIGHT};
    min-height: ${SETTINGS_CONTROL_HEIGHT};
  }
`

export const SettingsSelect = styled(SelectMenuControl)`
  ${settingsSelectHeight}
`

export const SettingsSearchableSelect = styled(SearchableSelect)`
  ${settingsSelectHeight}
`

export const IncompatibleIcon = styled(WarningIcon)`
  color: ${({ theme }) => theme.color.statusWarning};
  flex-shrink: 0;
`

export const Field = styled.label`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
`

export const FieldGroup = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
`

export const SettingsFields = styled(FieldGroup)`
  gap: 1rem;
`

export const SettingsSection = styled.section`
  display: flex;
  flex-direction: column;
  gap: 1rem;
  border-top: 1px solid ${({ theme }) => theme.color.borderDefault};
  padding-top: 1.4rem;
`

export const SectionTitle = styled.h4`
  margin: 0 0 0.4rem;
  font-size: 1.4rem;
  line-height: 1.4;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
`

export const FieldLabel = styled.span`
  font-size: 1.2rem;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
`

export const CheckboxRow = styled.label`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 1.2rem;
  color: ${({ theme }) => theme.color.contentPrimary};
  cursor: pointer;
`

export const ColorOptionSwatch = styled.span.attrs({ "aria-hidden": true })<{
  $color: string
}>`
  display: block;
  width: 1.6rem;
  height: 1.6rem;
  border: 1px solid ${({ theme }) => theme.color.borderDefault};
  border-radius: 0.3rem;
  background: ${({ $color }) => $color};
`
