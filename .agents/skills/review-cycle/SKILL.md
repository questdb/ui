---
name: review-cycle
description: Review a Web Console PR, fix what the review admits with parallel fixer agents that see the history of earlier findings and fixes, and review again until it converges; then confirm with a fresh review that sees no history. Use when the user runs /review-cycle or asks to review and fix a PR in a loop.
metadata:
  argument-hint: "[PR number or URL | --range=<base>..<head>] [--settled=<file>] [--max-fixers=N] [--limit=N] [--skip-throttle]"
---

# Review cycle

**Version 1.0.** Bump once when releasing this skill, not during development.

This copy is for Antigravity. Claude Code, Codex and Pi have their own under
`.claude`, `.codex` and `.pi`; in those clients follow that copy instead.

Run `/review-cycle <args>`; the text after the command is `$ARGUMENTS`.
Run this skill in the main conversation; it owns all user questions.

You are the orchestrator. You never review or fix code yourself: reviews run
in `review-pr-runner` agents, fixes in fixer agents. You keep the history,
group the findings, brief the fixers, pick their commits and decide when the
cycle ends.

**Two kinds of memory, kept apart.** Reviews find bugs best without history:
an earlier result anchors them and hides new bugs. Fixers fix best with
history: the same kind of bug coming back is a cause to fix once, not a
patch to repeat. So level-2 reviews never see earlier findings except through
review-pr's falsifiers (`--prior`), and only for findings newly fixed since
the previous pass. Never add fixed findings to `settled.md` (settled suppresses
even a broken fix), and never pass confirmed fixes or Deferred, Adjacent or
level-2 Minor items via `--prior`. The final L3 review is always
completely fresh: it must never receive previous context, prior findings,
the ledger, open or listed items, leftover Moderates, or earlier reports.
Leftover items are recorded only in the cycle's own ledger and final
summary. Fixers always see the history of the findings and fixes near theirs.

## Arguments

- The target: a PR number or URL, or `--range=<base>..<head>`.
- `--settled=<file>`: the user's decisions (declined findings, design
  choices). Every review gets it; answers the user gives during the cycle
  are added to it.
- `--max-fixers=N`: positive integer; caps both simultaneous fixers and
  pooled fixer worktrees. Default 4. Retain this cap on resume. Unaffected by
  `--skip-throttle`.
- `--limit=N`: maximum cycle rounds (defined below). Omit for
  no limit. If supplied, require a positive integer before starting work.
- `--skip-throttle`: optional boolean (default false); enabled only when
  explicitly passed by the user. When passed, forward `--skip-throttle` to
  every `review-pr-runner` (including `--fresh` L3) to remove the rolling pool
  cap of 8 on `review-prober` and `risk-assessor`. Does not change
  `--max-fixers`. Retain on resume.

## Setup

1. Work on the branch the target names, in the user's repository. If the
   index holds staged files or tracked files have uncommitted changes, list
   them and pause for a clean cycle checkout. Never stage, stash or modify
   the user's changes to make the cycle run.
2. `REPO=$(git rev-parse --show-toplevel)` and
   `STATE=$(mktemp -d /tmp/review-cycle.XXXXXX)`. Use absolute paths from
   the orchestrator checkout for skill files (not copies in fixer worktrees).
   Copy `--settled` to `$STATE/settled.md`, or create it empty.
   Create `$STATE/ledger.md`
   (below). Save the original `START=$(git rev-parse HEAD)` in
   `$STATE/start.sha`; retain it on retry and resume.
   Create `BUILD_CACHE=$(mktemp -d /tmp/review-cycle-builds.XXXXXX)`
   separately from `$STATE` and record it in `$STATE/build-cache.path`.
   Keep the same path across rounds, retries and discussion, never another
   cycle. It contains only completed build artifacts (plus any
   incomplete staging directories), not worktrees, live databases, logs,
   coverage, ledger or reports. At a truly terminal stop it can be removed
   after all producers and consumers have stopped.
3. Pin the review base once. For a PR, fetch its base ref and take the merge
   base of its base commit and `START`. For an explicit range, resolve the
   supplied base to a SHA, take its merge base with `START`, and verify the
   supplied head resolves to `START`. Save the resulting SHA as
   `$STATE/base.sha`; never recalculate it during the cycle. Keep the PR
   number or URL for metadata only.
