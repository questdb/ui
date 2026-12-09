/*******************************************************************************
 *     ___                  _   ____  ____
 *    / _ \ _   _  ___  ___| |_|  _ \| __ )
 *   | | | | | | |/ _ \/ __| __| | | |  _ \
 *   | |_| | |_| |  __/\__ \ |_| |_| | |_) |
 *    \__\_\\__,_|\___||___/\__|____/|____/
 *
 *  Copyright (c) 2014-2019 Appsicle
 *  Copyright (c) 2019-2022 QuestDB
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 ******************************************************************************/

import type { Placement, Options } from "@popperjs/core"
import React, {
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"
import ReactDOM from "react-dom"
import { CSSTransition } from "react-transition-group"

import { usePopper, usePopperStyles, useTransition } from "../../hooks"
import { TransitionDuration } from "../Transition"
import { claimEscape, isEscape, isEscapeClaimed } from "../../utils/escapeKey"

type Props = Readonly<{
  active?: boolean
  children: ReactNode
  placement?: Placement
  modifiers?: Options["modifiers"]
  onToggle?: (_active: boolean) => void
  trigger?: ReactNode
}>

type TriggerProps = {
  onClick: () => void
  ref: React.Ref<HTMLElement>
}

export const PopperToggle = ({
  active,
  children,
  modifiers = [],
  onToggle,
  placement = "auto",
  trigger,
}: Props) => {
  const [container] = useState<HTMLElement>(document.createElement("div"))
  const transitionNodeRef = useRef(container)
  const transitionTimeoutId = useRef<number | undefined>(undefined)
  const [_active, setActive] = useState(false)
  const [triggerElement, setTriggerElement] = useState<HTMLElement | null>(null)
  const { attributes, styles } = usePopper(triggerElement, container, {
    modifiers: [
      ...modifiers,
      {
        name: "eventListeners",
        enabled: _active,
      },
    ],
    placement,
  })

  const handleClick = useCallback(() => {
    const state = !_active
    setActive(state)

    if (onToggle) {
      onToggle(state)
    }
  }, [_active, onToggle])

  const handleMouseDown = useCallback(
    (event: TouchEvent | MouseEvent) => {
      const target = event.target as Element

      if (container.contains(target) || triggerElement?.contains(target)) {
        return
      }

      if (target?.closest?.("[data-radix-popper-content-wrapper]")) {
        return
      }

      if (_active) {
        setActive(false)
        if (onToggle) {
          onToggle(false)
        }
      }
    },
    [container, onToggle, triggerElement, _active],
  )

  // An overlay: claims Escape in the capture phase, before the focused
  // control underneath it (utils/escapeKey.ts). The listener sits on <body>,
  // not the document, so it always runs after Radix layers (document capture):
  // a menu or dialog opened over the popper closes first, whatever order the
  // listeners were added in.
  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (!isEscape(event) || !_active || isEscapeClaimed(event)) return
      claimEscape(event)
      setActive(false)

      if (onToggle) {
        onToggle(false)
      }
    },
    [_active, onToggle],
  )

  usePopperStyles(container, styles.popper)

  useTransition(container, _active, transitionTimeoutId)

  useEffect(() => {
    if (typeof active !== "undefined") {
      setActive(active)
    }
  }, [active])

  useEffect(() => {
    document.body.appendChild(container)

    return () => {
      clearTimeout(transitionTimeoutId.current)
      if (document.body.contains(container)) {
        document.body.removeChild(container)
      }
    }
  }, [container])

  useEffect(() => {
    document.addEventListener("mousedown", handleMouseDown)
    document.addEventListener("touchstart", handleMouseDown)
    document.body.addEventListener("keydown", handleKeyDown, true)

    return () => {
      document.removeEventListener("mousedown", handleMouseDown)
      document.removeEventListener("touchstart", handleMouseDown)
      document.body.removeEventListener("keydown", handleKeyDown, true)
    }
  }, [handleMouseDown, handleKeyDown])

  return (
    <>
      {React.isValidElement<TriggerProps>(trigger) &&
        React.cloneElement(trigger, {
          onClick: handleClick,
          ref: setTriggerElement,
        })}

      {React.isValidElement<Record<string, unknown>>(children) && (
        <CSSTransition
          nodeRef={transitionNodeRef}
          classNames="fade-reg"
          in={_active}
          timeout={TransitionDuration.REG}
          unmountOnExit
        >
          <>
            {ReactDOM.createPortal(
              React.cloneElement(children, {
                ...attributes.popper,
              }),
              container,
            )}
          </>
        </CSSTransition>
      )}
    </>
  )
}
