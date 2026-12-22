// One record of who owns a notebook buffer and whether that ownership changed.
// `mode` is the live-side claim (mounting or mounted); absent means unclaimed.
// `epoch` is a per-buffer monotonic mount-session id, bumped on every claim and
// kept across release so a headless run that straddles a mount is still caught.
// This unifies what were three maps — bufferModes, mountingTokens, and
// bufferMountEpochs — into a single answer to "who holds this buffer, and has a
// newer session taken it since I looked".

export type NotebookBufferMode = "mounting" | "live"

// Who brought the notebook on screen: the agent's own tab tool (activate_tab,
// activate_notebook, or archive_tab or delete_tab of the active tab, after
// which the console opens the next tab), or the user.
export type NotebookOpener = "user" | "agent"

// `userEpoch`: the latest epoch the agent's own opening did not start (a
// user's opening, or another change of ownership such as an archive).
type OwnershipRecord = {
  epoch: number
  mode?: NotebookBufferMode
  userEpoch: number
}

const records = new Map<number, OwnershipRecord>()

const epochOf = (bufferId: number): number => records.get(bufferId)?.epoch ?? 0

const userEpochOf = (bufferId: number): number =>
  records.get(bufferId)?.userEpoch ?? 0

// A new ownership session; `opener` "agent" only for the agent's opening.
const bump = (
  bufferId: number,
  opener: NotebookOpener,
  mode?: NotebookBufferMode,
): number => {
  const epoch = epochOf(bufferId) + 1
  const userEpoch = opener === "agent" ? userEpochOf(bufferId) : epoch
  records.set(bufferId, { epoch, userEpoch, ...(mode ? { mode } : {}) })
  return epoch
}

export const claimMounting = (
  bufferId: number,
  opener: NotebookOpener,
): number => bump(bufferId, opener, "mounting")

// A provider registering without a mount of its own starts a session of the
// user's.
export const claimLive = (bufferId: number): void => {
  const rec = records.get(bufferId)
  if (rec?.mode === undefined) {
    bump(bufferId, "user", "live")
    return
  }
  records.set(bufferId, { ...rec, mode: "live" })
}

const release = (bufferId: number, mode: NotebookBufferMode): boolean => {
  const rec = records.get(bufferId)
  if (rec?.mode !== mode) return false
  records.set(bufferId, { epoch: rec.epoch, userEpoch: rec.userEpoch })
  return true
}

export const releaseMounting = (bufferId: number): boolean =>
  release(bufferId, "mounting")

export const releaseLive = (bufferId: number): boolean =>
  release(bufferId, "live")

export const forgetBufferOwnership = (bufferId: number): void => {
  records.delete(bufferId)
}

// Bumps the epoch and drops any mode claim WITHOUT deleting the record, so a
// later claim (e.g. a history restore of an archived buffer) climbs strictly
// above this epoch.
export const releaseBufferEpoch = (bufferId: number): void => {
  bump(bufferId, "user")
}

export const getBufferMode = (
  bufferId: number,
): NotebookBufferMode | undefined => records.get(bufferId)?.mode

export const isBufferClaimed = (bufferId: number): boolean =>
  records.get(bufferId)?.mode !== undefined

export const getMountEpoch = (bufferId: number): number => epochOf(bufferId)

// Who opened the notebook since `epoch` was read (a background run reads it
// before it starts): "agent" only when the agent's own openings started
// every ownership session since then, and the one held now if it was held
// already. Nothing opened since then reads "user".
export const mountOpenerSince = (
  bufferId: number,
  epoch: number,
): NotebookOpener => {
  const rec = records.get(bufferId)
  if (!rec) return "user"
  const claimed = rec.mode !== undefined
  if (!claimed && rec.epoch === epoch) return "user"
  const firstSession = claimed && rec.epoch === epoch ? epoch : epoch + 1
  return rec.userEpoch < firstSession ? "agent" : "user"
}

export const __resetBufferOwnershipForTests = (): void => {
  records.clear()
}