4. Use Antigravity's `invoke_subagent` with an explicit `TypeName` and
   `Workspace: "inherit"`; the cycle makes its own worktrees. Launch each
   review, including a retry and the final L3, as a new `review-pr-runner`.
   Launch fixers and cleanup as new `self` subagents with the worktree and
   exact task. Never wake a finished one with `send_message` for new work.
   Children inherit the session's model and effort: `high` is enough
   (`agy --effort high`).
5. Before the first pass, check that `invoke_subagent` offers
   `review-pr-runner`, `review-explorer`, `review-prober`, `risk-assessor`
   and `self`. The cycle needs two agent layers: root → runner → discovery,
   prober or risk. If a runner returns `NOT RUN` because the nesting depth
   is exceeded, stop and tell the user. Allow space for the runner plus its
   review leaves. Never edit permissions/settings to make it work.
6. Subagents run in the background, and a message arrives when one reports;
   do not poll. Wait for the actual completion of each review before deciding
   what to do next. For fixes, use a bounded rolling pool (`--max-fixers`) and
   consume finished reports. A launch acknowledgment, or a message without the
   reply lines its template prescribes, is not a result. Kill a consumed
   subagent with `manage_subagents` before launching its replacement.
   Reserve up to four hours for a review and two for a fixer as workflow
   budgets, not tool arguments. Never count unfinished work as successful
   or remove a worktree while its agent or commands can still write to it.

## The ledger

`$STATE/ledger.md` is the cycle's memory, one row per finding, never
deleted:

| ID | Pass | Review | Severity | Files | Class | Origin / evidence | Status | Fix commits |
|---|---|---|---|---|---|---|---|---|

- **ID** is `R<pass>-<review id>` (`R1-M2`), unique without regard to case
  (macOS file names ignore case). Pass IDs are numbered across the whole
  cycle and do not reset when a cycle round changes.
- **Class** is a short kebab-case root cause (`trigger-name-omits-value`),
  set by the fixer; reuse an existing class when it fits.
- **Origin / evidence:** Step 2's cause and a short reason or evidence link;
  leave blank for non-actionable findings not attributed in this step. This
  is separate from in-diff versus out-of-diff breakage.
- **Status:** open, fixed, rejected (a fixer showed the finding is false;
  see step 2), asked, listed (Deferred, Adjacent, or a level-2 Minor), or stuck.

## The cycle

A **cycle round** is the L2 review/fix loop through one fresh L3 review.
Start cycle round 1 at Step 1. L2 passes and their fixes stay in that round;
only actionable findings from a valid L3 can start the next round (Step 5).
Number review passes separately from 1 across the entire cycle; use the
pass number in finding and fixer group IDs.

At level 2, only Blocking and Moderate findings are actionable. List
level-2 Minor findings as `listed` (recorded in the report, like Deferred):
do not send them to fixers, and do not start another L2 pass for Minors
alone. At level 3, Minor findings stay actionable and are fixed as before.

A round has at most five L2 passes. After the 5th L2 pass, go to Step 5
(cleanup, then L3) even if Blocking or Moderate findings remain open;
record those leftovers in the cycle's own ledger and final summary, and
never pass them to L3.

Another L2 pass starts only after a verdict of `request changes`, or when
Blocking findings are open and the verdict is not `approve with comments`,
and only when the round has had fewer than five L2 passes. If the L2
verdict is `approve with comments`, fix its Moderate findings once
(Blocking too if any), then go to Step 5; do not start another L2 pass.

Record the configured `--limit` (or unlimited), `--skip-throttle` (on or off),
current cycle round, L2 pass count in the round, next pass, and each
repository's `last_reviewed_head` (the HEAD of the latest valid L2 or L3
review) in the checkpoint. Retain them on
retry, discussion and resume; change the limit only if the user explicitly
asks. `--limit` caps cycle rounds only, not L2 passes within a round; the
five-L2-pass cap above does that. The existing stuck and failure rules
still apply within those caps.

