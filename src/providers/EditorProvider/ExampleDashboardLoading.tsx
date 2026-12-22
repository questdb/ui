import React from "react"
import styled from "styled-components"
import { LoadingSpinner } from "../../components/LoadingSpinner"
import { Text } from "../../components/Text"

const Root = styled.div<{ $inPane: boolean }>`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1.2rem;
  width: 100%;
  height: ${({ $inPane }) => ($inPane ? "100%" : "100vh")};
  background: ${({ theme, $inPane }) =>
    $inPane ? theme.color.surfaceStage : theme.color.surfaceBase};
`

export const ExampleDashboardLoading = ({
  title,
  inPane = false,
}: {
  title: string
  inPane?: boolean
}) => (
  <Root
    $inPane={inPane}
    role="status"
    aria-live="polite"
    data-hook={inPane ? "dashboard-pane-loading" : "example-dashboard-loading"}
  >
    <LoadingSpinner size="3.2rem" />
    <Text color="contentSecondary">Loading {title}…</Text>
  </Root>
)
