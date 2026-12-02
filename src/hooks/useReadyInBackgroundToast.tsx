import React, { useCallback } from "react"
import styled from "styled-components"
import { Button } from "../components/Button"
import { Text } from "../components/Text"
import { toast } from "../components/Toast"
import { useSelectTab } from "./useSelectTab"

const Notice = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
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
    <Button size="sm" variant="secondary" onClick={onView}>
      View
    </Button>
  </Notice>
)

// The one notice of a monitoring dashboard or a result-pane notebook that is
// ready but stayed in the background, whatever kept it there (the user or
// agent moved to another tab, or the editor was busy). Its View selects the
// tab as a click on it in the tab bar does. A click anywhere closes the toast.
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