For either review (steps 1 and 5), resolve the local cycle
branch's current HEAD just before launching the Review template. On retry
or resume, pause if HEAD differs from the SHA pinned for that review.
Always pass `--range=<pinned base SHA>..<local HEAD SHA>`, even if a PR was
given. Never review the PR's remote head in place of the local HEAD.

Pass `--build-cache=<absolute BUILD_CACHE>` to every review attempt.
Run at most one active review per repository at a time: its
`review-pr-runner` is the sole build publisher for that repository. For tandem
multi-repository cycles (for example, `ui` and `mcp-server-questdb`), run
independent repositories' reviews and fixers in parallel using separate
checkouts, output directories, and build caches. Before retrying or launching
the next review in the same repository, confirm its previous runner and build
commands are terminal. Fixers and review leaves never publish review artifacts
or receive the writable cache as a task input. Fixers run validation builds in
their own worktrees.

Assign a new, empty output directory to each attempt, including retries.
Before acting on any verdict, verify that its `report.md` records the pinned
base and HEAD, the requested level and the same verdict as the reply. Check
that every actionable ID in the report and reply agrees and that each has a
nonempty `<ID>.md` in the assigned directory. Missing or mismatched results
are `NOT RUN`, not a no-findings review.

If a review returns `NOT RUN`, report the reason and retry once at the same
level and revision, without
rerunning cleanup or advancing the pass or cycle round. If the retry cannot run,
stop and report the cycle as incomplete. Record and report valid reviews
before branching. A `needs discussion` verdict pauses the cycle for the
user's decision, even if there are no fixable findings. Record the answer
in `settled.md` and rerun the same review before continuing.

### 1. Run a level-2 review

- Launch `review-pr-runner` with the Review template: level 2,
  `--settled=$STATE/settled.md`, and `--skip-throttle` only when the user
  explicitly passed it. On Round 1 L2 pass 1, omit `--focus-since` so
  discovery sweeps the full `BASE..HEAD` diff. On every later L2 pass
  (including Round 2+ L2 pass 1 after a completed full L3 review), pass
  `--focus-since=<last_reviewed_head>` so discovery focuses on the new fix
  commits and their callers, and pass `--prior` = only the finding files
  (`<ID>.md`) for findings newly fixed since that review (omit `--prior` if
  none were newly fixed). Verify each fix once: never re-pass findings already
  confirmed fixed by an earlier pass, never pass whole prior reports or
  Deferred, Adjacent or level-2 Minor findings via `--prior`, and never add
  fixed findings to `settled.md`.
- Add every finding to the ledger. List Deferred and Adjacent findings, and
  list level-2 Minor findings as `listed` without dispatching them. Use
  Step 2 to attribute and group only Blocking and Moderate findings before
  dispatch. Report the verdict and these dispositions to the user.
- Send ready groups to Step 3, including Moderates from an `approve with
  comments` verdict and findings from a 5th L2 pass. If none are ready,
  go to Step 5 when this was the 5th L2 pass in the round, or when no
  open Blocking or Moderate findings remain and no `asked` or `stuck`
  findings remain. Listed level-2 Minors alone do not continue the L2
  loop and do not block going to Step 5. After an `approve with comments`
  verdict, Step 4 goes to Step 5 once its fixes are picked, and does not
  start another L2 pass. Otherwise checkpoint and report incomplete,
  unless waiting for a user decision.

### 2. Attribute and group

Skip level-2 Minor findings here: they are already `listed` and are not
dispatched. For each Blocking or Moderate candidate, and for each Minor
from a level-3 review, record its cause before dispatching a fixer. Reuse
review evidence; compare the same behavior at the
pinned merge base, the original `START`, and the reviewed HEAD as needed:

- `original`: the original PR introduces or worsens the failure, or exposes
  it on a new path. Fix that behavior without expanding what the PR does.
- `cycle:<sha>`: an earlier cycle patch introduces or worsens the failure, or
  exposes it on a new path. Name the picked commit and the affected behavior,
  even at an unchanged callsite. Group with the earlier fix and prefer
  revising or removing it to patching on top. If removing it reopens an
  original finding, keep that finding open and address it in the same group.
- `pre-existing`: the base has the same or worse behavior and no new path is
  exposed. List it as Adjacent; do not dispatch a fix or change the review
  report's verdict.
