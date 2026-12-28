---
name: web-console-tests
description: Write and run tests for a QuestDB Web Console change so that its behavior is covered at the right layer (unit, React Testing Library, integration, Cypress) and meaningful changed behavior has regression tests. Use when adding or fixing code that needs tests, when a review reports a coverage gap, or when asked which kind of test to write.
---

# Web Console tests

The goal: the behavior the change or finding names is covered by a test that
fails when that behavior breaks, at the cheapest layer that can observe it,
so a regression fails a test.

Write the tests while you write the change. The dimensions below are a
reminder of risks to consider, not a checklist. A test covers only the
case the change or finding names.

## Layers: which test for what

### Unit (`src/**/*.test.ts`, beside the source)

Helpers, utils and every piece of complex logic live in plain functions, and
unit tests cover them: parsing, formatting, query building, selection and
validation rules, reducers, selectors, permission checks, migrations,
compression round trips. When logic sits inside a component or a hook,
extract it into a function first, then test the function. Most branches of a
change should be covered here: it is the fastest layer and the one coverage
sees best.

### Component (`src/**/*.test.tsx`, React Testing Library + jsdom)

How a component behaves in its different states: loading, empty, error,
done; controlled values; what a click, a key or a prop change does; what it
renders and announces (role, accessible name); cleanup on unmount; a late
response after a re-render. This is the layer between unit and end-to-end:
the component's own behavior, with its collaborators real where they are
cheap and stubbed at the network boundary.

- Start the file with `// @vitest-environment jsdom`.
- Use the helpers in `src/test`: `renderComponent`, `findHook`,
  `requestUrl`, `stubBrowserGlobals`.
- Query by role and accessible name, not by class or test id, unless no role
  fits.
- jsdom has no layout and its focus handling differs from a browser:
  geometry, scrolling, virtualization windows and Monaco need Cypress.

### Integration (`test/integration/<feature>/*.test.ts(x)`)

A flow that crosses several modules, without a browser: the real
providers, store, controllers and persistence, with only the network client,
timers and browser APIs stubbed. Use it when a component test would have to
mock the very collaborators the behavior depends on. Fits here:

- agent tools end to end through the real dispatcher (`dispatch.ts`,
  `dispatchMCPTool.ts`), once per permission level the change concerns;
- AI chat flows with a stubbed provider transport (`test/integration/ai`);
- sign-in, session refresh and cleanup (`test/integration/auth`);
- catalog and Query Activity sources with fake timers
  (`test/integration/catalog`);
- the notebook controller, background edits and persistence across a reload,
  with Dexie on `fake-indexeddb` (`test/integration/notebook`);
- the MCP bridge's permission and freshness rules (`test/integration/mcp`).

Reuse the feature's harness in `test/integration/<feature>/support` and
`src/test/stubBrowserGlobals`; add to a harness rather than copying setup.
Keep each file fast: fake timers, no sleeps, small data.

### End-to-end (`test/e2e/console/*.spec.js`, Cypress)

Only the main user flows and scenarios: a user opens the feature, uses it the
way most users will, and sees the result; and its main error path. Not small
flags, options or variations of behavior: those belong to component and unit
tests.

- A regular new feature gets one or two cases: its happy path and, when it has one,
  its main error path, as a long user flow.
- Seed state directly (`localStorage`, IndexedDB `web-console`, fixtures in
  `test/e2e/fixtures`, commands in `test/e2e/commands.js`); never build it
  through the UI.
- **Run every new or changed case and time it.** Each case should take at most
  10 seconds; one that takes longer is cut down (seed instead of click, fewer
  steps) or says why it must not be. The CI's end-to-end time must barely
  move. Run one spec per command from the current checkout. A separate
  worktree and a production build are not required.

  Use a verified QuestDB JAR for the checkout’s exact gitlink, built from
  a clean matching submodule or obtained from the review parent. If missing,
  build it in a scratch checkout with JDK 25+ and `mvn clean package -pl core
  -am -DskipTests` (add `-P local-client` for SNAPSHOT clients). Never guess a
  JAR from a different worktree. Set `REPO` to the orchestrator’s absolute
  repo path in a cycle, or the current checkout root for a standalone task.

  ```bash
  node "$REPO/scripts/review-browser-env.mjs" --app "$PWD" --sha "$(git rev-parse HEAD)" --dev \
    --jar "$VERIFIED_JAR" -- yarn cypress run --spec test/e2e/console/<file>.spec.js
  ```

  The helper serves the actual edits, selects CI settings by spec path and
  stops its private servers when Cypress exits.
  Use the verified JDK 25+ executable as `QDB_JAVA` if `java` on PATH differs.
  Do not start servers separately, use a personal instance, or override the
  base URL. Independent jobs may overlap. Report case timings from Cypress.

