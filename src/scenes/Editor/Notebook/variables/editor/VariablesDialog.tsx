import { ownRecord, type VariableStep as DraftStep } from "../prepareVariables"
import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import styled from "styled-components"
import {
  ArrowClockwiseIcon,
  AtIcon,
  ClipboardTextIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react"
import {
  Button,
  Dialog,
  ForwardRef,
  LoadingSpinner,
  Overlay,
  Text,
  Tooltip,
} from "../../../../../components"
import { CopyButton } from "../../../../../components/CopyButton"
import { Stop } from "../../../../../components/icons"
import { toast } from "../../../../../components/Toast"
import { trackEvent } from "../../../../../modules/ConsoleEventTracker"
import { ConsoleEvent } from "../../../../../modules/ConsoleEventTracker/events"
import type { NotebookVariable } from "../../../../../store/notebook"
import { refusalMessage } from "../../../../../store/storeChange"
import { readFromClipboard } from "../../../../../utils/copyToClipboard"
import { signalUserEdit } from "../../../../../utils/notebooks/notebookAIBridge"
import { readStoredGlobals } from "../../../../../utils/notebooks/notebookVariableOptions"
import {
  findVariable,
  parseDeclareBlock,
  renderDeclareBlock,
} from "../../declareUtils"
import {
  useNotebookActions,
  useNotebookBufferId,
  useNotebookVariablesState,
} from "../../NotebookProvider"
import { listOptionsState } from "../declareEntries"
import {
  useGlobalVariablesActions,
  useGlobalVariablesState,
} from "../globals/GlobalVariablesProvider"
import {
  excludeConflictBuffer,
  globalNameConflicts,
  type GlobalNameConflict,
} from "../globals/globalNameConflict"
import {
  globalReferences,
  type GlobalReference,
} from "../globals/globalReferences"
import {
  VariablesRejectedError,
  type RejectedVariables,
} from "../useNotebookVariableUpdates"
import { GlobalReferencesChangedError } from "../globals/copyGlobalsToLocals"
import { LocalVariablesChangedError } from "../globals/removeLocalVariables"
import { effectiveVariables, type VariableScope } from "../scope"
import { isTimeVariableName, TIME_VARIABLE_NAMES } from "../timeRange"
import { variablesEqual } from "../variableChanges"
import { sameVariableName } from "../../variableName"
import {
  PROBLEM_MESSAGES,
  draftProblem,
  draftsFromVariables,
  draftsInScope,
  createVariable,
  importDeclaredValues,
  isWaitingListSelection,
  newDraftKey,
  orderDraftsByScope,
  reloadGlobalDrafts,
  variablesFromDrafts,
  withFormChange,
  type DraftProblem,
  type VariableDraft,
} from "../variableDrafts"
import { draftDeclareEntries, previewEntries } from "./draftDeclareEntries"
import { DemoteGlobalsDialog, type DemotionChoice } from "./DemoteGlobalsDialog"
import { FooterMessage } from "./FooterMessage"
import { OverrideLocalsDialog } from "./OverrideLocalsDialog"
import { VariableForm } from "./VariableForm"
import { VariableList } from "./VariableList"

const ErrorIcon = styled(WarningCircleIcon)`
  color: ${({ theme }) => theme.color.statusDanger};
`

const Trigger = styled(Button).attrs({ variant: "secondary" })``

const ReloadButton = styled(Button)`
  flex-shrink: 0;
`

const GLOBALS_CHANGED_MESSAGE =
  "Global variables changed elsewhere. Reload globals to review and apply again."
const GLOBALS_CHANGED_DISCARD_MESSAGE =
  "Global variables changed elsewhere. Reload globals to review and apply again. Reloading discards unsaved global edits."
const WAITING_SELECTION_NOTICE =
  "No value is selected yet. Pick a value in the variables bar."

type ConfirmedDemotion = {
  choice: DemotionChoice
  references: GlobalReference[]
}

type ApplyPlan = {
  overridden?: GlobalNameConflict[]
  demotion?: ConfirmedDemotion
}

type ScopeConfirmation =
  | { kind: "override"; conflicts: GlobalNameConflict[]; changed?: boolean }
  | {
      kind: "demote"
      references: GlobalReference[]
      plan: ApplyPlan
      changed?: boolean
    }

const Content = styled(Dialog.Content).attrs({ maxwidth: "104rem" })`
  display: flex;
  flex-direction: column;
  padding-bottom: 0;

  &:focus-visible {
    outline: none;
  }
`

// Focuses the dialog, not its first field. Left on the toolbar button, focus
// would keep the notebook's shortcuts on the cell behind the dialog.
const focusContent = (event: Event) => {
  event.preventDefault()
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
}

const Panes = styled.div`
  display: grid;
  grid-template-columns: 32rem minmax(0, 1fr);
  height: min(64vh, 60rem);
  min-height: 0;
`

const ListPane = styled.div`
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid ${({ theme }) => theme.color.borderSubtle};
  background: ${({ theme }) => theme.color.surfaceBase};
`

const FormPane = styled.div`
  min-height: 0;
  overflow-y: auto;
  padding: 2rem;
`

const EmptyState = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.8rem;
  height: 100%;
  text-align: center;
`

const Footer = styled.div`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 1.6rem;
  padding: 1.2rem 2rem;
  border-top: 1px solid ${({ theme }) => theme.color.borderSubtle};
`

const FooterStatus = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.8rem;
  min-width: 0;
`

const FooterGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 0.8rem;
`

export const VariablesDialog: React.FC = () => {
  const {
    settings,
    listOptions,
    variableErrors,
    waiting: waitingVariables = [],
    variablesPending,
  } = useNotebookVariablesState()
  const { applyVariables, getDeclareEntries, getVariables } =
    useNotebookActions()
  const bufferId = useNotebookBufferId()
  const {
    variables: currentGlobals,
    listOptions: globalListOptions,
    errors: globalErrors,
    waiting: waitingGlobals,
  } = useGlobalVariablesState()
  const globalActions = useGlobalVariablesActions()

  const [open, setOpen] = useState(false)
  const [errorTooltipOpen, setErrorTooltipOpen] = useState(false)
  // Each draft keeps its place when its scope changes. What is shown and stored
  // has those for all notebooks first.
  const [draftsInPlace, setDrafts] = useState<VariableDraft[]>([])
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({})
  const [progress, setProgress] = useState<string | null>(null)
  const [committing, setCommitting] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)
  const [baselineLocal, setBaselineLocal] = useState<NotebookVariable[]>([])
  const [baselineGlobals, setBaselineGlobals] = useState<NotebookVariable[]>([])
  const [baselineRevision, setBaselineRevision] = useState(0)
  const [globalsStale, setGlobalsStale] = useState(false)
  const [confirmation, setConfirmation] = useState<ScopeConfirmation | null>(
    null,
  )

  const committingRef = useRef(false)
  const prefetchAbortRef = useRef<AbortController | null>(null)
  const draftEditSignaledRef = useRef(false)
  // Another number each time the dialog opens or closes, in whatever way.
  const sessionRef = useRef(0)
  const latestRef = useRef<{ drafts: VariableDraft[]; declareBlock: string }>({
    drafts: [],
    declareBlock: "",
  })

  const drafts = useMemo(
    () => orderDraftsByScope(draftsInPlace),
    [draftsInPlace],
  )
  const currentLocal = settings.variables ?? []
  const hasVariableErrors =
    Object.keys(globalErrors).some((name) => !waitingGlobals.includes(name)) ||
    Object.entries(variableErrors).some(
      ([name, error]) =>
        !isWaitingListSelection(
          findVariable(currentLocal, name),
          error,
          waitingVariables,
        ),
    )

  const draftProblems = useMemo(() => {
    // The names that the notebook came with and that a new variable could not
    // have: those of shared ones, and until it gets a time range those that
    // were reserved later.
    const kept = baselineLocal.filter(({ name }) =>
      isTimeVariableName(name)
        ? !settings.timeRange
        : findVariable(baselineGlobals, name),
    )
    return drafts.map((_, index) => draftProblem(drafts, index, kept))
  }, [drafts, baselineLocal, baselineGlobals, settings.timeRange])
  const problems = Object.fromEntries(
    drafts.map(({ key }, index) => [
      key,
      submitted ? draftProblems[index] : null,
    ]),
  ) as Record<string, DraftProblem | null>

  const savedVariables = useMemo(
    () => [...baselineLocal, ...baselineGlobals],
    [baselineGlobals, baselineLocal],
  )
  const editedLocal = useMemo(
    () =>
      variablesFromDrafts(draftsInScope(drafts, "notebook"), savedVariables),
    [drafts, savedVariables],
  )
  const editedGlobals = useMemo(
    () => variablesFromDrafts(draftsInScope(drafts, "global"), savedVariables),
    [drafts, savedVariables],
  )
  const editedBaselineGlobals = useMemo(
    () =>
      variablesFromDrafts(
        draftsInScope(drafts, "global").filter(
          (draft) =>
            draft.saved !== undefined && baselineGlobals.includes(draft.saved),
        ),
        savedVariables,
      ),
    [baselineGlobals, drafts, savedVariables],
  )
  const localDirty = !variablesEqual(baselineLocal, editedLocal)
  const globalDirty = !variablesEqual(baselineGlobals, editedGlobals)
  const hasBaselineGlobalEdits = !variablesEqual(
    baselineGlobals,
    editedBaselineGlobals,
  )
  const globalsChanged = globalsStale && globalDirty
  const canApply = localDirty || globalDirty
  // What an Apply leaves: a scope that the user did not edit stays as it is now.
  const localVariables = localDirty ? editedLocal : currentLocal
  const globalVariables = globalDirty ? editedGlobals : currentGlobals
  const builtInCount = settings.timeRange ? TIME_VARIABLE_NAMES.length : 0
  const variableCount =
    effectiveVariables(currentGlobals, currentLocal).length + builtInCount
  const firstProblem = drafts.find((draft) => problems[draft.key] !== null)
  const problemMessage = firstProblem
    ? `@${firstProblem.variable.name || "unnamed"}: ${
        PROBLEM_MESSAGES[problems[firstProblem.key] as DraftProblem]
      }`
    : null
  const footerMessage =
    applyError ??
    problemMessage ??
    (globalsChanged
      ? hasBaselineGlobalEdits
        ? GLOBALS_CHANGED_DISCARD_MESSAGE
        : GLOBALS_CHANGED_MESSAGE
      : null)
  const busy = progress !== null
  const applyDisabledTooltip = busy
    ? "Applying variables"
    : globalsChanged
      ? "Reload global variables before applying"
      : "No changes to apply"
  const selectedIndex = drafts.findIndex((draft) => draft.key === selectedKey)
  const selectedDraft = selectedIndex >= 0 ? drafts[selectedIndex] : null
  const above = drafts.slice(0, selectedIndex)
  const scopedListOptions = {
    global: globalListOptions,
    notebook: listOptions,
  }
  const savedScopeOf = (draft: VariableDraft): VariableScope =>
    draft.saved !== undefined
      ? baselineGlobals.includes(draft.saved)
        ? "global"
        : "notebook"
      : draft.scope
  const savedOptionsOf = (draft: VariableDraft) =>
    listOptionsState(
      scopedListOptions[savedScopeOf(draft)],
      draft.saved?.name ?? draft.variable.name,
    )
  const selectedWaitingScope = selectedDraft
    ? savedScopeOf(selectedDraft)
    : null
  const selectedWaitingNotice =
    selectedDraft?.saved !== undefined &&
    isWaitingListSelection(
      selectedDraft.variable,
      ownRecord(
        selectedWaitingScope === "global" ? globalErrors : variableErrors,
      )[selectedDraft.saved.name],
      selectedWaitingScope === "global" ? waitingGlobals : waitingVariables,
    )
      ? WAITING_SELECTION_NOTICE
      : null

  const copy = canApply
    ? draftDeclareEntries(
        effectiveVariables(globalVariables, localVariables),
        settings.timeRange,
        scopedListOptions,
      )
    : { entries: open ? getDeclareEntries() : [], needsApply: false }
  const declareBlock = renderDeclareBlock(copy.entries)
  const copyDisabledReason = variablesPending
    ? "Checking variables..."
    : copy.needsApply
      ? "Apply changes to load the list values before copying."
      : !declareBlock
        ? "No variables or time range to declare."
        : undefined

  const setCommittingState = (next: boolean) => {
    committingRef.current = next
    setCommitting(next)
  }

  // Marks the drafts with an error, and leads to the first of them. As on the
  // button, a shared variable that only waits is none to lead to.
  const showErrors = (
    checked: VariableDraft[],
    errors: RejectedVariables,
    waitingGlobalsList: string[] = [],
    waitingNotebookList: string[] = [],
  ) => {
    const failed = checked.flatMap(({ key, scope, variable }) => {
      const error = ownRecord(errors[scope])[variable.name]
      if (
        !error ||
        isWaitingListSelection(
          variable,
          error,
          scope === "global" ? waitingGlobalsList : waitingNotebookList,
        )
      )
        return []
      return [{ key, scope, name: variable.name, error }]
    })
    setServerErrors(
      Object.fromEntries(failed.map(({ key, error }) => [key, error])),
    )
    const first = failed.find(
      ({ scope, name }) =>
        scope === "notebook" || !waitingGlobalsList.includes(name),
    )
    if (!first) return
    setSelectedKey(first.key)
    setApplyError(`@${first.name}: ${first.error}`)
  }

  const markGlobalsStale = () => {
    setConfirmation(null)
    setApplyError(null)
    setGlobalsStale(true)
  }

  const openWith = () => {
    const storedGlobals = globalActions.getStored()
    const next = [
      ...draftsFromVariables(storedGlobals.variables, "global"),
      ...draftsFromVariables(currentLocal, "notebook"),
    ]
    setDrafts(next)
    setBaselineLocal(currentLocal)
    setBaselineGlobals(storedGlobals.variables)
    setBaselineRevision(storedGlobals.revision)
    setGlobalsStale(false)
    setConfirmation(null)
    draftEditSignaledRef.current = false
    setSelectedKey(next[0]?.key ?? null)
    setApplyError(null)
    setSubmitted(false)
    showErrors(
      next,
      { global: globalErrors, notebook: variableErrors },
      waitingGlobals,
      waitingVariables,
    )
  }

  const signalDraftEdit = () => {
    if (draftEditSignaledRef.current) return
    draftEditSignaledRef.current = true
    signalUserEdit(bufferId)
  }

  // The messages of the last Apply, or of the stored variables, are about the
  // drafts before the change. So is an Apply that is still being checked: it
  // stops, and does not start again, as the user can be in the middle of a text.
  const changeDrafts = (next: React.SetStateAction<VariableDraft[]>) => {
    signalDraftEdit()
    if (!committingRef.current) cancelApply()
    setDrafts(next)
    setServerErrors({})
    setApplyError(null)
  }

  // An aborted Apply can settle after the dialog has opened again, so nothing
  // of it is left for the new session to find.
  const cancelApply = () => {
    prefetchAbortRef.current?.abort()
    prefetchAbortRef.current = null
    setProgress(null)
  }

  const handleOpenChange = (next: boolean) => {
    if (committingRef.current) return
    if (next) {
      void trackEvent(ConsoleEvent.NOTEBOOK_VARIABLES_OPEN)
      openWith()
    } else {
      cancelApply()
      setConfirmation(null)
      setGlobalsStale(false)
    }
    setOpen(next)
  }

  const handleReloadGlobals = async () => {
    if (committingRef.current) return
    cancelApply()
    setConfirmation(null)
    const session = sessionRef.current
    const fresh = await readStoredGlobals()
    if (session !== sessionRef.current) return
    const nextDrafts = reloadGlobalDrafts(
      draftsInPlace,
      baselineGlobals,
      baselineLocal,
      fresh.variables,
    )
    const freshDrafts = nextDrafts.slice(0, fresh.variables.length)
    const selectedBefore = draftsInPlace.find(
      (draft) => draft.key === selectedKey,
    )
    const nextSelectedKey =
      selectedBefore &&
      nextDrafts.some((draft) => draft.key === selectedBefore.key)
        ? selectedBefore.key
        : ((selectedBefore &&
            freshDrafts.find((draft) =>
              sameVariableName(
                draft.variable.name,
                selectedBefore.variable.name,
              ),
            )?.key) ??
          nextDrafts[0]?.key ??
          null)
    setDrafts(nextDrafts)
    setBaselineGlobals(fresh.variables)
    setBaselineRevision(fresh.revision)
    setGlobalsStale(false)
    setServerErrors({})
    setApplyError(null)
    setSubmitted(false)
    setSelectedKey(nextSelectedKey)
  }

  const updateDraft = (
    key: string,
    update: (draft: VariableDraft) => VariableDraft,
  ) => changeDrafts((prev) => prev.map((d) => (d.key === key ? update(d) : d)))

  const handleAdd = () => {
    setSubmitted(false)
    const draft: VariableDraft = {
      key: newDraftKey(),
      variable: createVariable("expression"),
      scope: "notebook",
    }
    changeDrafts((prev) => [...prev, draft])
    setSelectedKey(draft.key)
  }

  const handleDelete = (key: string) => {
    const isOther = (d: VariableDraft) => d.key !== key
    changeDrafts((prev) => prev.filter(isOther))
    if (selectedKey === key) setSelectedKey(drafts.find(isOther)?.key ?? null)
  }

  const handleMove = (key: string, scope: VariableScope, toIndex: number) => {
    const moving = drafts.find((d) => d.key === key)
    if (!moving) return
    const section = draftsInScope(drafts, scope)
    const fromIndex = section.findIndex((d) => d.key === key)
    const clamped = Math.max(0, Math.min(toIndex, section.length))
    const adjusted =
      fromIndex >= 0 && fromIndex < clamped ? clamped - 1 : clamped
    if (fromIndex === adjusted) return
    const next = drafts.filter((d) => d.key !== key)
    const sectionStart =
      scope === "global" ? 0 : draftsInScope(next, "global").length
    next.splice(sectionStart + adjusted, 0, { ...moving, scope })
    changeDrafts(next)
  }

  const stepMessage = ({ kind, name }: DraftStep) =>
    kind === "committing"
      ? "Saving variables..."
      : kind === "validating"
        ? `Validating @${name}...`
        : `Loading values for @${name}...`

  const handleApply = async () => {
    setCommittingState(false)
    setSubmitted(true)
    const failingIndex = draftProblems.findIndex((problem) => problem !== null)
    if (failingIndex >= 0) {
      setSelectedKey(drafts[failingIndex].key)
      return
    }
    setApplyError(null)
    await runApply({})
  }

  const resumeApply = async (plan: ApplyPlan) => {
    setConfirmation(null)
    setServerErrors({})
    setApplyError(null)
    await runApply(plan)
  }

  const applyPlan = async (
    signal: AbortSignal,
    plan: ApplyPlan,
    onAddedGlobals: (variables: NotebookVariable[]) => void,
  ) => {
    let storedGlobals = currentGlobals
    let addedGlobals: NotebookVariable[] = []
    if (globalDirty) {
      const stored = await readStoredGlobals()
      if (signal.aborted) return
      if (stored.revision !== baselineRevision) {
        markGlobalsStale()
        return
      }
      storedGlobals = stored.variables
      addedGlobals = globalVariables.filter(
        ({ name }) => !findVariable(storedGlobals, name),
      )
      onAddedGlobals(addedGlobals)
    }
    if (globalDirty && plan.overridden === undefined) {
      // A notebook that came with the name of a shared variable keeps its own:
      // only a name that becomes shared now asks.
      const conflicts = await globalNameConflicts(
        addedGlobals,
        localDirty ? bufferId : undefined,
      )
      if (signal.aborted) return
      if (conflicts.length > 0) {
        setConfirmation({ kind: "override", conflicts })
        return
      }
    }
    if (globalDirty && !localDirty && plan.overridden !== undefined) {
      const confirmed = plan.overridden
      const hasUnconfirmedOpenConflict = (getVariables() ?? []).some(
        ({ name }) =>
          findVariable(addedGlobals, name) &&
          !confirmed.some(
            (conflict) =>
              sameVariableName(conflict.name, name) &&
              conflict.targets.some((target) => target.bufferId === bufferId),
          ),
      )
      if (hasUnconfirmedOpenConflict) {
        const conflicts = await globalNameConflicts(addedGlobals, undefined)
        if (signal.aborted) return
        if (conflicts.length > 0) {
          setConfirmation({ kind: "override", conflicts, changed: true })
          return
        }
      }
    }
    if (globalDirty && plan.demotion === undefined) {
      const references = await globalReferences(
        storedGlobals.filter(
          ({ name }) => !findVariable(globalVariables, name),
        ),
        bufferId,
        plan.overridden
          ? excludeConflictBuffer(plan.overridden, bufferId)
          : undefined,
      )
      if (signal.aborted) return
      if (references.length > 0) {
        setConfirmation({ kind: "demote", references, plan })
        return
      }
    }
    await commitDrafts(signal, plan)
  }

  const commitDrafts = async (signal: AbortSignal, plan: ApplyPlan) => {
    const targetLocal = localDirty ? editedLocal : (getVariables() ?? [])
    const targetGlobals = globalDirty
      ? editedGlobals
      : globalActions.getVariables()
    const outcome = await applyVariables(
      targetLocal,
      targetGlobals,
      signal,
      (step) => {
        if (signal.aborted) return
        setCommittingState(step.kind === "committing")
        setProgress(stepMessage(step))
      },
      {
        copiesRemoved: plan.demotion?.choice === "copy",
        overridden: plan.overridden ?? [],
        demoted: plan.demotion?.references ?? [],
        ...(globalDirty && { expectedGlobalsRevision: baselineRevision }),
      },
    )
    if (signal.aborted) return
    if (outcome.kind === "globals_changed") {
      markGlobalsStale()
      return
    }
    if (outcome.kind !== "stored") {
      setApplyError(refusalMessage(outcome))
      return
    }
    setServerErrors({})
    const committedLocal = getVariables() ?? []
    void trackEvent(ConsoleEvent.NOTEBOOK_VARIABLES_APPLY, {
      variableCount: committedLocal.length + targetGlobals.length,
      globalCount: targetGlobals.length,
      kinds: [...targetGlobals, ...committedLocal].map((v) => v.kind).join(","),
    })
    setOpen(false)
  }

  const runApply = async (plan: ApplyPlan) => {
    const controller = new AbortController()
    prefetchAbortRef.current = controller
    setProgress("Validating variables...")
    let addedGlobals: NotebookVariable[] = []
    try {
      await applyPlan(controller.signal, plan, (added) => {
        addedGlobals = added
      })
    } catch (error) {
      if (controller.signal.aborted) return
      setApplyError(
        error instanceof Error ? error.message : "Could not update variables",
      )
      if (error instanceof VariablesRejectedError)
        showErrors(drafts, error.rejected)
      if (
        error instanceof LocalVariablesChangedError &&
        error.conflicts.length > 0
      ) {
        const conflicts = localDirty
          ? error.conflicts
          : await globalNameConflicts(addedGlobals, undefined)
        if (controller.signal.aborted) return
        setConfirmation({
          kind: "override",
          conflicts: conflicts.length > 0 ? conflicts : error.conflicts,
          changed: true,
        })
      }
      if (
        error instanceof GlobalReferencesChangedError &&
        error.references.length > 0
      )
        setConfirmation({
          kind: "demote",
          references: error.references,
          plan: { overridden: plan.overridden },
          changed: true,
        })
    } finally {
      if (prefetchAbortRef.current === controller) {
        setCommittingState(false)
        setProgress(null)
      }
    }
  }

  // A read that ends after its dialog has closed is dropped, whatever comes of
  // it: the next dialog has other drafts.
  const handleImport = async () => {
    const session = sessionRef.current
    const isClosed = () => session !== sessionRef.current
    try {
      const text = await readFromClipboard()
      if (isClosed()) return
      const declared = parseDeclareBlock(text)
      if (declared.length === 0) {
        toast.error("No DECLARE block found in clipboard")
        return
      }
      // Copy includes the time range's variables, which a time range declares.
      const parsed = declared.filter(({ name }) => !isTimeVariableName(name))
      if (parsed.length === 0) {
        toast.error("The clipboard only has the variables of a time range")
        return
      }
      void trackEvent(ConsoleEvent.NOTEBOOK_VARIABLES_IMPORT, {
        importedCount: parsed.length,
      })
      const latest = latestRef.current
      const imported = importDeclaredValues(
        latest.drafts,
        parsed,
        parseDeclareBlock(latest.declareBlock),
      )
      if (imported.drafts !== latest.drafts) {
        changeDrafts(imported.drafts)
        if (imported.drafts.length > 0) {
          setSelectedKey((current) =>
            current !== null &&
            imported.drafts.some((draft) => draft.key === current)
              ? current
              : imported.drafts[0].key,
          )
        }
      }
      if (imported.kept.length > 0) {
        const names = imported.kept.map((name) => `@${name}`).join(", ")
        toast.info(
          `Not imported: ${names}. Lists and variables for all notebooks keep their values.`,
          { autoClose: 5000 },
        )
      }
    } catch (e) {
      if (isClosed()) return
      toast.error(e instanceof Error ? e.message : "Could not read clipboard")
    }
  }

  useLayoutEffect(
    () => () => {
      sessionRef.current += 1
    },
    [open],
  )

  useEffect(() => {
    latestRef.current = { drafts, declareBlock }
  }, [drafts, declareBlock])

  useEffect(() => {
    if (!hasVariableErrors) setErrorTooltipOpen(false)
  }, [hasVariableErrors])

  useEffect(
    () => () => {
      prefetchAbortRef.current?.abort()
      prefetchAbortRef.current = null
    },
    [],
  )

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Tooltip
        content="Some variables cannot be applied"
        open={hasVariableErrors && errorTooltipOpen}
        onOpenChange={(next) => setErrorTooltipOpen(hasVariableErrors && next)}
      >
        <Dialog.Trigger asChild>
          <Trigger
            prefixIcon={
              hasVariableErrors ? (
                <ErrorIcon
                  size={16}
                  aria-label="Variable errors"
                  data-hook="variable-errors"
                />
              ) : (
                <AtIcon size={16} />
              )
            }
            aria-busy={variablesPending}
            title={
              variablesPending && !hasVariableErrors
                ? "Checking variables..."
                : undefined
            }
            data-hook="notebook-variables"
          >
            Variables{variableCount > 0 ? ` (${variableCount})` : ""}
            {variablesPending && <LoadingSpinner />}
          </Trigger>
        </Dialog.Trigger>
      </Tooltip>
      <Dialog.Portal>
        <ForwardRef>
          <Overlay primitive={Dialog.Overlay} />
        </ForwardRef>
        <Content
          data-hook="variables-dialog"
          aria-describedby={undefined}
          onOpenAutoFocus={focusContent}
        >
          <Dialog.Title>Variables</Dialog.Title>
          <Panes>
            <ListPane>
              <VariableList
                drafts={drafts}
                selectedKey={selectedKey}
                problems={problems}
                errors={serverErrors}
                timeRange={settings.timeRange}
                savedOptionsOf={savedOptionsOf}
                onSelect={setSelectedKey}
                onAdd={handleAdd}
                onDelete={handleDelete}
                onMove={handleMove}
              />
            </ListPane>
            <FormPane>
              {selectedDraft ? (
                <VariableForm
                  key={selectedDraft.key}
                  draft={selectedDraft}
                  problem={problems[selectedDraft.key]}
                  serverError={serverErrors[selectedDraft.key]}
                  waitingNotice={selectedWaitingNotice}
                  entriesAbove={previewEntries(
                    above,
                    settings.timeRange,
                    scopedListOptions,
                  )}
                  variablesAbove={variablesFromDrafts(above, savedVariables)}
                  timeRange={settings.timeRange}
                  savedOptions={savedOptionsOf(selectedDraft)}
                  onChange={(variable) =>
                    updateDraft(selectedDraft.key, (d) =>
                      withFormChange(d, variable),
                    )
                  }
                  onScopeChange={(scope) =>
                    updateDraft(selectedDraft.key, (d) => ({ ...d, scope }))
                  }
                />
              ) : (
                <EmptyState>
                  <Text color="contentPrimary" size="md">
                    No variables yet
                  </Text>
                  <Text color="contentSecondary" size="sm">
                    Add one and reference it as @name in any cell.
                  </Text>
                  <Button variant="secondary" onClick={handleAdd}>
                    Add variable
                  </Button>
                </EmptyState>
              )}
            </FormPane>
          </Panes>
          <Footer>
            <FooterGroup>
              <Button
                variant="secondary"
                prefixIcon={<ClipboardTextIcon size={16} />}
                onClick={handleImport}
                title="Import a DECLARE block from the clipboard"
              >
                Import from clipboard
              </Button>
              <CopyButton
                text={declareBlock}
                disabled={!!copyDisabledReason}
                disabledTooltip={copyDisabledReason}
                title="Copy the DECLARE block cells receive"
              />
            </FooterGroup>
            <FooterStatus>
              {busy && <LoadingSpinner size="14px" />}
              <FooterMessage
                message={progress ?? footerMessage}
                color={busy ? "contentSecondary" : "statusDanger"}
              />
              {globalsChanged && !busy && (
                <ReloadButton
                  variant="secondary"
                  size="sm"
                  prefixIcon={<ArrowClockwiseIcon size={14} />}
                  onClick={() => void handleReloadGlobals()}
                  title={
                    hasBaselineGlobalEdits
                      ? "Reload global variables and discard unsaved edits to existing globals"
                      : undefined
                  }
                  dataHook="variables-reload-globals"
                >
                  Reload globals
                </ReloadButton>
              )}
            </FooterStatus>
            <FooterGroup>
              <Button
                variant="secondary"
                onClick={() => handleOpenChange(false)}
              >
                Cancel
              </Button>
              {busy && !committing ? (
                <Button
                  variant="dangerGhost"
                  prefixIcon={<Stop size={14} />}
                  onClick={cancelApply}
                  data-hook="variables-stop-apply"
                >
                  Stop
                </Button>
              ) : (
                <Button
                  variant="primary"
                  onClick={handleApply}
                  disabled={!canApply || busy || globalsChanged}
                  disabledTooltip={applyDisabledTooltip}
                  data-hook="variables-apply"
                >
                  Apply
                </Button>
              )}
            </FooterGroup>
          </Footer>
        </Content>
      </Dialog.Portal>
      {confirmation?.kind === "override" && (
        <OverrideLocalsDialog
          conflicts={confirmation.conflicts}
          changed={confirmation.changed}
          onCancel={() => setConfirmation(null)}
          onConfirm={() =>
            void resumeApply({ overridden: confirmation.conflicts })
          }
        />
      )}
      {confirmation?.kind === "demote" && (
        <DemoteGlobalsDialog
          references={confirmation.references}
          changed={confirmation.changed}
          onCancel={() => setConfirmation(null)}
          onChoose={(choice) =>
            void resumeApply({
              ...confirmation.plan,
              demotion: { choice, references: confirmation.references },
            })
          }
        />
      )}
    </Dialog.Root>
  )
}