- `unresolved`: the evidence cannot attribute the failure. Make one focused
  evidence check; if still unresolved, mark it `stuck` and report why. Do
  not guess or turn it into a fixer assignment.

Use changed-line history (such as `git log -L <start>,<end>:<file> START..HEAD`)
as a clue, not proof. Trace the changed behavior through its caller. Reuse
the earlier result for an identical report with no new evidence.

**When a later pass finds a second failure in a behavior already fixed
in this cycle**, group the whole behavior even if the new finding has a
different class, file or caller. Sharing a file alone is not recurrence. Send one general-fix group
the relevant ledger rows, commits and smallest complete user flow. Require
a choice among simplifying, replacing or removing the earlier fix before
adding code. Verify the original failure and regressions together in that
flow, including affected unchanged callers. Keep the fix within the behavior
the PR set out to change.

If that consolidated fix cannot pass the focused check or the next review
shows the same behavior still broken, mark the unresolved rows for that
group `stuck` and finish the other ready groups. Do not retry it on a new
finding ID alone. Reopen only with new causal evidence or a concrete,
materially simpler approach. Record the attempt and reason in the ledger
checkpoint so retry or resume cannot reset the rule.

- **A finding a fixer rejected earlier** (same problem, same place), raised
  again without evidence the rejection's reason does not cover, stays
  rejected: it is not fixed again. With new evidence, it reopens.

Then group: findings that share a file, a component or a ledger class go to
one fixer, so that one fixer sees the whole of a related problem and two
fixers never edit the same file. At level 3, Minor findings form groups of at most five
(6 Minor findings make two groups, 11 make three), related ones together.
Each group gets an ID (`R<pass>-G<n>`) and a disjoint list of allowed paths.
Pass that list to the fixer, including tests and identified shared code.
Regroup overlapping work before edits.

### 3. Fix in parallel

**One worktree pool per cycle.** The orchestrator alone assigns lanes
1 through `--max-fixers` across all passes, retries and cleanup. Reuse an
idle lane first; create one only on demand, never more than the cap. A
lane is a checkout, not a group: one writer at a time, a new agent and
branch per attempt. Give the agent the absolute checkout path; do not
request another worktree from the agent runtime.

Keep lane state in the checkpoint (path, cache, dependency inputs, last
detached SHA, idle/busy/quarantined). Record **each attempt separately**:
group, attempt number, lane, base, branch, agent ID, result and tip. On
resume reconcile with `git -C "$REPO" worktree list --porcelain` and the
agents' actual state. Never infer idle from a timeout or an empty index.

**Acquire.** Reserve lane `N` before preparing it. Pin the cycle HEAD and
use a fresh `ATTEMPT` number, including on retries and repeated cleanup:

```bash
WT="$STATE/wt/$N"
CACHE_DIR="$STATE/vite/$N"
FIX_BASE=$(git -C "$REPO" rev-parse HEAD)
BRANCH="cycle/$(basename "$STATE")/$GROUP-$ATTEMPT"
```

For an idle lane, verify ownership, inactivity, cleanliness and detached
HEAD at the recorded SHA. Reuse its private dependencies and Vite cache
only if present and compatible with `FIX_BASE`: compare the installed
manifests, lockfile, Yarn config/patches, Node and Yarn versions and Vite
config. A new source SHA alone is not a cache miss. If incompatible,
retire the clean lane first (Pool lifetime below).

Only for a **new** lane, require both paths to be unused, then:

```bash
git -C "$REPO" worktree add --detach "$WT" "$FIX_BASE" &&
  mkdir -p "$CACHE_DIR"
```

Install private dependencies **once** in the new checkout
(`yarn install --immutable`). Never link
writable dependencies across lanes. Record the inputs and detached SHA.

For both new and reused lanes, branch **from the pinned base**, never from
the previous fixer's tip. Check every command; do not launch on failure.

```bash
git -C "$WT" switch --no-overwrite-ignore -c "$BRANCH" "$FIX_BASE" &&
  test "$(git -C "$WT" rev-parse HEAD)" = "$FIX_BASE"
```

**Clean check** before dispatch, on return and before reuse or removal:
no pending Git operation. Remove only known generated outputs of this
attempt. This must succeed and show nothing except ignored (`!!`) paths
of the lane's dependency installation, never unknown files:

