import React, { useMemo } from "react"
import { ArrowBendUpRightIcon, NotebookIcon } from "@phosphor-icons/react"
import styled from "styled-components"
import { Button, DropdownMenu } from "../../../components"
import { TOOLBAR_CONTROL_HEIGHT } from "../../../components/Button"
import { useEditor } from "../../../providers/EditorProvider"
import { BufferType, bufferTypeOf } from "../../../store/buffers"
import {
  exceedsCellLineLimit,
  MAX_NOTEBOOK_CELLS,
} from "../../../store/notebook"
import {
  EDITOR_BUSY_HINT,
  useEditorBusy,
  useEditorBusyState,
} from "../../../hooks/useEditorBusy"
import { useNotebookTransfer } from "../../../hooks/useNotebookTransfer"
import { ScreenSize, useScreenSize } from "../../../hooks/useScreenSize"
import { splitEditorScript } from "../../../utils/notebooks/notebookTransfer"
import { NotebookActionIcon } from "../../Result/ResultToolbarAction"

const label = "Convert to notebook"

const useNotebookConversion = (enabled: boolean, minimumStatements = 1) => {
  const { activeBuffer, editorRef } = useEditor()
  const { transfer, busy } = useNotebookTransfer()
  // A conversion would switch tabs and abort the editor's work.
  const editorBusy = useEditorBusyState()
  const isEditorBusy = useEditorBusy()
  // A closed-tab preview (isTemporary) is read-only: no convert control.
  const canConvert =
    enabled &&
    bufferTypeOf(activeBuffer) === BufferType.SQL &&
    !activeBuffer.isPreviewBuffer &&
    !activeBuffer.isTemporary
  const script = canConvert
    ? (editorRef.current?.getValue() ?? activeBuffer.value)
    : ""
  const prepared = useMemo(() => {
    const statements = splitEditorScript(script)
    if (statements.length < minimumStatements) return null
    const selected = statements.slice(0, MAX_NOTEBOOK_CELLS)
    const canCreate = selected.every((sql) => !exceedsCellLineLimit(sql))
    const description = !canCreate
      ? "A query exceeds the cell size limit"
      : statements.length > MAX_NOTEBOOK_CELLS
        ? `First ${MAX_NOTEBOOK_CELLS} of ${statements.length} queries`
        : undefined
    return { selected, canCreate, description }
  }, [minimumStatements, script])
  if (!prepared) return null
  const disabled = busy || !prepared.canCreate || editorBusy
  // A query too large for a cell keeps the conversion unavailable after the
  // editor's work ends, so its reason comes first.
  const description =
    prepared.canCreate && editorBusy ? EDITOR_BUSY_HINT : prepared.description
  const convert = () => {
    if (disabled || isEditorBusy()) return
    const latestScript = editorRef.current?.getValue() ?? activeBuffer.value
    const queries =
      latestScript === script
        ? prepared.selected
        : splitEditorScript(latestScript).slice(0, MAX_NOTEBOOK_CELLS)
    if (
      queries.length < minimumStatements ||
      queries.some(exceedsCellLineLimit)
    )
      return
    void transfer({
      queries: queries.map((sql) => ({ sql })),
      source: "editor_split",
      sourceBufferId: activeBuffer.id,
    })
  }
  return { convert, disabled, busy, description }
}

const ButtonSlot = styled.span`
  position: relative;
  flex: 0 0 ${TOOLBAR_CONTROL_HEIGHT};
  height: ${TOOLBAR_CONTROL_HEIGHT};
`

const RevealLabel = styled.span`
  max-width: 0;
  opacity: 0;
  overflow: hidden;
  white-space: nowrap;
  transition:
    max-width 180ms ease,
    margin-inline 180ms ease,
    opacity 120ms ease;

  @media (prefers-reduced-motion: reduce) {
    transition: none;
  }
`

const ConversionGlyph = styled(NotebookActionIcon)`
  align-items: center;
  flex-shrink: 0;
`

const ConvertButton = styled(Button)`
  position: absolute;
  inset-block-start: 0;
  inset-inline-end: 0;
  width: max-content;
  min-width: ${TOOLBAR_CONTROL_HEIGHT};
  padding-inline: 0.3rem;
  gap: 0;

  &:hover ${RevealLabel}, &:focus-visible ${RevealLabel} {
    max-width: 16rem;
    margin-inline: 0.7rem 0.4rem;
    opacity: 1;
  }
`

export const NotebookFromEditorButton = () => {
  const conversion = useNotebookConversion(useScreenSize() !== ScreenSize.SM, 2)
  if (!conversion) return null
  return (
    <ButtonSlot>
      <ConvertButton
        variant="secondary"
        aria-label={label}
        aria-busy={conversion.busy}
        disabled={conversion.disabled}
        title={conversion.description}
        data-hook="notebook-from-editor-button"
        onClick={conversion.convert}
      >
        <ConversionGlyph aria-hidden="true">
          <ArrowBendUpRightIcon size={10} weight="bold" />
          <NotebookIcon size={16} />
        </ConversionGlyph>
        <RevealLabel aria-hidden="true">{label}</RevealLabel>
      </ConvertButton>
    </ButtonSlot>
  )
}

export const NotebookFromEditorMenu = () => {
  const conversion = useNotebookConversion(useScreenSize() === ScreenSize.SM)
  if (!conversion) return null
  return (
    <DropdownMenu.Item
      icon={<NotebookIcon size={16} />}
      onSelect={conversion.convert}
      disabled={conversion.disabled}
      subtitle={conversion.description}
      data-hook="notebook-from-editor"
    >
      {label}
    </DropdownMenu.Item>
  )
}
