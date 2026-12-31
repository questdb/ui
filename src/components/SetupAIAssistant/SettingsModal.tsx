import React, { useState, useCallback, useEffect, useMemo, useRef } from "react"
import styled, { useTheme } from "styled-components"
import { withAlpha } from "../../theme"
import * as RadixDialog from "@radix-ui/react-dialog"
import { Dialog } from "../Dialog"
import { Box } from "../Box"
import { Input } from "../Input"
import { Text } from "../Text"
import { Button } from "../Button"
import { IconButton } from "../IconButton"
import { TabButton } from "../TabButton"
import { TextButton } from "../TextButton"
import { useLocalStorage } from "../../providers/LocalStorageProvider"
import { useAIStatus } from "../../providers/AIStatusProvider"
import { useMCPBridge } from "../../providers/MCPBridgeProvider"
import { toast } from "../Toast"
import { Edit } from "../icons"
import {
  TrashIcon,
  PlugsIcon,
  PlusIcon,
  ChatsCircleIcon,
  XIcon,
} from "@phosphor-icons/react"
import { OpenAIIcon } from "./OpenAIIcon"
import { AnthropicIcon } from "./AnthropicIcon"
import { LoadingSpinner } from "../LoadingSpinner"
import { Overlay } from "../Overlay"
import {
  getAllProviders,
  getAllModelOptions,
  getApiKey,
  makeModelValue,
  stripModelNamespace,
  formatModelLabel,
  buildProviderSettings,
  BUILTIN_PROVIDERS,
  type ModelOption,
  type ProviderId,
  type ProviderModel,
  getNextModel,
  getProviderName,
  getModelListingErrorMessage,
} from "../../utils/ai"
import { createProvider } from "../../utils/ai/registry"
import type {
  AiAssistantSettings,
  CustomProviderDefinition,
} from "../../providers/LocalStorageProvider/types"
import { PermissionsSection } from "../../scenes/Footer/MCPBridgeStatus/PermissionsSection"
import { AgentUpgradeNotice } from "../../scenes/Footer/MCPBridgeStatus/AgentUpgradeNotice"
import { StatusRow } from "../../scenes/Footer/MCPBridgeStatus/popoverParts"
import {
  agentStatusOf,
  REMOVE_FROM_TAB,
} from "../../scenes/Footer/MCPBridgeStatus/agentStatus"
import type { Permissions } from "../../utils/tools/permissions"
import { ForwardRef } from "../ForwardRef"
import { Badge } from "../Badge"
import { AgentLogo } from "../AgentLogo"
import { CheckCircle } from "../icons"
import { trackEvent } from "../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../modules/ConsoleEventTracker/events"
import { permissionLevelOf } from "../../modules/ConsoleEventTracker/mcpToolEvents"
import { CustomProviderModal } from "./CustomProviderModal"
import { ManageModelsModal } from "./ManageModelsModal"
import type { BuiltinModelsResult } from "./ManageModelsModal"
import { ReasoningSection } from "./ReasoningSection"
import type { ReasoningEffortLevel } from "./ReasoningSection"
import { LocalAgentSettingsPanel } from "./LocalAgentSettingsPanel"
import {
  useLocalAgent,
  useLocalAgentChannel,
  useLocalAgentTransportReady,
} from "../../utils/localAgent/LocalAgentContext"
import { LOCAL_AGENT_MODEL } from "../../utils/localAgent/localAgentModel"
import { chatAgentOf } from "../../utils/localAgent/chatAgents"
import {
  selectedApiModelOf,
  withApiModelSelected,
  withLocalAgentSelected,
} from "../../utils/localAgent/localAgentSettings"
import { ConnectAgentSettingsPanel } from "./ConnectAgentSettingsPanel"

const ModalContent = styled.div`
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
`

const StyledContent = styled(Dialog.Content).attrs({
  maxwidth: "72rem",
})`
  display: flex;
  flex-direction: column;
  height: 85vh;
  overflow: hidden;
`

const HeaderSection = styled(Box).attrs({
  flexDirection: "column",
  gap: "1.6rem",
})`
  padding: 2.4rem;
  width: 100%;
  flex-shrink: 0;
`

const HeaderTitleRow = styled(Box).attrs({
  justifyContent: "space-between",
  align: "flex-start",
  gap: "1rem",
})`
  width: 100%;
`

const HeaderText = styled(Box).attrs({
  flexDirection: "column",
  gap: "1.2rem",
  align: "flex-start",
})`
  flex: 1;
`

const ModalTitle = styled(Dialog.Title)`
  font-size: 2.4rem;
  font-weight: 600;
  margin: 0;
  padding: 0;
  color: ${({ theme }) => theme.color.contentPrimary};
  border: 0;
`

const ModalSubtitle = styled(Dialog.Description)`
  color: ${({ theme }) => theme.color.contentSecondary};
  margin: 0;
  padding: 0;
`

const CloseButton = styled(IconButton).attrs({
  label: "Close",
  variant: "ghost",
  size: "sm",
})`
  padding: 0;
`

const Separator = styled.div`
  height: 0.1rem;
  width: 100%;
  background: ${({ theme }) => theme.color.interactionNeutral};
`

const MainContentArea = styled(Box)`
  display: flex;
  flex-direction: row;
  width: 100%;
  align-items: stretch;
  min-height: 0;
  flex: 1;
  gap: 0;
  overflow: hidden;
`

const Sidebar = styled(Box).attrs({
  flexDirection: "column",
  gap: "1.2rem",
})`
  padding: 0;
  padding-top: 2.4rem;
  width: 15.1rem;
  flex-shrink: 0;
  overflow-y: auto;
`

const ProviderTabList = styled.div`
  display: flex;
  flex-direction: column;
`

const ProviderTab = styled(TabButton)`
  && {
    flex-direction: column;
    gap: 1rem;
    padding: 1.2rem 2.4rem;
    align-items: flex-start;
    width: 100%;
    background: ${({ $active, theme }) =>
      $active ? theme.color.interactionNeutral : theme.color.transparent};
  }

  &&&&:hover:not(:disabled) {
    background: ${({ $active, theme }) => {
      if ($active) return theme.color.interactionNeutral
      if (theme.mode === "light") {
        return theme.color.surfaceBase
      }
      return theme.color.interactionNeutralHover
    }};
  }
`

const ProviderTabTitle = styled(Box).attrs({
  gap: "0.6rem",
  align: "center",
})`
  width: 100%;

  svg,
  img {
    flex-shrink: 0;
  }
`

const ProviderTabName = styled(Text)<{ $active: boolean }>`
  font-size: 1.6rem;
  font-weight: 400;
  color: ${({ theme, $active }) =>
    $active ? theme.color.contentPrimary : theme.color.contentSecondary};
  text-align: left;
`