```bash
git -C "$WT" status --porcelain --ignored=matching --untracked-files=all --ignore-submodules=none
```

**Release.** Wait for the agent and all its commands (including servers)
to stop. Verify the assigned branch and clean state. Record
`FIX_TIP=$(git -C "$WT" rev-parse HEAD)` on the attempt. For `FIXED`,
validate the result and Step 4's commit and scope checks before release.
For `REJECTED`, cleanup `NONE` or a clean `ASK`, require the tip to equal
the base and record a no-op. Leave the tip on its branch for Step 4.
Return the checkout to the attempt's base; record that detached SHA
and mark idle only after success and another clean check:

```bash
git -C "$WT" switch --no-overwrite-ignore --detach "$FIX_BASE"
```

Retire rather than reuse a lane whose fixer changed dependencies. For
`BLOCKED`, failure, dirty state or uncertain ownership, quarantine the
lane with its reason and preserve unpicked work. Only replace it after
safe retirement. Quarantined lanes count toward the cap; if no lane can
become available, checkpoint and report the blocker.
Never force, reset, stash or clean away changes to free a lane.

Launch fixers with the Fixer template as a rolling pool bounded by
`--max-fixers` (unaffected by `--skip-throttle`). Respect the
runtime's capacity and completion rules in Setup. Refill a released lane
without waiting for other groups or for Step 4. Every fixer gets:

- its findings, verbatim from the review's finding files;
- **the history:** related earlier ledger rows, their fix commits, and the
  attribution evidence. For a recurring group, include the whole user flow
  and the checks to run together;
- `$STATE/settled.md`, and the `web-console-tests` skill
  (`.agents/skills/web-console-tests/SKILL.md`).

Fixer replies:
- `REJECTED`: every assigned finding is false. Verify one reason per ID,
  no commits after its base, and a clean worktree. Record the rejections
  and skip the pick; invalid results are `BLOCKED`.
- `FIXED`: record its class and proposed commits. Before picking a recurring
  group's fix, verify its GENERAL choice and passing focused flow checks
  in TESTS. Missing or failed checks are `BLOCKED`. A finding the fixer
  shows false (`FINDINGS: <ID>: false: <why>`) becomes `rejected` with its
  reason. Mark the other findings `fixed` only after the pick in step 4.
- `ASK`: ask the user, add the answer to `$STATE/settled.md`, and launch the
  group again with it.
- `BLOCKED: scope <paths>`: update the allowed paths and regroup the
  affected work before retrying. Never authorize simultaneous edits.
- Other `BLOCKED` after a recurring group's consolidated attempt: apply
  Step 2's stop rule. Otherwise try once as a general-fix group with the
  fixer's reason. If still blocked, mark it `stuck`. Finish other ready
  groups, then checkpoint at Step 4.

Take the finished fixes to step 4.

### 4. Pick the commits

Use the recorded **attempt**, not the lane's current HEAD. Check the
branch still points to its recorded tip, the base is its ancestor and the
reported commits exactly cover the linear range `<fix-base>..<fix-tip>`.
Compare the paths in **each** commit (`git diff-tree
--no-commit-id --name-only --no-renames -r <sha>`) against the assigned list.
GENERAL does not expand scope. Reject any out-of-scope pick and regroup.

Reload `FIX_BASE`, `FIX_TIP` and `BRANCH` from each attempt in finish
order. Pick only verified, not-yet-picked `FIXED` ranges on the clean
cycle branch: `git -C "$REPO" cherry-pick "$FIX_BASE..$FIX_TIP"`. On a conflict,
abort the pick and launch that group again on the new HEAD with the
conflicting commits named; a group that conflicts twice is merged with
the group it conflicts with and fixed by one fixer. Mark successfully
picked findings `fixed` and record the cycle branch's commit SHAs in the
ledger. Keep the worktree. After recording a pick or verified no-op,
delete only that attempt's unchecked-out branch, guarding its tip with
`git -C "$REPO" update-ref -d "refs/heads/$BRANCH" "$FIX_TIP"`.