## Dimensions

A reminder of risks to consider, not a checklist. A test covers only the
case the change or finding names. review-pr's Step 2.6 uses this list
the same way.

- **Happy path.**
- **Error:** a failed request, a server error, a rejected tool call.
- **Empty and NULL:** empty results, empty strings, missing fields, NULL.
- **Boundary:** row caps; 0, 1 and many; the largest values (LONG beyond
  2^53, DECIMAL scale, timestamp precision).
- **Async:** unmount mid-flight, rapid repeat, abort and restart, a stale
  response.
- **Cleanup:** timers, listeners, subscriptions, AbortControllers, Monaco
  disposables.
- **Persisted state from an earlier version:** what an older build wrote to
  IndexedDB or localStorage, and an export an older build made.
- **Both themes,** when styling changes.
- **Keyboard and focus,** when interaction changes.
- **Agent permission levels** (schema, read, write), when agent-facing output
  changes.

## Coverage

When checking for gaps, use Vitest coverage once if the V8 provider is
installed. Compare uncovered lines with the diff. If absent, run the tests
without coverage, say it was not measured and inspect the assertions against
the diff. Do not install a provider just for coverage.
Add a test only for a Critical gap (review-pr Step 2.6). Moderate and minor
gaps are listed, not filled.
No custom report, percentage target, or explanation for each uncovered line.
Run the tests you add or change; do not rerun the full suite just for coverage.
Cypress is not included in the Vitest report.

## Expected results

Expected results come from an independent source: the specification, the
user's decisions, the QuestDB documentation, the server's actual response to
the query, plain arithmetic in the test. Never paste the output of the code
under test into the expectation.

## Every test can fail

Write each test before the code it covers and see it fail. Assert the exact
result - the rendered value, the rows, the SQL sent, the message, the
persisted state - never only that something ran or did not throw. A test
added for a Critical gap asserts what that line does, so that
breaking the line fails the test.

## Class fixes

A fix of a class of bug - every visual, every tool, every persisted field -
comes with one `it.each` table over the registry or catalog, in an existing
test file, so that a new case without coverage fails. Do not add a new test
file unless none covers the registry. Do not add a first `it.fails` stage.

## Budget

Zero or one test per fix. Prefer extending an existing test file,
`describe`, or `it.each` table over creating a new file. A new feature
gets the fewest tests that cover its main behavior and main error path.
Across the PR, test lines should not exceed production lines without a
stated reason.

Before writing a test, ask: would a regression here be caught by an
existing test or typecheck, or be obvious to a user at once? Would it
cost data, money, security, or a broken console? Write a test only when
a regression would slip through silently and matter. Otherwise write
none and say why in one line.

## Style

`// Given`, `// When`, `// Then` in every test; a name that states the
intent; no tests of trivial behavior. Reuse the existing helpers and
fixtures, and prefer `it.each` to copies of one test. Mock only at the
boundary (network, timers, browser APIs), never the internal collaborator
whose behavior the test claims.

## CI time

No wall-clock assertions. Fake timers instead of sleeps. No DOM rendering
where a pure function shows the behavior. State the runtime of each new test
file; a Vitest file that takes more than a few seconds, or a Cypress case
over 10 seconds, needs a reason.

## Running tests

Run commands directly in the assigned checkout. Prefer explicit files to
`vitest related`: `TZ=UTC yarn vitest run <files>`. During a review, only
the parent runs the full suite. A killed, cancelled or timed-out run is not
a pass or a test failure; confirm shutdown and fix the cause before retrying.

## Locale

If the machine locale breaks tests that do not touch the change (a Turkish
locale breaks case-insensitive comparisons), re-run only the failed files
with `LC_ALL=en_US.UTF-8` added, and say so.

## Test integrity

Never weaken an existing test to make a change pass: do not shrink its data,
relax its expected values, or delete cases. If an expected value was wrong,
the commit that changes it says why.