type ChipTone = "neutral" | "success" | "warning" | "danger"

const SettingsStatusRow = styled(StatusRow)`
  border-radius: 0.6rem;
`

const StatusChip = styled.span<{ $tone: ChipTone }>`
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.3rem;
  border-radius: 0.2rem;
  background: ${({ $tone, theme }) => {
    if (theme.mode === "light") {
      if ($tone === "success") return theme.color.statusSuccessSurface
      if ($tone === "warning") return theme.color.statusWarningSurface
      if ($tone === "danger") return theme.color.statusDangerSurface
      return theme.color.surfaceValue
    }
    return theme.color.interactionNeutral
  }};
  border: ${({ $tone, theme }) => {
    if (theme.mode !== "light") return 0
    if ($tone === "success")
      return `1px solid ${theme.color.statusSuccessBorder}`
    if ($tone === "danger") return `1px solid ${theme.color.statusDangerBorder}`
    return `1px solid ${theme.color.borderDefault}`
  }};
`

const chipToneColor = (
  tone: ChipTone,
  theme: { color: Record<string, string> },
) => {
  if (tone === "success") return theme.color.statusSuccess
  if (tone === "warning") return theme.color.statusWarning
  if (tone === "danger") return theme.color.statusDanger
  return theme.color.contentSecondary
}

const StatusMark = styled.svg<{ $tone: ChipTone }>`
  width: 0.8rem;
  height: 0.8rem;
  flex-shrink: 0;
  color: ${({ $tone, theme }) => chipToneColor($tone, theme)};
`

const StatusText = styled(Text)<{ $tone: ChipTone }>`
  font-size: 1rem;
  font-weight: 400;
  line-height: 1;
  color: ${({ $tone, theme }) => chipToneColor($tone, theme)};
`

const VerticalSeparator = styled.div`
  width: 0.1rem;
  background: ${({ theme }) => theme.color.interactionNeutral};
  flex-shrink: 0;
  align-self: stretch;
`

const ContentPanel = styled(Box).attrs({
  flexDirection: "column",
  gap: "2.8rem",
})`
  flex: 1;
  padding: 2.4rem;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  min-height: 0;
`

const ContentSection = styled(Box).attrs({
  flexDirection: "column",
  gap: "1.2rem",
  align: "stretch",
})`
  width: 100%;
`

const SectionTitle = styled(Text)`
  font-size: 1.6rem;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
`

const SectionDescription = styled(Text)`
  font-size: 1.3rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const InputWrapper = styled(Box)`
  position: relative;
  width: 100%;
`

const StyledInput = styled(Input)<{
  $showEditButton?: boolean
}>`
  width: 100%;
  padding-right: ${({ $showEditButton }) =>
    $showEditButton ? "4rem" : "1rem"};
`

const EditButton = styled(IconButton).attrs({
  label: "Edit API key",
  dataHook: "ai-settings-edit-api-key",
  variant: "ghost",
  size: "sm",
})`
  position: absolute;
  right: 1.2rem;
  top: 50%;
  transform: translateY(-50%);
  padding: 0;
`

const ValidatedBadge = styled(Badge).attrs({
  variant: "success" as const,
  shape: "chip" as const,
})`
  margin-right: auto;
`

const APIKeyLink = styled.a`
  color: ${({ theme }) => theme.color.contentSecondary};

  &:hover {
    text-decoration: underline;
    color: ${({ theme }) => theme.color.contentPrimary};
  }
`

const ErrorText = styled(Text)`
  color: ${({ theme }) => theme.color.statusDanger};
  font-size: 1.3rem;
`

const ValidateRemoveButton = styled(Button).attrs({ variant: "secondary" })`
  height: 3rem;
  padding: 0.6rem 1.2rem;
  font-size: 1.4rem;
  gap: 0.8rem;
`

const ProviderRemovalButton = styled(Button).attrs({ variant: "ghost" })`
  && {
    color: ${({ theme }) => theme.color.statusDanger};
  }

  && svg {
    color: ${({ theme }) => theme.color.statusDanger};
  }

  &&:hover:not(:disabled):not([aria-disabled="true"]) {
    background: ${({ theme }) =>
      withAlpha(
        theme.color.statusDangerSurface,
        theme.mode === "light" ? 0.1 : 0.3,
      )};
    color: ${({ theme }) => theme.color.statusDanger};
  }

  &&:hover:not(:disabled):not([aria-disabled="true"]) svg {
    color: ${({ theme }) => theme.color.statusDanger};
  }
`

const ModelsPlaceholder = styled(Box).attrs({
  flexDirection: "column",
  gap: "1rem",
})`
  width: 100%;
  align-items: flex-start;
`

const ModelsPlaceholderText = styled(Text)`
  font-size: 1.3rem;
  color: ${({ theme }) => theme.color.contentSecondary};
`

const ModelList = styled(Box).attrs({ flexDirection: "column", gap: "1.6rem" })`
  width: 100%;
`

const ModelToggleRow = styled(Box).attrs({
  justifyContent: "space-between",
  align: "center",
  gap: "2.4rem",
})`
  width: 100%;
`

const ModelInfoColumn = styled(Box).attrs({
  flexDirection: "column",
  gap: "0.8rem",
})`
  flex: 1;
  align-items: flex-start;
`

const ModelDescriptionText = styled(Text)`
  font-size: 1.1rem;
  color: ${({ theme }) => theme.color.contentSecondary};
  flex: 1;
`

const ModelNameText = styled(Text)`
  font-size: 1.4rem;
  font-weight: 400;
  color: ${({ theme }) => theme.color.contentPrimary};
`

const EnableModelsTitle = styled(Text)`
  font-size: 1.6rem;
  font-weight: 600;
  color: ${({ theme }) => theme.color.contentPrimary};
`

const ManageModelsButton = styled(TextButton)`
  font-size: 1.3rem;
`

const FooterSection = styled(Box).attrs({
  flexDirection: "column",
  gap: "2rem",
})`
  padding: 2.4rem 2.4rem 0.4rem 2.4rem;
  width: 100%;
  flex-shrink: 0;
`

const FooterButtons = styled(Box).attrs({
  justifyContent: "flex-end",
  align: "center",
  gap: "1.6rem",
})`
  width: 100%;
`

const CancelButton = styled(Button)`
  flex: 1;
  padding: 1.1rem 1.2rem;
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 1.4rem;
  font-weight: 500;
  width: 100%;
  height: 4rem;
`

const SaveButton = styled(Button)`
  padding: 1.1rem 1.2rem;
  font-size: 1.4rem;
  font-weight: 500;
  flex: 1;
  height: 4rem;
  width: 100%;
