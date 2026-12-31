import React, { useLayoutEffect, useRef, useState } from "react"
import styled from "styled-components"
import { Text, Tooltip } from ".."
import type { Color } from "types"

const Message = styled.span`
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  &:focus-visible {
    outline: 1px solid ${({ theme }) => theme.color.borderAccent};
    outline-offset: -1px;
    border-radius: 2px;
  }
`

type Props = {
  message: string | null
  color: Color
}

export const FooterMessage = ({ message, color }: Props) => {
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const messageRef = useRef<HTMLSpanElement>(null)
  const pointerInsideRef = useRef(false)

  const truncatedMessage = truncated && message ? message : undefined

  const measureTruncation = () => {
    const element = messageRef.current
    const isTruncated = Boolean(
      message && element && element.scrollWidth > element.clientWidth,
    )
    setTruncated(isTruncated)
    if (!message || (!isTruncated && !pointerInsideRef.current)) {
      setTooltipOpen(false)
    }
  }

  const handlePointerEnter = () => {
    pointerInsideRef.current = true
    measureTruncation()
  }

  const handlePointerLeave = () => {
    pointerInsideRef.current = false
    setTooltipOpen(false)
  }

  const handleBlur = () => {
    if (!pointerInsideRef.current) {
      setTooltipOpen(false)
    }
  }

  useLayoutEffect(() => {
    if (!message) pointerInsideRef.current = false
    measureTruncation()
    const element = messageRef.current
    if (!element || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measureTruncation)
    observer.observe(element)
    return () => observer.disconnect()
  }, [message])

  return (
    <Tooltip
      content={message}
      placement="top"
      open={truncated && tooltipOpen}
      onOpenChange={setTooltipOpen}
    >
      <Message
        ref={messageRef}
        tabIndex={truncatedMessage ? 0 : undefined}
        title={truncatedMessage}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onFocus={measureTruncation}
        onBlur={handleBlur}
        data-hook="variables-footer-message"
      >
        <Text color={color} size="sm">
          {message}
        </Text>
      </Message>
    </Tooltip>
  )
}
