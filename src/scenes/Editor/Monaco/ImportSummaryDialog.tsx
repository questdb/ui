import React from "react"
import styled, { useTheme } from "styled-components"
import {
  Dialog,
  ForwardRef,
  Box,
  Button,
  Overlay,
  Text,
} from "../../../components"
import {
  WarningCircleIcon,
  UploadSimpleIcon,
  ChartLineIcon,
  CheckCircleIcon,
  FileTextIcon,
} from "@phosphor-icons/react"
import type { VariableImportReport } from "./importTabs"

export type SkippedTab = {
  label: string
  reason: string
  isMetricsTab?: boolean
  isExistingArchived?: boolean
}

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  importedCount: number
  skippedTabs: SkippedTab[]
  variableReports: VariableImportReport[]
}

const Content = styled(Dialog.Content).attrs({ maxwidth: "64rem" })`
  display: flex;
  flex-direction: column;
`

const StyledDescription = styled(Dialog.Description)`
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
  min-height: 0;
  margin-bottom: 0;
`

const SkippedList = styled.div`
  max-height: 40vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
`

const SkippedItem = styled(Box).attrs({
  align: "flex-start",
  gap: "1rem",
})`
  overflow-wrap: anywhere;
  padding: 1rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border-radius: 0.4rem;
  border-left: 3px solid ${({ theme }) => theme.color.statusWarning};
`

const TabLabel = styled(Text).attrs({
  color: "contentPrimary",
  ellipsis: true,
})`
  flex: auto;
  min-width: 0;
`

// A reason that does not fit beside the whole name goes below it.
const SkippedDetails = styled.div`
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem 1rem;
  min-width: 0;
`

const VariablesItem = styled(SkippedItem)`
  border-left-color: ${({ theme }) => theme.color.statusInfo};
`

const VariableLines = styled.div`
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 0.3rem;
`

const atNames = (list: string[]) => list.map((name) => `@${name}`).join(", ")

const SummaryStats = styled(Box).attrs({
  gap: "2rem",
})`
  padding: 1rem;
  background: ${({ theme }) => theme.color.surfaceRaised};
  border-radius: 0.4rem;
`

const StatItem = styled(Box).attrs({
  align: "center",
  gap: "0.5rem",
})``

const BufferStatus = styled.span`
  color: ${({ theme }) => theme.color.contentSecondary};
  font-size: 1rem;
  margin-left: 0.4rem;
  padding: 0.2rem 0.4rem;
  background: ${({ theme }) => theme.color.interactionNeutral};
  border-radius: 0.2rem;
`

export const ImportSummaryDialog = ({
  open,
  onOpenChange,
  importedCount,
  skippedTabs,
  variableReports,
}: Props) => {
  const theme = useTheme()

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <ForwardRef>
          <Overlay primitive={Dialog.Overlay} />
        </ForwardRef>
        <Content
          data-hook="import-summary-dialog"
          onEscapeKeyDown={() => onOpenChange(false)}
        >
          <Dialog.Title>
            <Box gap="1rem">
              <UploadSimpleIcon size={20} />
              Import Summary
            </Box>
          </Dialog.Title>

          <StyledDescription asChild>
            <div>
              <SummaryStats>
                <StatItem>
                  <CheckCircleIcon
                    size={20}
                    weight="fill"
                    color={theme.color.statusSuccess}
                  />
                  <Text color="statusSuccess" size="md">
                    {importedCount} tab{importedCount === 1 ? "" : "s"} imported
                  </Text>
                </StatItem>
                {skippedTabs.length > 0 && (
                  <StatItem>
                    <WarningCircleIcon
                      size={20}
                      weight="fill"
                      color={theme.color.statusWarning}
                    />
                    <Text color="statusWarning" size="md">
                      {skippedTabs.length} tab
                      {skippedTabs.length === 1 ? "" : "s"} skipped
                    </Text>
                  </StatItem>
                )}
              </SummaryStats>

              {skippedTabs.length > 0 && (
                <SkippedList data-hook="import-summary-skipped-list">
                  {skippedTabs.map((tab) => (
                    <SkippedItem
                      key={`${tab.label}-${Math.random()}`}
                      data-hook="import-summary-skipped-item"
                    >
                      {tab.isMetricsTab ? (
                        <ChartLineIcon
                          size={18}
                          color={theme.color.statusInfo}
                        />
                      ) : (
                        <FileTextIcon
                          size={18}
                          color={theme.color.contentPrimary}
                        />
                      )}
                      <SkippedDetails>
                        <TabLabel title={tab.label}>{tab.label}</TabLabel>
                        {tab.isExistingArchived && (
                          <BufferStatus>closed</BufferStatus>
                        )}
                        <Text color="statusWarning" size="sm">
                          {tab.reason}
                        </Text>
                      </SkippedDetails>
                    </SkippedItem>
                  ))}
                </SkippedList>
              )}
              {variableReports.length > 0 && (
                <SkippedList data-hook="import-summary-variables-list">
                  {variableReports.map((report, index) => (
                    <VariablesItem
                      // eslint-disable-next-line react/no-array-index-key -- two notebooks can have one name, and the list never changes its order
                      key={index}
                      data-hook="import-summary-variables-item"
                    >
                      <FileTextIcon
                        size={18}
                        color={theme.color.contentPrimary}
                      />
                      <VariableLines>
                        <TabLabel title={report.label}>{report.label}</TabLabel>
                        {report.reusedGlobals.length > 0 && (
                          <Text color="contentSecondary" size="sm">
                            Uses existing globals:{" "}
                            {atNames(report.reusedGlobals)}
                          </Text>
                        )}
                        {report.localizedGlobals.length > 0 && (
                          <Text color="contentSecondary" size="sm">
                            Imported as notebook variables:{" "}
                            {atNames(report.localizedGlobals)}
                          </Text>
                        )}
                        {report.sharedNames.length > 0 && (
                          <Text color="statusWarning" size="sm">
                            Same name as a global: {atNames(report.sharedNames)}
                          </Text>
                        )}
                        {report.dropped.length > 0 && (
                          <Text color="statusWarning" size="sm">
                            Dropped, not recognized: {atNames(report.dropped)}
                          </Text>
                        )}
                      </VariableLines>
                    </VariablesItem>
                  ))}
                </SkippedList>
              )}
            </div>
          </StyledDescription>

          <Dialog.ActionButtons>
            <Dialog.Close asChild>
              <Button
                variant="secondary"
                data-hook="import-summary-close"
                onClick={() => onOpenChange(false)}
              >
                Close
              </Button>
            </Dialog.Close>
          </Dialog.ActionButtons>
        </Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
