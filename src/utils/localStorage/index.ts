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

import { StoreKey } from "./types"

export const getValue = (key: StoreKey) => localStorage.getItem(key) ?? ""

const announceSettingsChange = (key: StoreKey) => {
  if (
    key === StoreKey.AI_ASSISTANT_SETTINGS &&
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function"
  )
    window.dispatchEvent(new Event(StoreKey.AI_ASSISTANT_SETTINGS))
}

export const setValue = (key: StoreKey, value: string) => {
  localStorage.setItem(key, value)
  announceSettingsChange(key)
}

export const removeValue = (key: StoreKey) => {
  localStorage.removeItem(key)
  announceSettingsChange(key)
}

export const onAiAssistantSettingsChanged = (listener: () => void) => {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  )
    return () => undefined
  window.addEventListener(StoreKey.AI_ASSISTANT_SETTINGS, listener)
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === StoreKey.AI_ASSISTANT_SETTINGS) listener()
  }
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(StoreKey.AI_ASSISTANT_SETTINGS, listener)
    window.removeEventListener("storage", onStorage)
  }
}