If any findings became stuck, report them and the ledger checkpoint.
When the path already goes to Step 5 (the 5th L2 pass in the round,
or an `approve with comments` or `approve` verdict),
record stuck and still-open findings in the ledger and the cycle summary
and continue to Step 5; never call that converged, and do not pass those
items to L3. Otherwise, on a `request changes` verdict (or open Blocking
findings) with fewer than five L2 passes in the round, pause for stuck
findings before another pass; if none are stuck, return to Step 1 in the
current cycle round. After the 5th L2 pass, go to Step 5 even if Blocking
or Moderate findings remain open.

### 5. Clean up, then the fresh review

Enter Step 5 when the L2 loop should stop: after an `approve with comments`
(or `approve`) path once its fixes are picked, after the 5th L2 pass, or
when a level-2 review has nothing to fix (no open Blocking or Moderate
findings; listed level-2 Minors do not count as something to fix). Record
any still-open Blocking or Moderate findings in the ledger and the cycle
summary only; never pass them, the ledger, earlier reports, or other
previous context to L3. Run the Cleanup template as a single Step 3
assignment (`GROUP=cleanup`, new attempt number). Remove only the cycle's
residue: comments narrating the cycle and leftover debug code. Verify
`NONE` as a clean no-op. Apply Step 4's scope check and pick any cleanup
commit before pinning L3. If cleanup cannot complete, pause and report
the checkpoint rather than review an unverified state.

Then launch `review-pr-runner` at level 3
with the same pinned range rule and `--settled=$STATE/settled.md`, plus
`--fresh` (and `--skip-throttle` only if the user explicitly passed it) and
**no `--prior` or `--focus-since`** (so fresh L3 always reviews the full
`BASE..HEAD` diff). Give this fresh runner only those inputs,
the `--build-cache` path and an output directory
outside cycle history. Do not pass the cache checkpoint file or any history files.
Do not pass round or pass numbers, findings, fixes or review narratives. The
explicit settled decisions are the only exception; PR metadata is still
allowed, but no PR comments or review threads. Store each report and finding
path in root state so a later level-2 review can pass only newly fixed
finding files as `--prior`; never pass
that index, the ledger, leftover Moderates, open or listed items, earlier
reports, or any other previous context to the L3 runner. L3 must always be
completely fresh. Leftover items stay in the cycle's own ledger and final
summary.

- Record every finding in the ledger, apply Step 2 to the actionable
  candidates, and report to the user. If there are ready groups but
  the `--limit` has been reached, do not dispatch them. Checkpoint
  the exact HEAD, L3 verdict and outstanding findings; stop incomplete.
- If ready groups remain and another cycle round is allowed, increment
  the cycle round before sending those groups to Step 3. Their fixes start
  the new round; Step 4 returns to L2 in that round.
- End as converged only on `approve` or `approve with comments`, with no
  actionable findings and no unresolved `open`, `asked` or `stuck` items in
  the ledger. Otherwise, if nothing can proceed, report the outstanding
  items and end as incomplete. `NOT RUN` and `needs discussion` follow
  the transitions above, never the no-findings branch.

## Report after every review

After every review, level 2 or 3, tell the user exactly where the cycle is,
before anything else starts. Write it in the main conversation; use the
runner's report artifact and reply, not the child transcript. Say:

- **Finished:** cycle round (and limit if set), pass and review level,
  verdict and minutes;
  which earlier findings this review confirms fixed, and which came back.
- **Found:** each new finding to fix (ID, severity, origin, one line), and
  each one listed instead (Deferred, Adjacent, or a level-2 Minor).
- **Starts now:** the groups about to be fixed (ID, findings, general-fix or
  not), or the fresh level-3 review, or the end of the cycle.
- **Stuck:** any finding marked stuck, with its reason.

## Stop and ask the user

Only for decisions the user owns:

- A fixer's `ASK`: a product, UX or strategy choice, such as changing what a
  feature does or which way a trade-off goes.
- A review's `needs discussion` verdict: ask about the unresolved decision.
- A review that cannot run twice in a row: stop and report the environment
  problem and the incomplete result. See the review transitions above.

Recurring findings, regressions of earlier fixes and blocked fixers are not
questions: the cycle handles them (step 2, general-fix groups).

