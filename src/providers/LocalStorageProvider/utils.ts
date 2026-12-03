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

import { MAX_COLUMN_WIDTH_BOUNDS } from "../../components/ResultGrid/dimensions"
import type { MaxColumnWidth } from "../../components/ResultGrid/types"
import { getValue } from "../../utils/localStorage"
import { StoreKey } from "../../utils/localStorage/types"
import {
  LeftPanelType,
  type LeftPanelState,
  type RunWithSelectionMode,
} from "./types"

export const DEFAULT_LEFT_PANEL_WIDTH = 350

const isLeftPanelType = (value: unknown): value is LeftPanelType =>
  Object.values<unknown>(LeftPanelType).includes(value)

// The user's stored left-panel choice: the panel they showed, or null after
// they hid it, and its width. Anything else, including an unknown panel from
// another version, is no choice at all, so the defaults apply.
export const parseLeftPanelState = (value: string): LeftPanelState | null => {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null) return null
  const { type, width } = parsed as Record<string, unknown>
  if (type !== null && !isLeftPanelType(type)) return null
  return {
    type,
    width:
      typeof width === "number" && Number.isFinite(width) && width > 0
        ? width
        : DEFAULT_LEFT_PANEL_WIDTH,
  }
}

export const readStoredLeftPanelState = (): LeftPanelState | null =>
  parseLeftPanelState(getValue(StoreKey.LEFT_PANEL_STATE))

export const parseBoolean = (value: string, defaultValue: boolean): boolean =>
  value ? value === "true" : defaultValue

export const parseRunWithSelectionMode = (
  value: string,
): RunWithSelectionMode => {
  if (value === "partial" || value === "complete" || value === "off")
    return value
  if (value === "false") return "off"
  return "partial"
}

export const parseInteger = (value: string, defaultValue: number): number =>
  isNaN(parseInt(value)) ? defaultValue : parseInt(value)

export const parseMaxColumnWidth = (value: string): MaxColumnWidth => {
  const parsed = parseInt(value)
  if (isNaN(parsed)) return "auto"
  return Math.min(
    Math.max(parsed, MAX_COLUMN_WIDTH_BOUNDS.min),
    MAX_COLUMN_WIDTH_BOUNDS.max,
  )
}

export const isMaxColumnWidthDraftValid = (draft: string): boolean => {
  if (draft === "") return true
  if (!/^\d+$/.test(draft)) return false
  const width = parseInt(draft)
  return (
    width >= MAX_COLUMN_WIDTH_BOUNDS.min && width <= MAX_COLUMN_WIDTH_BOUNDS.max
  )
}
