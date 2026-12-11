import type { NotebookOnboarding } from "../providers/LocalStorageProvider/types"
import type { ConsoleConfig } from "../providers/SettingsProvider/types"
import { hasExampleDashboards } from "./examples/hasExampleDashboards"

// In-notebook MCP promo stays hidden on showcase deployments.
export const shouldShowMcpPromo = (
  onboarding: NotebookOnboarding,
  consoleConfig: Pick<ConsoleConfig, "exampleDashboards"> = {},
): boolean =>
  !hasExampleDashboards(consoleConfig) &&
  onboarding.mcpEverConnected !== true &&
  onboarding.showMcpPromo !== false

export const isMcpPromoCollapsed = (onboarding: NotebookOnboarding): boolean =>
  onboarding.collapseMcpPromo === true