`

const AddProviderButton = styled(Button).attrs({ variant: "tertiary" })`
  && {
    display: flex;
    height: auto;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding: 0.8rem 1.6rem;
    border-style: dashed;
    font-size: 1.3rem;
    justify-content: center;
    margin: 0 1rem;
  }
`

type SettingsModalProps = {
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

type ProviderEdit = {
  key?: "edited" | "reset"
  permissions?: Permissions
  reasoningEffort?: ReasoningEffortLevel
}

const withEnabledApiModel = (
  settings: AiAssistantSettings,
  agentConnected = false,
) => {
  const selected = selectedApiModelOf(settings)
  const enabledModels = Object.fromEntries(
    getAllProviders(settings).map((id) => [
      id,
      settings.providers[id]?.enabledModels ??
        settings.customProviders?.[id]?.models.map((m) =>
          makeModelValue(id, m),
        ) ??
        [],
    ]),
  )
  const next = getNextModel(selected, enabledModels, settings) ?? undefined
  if (selected === next) return settings
  const updated = withApiModelSelected(settings, next)
  // With no API model left, a connected agent answers.
  return next === undefined && agentConnected
    ? withLocalAgentSelected(updated)
    : updated
}

const getModelsForProvider = (
  provider: ProviderId,
  settings?: AiAssistantSettings,
): ModelOption[] => {
  return getAllModelOptions(settings).filter((m) => m.provider === provider)
}

const getProvidersWithApiKeys = (
  settings: AiAssistantSettings,
): ProviderId[] => {
  const providers: ProviderId[] = []
  const allProviders = getAllProviders(settings)
  for (const provider of allProviders) {
    if (getApiKey(provider, settings)) {
      providers.push(provider)
    }
  }
  return providers
}

const ProviderStatusChip = ({
  tone,
  label,
}: {
  tone: ChipTone
  label: string
}) => (
  <StatusChip $tone={tone}>
    <StatusMark
      $tone={tone}
      viewBox="0 0 1 1"
      fill="currentColor"
      preserveAspectRatio="none"
      aria-hidden
    >
      <rect
        x="0.1"
        y="0.1"
        width="0.8"
        height="0.8"
        rx="0.15"
        fill="currentColor"
      />
      <rect
        x="0.05"
        y="0.05"
        width="0.9"
        height="0.9"
        rx="0.15"
        stroke="currentColor"
        strokeOpacity="0.32"
        strokeWidth="0.1"
        fill="none"
      />
    </StatusMark>
    <StatusText data-hook="ai-settings-provider-status" $tone={tone}>
      {label}
    </StatusText>
  </StatusChip>
)

export const SettingsModal = ({ open, onOpenChange }: SettingsModalProps) => {
  const theme = useTheme()
  const { aiAssistantSettings, updateAiAssistantSettings } = useLocalStorage()
  const { canUse } = useAIStatus()
  const bridge = useMCPBridge()
  const {
    status: agentBridgeStatus,
    versionMismatch,
    disconnect,
    pairedAgent,
    mcpClient,
    permissions: agentPermissions,
    setPermissions: setAgentPermissions,
  } = bridge
  const [draftAgentPermissions, setDraftAgentPermissions] =
    useState<Permissions | null>(null)
  const localAgent = useLocalAgent()
  const activeAgent = localAgent?.info ?? pairedAgent ?? mcpClient
  const logoAgent = chatAgentOf(activeAgent)
  const localAgentChannel = useLocalAgentChannel()
  const agentTransportReady = useLocalAgentTransportReady()
  // The snapshot survives a retry, but the new connection still needs hello.
  const agentState =
    localAgent && (agentTransportReady ? localAgent.state : "connecting")
  const agentStatus = agentStatusOf(bridge, localAgent)
  const agentError = agentState === "error" ? localAgent?.error : null
  const [isAgentTabActive, setIsAgentTabActive] = useState(
    () =>
      aiAssistantSettings.selectedModel === LOCAL_AGENT_MODEL &&
      (localAgent !== null || pairedAgent !== null || !canUse),
  )
  // The coding agent tab is always there: its settings once an agent is
  // connected, the command to connect one before.
  const showAgentPanel = isAgentTabActive
  const handleDisconnectAgent = () => {
    void trackEvent(ConsoleEvent.MCP_DISCONNECT_CLICK)
    disconnect()
    setDraftAgentPermissions(null)
  }

  const initializeProviderState = useCallback(
    <T,>(
      getValue: (provider: ProviderId) => T,
      defaultValue: T,
    ): Record<ProviderId, T> => {
      const allProviders = getAllProviders(aiAssistantSettings)
      const state = {} as Record<ProviderId, T>
      for (const provider of allProviders) {
        state[provider] = getValue(provider) ?? defaultValue
      }
      return state
    },
    [],
  )

  const [selectedProvider, setSelectedProvider] = useState<ProviderId>(() => {
    const providersWithKeys = getProvidersWithApiKeys(aiAssistantSettings)
    return providersWithKeys[0] || getAllProviders(aiAssistantSettings)[0]
  })
  const isCustomProvider = !BUILTIN_PROVIDERS[selectedProvider]
  const [apiKeys, setApiKeys] = useState<Record<ProviderId, string>>(() =>
    initializeProviderState(
      (provider) => getApiKey(provider, aiAssistantSettings) || "",
      "",
    ),
  )
  const [enabledModels, setEnabledModels] = useState<
    Record<ProviderId, string[]>
  >(() =>
    initializeProviderState(
      (provider) =>
        aiAssistantSettings.providers?.[provider]?.enabledModels || [],
      [],
    ),
  )
  const [modelLabels, setModelLabels] = useState<
    Record<ProviderId, Record<string, string>>
  >(() =>
    initializeProviderState(
      (provider) =>
        aiAssistantSettings.providers?.[provider]?.modelLabels ?? {},
      {},
    ),
  )
  // Only explicit edits belong to Save Settings. The model dialogs commit
  // separately, and another tab can change any untouched field in the meantime.
  const [providerEdits, setProviderEdits] = useState<
    Record<ProviderId, ProviderEdit>
  >({})
  const editProvider = useCallback((id: ProviderId, edit: ProviderEdit) => {
    setProviderEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...edit } }))
  }, [])
  const [validatedApiKeys, setValidatedApiKeys] = useState<
    Record<ProviderId, boolean>
  >(() =>
    initializeProviderState(
      (provider) =>
        !BUILTIN_PROVIDERS[provider] ||
        !!getApiKey(provider, aiAssistantSettings),
      false,
    ),
  )
  const [validationState, setValidationState] = useState<
    Record<ProviderId, "idle" | "validating" | "validated" | "error">
  >(() => initializeProviderState(() => "idle" as const, "idle" as const))
  const [validationErrors, setValidationErrors] = useState<
    Record<ProviderId, string | null>
  >(() => initializeProviderState(() => null, null))
  const [isInputFocused, setIsInputFocused] = useState<
    Record<ProviderId, boolean>
  >(() => initializeProviderState(() => false, false))
  const inputRef = useRef<HTMLInputElement>(null)

  const [customProviderModalOpen, setCustomProviderModalOpen] = useState(false)
  const [manageModelsProvider, setManageModelsProvider] =
    useState<ProviderId | null>(null)

  const [localCustomProviders, setLocalCustomProviders] = useState<
    Record<string, CustomProviderDefinition>
  >(() => ({ ...(aiAssistantSettings.customProviders ?? {}) }))

  const localSettings = useMemo<AiAssistantSettings>(
    () => ({
      ...aiAssistantSettings,
      customProviders:
        Object.keys(localCustomProviders).length > 0
          ? localCustomProviders
          : undefined,
    }),
    [aiAssistantSettings, localCustomProviders],
  )

  const handleProviderSelect = useCallback(
    (provider: ProviderId) => {
      if (provider !== selectedProvider) {
        abortValidation(selectedProvider)
      }
      setIsAgentTabActive(false)
      setSelectedProvider(provider)
      setValidationErrors((prev) => ({ ...prev, [provider]: null }))
    },
    [selectedProvider],
  )

  const validationTokenRef = useRef<Record<string, number>>({})
  const [validationListings, setValidationListings] = useState<
    Record<ProviderId, ProviderModel[] | undefined>
  >({})
  const mountedRef = useRef(true)

  useEffect(() => {
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (open === false) {
      setDraftAgentPermissions(null)
    }
  }, [open])

  const abortValidation = (provider: ProviderId) => {
    validationTokenRef.current[provider] =
      (validationTokenRef.current[provider] ?? 0) + 1
    setValidationState((prev) =>
      prev[provider] === "validating" ? { ...prev, [provider]: "idle" } : prev,
    )
    setValidationListings((prev) => ({ ...prev, [provider]: undefined }))
  }

  const handleApiKeyChange = useCallback(
    (provider: ProviderId, value: string) => {
      validationTokenRef.current[provider] =
        (validationTokenRef.current[provider] ?? 0) + 1
      editProvider(provider, { key: "edited" })
      setApiKeys((prev) => ({ ...prev, [provider]: value }))
      setValidationErrors((prev) => ({ ...prev, [provider]: null }))
      setValidationState((prev) => ({ ...prev, [provider]: "idle" }))

      if (validatedApiKeys[provider]) {
        setValidatedApiKeys((prev) => ({ ...prev, [provider]: false }))
      }
    },
    [editProvider, validatedApiKeys],
  )

  const handleValidateApiKey = useCallback(
    async (provider: ProviderId) => {
      const apiKey = apiKeys[provider]
      if (!apiKey) {
        setValidationErrors((prev) => ({
          ...prev,
          [provider]: "Please enter an API key",
        }))
        return
      }

      setValidationState((prev) => ({ ...prev, [provider]: "validating" }))
      setValidationErrors((prev) => ({ ...prev, [provider]: null }))

      const token = validationTokenRef.current[provider] ?? 0
      const isStale = () =>
        !mountedRef.current ||
        (validationTokenRef.current[provider] ?? 0) !== token
      const isBuiltin = !!BUILTIN_PROVIDERS[provider]
      try {
        const aiProvider = createProvider(provider, apiKey, localSettings)
        const listing = await aiProvider.listModels()
        if (isStale()) return
        if (isBuiltin) {
          setValidationListings((prev) => ({ ...prev, [provider]: listing }))
        }
        setValidationState((prev) => ({ ...prev, [provider]: "validated" }))
        setValidatedApiKeys((prev) => ({ ...prev, [provider]: true }))
        setValidationErrors((prev) => ({ ...prev, [provider]: null }))
        const storedKey = localSettings.providers?.[provider]?.apiKey
        if (isBuiltin && apiKey !== storedKey) {
          setEnabledModels((prev) => ({ ...prev, [provider]: [] }))
          setModelLabels((prev) => ({ ...prev, [provider]: {} }))
        }
        if (isBuiltin) {
          setManageModelsProvider(provider)
        }
      } catch (err) {
        if (isStale()) return
        const aiProvider = createProvider(provider, apiKey, localSettings)
        const classified = aiProvider.classifyError(err, () => {})
        if (!isBuiltin && classified.type !== "invalid_key") {
          // Custom endpoints may not implement model listing or use standard
          // HTTP statuses. Preserve the existing manual-configuration path.
          setValidationState((prev) => ({ ...prev, [provider]: "validated" }))
          setValidatedApiKeys((prev) => ({ ...prev, [provider]: true }))
          setValidationErrors((prev) => ({
            ...prev,
            [provider]: classified.message,
          }))
          return
        }
        setValidationState((prev) => ({ ...prev, [provider]: "error" }))
        setValidatedApiKeys((prev) => ({ ...prev, [provider]: false }))
        setValidationErrors((prev) => ({
          ...prev,
          [provider]: getModelListingErrorMessage(err, classified),
        }))
      }
    },
    [apiKeys, localSettings],
  )

  const storedProvider = aiAssistantSettings.providers[selectedProvider]
  const permissionSource =
    storedProvider ?? localCustomProviders[selectedProvider]
  const edit = providerEdits[selectedProvider]
  const permissions = edit?.permissions ?? {
    grantSchemaAccess: permissionSource?.grantSchemaAccess !== false,
    read: permissionSource?.read === true,
    write: permissionSource?.write === true,
  }

  const handlePermissionsChange = (next: Permissions) => {
    // Emit the legacy schema-access-removed event for existing dashboards.
    if (permissions.grantSchemaAccess && !next.grantSchemaAccess) {
      void trackEvent(ConsoleEvent.AI_SETTINGS_SCHEMA_ACCESS_REMOVE)
    }
    editProvider(selectedProvider, { permissions: next })
  }

  const commitAgentPermissions = useCallback(() => {
    if (!draftAgentPermissions) return
    const level = permissionLevelOf(draftAgentPermissions)
    if (level !== permissionLevelOf(agentPermissions)) {
      setAgentPermissions(draftAgentPermissions)
      void trackEvent(ConsoleEvent.MCP_PERMISSIONS_CHANGE, { level })
    }
  }, [draftAgentPermissions, agentPermissions, setAgentPermissions])

  const handleBeforeAgentRetry = useCallback(() => {
    commitAgentPermissions()
    setDraftAgentPermissions(null)
  }, [commitAgentPermissions])

  const handleSave = useCallback(() => {
    commitAgentPermissions()
    const agentConnected = localAgent !== null
    updateAiAssistantSettings((current) => {
      const edits = Object.entries(providerEdits)
      // Saving the API panel also repairs a selection that's no longer enabled.
      if (!edits.length)
        return showAgentPanel
          ? current
          : withEnabledApiModel(current, agentConnected)

      const providers = { ...current.providers }
      const customProviders = { ...current.customProviders }
      for (const [id, draft] of edits) {
        const builtin = Object.hasOwn(BUILTIN_PROVIDERS, id)
        if (
          draft.key === "reset" ||
          (builtin && draft.key === "edited" && !validatedApiKeys[id])
        ) {
          delete providers[id]
          delete customProviders[id]
          continue
        }

        // Built-in keys are saved together with their models, not here.
        const keyEdited = !builtin && draft.key === "edited"
        const provider = providers[id]
        if (provider) {
          providers[id] = {
            ...provider,
            ...draft.permissions,
            ...(keyEdited && { apiKey: apiKeys[id] }),
            ...(draft.reasoningEffort && {
              reasoningEffort:
                draft.reasoningEffort === "high" ? "high" : undefined,
            }),
          }
        }
        if (customProviders[id]) {
          customProviders[id] = {
            ...customProviders[id],
            ...draft.permissions,
            ...(keyEdited && { apiKey: apiKeys[id] || undefined }),
          }
        }
      }
      return withEnabledApiModel(
        {
          ...current,
          providers,
          customProviders: Object.keys(customProviders).length
            ? customProviders
            : undefined,
        },
        agentConnected,
      )
    })
    toast.success("Settings saved successfully")
    onOpenChange?.(false)
  }, [
    showAgentPanel,
    providerEdits,
    apiKeys,
    validatedApiKeys,
    localAgent,
    commitAgentPermissions,
    updateAiAssistantSettings,
    onOpenChange,
  ])

  const handleClose = useCallback(() => {
    onOpenChange?.(false)
  }, [onOpenChange])

  const handleRemoveProvider = useCallback(
    (providerId: ProviderId) => {
      abortValidation(providerId)
      const isCustom = !BUILTIN_PROVIDERS[providerId]
      void trackEvent(ConsoleEvent.AI_SETTINGS_PROVIDER_REMOVE, {
        isCustom,
      })

      if (isCustom) {
        setLocalCustomProviders((prev) => {
          const { [providerId]: _, ...rest } = prev
          return rest
        })
      }

      setApiKeys((prev) => ({ ...prev, [providerId]: "" }))
      editProvider(providerId, {
        key: "reset",
        permissions: { grantSchemaAccess: false, read: false, write: false },
        reasoningEffort: "default",
      })
      setValidatedApiKeys((prev) => ({ ...prev, [providerId]: false }))
      setValidationState((prev) => ({ ...prev, [providerId]: "idle" }))
      setValidationErrors((prev) => ({ ...prev, [providerId]: null }))
      setEnabledModels((prev) => ({ ...prev, [providerId]: [] }))
      setModelLabels((prev) => ({ ...prev, [providerId]: {} }))
      setIsInputFocused((prev) => ({ ...prev, [providerId]: false }))

      // Switch to first remaining active provider
      const updatedCustomProviders = isCustom
        ? (() => {
            const { [providerId]: _, ...rest } = localCustomProviders
            return Object.keys(rest).length > 0 ? rest : undefined
          })()
        : localSettings.customProviders
      const remaining = getAllProviders({
        ...localSettings,
        customProviders: updatedCustomProviders,
      }).filter((p) => p !== providerId || BUILTIN_PROVIDERS[p])
      setSelectedProvider(remaining[0] ?? "openai")
    },
    [editProvider, localSettings, localCustomProviders],
  )

  const handleCustomProviderSave = useCallback(
    (providerId: string, definition: CustomProviderDefinition) => {
      const newEnabledModels = definition.models.map((m) =>
        makeModelValue(providerId, m),
      )

      setLocalCustomProviders((prev) => ({
        ...prev,
        [providerId]: definition,
      }))
      setApiKeys((prev) => ({
        ...prev,
        [providerId]: definition.apiKey ?? "",
      }))
      setValidatedApiKeys((prev) => ({
        ...prev,
        [providerId]: true,
      }))
      setEnabledModels((prev) => ({
        ...prev,
        [providerId]: newEnabledModels,
      }))

      updateAiAssistantSettings((current) =>
        withEnabledApiModel({
          ...current,
          customProviders: {
            ...current.customProviders,
            [providerId]: definition,
          },
          providers: {
            ...current.providers,
            [providerId]: {
              apiKey: definition.apiKey ?? "",
              enabledModels: newEnabledModels,
              grantSchemaAccess: definition.grantSchemaAccess ?? false,
              read: definition.read ?? false,
              write: definition.write ?? false,
            },
          },
        }),
      )

      setIsAgentTabActive(false)
      setSelectedProvider(providerId)
      setCustomProviderModalOpen(false)
    },
    [updateAiAssistantSettings],
  )

  const handleManageModelsSave = useCallback(
    (providerId: string, definition: CustomProviderDefinition) => {
      const newModelValues = definition.models.map((m) =>
        makeModelValue(providerId, m),
      )

      // Update local custom providers — only override models and contextWindow,
      // preserve everything else (apiKey, grantSchemaAccess, etc.) from local state.
      setLocalCustomProviders((prev) => ({
        ...prev,
        [providerId]: {
          ...prev[providerId],
          models: definition.models,
          contextWindow: definition.contextWindow,
        },
      }))

      // Preserve enabled/disabled choices separately in the draft and in
      // storage. A new model in the draft might already exist in another tab.
      const nextEnabled = (previous: string[], enabled: string[]) => {
        const oldValues = previous.map((m) => makeModelValue(providerId, m))
        return [
          ...enabled.filter((m) => newModelValues.includes(m)),
          ...newModelValues.filter((m) => !oldValues.includes(m)),
        ]
      }
      setEnabledModels((prev) => ({
        ...prev,
        [providerId]: nextEnabled(
          localCustomProviders[providerId].models,
          prev[providerId] ?? [],
        ),
      }))

      updateAiAssistantSettings((current) => {
        const custom = current.customProviders?.[providerId]
        if (!custom) return current
        const provider = current.providers[providerId]
        return withEnabledApiModel({
          ...current,
          customProviders: {
            ...current.customProviders,
            [providerId]: {
              ...custom,
              models: definition.models,
              contextWindow: definition.contextWindow,
            },
          },
          providers: {
            ...current.providers,
            ...(provider && {
              [providerId]: {
                ...provider,
                enabledModels: nextEnabled(
                  custom.models,
                  provider.enabledModels ?? [],
                ),
              },
            }),
          },
        })
      })

      toast.success("Model preferences updated")
    },
    [localCustomProviders, updateAiAssistantSettings],
  )

  const builtinModelsSavedRef = useRef(false)

  const handleBuiltinModelsOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) return
      const provider = manageModelsProvider
      setManageModelsProvider(null)
      const cancelled = !builtinModelsSavedRef.current
      builtinModelsSavedRef.current = false
      if (!provider) return
      setValidationListings((prev) => ({ ...prev, [provider]: undefined }))
      if (!cancelled || (enabledModels[provider]?.length ?? 0) > 0) return
      abortValidation(provider)
      const stored = aiAssistantSettings.providers?.[provider]
      if (stored?.enabledModels?.length) {
        setApiKeys((prev) => ({ ...prev, [provider]: stored.apiKey }))
        setEnabledModels((prev) => ({
          ...prev,
          [provider]: stored.enabledModels,
        }))
        setModelLabels((prev) => ({
          ...prev,
          [provider]: stored.modelLabels ?? {},
        }))
        return
      }
      setValidatedApiKeys((prev) => ({ ...prev, [provider]: false }))
      setValidationState((prev) => ({ ...prev, [provider]: "idle" }))
    },
    [aiAssistantSettings, enabledModels, manageModelsProvider],
  )

  const handleBuiltinModelsSave = useCallback(
    (providerId: string, result: BuiltinModelsResult) => {
      builtinModelsSavedRef.current = true
      const modelValues = result.enabledModels.map((model) =>
        makeModelValue(providerId, model),
      )
      setEnabledModels((prev) => ({
        ...prev,
        [providerId]: modelValues,
      }))
      setModelLabels((prev) => ({ ...prev, [providerId]: result.modelLabels }))

      // The nested dialog commits its API key and model preferences only.
      // Permission and reasoning edits remain drafts until Save Settings.
      updateAiAssistantSettings((current) => {
        const provider = current.providers[providerId]
        const apiKey = validationListings[providerId]
          ? apiKeys[providerId]
          : provider?.apiKey
        if (!apiKey) return current
        return withEnabledApiModel({
          ...current,
          providers: {
            ...current.providers,
            [providerId]: buildProviderSettings({
              apiKey,
              enabledModels: modelValues,
              permissions: {
                grantSchemaAccess: provider?.grantSchemaAccess ?? true,
                read: provider?.read === true,
                write: provider?.write === true,
              },
              modelLabels: result.modelLabels,
              utilityModel: result.utilityModel,
              reasoningEffort: provider?.reasoningEffort,
            }),
          },
        })
      })
      toast.success("Model preferences updated")
    },
    [apiKeys, validationListings, updateAiAssistantSettings],
  )

  const currentProviderValidated = validatedApiKeys[selectedProvider]
  const currentProviderApiKey = apiKeys[selectedProvider]
  const currentProviderValidationState = validationState[selectedProvider]
  const currentProviderError = validationErrors[selectedProvider]
  const currentProviderIsFocused = isInputFocused[selectedProvider]
  const maskInput = !!(currentProviderApiKey && !currentProviderIsFocused)
  const noApiKeyReadonly =
    isCustomProvider && !currentProviderApiKey && !currentProviderIsFocused
  const showEditButton = maskInput || noApiKeyReadonly

  const modelsForProvider = useMemo(
    () => getModelsForProvider(selectedProvider, localSettings),
    [selectedProvider, localSettings],
  )

  const enabledModelsForProvider = useMemo(
    () => enabledModels[selectedProvider],
    [enabledModels, selectedProvider],
  )

  const labelForModel = (provider: ProviderId, value: string) => {
    const modelId = stripModelNamespace(value, provider)
    if (!BUILTIN_PROVIDERS[provider]) return modelId
    return modelLabels[provider]?.[modelId] ?? formatModelLabel(modelId)
  }

  const allProviders = useMemo(
    () => getAllProviders(localSettings),
    [localSettings],
  )

  const renderProviderIcon = (provider: ProviderId, isActive: boolean) => {
    const color = isActive
      ? theme.color.contentPrimary
      : theme.color.contentSecondary
    switch (provider) {
      case "openai":
        return <OpenAIIcon width="20" height="20" color={color} />
      case "anthropic":
        return <AnthropicIcon width="20" height="20" color={color} />
      default:
        return <PlugsIcon size={20} color={color} />
    }
  }

  return (
    <>
      <Dialog.Root
        open={open && !customProviderModalOpen && manageModelsProvider === null}
        onOpenChange={onOpenChange}
      >
        <RadixDialog.Portal>
          <ForwardRef>
            <Overlay primitive={RadixDialog.Overlay} />
          </ForwardRef>
          <StyledContent aria-describedby="ai-settings-modal-description">
            <ModalContent>
              <HeaderSection>
                <HeaderTitleRow>
                  <HeaderText>
                    <ModalTitle>Assistant Settings</ModalTitle>
                    <ModalSubtitle id="ai-settings-modal-description">
                      Modify settings for your AI assistant, set up new
                      providers, and review access.
                    </ModalSubtitle>
                  </HeaderText>
                  <CloseButton onClick={handleClose}>
                    <XIcon size={20} />
                  </CloseButton>
                </HeaderTitleRow>
              </HeaderSection>
              <Separator />
              <MainContentArea>
                <Sidebar>
                  <ProviderTabList role="tablist" aria-label="AI providers">
                    {allProviders.map((provider) => {
                      const isActive =
                        !showAgentPanel && selectedProvider === provider
                      return (
                        <ProviderTab
                          key={provider}
                          $active={isActive}
                          role="tab"
                          onClick={() => handleProviderSelect(provider)}
                          data-hook={`ai-settings-provider-${provider}`}
                        >
                          <ProviderTabTitle>
                            {renderProviderIcon(provider, isActive)}
                            <ProviderTabName $active={isActive}>
                              {getProviderName(provider, localSettings)}
                            </ProviderTabName>
                          </ProviderTabTitle>
                          <ProviderStatusChip
                            tone={
                              validatedApiKeys[provider] ? "success" : "neutral"
                            }
                            label={
                              validatedApiKeys[provider]
                                ? "Enabled"
                                : "Inactive"
                            }
                          />
                        </ProviderTab>
                      )
                    })}
                    <ProviderTab
                      $active={showAgentPanel}
                      role="tab"
                      onClick={() => {
                        abortValidation(selectedProvider)
                        setIsAgentTabActive(true)
                      }}
                      data-hook="ai-settings-provider-local-agent"
                    >
                      <ProviderTabTitle>
                        {logoAgent ? (
                          <AgentLogo
                            id={logoAgent.id}
                            size={20}
                            active={showAgentPanel}
                          />
                        ) : (
                          <ChatsCircleIcon size={20} />
                        )}
                        <ProviderTabName $active={showAgentPanel}>
                          {activeAgent?.label ?? "Agent"}
                        </ProviderTabName>
                      </ProviderTabTitle>
                      <ProviderStatusChip
                        tone={
                          versionMismatch === "major"
                            ? "danger"
                            : (agentState === "ready" &&
                                  versionMismatch === "minor") ||
                                agentState === "error"
                              ? "warning"
                              : agentState === "ready"
                                ? "success"
                                : "neutral"
                        }
                        label={agentStatus.chatStatus}
                      />
                    </ProviderTab>
                  </ProviderTabList>
                  <AddProviderButton
                    type="button"
                    data-hook="ai-settings-add-custom-provider"
                    onClick={() => {
                      setCustomProviderModalOpen(true)
                    }}
                  >
                    <PlusIcon size={16} weight="bold" /> Add custom provider
                  </AddProviderButton>
                </Sidebar>
                <VerticalSeparator />
                <ContentPanel>
                  {showAgentPanel && !localAgent ? (
                    <>
                      <ConnectAgentSettingsPanel
                        pairedAgent={pairedAgent}
                        agentStatus={agentStatus}
                        onBeforeRetry={handleBeforeAgentRetry}
                      />
                      {pairedAgent && (
                        <ContentSection>
                          <PermissionsSection
                            value={draftAgentPermissions ?? agentPermissions}
                            onChange={setDraftAgentPermissions}
                            disabled={
                              agentBridgeStatus === "connecting" ||
                              agentBridgeStatus === "reconnecting"
                            }
                            variant="rich"
                          />
                        </ContentSection>
                      )}
                      {(pairedAgent || versionMismatch === "major") && (
                        <ContentSection style={{ alignItems: "flex-start" }}>
                          <ProviderRemovalButton
                            prefixIcon={<PlugsIcon size={16} />}
                            type="button"
                            data-hook="ai-settings-disconnect-agent"
                            onClick={handleDisconnectAgent}
                          >
                            {agentStatus.inAnotherTab
                              ? REMOVE_FROM_TAB
                              : "Disconnect agent"}
                          </ProviderRemovalButton>
                        </ContentSection>
                      )}
                    </>
                  ) : showAgentPanel && localAgent ? (
                    <>
                      <LocalAgentSettingsPanel
                        info={localAgent.info}
                        status={agentError ?? agentStatus.chatStatus}
                        onRestart={
                          agentState === "error" &&
                          !localAgent.needsConnectRestart
                            ? () => localAgentChannel?.restart()
                            : undefined
                        }
                      />
                      {versionMismatch && (
                        <SettingsStatusRow
                          $tone={
                            versionMismatch === "major" ? "danger" : "warning"
                          }
                          data-hook="ai-settings-version-mismatch"
                          role="alert"
                        >
                          <AgentUpgradeNotice
                            severity={versionMismatch}
                            agentId={localAgent.info.id}
                            workspace={localAgent.info.cwd}
                            isDefaultWorkspace={Boolean(
                              localAgent.info.isDefaultWorkspace,
                            )}
                          />
                        </SettingsStatusRow>
                      )}
                      <ContentSection>
                        <PermissionsSection
                          value={draftAgentPermissions ?? agentPermissions}
                          onChange={setDraftAgentPermissions}
                          disabled={!agentTransportReady}
                          variant="rich"
                        />
                      </ContentSection>
                      <ContentSection style={{ alignItems: "flex-start" }}>
                        <ProviderRemovalButton
                          prefixIcon={<PlugsIcon size={16} />}
                          type="button"
                          data-hook="ai-settings-disconnect-agent"
                          onClick={handleDisconnectAgent}
                        >
                          Disconnect agent
                        </ProviderRemovalButton>
                      </ContentSection>
                    </>
                  ) : (
                    <>
                      <ContentSection>
                        <Box
                          flexDirection="column"
                          gap="1.2rem"
                          align="flex-start"
                        >
                          <>
                            <Box
                              justifyContent="space-between"
                              align="center"
                              gap="1rem"
                              style={{ width: "100%", height: "2.6rem" }}
                            >
                              <SectionTitle>API Key</SectionTitle>
                              {validatedApiKeys[selectedProvider] &&
                                currentProviderApiKey && (
                                  <ValidatedBadge
                                    icon={<CheckCircle size={16} />}
                                    data-hook="ai-settings-validated-badge"
                                  >
                                    Validated
                                  </ValidatedBadge>
                                )}
                              {!isCustomProvider && (
                                <Text size="sm" color="contentSecondary">
                                  Get your API key from{" "}
                                  <APIKeyLink
                                    href={
                                      selectedProvider === "openai"
                                        ? "https://platform.openai.com/api-keys"
                                        : "https://console.anthropic.com/settings/keys"
                                    }
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  >
                                    {getProviderName(
                                      selectedProvider,
                                      localSettings,
                                    )}
                                  </APIKeyLink>
                                  .
                                </Text>
                              )}
                            </Box>
                            <InputWrapper>
                              <StyledInput
                                ref={inputRef}
                                type="text"
                                value={
                                  maskInput
                                    ? "••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••"
                                    : currentProviderApiKey
                                }
                                autoComplete="off"
                                onChange={(e) => {
                                  handleApiKeyChange(
                                    selectedProvider,
                                    e.target.value,
                                  )
                                }}
                                placeholder={
                                  noApiKeyReadonly
                                    ? "This provider does not have an API key"
                                    : `Enter ${getProviderName(selectedProvider, localSettings)} API key`
                                }
                                variant={
                                  currentProviderError ? "error" : undefined
                                }
                                $showEditButton={showEditButton}
                                readOnly={maskInput || noApiKeyReadonly}
                                onFocus={() => {
                                  setIsInputFocused((prev) => ({
                                    ...prev,
                                    [selectedProvider]: true,
                                  }))
                                }}
                                onBlur={() => {
                                  setIsInputFocused((prev) => ({
                                    ...prev,
                                    [selectedProvider]: false,
                                  }))
                                  if (inputRef.current) {
                                    inputRef.current.blur()
                                  }
                                }}
                                onMouseDown={(e) => {
                                  if (maskInput || noApiKeyReadonly) {
                                    e.preventDefault()
                                  }
                                }}
                                tabIndex={
                                  maskInput || noApiKeyReadonly ? -1 : 0
                                }
                                style={{
                                  cursor:
                                    maskInput || noApiKeyReadonly
                                      ? "default"
                                      : "text",
                                }}
                                data-hook="ai-settings-api-key"
                              />
                              {showEditButton && (
                                <EditButton
                                  type="button"
                                  onClick={() => {
                                    void trackEvent(
                                      ConsoleEvent.AI_SETTINGS_API_KEY_EDIT,
                                    )
                                    inputRef.current?.focus()
                                  }}
                                >
                                  <Edit size="20px" />
                                </EditButton>
                              )}
                            </InputWrapper>
                            {currentProviderError && (
                              <ErrorText>{currentProviderError}</ErrorText>
                            )}
                            {!currentProviderError && (
                              <SectionDescription>
                                Stored locally in your browser and never sent to
                                QuestDB servers. This API key is used to
                                authenticate your requests to the model
                                provider.
                              </SectionDescription>
                            )}
                            {!currentProviderValidated &&
                              currentProviderApiKey && (
                                <ValidateRemoveButton
                                  onClick={() =>
                                    handleValidateApiKey(selectedProvider)
                                  }
                                  disabled={
                                    currentProviderValidationState ===
                                    "validating"
                                  }
                                  data-hook="ai-settings-test-api"
                                >
                                  {currentProviderValidationState ===
                                  "validating" ? (
                                    <Box gap="0.8rem" align="center">
                                      <LoadingSpinner size="1.6rem" />
                                      <span>Validating...</span>
                                    </Box>
                                  ) : (
                                    "Validate API Key"
                                  )}
                                </ValidateRemoveButton>
                              )}
                          </>
                        </Box>
                      </ContentSection>
                      <ContentSection>
                        <Box
                          flexDirection="column"
                          gap="1.6rem"
                          align="flex-start"
                        >
                          <Box
                            flexDirection="row"
                            justifyContent="space-between"
                            align="center"
                            style={{ width: "100%" }}
                          >
                            <EnableModelsTitle>Models</EnableModelsTitle>
                            {(currentProviderValidated ||
                              (isCustomProvider &&
                                modelsForProvider.length > 0)) && (
                              <ManageModelsButton
                                type="button"
                                data-hook="ai-settings-manage-models"
                                onClick={() =>
                                  setManageModelsProvider(selectedProvider)
                                }
                              >
                                Manage models
                              </ManageModelsButton>
                            )}
                          </Box>
                          {enabledModelsForProvider.length > 0 ? (
                            <ModelList>
                              {enabledModelsForProvider.map((value) => {
                                const label = labelForModel(
                                  selectedProvider,
                                  value,
                                )
                                const modelId = stripModelNamespace(
                                  value,
                                  selectedProvider,
                                )
                                return (
                                  <ModelToggleRow
                                    key={value}
                                    data-model={label}
                                  >
                                    <ModelInfoColumn>
                                      <ModelNameText>{label}</ModelNameText>
                                      {!isCustomProvider &&
                                        label !== modelId && (
                                          <ModelDescriptionText>
                                            {modelId}
                                          </ModelDescriptionText>
                                        )}
                                    </ModelInfoColumn>
                                  </ModelToggleRow>
                                )
                              })}
                            </ModelList>
                          ) : (
                            <ModelsPlaceholder>
                              <ModelsPlaceholderText>
                                {currentProviderValidated
                                  ? "No models enabled yet. Use “Manage models” to enable the models you want."
                                  : "When you’ve entered and validated your API key, you’ll be able to enable models via “Manage models”."}
                              </ModelsPlaceholderText>
                            </ModelsPlaceholder>
                          )}
                        </Box>
                      </ContentSection>
                      {selectedProvider === "openai" && (
                        <ContentSection>
                          <ReasoningSection
                            value={
                              edit?.reasoningEffort ??
                              storedProvider?.reasoningEffort ??
                              "default"
                            }
                            onChange={(reasoningEffort) =>
                              editProvider(selectedProvider, {
                                reasoningEffort,
                              })
                            }
                            disabled={!currentProviderValidated}
                          />
                        </ContentSection>
                      )}
                      <ContentSection>
                        <PermissionsSection
                          value={permissions}
                          onChange={handlePermissionsChange}
                          disabled={
                            !currentProviderValidated &&
                            !(isCustomProvider && modelsForProvider.length > 0)
                          }
                          variant="rich"
                        />
                      </ContentSection>
                      <ContentSection style={{ alignItems: "flex-start" }}>
                        <ProviderRemovalButton
                          prefixIcon={<TrashIcon size={16} />}
                          type="button"
                          data-hook="ai-settings-remove-provider"
                          onClick={() => handleRemoveProvider(selectedProvider)}
                        >
                          {isCustomProvider
                            ? "Remove Provider"
                            : "Reset Provider"}
                        </ProviderRemovalButton>
                      </ContentSection>
                    </>
                  )}
                </ContentPanel>
              </MainContentArea>
              <Separator />
              <FooterSection>
                <FooterButtons>
                  <CancelButton
                    onClick={handleClose}
                    variant="ghost"
                    data-hook="ai-settings-cancel"
                  >
                    Cancel
                  </CancelButton>
                  <SaveButton
                    onClick={handleSave}
                    variant="primary"
                    data-hook="ai-settings-save"
                  >
                    Save Settings
                  </SaveButton>
                </FooterButtons>
              </FooterSection>
            </ModalContent>
          </StyledContent>
        </RadixDialog.Portal>
      </Dialog.Root>
      {customProviderModalOpen && (
        <CustomProviderModal
          open={customProviderModalOpen}
          onOpenChange={setCustomProviderModalOpen}
          onSave={handleCustomProviderSave}
          existingProviderNames={allProviders.map((p) =>
            getProviderName(p, localSettings),
          )}
        />
      )}
      {manageModelsProvider &&
        !BUILTIN_PROVIDERS[manageModelsProvider] &&
        localCustomProviders[manageModelsProvider] && (
          <ManageModelsModal
            key={manageModelsProvider}
            variant="custom"
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setManageModelsProvider(null)
            }}
            providerId={manageModelsProvider}
            definition={localCustomProviders[manageModelsProvider]}
            onSave={handleManageModelsSave}
          />
        )}
      {manageModelsProvider && BUILTIN_PROVIDERS[manageModelsProvider] && (
        <ManageModelsModal
          key={manageModelsProvider}
          variant="builtin"
          open
          onOpenChange={handleBuiltinModelsOpenChange}
          providerId={manageModelsProvider}
          apiKey={apiKeys[manageModelsProvider] ?? ""}
          enabledModels={(enabledModels[manageModelsProvider] ?? []).map(
            (model) => stripModelNamespace(model, manageModelsProvider),
          )}
          initialListing={validationListings[manageModelsProvider]}
          onSave={handleBuiltinModelsSave}
        />
      )}
    </>
  )
}