Give the ledger rows concerned and options in the main conversation.
For `ASK` or `needs discussion`, record the checkpoint and wait for an
explicit answer before retrying affected work. Use a normal chat question
if no interactive question tool is available. Child roles return the
question and options; they never answer for the user. When stuck, present
the checkpoint, exact HEAD and blockers without declaring success.

## Rules

- GitHub is read-only; never post, comment, file, edit, label or merge there.
- Never push, amend, rebase, reset, stash or force anything on the cycle
  branch. Commits come only from fixers, picked as step 4 says.
- Keep your context small: verify the review report's identity, verdict,
  and finding IDs as above. Otherwise read agent reply lines and only the
  files needed to check a result or brief a fixer. A review's reply is its
  `REPORT:` path plus a short summary: read only the section of `report.md`
  or the `<ID>.md` you need while fixing, never the whole report or the raw
  role outputs.
- Before retiring worktrees, confirm all commands have stopped, including
  browser tests. If cleanup fails, preserve affected paths and report it.

**Pool lifetime.** Keep idle lanes on pause and between rounds. To retire
a lane, verify ownership, inactivity and cleanliness as in Step 3, then
`git -C "$REPO" worktree remove "$WT"` and remove only its recorded private
cache. At every terminal stop retire all safe lanes, including cleanup.
Report any retained paths, branches and unresolved attempts in the
checkpoint. Never remove another cycle's or the user's worktrees.

## Final summary

- Cycle rounds used and the limit if set. One line per review pass: cycle
  round, level, verdict, findings fixed, and minutes spent reviewing and
  fixing. If `--limit` or the five-L2-pass cap was reached, include the
  checkpoint and any findings still open (in the cycle ledger and this
  summary only, never handed to L3).
- **The trend:** findings to fix per review (Blocking / Moderate / Minor),
  and whether the cycle converged steadily, stalled or went up and down,
  with the cause where a pass went up.
- The ledger's classes, with the findings and commits each covers.
- Listed findings (Deferred, Adjacent, or a level-2 Minor) and stuck ones.
- Whether the cycle converged, paused for discussion, or stopped incomplete;
  the last review's verdict and report path, if available.
- `git log --oneline <START>..HEAD`. Nothing was pushed.

## Templates

### Review

```text
Run one review in <absolute repo path>. Read its
.agents/skills/review-pr/SKILL.md to its end, in parts, and follow it with
these arguments:
[<PR number or URL, for metadata only>]
  --range=<pinned base SHA>..<current local cycle HEAD SHA>
  --level=<2|3> --settled=<STATE>/settled.md
  --build-cache=<absolute BUILD_CACHE>
  [--prior=<comma-separated newly fixed finding files since the previous pass, level 2 only>]
  [--focus-since=<previous reviewed HEAD SHA, level 2 pass 2+ only>]
  [--skip-throttle, when configured]
  [--fresh, level 3 only]
Use review-pr's discovery cap and role selection for the requested level;
the cycle does not impose a separate discovery cap.
You are the review's parent: launch and await its native agents as the
skill specifies. Write to <assigned absolute output directory> (for
`--fresh`, a separate directory with no cycle history):
- report.md: the Step 4 report with full `BASE: <sha>` and `HEAD: <sha>`
  from the actual review's Git setup, `LEVEL: <2|3>` and `VERDICT: <verdict>`.
  Report the revisions actually reviewed, not just the requested arguments.
  It references, by path, the files holding the discovery, prober, reviewer
  and risk-assessor outputs, never their contents;
- <ID>.md: each Blocking, Moderate and Minor finding, verbatim, with its file
  and lines.
Reply with only these lines, at most 10 (or only `NOT RUN: <why>` when the
review could not run). Never paste the report, the finding files, or the
raw output of any discovery, prober, reviewer or risk-assessor agent into the
reply: they stay in their own files, and the report lists their paths.
REPORT: <absolute path of report.md>
VERDICT: approve | approve with comments | request changes | needs discussion
DISCUSSION: <decision needed and options> (only for needs discussion)
BLOCKING: <ID> <one line>, one line each | none
MODERATE: <ID> <one line>, one line each | none
MINOR: <IDs only, comma-separated> | none
DEFERRED: <IDs only, comma-separated> | none
ADJACENT: <IDs only, comma-separated> | none
```

### Fixer

