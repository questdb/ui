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

import React, {
  createContext,
  useState,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react"
import {
  getValue,
  onAiAssistantSettingsChanged,
  setValue,
} from "../../utils/localStorage"
import { migrateLocalStorage } from "../../utils/localStorage/migrate"
import { StoreKey } from "../../utils/localStorage/types"
import {
  DEFAULT_LEFT_PANEL_WIDTH,
  parseInteger,
  parseBoolean,
  parseMaxColumnWidth,
  parseRunWithSelectionMode,
  readStoredLeftPanelState,
} from "./utils"
import type { MaxColumnWidth } from "../../components/ResultGrid/types"
import {
  AI_MODEL_VALUE_FORMAT,
  AiAssistantSettings,
  LocalConfig,
  SettingsType,
  LeftPanelState,
  LeftPanelType,
  NotebookOnboarding,
  RunWithSelectionMode,
} from "./types"
import { onReasoningUnsupported } from "../../utils/ai/reasoningFallback"
import { parseAiAssistantSettings } from "../../utils/ai/settings"
import { LOCAL_AGENT_MODEL } from "../../utils/localAgent/localAgentModel"
import { selectedApiModelOf } from "../../utils/localAgent/localAgentSettings"
import {
  readTabModelChoice,
  settingsInTab,
  writeTabModelChoice,
} from "./tabModelChoice"

export const DEFAULT_AI_ASSISTANT_SETTINGS: AiAssistantSettings = {
  modelValueFormat: AI_MODEL_VALUE_FORMAT,
  providers: {},
}

export const DEFAULT_NOTEBOOK_ONBOARDING: NotebookOnboarding = {
  mcpEverConnected: false,
  showMcpPromo: true,
  collapseMcpPromo: false,
}

const defaultConfig: LocalConfig = {
  editorCol: 10,
  editorLine: 10,
  editorSplitterBasis: 350,
  resultsSplitterBasis: 350,
  autoRefreshTables: true,
  autoRefreshQueryActivity: true,
  runWithSelectionMode: "partial",
  capitalizeKeywordsOnFormat: false,
  maxColumnWidth: "auto",
  aiAssistantSettings: DEFAULT_AI_ASSISTANT_SETTINGS,
  leftPanelState: {
    type: LeftPanelType.DATASOURCES,
    width: DEFAULT_LEFT_PANEL_WIDTH,
  },
  aiChatPanelWidth: 500,
  notebookOnboarding: DEFAULT_NOTEBOOK_ONBOARDING,
}

type AiSettingsUpdate = (current: AiAssistantSettings) => AiAssistantSettings

type ContextProps = {
  editorCol: number
  editorLine: number
  editorSplitterBasis: number
  resultsSplitterBasis: number
  updateSettings: (key: StoreKey, value: SettingsType) => void
  autoRefreshTables: boolean
  autoRefreshQueryActivity: boolean
  runWithSelectionMode: RunWithSelectionMode
  capitalizeKeywordsOnFormat: boolean
  maxColumnWidth: MaxColumnWidth
  leftPanelState: LeftPanelState
  // The user's choice of left panel, and a narrow window's hide, which counts
  // as one: shown and stored.
  updateLeftPanelState: (state: LeftPanelState) => void
  // The showcase default while no choice is stored: shown for this page
  // only, so it applies until the user stores a choice.
  applyDefaultLeftPanelState: (state: LeftPanelState) => void
  aiAssistantSettings: AiAssistantSettings
  // isTabChoice marks the user's choice of a model or agent in this tab.
  updateAiAssistantSettings: (
    update: AiSettingsUpdate,
    options?: { isTabChoice?: boolean },
  ) => void
  aiChatPanelWidth: number
  updateAiChatPanelWidth: (width: number) => void
  notebookOnboarding: NotebookOnboarding
  updateNotebookOnboarding: (patch: Partial<NotebookOnboarding>) => void
}

const getAiAssistantSettings = (): AiAssistantSettings =>
  parseAiAssistantSettings(getValue(StoreKey.AI_ASSISTANT_SETTINGS)) ??
  defaultConfig.aiAssistantSettings

const getAiAssistantSettingsInTab = (): AiAssistantSettings => {
  const shared = getAiAssistantSettings()
  return settingsInTab(shared, readTabModelChoice(shared))
}

const defaultValues: ContextProps = {
  editorCol: 1,
  editorLine: 1,
  editorSplitterBasis: 350,
  resultsSplitterBasis: 350,
  updateSettings: (_key: StoreKey, _value: SettingsType) => undefined,
  autoRefreshTables: true,
  autoRefreshQueryActivity: true,
  runWithSelectionMode: "partial",
  capitalizeKeywordsOnFormat: false,
  maxColumnWidth: "auto",
  leftPanelState: defaultConfig.leftPanelState,
  updateLeftPanelState: (_state: LeftPanelState) => undefined,
  applyDefaultLeftPanelState: (_state: LeftPanelState) => undefined,
  aiAssistantSettings: defaultConfig.aiAssistantSettings,
  updateAiAssistantSettings: () => undefined,
  aiChatPanelWidth: defaultConfig.aiChatPanelWidth,
  updateAiChatPanelWidth: (_width: number) => undefined,
  notebookOnboarding: defaultConfig.notebookOnboarding,
  updateNotebookOnboarding: (_patch: Partial<NotebookOnboarding>) => undefined,
}

export const LocalStorageContext = createContext<ContextProps>(defaultValues)

export const LocalStorageProvider = ({
  children,
}: {
  children: React.ReactNode
}) => {
  const [editorCol, setEditorCol] = useState<number>(
    parseInteger(getValue(StoreKey.EDITOR_COL), defaultConfig.editorCol),
  )
  const [editorLine, setEditorLine] = useState<number>(
    parseInteger(getValue(StoreKey.EDITOR_LINE), defaultConfig.editorLine),
  )
  const [editorSplitterBasis, seteditorSplitterBasis] = useState<number>(
    parseInteger(
      getValue(StoreKey.EDITOR_SPLITTER_BASIS),
      defaultConfig.editorSplitterBasis,
    ),
  )
  const [resultsSplitterBasis, setresultsSplitterBasis] = useState<number>(
    parseInteger(
      getValue(StoreKey.RESULTS_SPLITTER_BASIS),
      defaultConfig.resultsSplitterBasis,
    ),
  )

  const [autoRefreshTables, setAutoRefreshTables] = useState<boolean>(
    getValue(StoreKey.AUTO_REFRESH_TABLES)
      ? getValue(StoreKey.AUTO_REFRESH_TABLES) === "true"
      : defaultConfig.autoRefreshTables,
  )

  const [autoRefreshQueryActivity, setAutoRefreshQueryActivity] =
    useState<boolean>(
      parseBoolean(
        getValue(StoreKey.AUTO_REFRESH_QUERY_ACTIVITY),
        defaultConfig.autoRefreshQueryActivity,
      ),
    )

  const [runWithSelectionMode, setRunWithSelectionMode] =
    useState<RunWithSelectionMode>(
      parseRunWithSelectionMode(getValue(StoreKey.RUN_WITH_SELECTION)),
    )

  const [capitalizeKeywordsOnFormat, setCapitalizeKeywordsOnFormat] =
    useState<boolean>(
      parseBoolean(
        getValue(StoreKey.CAPITALIZE_KEYWORDS_ON_FORMAT),
        defaultConfig.capitalizeKeywordsOnFormat,
      ),
    )

  const [maxColumnWidth, setMaxColumnWidth] = useState<MaxColumnWidth>(
    parseMaxColumnWidth(getValue(StoreKey.MAX_COLUMN_WIDTH)),
  )

  const [leftPanelState, setLeftPanelState] = useState<LeftPanelState>(
    () => readStoredLeftPanelState() ?? defaultConfig.leftPanelState,
  )

  const [aiAssistantSettings, setAiAssistantSettings] =
    useState<AiAssistantSettings>(() => {
      if (!migrateLocalStorage()) return defaultConfig.aiAssistantSettings
      return getAiAssistantSettingsInTab()
    })

  useEffect(
    () =>
      onAiAssistantSettingsChanged(() =>
        setAiAssistantSettings(getAiAssistantSettingsInTab()),
      ),
    [],
  )

  const [aiChatPanelWidth, setAiChatPanelWidth] = useState<number>(
    parseInteger(
      getValue(StoreKey.AI_CHAT_PANEL_WIDTH),
      defaultConfig.aiChatPanelWidth,
    ),
  )

  const updateAiChatPanelWidth = useCallback((width: number) => {
    setValue(StoreKey.AI_CHAT_PANEL_WIDTH, width.toString())
    setAiChatPanelWidth(width)
  }, [])

  const getNotebookOnboarding = (): NotebookOnboarding => {
    const stored = getValue(StoreKey.NOTEBOOK_ONBOARDING)
    if (stored) {
      try {
        return {
          ...defaultConfig.notebookOnboarding,
          ...(JSON.parse(stored) as Partial<NotebookOnboarding>),
        }
      } catch (e) {
        return defaultConfig.notebookOnboarding
      }
    }
    return defaultConfig.notebookOnboarding
  }

  const [notebookOnboarding, setNotebookOnboarding] =
    useState<NotebookOnboarding>(getNotebookOnboarding)
  const notebookOnboardingRef = useRef(notebookOnboarding)

  const updateNotebookOnboarding = useCallback(
    (patch: Partial<NotebookOnboarding>) => {
      const next = { ...notebookOnboardingRef.current, ...patch }
      notebookOnboardingRef.current = next
      setValue(StoreKey.NOTEBOOK_ONBOARDING, JSON.stringify(next))
      setNotebookOnboarding(next)
    },
    [],
  )

  const updateLeftPanelState = useCallback((state: LeftPanelState) => {
    setValue(StoreKey.LEFT_PANEL_STATE, JSON.stringify(state))
    setLeftPanelState(state)
  }, [])

  const applyDefaultLeftPanelState = useCallback(
    (state: LeftPanelState) => setLeftPanelState(state),
    [],
  )

  const refreshSettings = useCallback((key: StoreKey) => {
    const value = getValue(key)
    switch (key) {
      case StoreKey.EDITOR_COL:
        setEditorCol(parseInteger(value, defaultConfig.editorCol))
        break
      case StoreKey.EDITOR_LINE:
        setEditorLine(parseInteger(value, defaultConfig.editorLine))
        break
      case StoreKey.EDITOR_SPLITTER_BASIS:
        seteditorSplitterBasis(
          parseInteger(value, defaultConfig.editorSplitterBasis),
        )
        break
      case StoreKey.RESULTS_SPLITTER_BASIS:
        setresultsSplitterBasis(
          parseInteger(value, defaultConfig.resultsSplitterBasis),
        )
        break
      case StoreKey.AUTO_REFRESH_TABLES:
        setAutoRefreshTables(value === "true")
        break
      case StoreKey.AUTO_REFRESH_QUERY_ACTIVITY:
        setAutoRefreshQueryActivity(value === "true")
        break
      case StoreKey.RUN_WITH_SELECTION:
        setRunWithSelectionMode(parseRunWithSelectionMode(value))
        break
      case StoreKey.CAPITALIZE_KEYWORDS_ON_FORMAT:
        setCapitalizeKeywordsOnFormat(value === "true")
        break
      case StoreKey.MAX_COLUMN_WIDTH:
        setMaxColumnWidth(parseMaxColumnWidth(value))
        break
    }
  }, [])

  const updateSettings = useCallback(
    (key: StoreKey, value: SettingsType) => {
      if (key === StoreKey.AI_ASSISTANT_SETTINGS) {
        setValue(key, JSON.stringify(value))
      } else {
        const typedValue = value as string | boolean | number
        setValue(key, typedValue as string)
        refreshSettings(key)
      }
    },
    [refreshSettings],
  )

  // A different tab may have saved a change before its storage event arrives.
  const updateAiAssistantSettings = useCallback(
    (
      update: AiSettingsUpdate,
      { isTabChoice = false }: { isTabChoice?: boolean } = {},
    ) => {
      const shared = getAiAssistantSettings()
      const choice = readTabModelChoice(shared)
      const inTab = update(settingsInTab(shared, choice))
      writeTabModelChoice({
        usesAgent: inTab.selectedModel === LOCAL_AGENT_MODEL,
        apiModel: isTabChoice ? selectedApiModelOf(inTab) : choice.apiModel,
      })
      const next = update(shared)
      if (next !== shared) updateSettings(StoreKey.AI_ASSISTANT_SETTINGS, next)
      else setAiAssistantSettings(getAiAssistantSettingsInTab())
    },
    [updateSettings],
  )

  useEffect(
    () =>
      onReasoningUnsupported((providerId) => {
        updateAiAssistantSettings((settings) => {
          const provider = settings.providers[providerId]
          if (provider?.reasoningEffort !== "high") return settings
          return {
            ...settings,
            providers: {
              ...settings.providers,
              [providerId]: { ...provider, reasoningEffort: "default" },
            },
          }
        })
      }),
    [updateAiAssistantSettings],
  )

  const value = useMemo(
    () => ({
      editorCol,
      editorLine,
      editorSplitterBasis,
      resultsSplitterBasis,
      updateSettings,
      autoRefreshTables,
      autoRefreshQueryActivity,
      runWithSelectionMode,
      capitalizeKeywordsOnFormat,
      maxColumnWidth,
      leftPanelState,
      updateLeftPanelState,
      applyDefaultLeftPanelState,
      aiAssistantSettings,
      updateAiAssistantSettings,
      aiChatPanelWidth,
      updateAiChatPanelWidth,
      notebookOnboarding,
      updateNotebookOnboarding,
    }),
    [
      editorCol,
      editorLine,
      editorSplitterBasis,
      resultsSplitterBasis,
      updateSettings,
      autoRefreshTables,
      autoRefreshQueryActivity,
      runWithSelectionMode,
      capitalizeKeywordsOnFormat,
      maxColumnWidth,
      leftPanelState,
      updateLeftPanelState,
      applyDefaultLeftPanelState,
      aiAssistantSettings,
      updateAiAssistantSettings,
      aiChatPanelWidth,
      updateAiChatPanelWidth,
      notebookOnboarding,
      updateNotebookOnboarding,
    ],
  )

  return (
    <LocalStorageContext.Provider value={value}>
      {children}
    </LocalStorageContext.Provider>
  )
}

export const useLocalStorage = () => {
  return useContext(LocalStorageContext)
}
