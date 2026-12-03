import React, { useCallback } from "react"
import styled from "styled-components"
import { Text } from "../components/Text"
import { TextButton } from "../components/TextButton"
import { toast } from "../components/Toast"
import { useSelectTab } from "./useSelectTab"

const Notice = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
`

const ViewLink = styled(TextButton)`
  flex-shrink: 0;
`

const ReadyInBackgroundNotice = ({
  label,
  onView,
}: {
  label: string
  onView: () => void
}) => (
  <Notice>
    <Text color="contentPrimary">{label} is ready.</Text>
    <ViewLink onClick={onView}>View</ViewLink>
  </Notice>
)

// The one notice of a monitoring dashboard or a result-pane notebook that is
// ready but stayed in the background. Its View selects the tab as a click
// on it in the tab bar does. A click anywhere closes the toast.
export const useReadyInBackgroundToast = () => {
  const selectTab = useSelectTab()
  return useCallback(
    (bufferId: number, label: string) => {
      toast.info(
        <ReadyInBackgroundNotice
          label={label}
          onView={() => void selectTab(bufferId)}
        />,
      )
    },
    [selectTab],
  )
}