```text
Fix a group only in <absolute worktree> (branch <fix-branch>, from exact
SHA <fix-base>). Allowed paths: <disjoint path list>. Follow the skill at
<orchestrator repo>/.agents/skills/web-console-tests/SKILL.md. Never write to GitHub.

Findings: <finding files>.
History: <ledger rows of earlier passes that share a file or class, with
their fix commits> | none.
[Regression: <finding> was caused by <sha>; evidence: <why>. Revise or
remove that fix rather than patching on top.]
[Recurring behavior: <flow, original finding, regressions, affected callers>.
Before editing, compare simplifying, replacing and removing the earlier
fix. Record the choice in GENERAL. Validate the whole flow, not just the
newest finding, and name the focused checks in TESTS. If no narrow solution
passes that check, return BLOCKED; don't add another workaround.]
Decisions to follow: <STATE>/settled.md.

These problems may have come up before. Is this the same kind of problem as
the history? Can one general change close the class instead of fixing this
instance? Prefer the general change when it is correct for every instance;
a class fix comes with one `it.each` table over the registry or catalog,
in an existing test file unless none covers the registry
(web-console-tests, "Class fixes").

A finding is fixed only by fixing its cause. Deleting or loosening an
assertion, widening a type to `any`, catching and ignoring an error, skipping
a test, or weakening a documented behavior to make the finding go away is
not a fix; it is a new finding. Edit only the assigned paths, including for
GENERAL. If a correct fix needs any unassigned path, return
`BLOCKED: scope <paths>` before editing it; the parent can regroup.

Use only the assigned worktree. Set QDB_VITE_CACHE_DIR=<absolute CACHE_DIR>
for every Vite/Vitest command. Dependencies are private to this lane. Tell
the parent if you change them. Before returning, confirm your commands
have finished and remove your scratch output. Leave the branch
checked out, with no uncommitted changes; never discard work to do so.

For each finding: zero or one test per fix (web-console-tests, "Budget").
Prefer extending an existing test file, `describe`, or `it.each` table
over creating a new file. When writing a test, write one that fails for
the reason the finding gives, fix the root cause, run that test and the
existing tests of the code you changed
(web-console-tests, "Running tests"). No test for style, naming, copy,
refactor, or pure UI-layout fixes. Fix a coverage-gap finding only when
it is Critical. For security weaknesses,
inspect the invariant in source and test only safe ordinary behavior with
benign fixtures. Never reproduce a vulnerability, even to get a red test.
A finding that turns out false: say why and change nothing. If all findings
are false, return `REJECTED` with a reason per ID and no commits. A product or
design choice the user owns: stop and ask it,
with each option's cost and your pick; return `ASK` to the root.

Commit in your worktree: Conventional Commits without a scope, the
description not repeating the type, title ≤ 72 characters; stage only your
files; never push, amend, rebase, reset or stash.
Reply with only these lines:
RESULT: FIXED <first sha>..<last sha> | REJECTED | ASK: <question> | BLOCKED: <why>
CLASS: <kebab-case root cause>; GENERAL: <the general change made, or why one does not fit>
FINDINGS: <ID: fixed | false: why>, one per finding
TESTS: <tests added, and the tests run> | none: <reason>
```

### Cleanup

```text
Clean up only in <absolute worktree> (branch <cleanup-branch>, from exact
SHA <cleanup-base>). The cycle changed these files: <files from git diff
--name-only START..HEAD>. In those files only, remove what narrates the
cycle rather than describing the code: comments such as "round 2", "per the
review", "previously fixed", "fix for finding M1"; leftover debug output and
commented-out code the cycle added. Leave any comment that explains the code
as it is now. Change no behavior. Use QDB_VITE_CACHE_DIR=<absolute cleanup
CACHE_DIR> on each Vite/Vitest command; use the same dependency rules as
for a fixer worktree. Run the tests of the files you changed
(web-console-tests, "Running tests"), then commit: `chore: remove review
cycle residue`, staging only your files. Stop your jobs, remove your
scratch output and leave the assigned branch checked out. If you cannot
complete, reply `RESULT: BLOCKED: <reason>`; do not claim cleanup succeeded.
Reply with only:
RESULT: FIXED <sha> | NONE: nothing to remove
FILES: <changed files>
```
