import React from "react"
import styled, { useTheme } from "styled-components"
import {
  Box,
  Button,
  Dialog,
  ForwardRef,
  Overlay,
  Text,
} from "../../components"
import { LiteEditor } from "../../components/LiteEditor"
import { Error as ErrorIcon } from "../../components/icons"
import type { SharedSqlConfirmation } from "./sharedSql"

const SqlPreview = styled.div`
  font-size: 1.4rem;
  margin-top: 2rem;
  padding: 0 2rem;
  color: ${({ theme }) => theme.color.contentPrimary};
  max-height: 70vh;
  overflow-y: auto;
`

const WarningIcon = styled(ErrorIcon)`
  flex-shrink: 0;
  align-self: flex-start;
  margin-top: 0.2rem;
`

type Props = {
  confirmation: SharedSqlConfirmation | null
  onCancel: () => void
  onConfirm: () => void
  onOpenInEditor?: () => void
}

export const SharedSqlConfirmationDialog = ({
  confirmation,
  onCancel,
  onConfirm,
  onOpenInEditor,
}: Props) => {
  const theme = useTheme()
  if (!confirmation) return null
  const multiple = confirmation.statementCount > 1

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onCancel()}>
      <Dialog.Portal>
        <ForwardRef>
          <Overlay primitive={Dialog.Overlay} />
        </ForwardRef>
        <Dialog.Content
          data-hook="share-link-confirmation-dialog"
          maxwidth="56rem"
        >
          <Dialog.Title>
            {multiple ? "Run shared queries?" : "Run shared query?"}
          </Dialog.Title>
          <SqlPreview>
            <Box margin="0 0 2rem 0" gap="0.5rem">
              <WarningIcon size="16px" color={theme.color.statusWarning} />
              <Text color="statusWarning">
                {confirmation.unclassified
                  ? "Could not classify the shared SQL. Review it before running."
                  : `This link contains ${
                      confirmation.writeQueryTypes.length === 1
                        ? "a write statement"
                        : "write statements"
                    } that may modify or delete data.\nOnly run shared queries from sources you trust.`}
              </Text>
            </Box>
            <LiteEditor
              value={confirmation.sql}
              scrollable
              onOpenInEditor={onOpenInEditor}
            />
          </SqlPreview>
          <Dialog.ActionButtons>
            <Dialog.Close asChild>
              <Button
                variant="secondary"
                data-hook="share-link-confirmation-cancel"
              >
                Cancel
              </Button>
            </Dialog.Close>
            <Button
              variant="primary"
              data-hook="share-link-confirmation-confirm"
              onClick={onConfirm}
            >
              {multiple ? "Run queries" : "Run query"}
            </Button>
          </Dialog.ActionButtons>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
