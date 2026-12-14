const ctrlOrCmd = Cypress.platform === "darwin" ? "{cmd}" : "{ctrl}"

const escapeRegExp = (string) => {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

const NOTEBOOK_ONBOARDING_KEY = "notebook.onboarding"

const NOTEBOOK_ONBOARDING_SUPPRESSED = JSON.stringify({
  mcpEverConnected: true,
})

const AGENT_PROMO_SEEN_KEY = "ai.agentPromo.seen"
const RELEASE_INTRO_KEYS = ["releaseIntro.oss-10.3", "releaseIntro.ent-5.0"]

const seedNotebookOnboarding = (win) => {
  if (!win.localStorage.getItem(NOTEBOOK_ONBOARDING_KEY)) {
    win.localStorage.setItem(
      NOTEBOOK_ONBOARDING_KEY,
      NOTEBOOK_ONBOARDING_SUPPRESSED,
    )
  }
  for (const key of [AGENT_PROMO_SEEN_KEY, ...RELEASE_INTRO_KEYS]) {
    if (!win.localStorage.getItem(key)) {
      win.localStorage.setItem(key, "true")
    }
  }
}

module.exports = {
  ctrlOrCmd,
  escapeRegExp,
  NOTEBOOK_ONBOARDING_KEY,
  AGENT_PROMO_SEEN_KEY,
  seedNotebookOnboarding,
}
