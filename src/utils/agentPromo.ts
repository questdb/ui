import { getValue, setValue } from "./localStorage"
import { StoreKey } from "./localStorage/types"

// The agent promo shows once per browser, to everyone who has not seen it:
// it has its own key, so the notebook onboarding it replaces does not hide it.

export const shouldShowAgentPromo = (): boolean =>
  getValue(StoreKey.AGENT_PROMO_SEEN) !== "true"

export const markAgentPromoSeen = (): void =>
  setValue(StoreKey.AGENT_PROMO_SEEN, "true")
