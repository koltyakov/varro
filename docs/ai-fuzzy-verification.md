# AI fuzzy verification in VS Code

For **Run AI tests** or **Run fuzzy tests**, start with the [suite scope](ai-test-workflow.md#choose-the-suite)
and [execution order](ai-test-workflow.md#controller-loop). **Run streaming tests** uses
[read-only replay](ai-streaming-verification.md). Replay cannot establish live actions.
Mark missing real-editor preconditions `BLOCKED`, continue independent cases and separate
findings from coverage in the [ledger and report](#reporting).

## Test Boundaries

| Environment | What it proves | What it does not prove |
| --- | --- | --- |
| Vitest | State, protocol, and geometry logic under controlled timing | Real Chromium painting, VS Code webview sizing, or native input ordering |
| Playwright harness | Webview DOM, animation frames, fixtures, and measurable geometry | Extension Host lifecycle or the exact VS Code container |
| [Exploratory harness check](#exploratory-harness-check) | That random action sequences in the same harness break none of a few general rules | Anything the rules do not state, painting, or the host and OpenCode, which are mocked |
| VS Code sandbox or Extension Development Host | Real editor chrome, webview container, desktop mouse/wheel/keyboard event ordering, focus, reload, and live OpenCode streaming | Deterministic internal geometry unless separately instrumented |

`npm run test:vscode-sandbox` checks startup, recovery and file links. Only
[`transcript-selection`](onboarding-verification.md#vs-code-sandbox) inspects the webview.
The disposable host exits after assertions and cannot establish interactive virtualization coverage.

Read [Message List Virtualization](message-list-virtualization.md) before running or interpreting
message-list scenarios. Visible row position is the user-facing truth; a changed `scrollTop` alone is
not a defect.

## Trigger Contract

Before acting, record a fresh seed, commit, existing changes and planned
[action cells by backend](ai-action-matrix.md) in `artifacts/ai-fuzzy/<timestamp>-<seed>.md`.
Reuse the seed for reproduction. [Supervise](ai-test-workflow.md#run-long-work-through-the-supervisor)
preflight, scenarios and cleanup; update the user after every watch.

Confirm an authorized subscription before sending any test traffic. The
[live controller](../scripts/ai-fuzzy-live.mjs) accepts `--model openai/gpt-6-luna-fast`
(the default), `openai/gpt-6.1-sol` or `openai/gpt-6-sol` on the OpenAI subscription.
Only an explicit user request permits another route. In that case replace `--model` with
`--user-requested-model <provider/model>` on the live controller or plan. Apply the same
authorization rule to golden generation, even though `prepare-run` takes only `--model`.
Examples below and in the [scenario catalog](ai-scenarios.md) use the default route.
Verify and record the actual provider/model before every scenario. Never switch silently during
reproduction: timing, output length and tool concurrency depend on it.

Standard coverage requires real reasoning, separate tool calls, file edits, test output, diffs
and final text in `../opencode`, observed frame by frame. Keep deterministic tests too. Minimize
each failure and preserve a unit or Playwright regression when implementing a fix.

### Controller Session Safety

Never abort or delete the controller session receiving the request, even to stop a command or
recover a host. Recover the dedicated host by verified launch identity. An API abort requires:

1. Fetch the target and verify its exact `VFZ <seed>` title prefix for this run.
2. Confirm it belongs to the dedicated test host and differs from the controller.
3. Log the ID and reason before sending the abort.

Never infer identity from recency, active selection or the controller UI. If uncertain, leave the
session alone, block that case and limit host recovery to the verified dedicated PID. ACT-13
exercises the native Stop control in a disposable session.

### Temporary Session Cleanup

Record every temporary root and child ID, including failed setup, retries and reproductions.
On every outcome, follow [per-machine cleanup](ai-test-workflow.md#clean-up-each-run-on-every-machine):
save evidence, verify fixture rollback, delete temporary sessions before closing the final live host,
verify shutdown and remove run-owned files. Finalize the ledger afterward.

- Before each deletion, verify the dedicated host, exclude the controller, check the recorded ID
  and trace children to a recorded root titled with this run's exact `VFZ <seed>` prefix.
  Keep that prefix on renames. Never delete unrecorded sessions, reused histories or the source
  [golden](#reusable-golden-history). Clean up additional sessions before manifest cleanup.
- Never bulk delete or empty trash. For soft deletion, permanently remove only individually
  verified run roots. Check recorded IDs against the active list and verify archived IDs separately;
  disappearance from the active list alone cannot prove deletion. Record IDs and verification.
  Report uncertain cleanup and remaining IDs prominently without changing scenario evidence.

### Repository Fixture Safety

Use only the sibling `../opencode` checkout for realistic tools, edits and tests. Restore its
exact baseline. Never make Varro the editable fixture.

1. From the Varro root, prepare the fixture before launching the host:

   ```sh
   test -d ../opencode/.git || git clone https://github.com/anomalyco/opencode.git ../opencode
   git -C ../opencode status --short
   git -C ../opencode rev-parse HEAD
   ```

2. Require a clean fixture before a model is allowed to edit. If `../opencode` has pre-existing tracked,
   staged, or untracked changes, do not reset, clean, stash, overwrite, or include them in the test. Ask
   the user to preserve them or provide a clean fixture, then mark realistic edit scenarios `BLOCKED`
   if a clean baseline cannot be obtained.
3. Record the baseline commit and every path created, modified, renamed, or deleted by the run. Prompts
   must forbid commits, branch changes, dependency upgrades, generated dependency trees, and edits
   outside the fixture.
   After any live prompt that could edit the fixture, the controller must atomically record the current
   fixture commit, short status, exact changed paths and content hash before every exit. This includes CDP,
   webview, server, action, and result-oracle failures. Evidence capture never resets, restores, cleans,
   or otherwise changes the fixture.
4. Launch the Extension Development Host with the fixture as its workspace while loading Varro from
   the Varro source tree:

   ```sh
   npm run build && VARRO_AI_WORKSPACE="$PWD/../opencode" node scripts/launch-ai-vscode.mjs
   ```

   The printed launch metadata must show `../opencode` as `workspace`. Opening Varro itself as the
   editable workspace does not satisfy realistic edit scenarios.
5. After the last scenario and before final session/host cleanup, roll back only paths recorded as
   changed by the run. Restore tracked paths from the recorded baseline and remove only run-created
   untracked paths. Never use `git reset --hard`, `git clean`, bulk deletion, or a broad restore that
   could erase unrelated work.
   A path-scoped cleanup may use `git restore --source=<baseline> --staged --worktree -- <recorded-paths>`
   for tracked paths, followed by individual removal of exact run-created untracked paths.
6. Verify `HEAD` still equals the recorded baseline and `git status --short` is empty. A model commit,
   an unknown changed path, or any residual change is a cleanup failure and must be reported prominently;
   do not guess at recovery. Also verify that the AI run created no changes in the Varro source worktree;
   never revert unrelated Varro changes made by the user or another agent.

## Automated Preflight

Use the [generated preflight plan](ai-test-workflow.md#run-long-work-through-the-supervisor).
It groups these checks:

```sh
npm run build
npm run test -- src/webview/components/MessageList src/webview/components/message-list/virtualization.test.ts src/webview/hooks/useOpenCode.sessionState.test.ts
npm run test:e2e -- e2e/tests/sticky-cold-open.spec.ts e2e/tests/scroll-session-return.spec.ts
npm run test:e2e -- e2e/tests/scroll-auto-scroll.spec.ts e2e/tests/scroll-streaming.spec.ts e2e/tests/scroll-viewport-coverage.spec.ts
npm run test:e2e -- e2e/tests/layout.spec.ts e2e/tests/settings.spec.ts e2e/tests/performance.spec.ts
npm run test:vscode-sandbox -- healthy-first-run
node scripts/ai-explore.mjs run
```

Run `npm run lint:check` and `npm run typecheck` when the request follows code changes in the affected
area. A narrower requested scope may use only the directly relevant suites, but the ledger must state
what was omitted.

### Exploratory harness check

`node scripts/ai-explore.mjs run` lets [Bombadil](https://github.com/antithesishq/bombadil) click, type,
scroll and resize at random in a production build of the webview harness. It needs no model, credentials
or editor. Five scenarios take about six minutes. Use `--scenarios <name,name>` with names from
`e2e/harness/main.ts` and `--seconds <per scenario>` to focus on a changed area.

The first run downloads the pinned Bombadil executable, checks its SHA-256 and keeps it in
`node_modules/.cache/`. The browser is Playwright's Chromium. Bombadil has no build for Windows or
Intel Macs, where the command prints `BLOCKED` and exits with 0.

[`e2e/explore/webview.ts`](../e2e/explore/webview.ts) holds the rules:

- The page logs no errors and throws none.
- The webview stays mounted and its content fits the width.
- Each prompt and each permission reply is sent once.
- A pending permission always has a prompt in its open chat.

Read the last line of the output. `summary.json` in the printed directory has the details.

| Result | Meaning |
| --- | --- |
| `PASS` | Every rule was exercised and none was broken. Each campaign tries other actions, so the next one can still fail. |
| `FAIL` | A rule was broken. The output names the rule, the state and the trace. Exits with 1. |
| `BLOCKED` | No rule was broken, but a run ended early or a rule was never exercised. Exits with 0. |

Bombadil takes no seed. The trace is the record, so the output directory keeps the traces of broken and
failed runs. To investigate one:

```sh
node scripts/ai-explore.mjs replay <trace.bin>
node_modules/.cache/bombadil-<version>/<executable> browser inspect <trace.bin>
node_modules/.cache/bombadil-<version>/<executable> trace <trace.bin> --state 20..32 --screenshots <new directory>
```

Replays follow the original timing and can diverge, so report the printed reproduction rate. A replay
that no longer fails does not prove a fix. First decide whether the webview or the rule is wrong, then
[write a Playwright regression](#turning-a-fuzzy-failure-into-a-regression) for a real defect. When
adding a rule, also add its condition to `EXERCISED` in `scripts/ai-explore.mjs` and check that the rule
fails with a temporary bug.

## Real Editor Setup

### Focused startup verification

For a startup-only request, build Varro and run `node scripts/ai-startup-fuzzy.mjs`.
It uses released OpenCode 2.2.7, a cancellable ten-second provider read budget, a
deliberately slow local plugin, and a dummy stdio MCP. Every case has separate
database/configuration/state and a real VS Code development host. It does not send
model prompts or access production sessions. Keep this distinct from AI-01 through
AI-08 and the full action matrix.

`VARRO_STARTUP_SEED` defaults to the fixed `919af3`; set a fresh seed for each run.
`VARRO_OPENCODE_TEST_BINARY` defaults to `opencode2` on `PATH`, and
`VARRO_VSCODE_EXECUTABLE` defaults to the standard installed VS Code path. Alternatively,
pass `VARRO_STARTUP_TOOLS` pointing to the JSON emitted by
`scripts/ai-startup-fuzzy-bootstrap.mjs`; it replaces both tool variables. Bootstrap
downloads checksum-verified, native test tools into the checkout's isolated artifacts directory, not user
configuration. It requires explicit approval before installing missing software.
`VARRO_STARTUP_CASES` selects comma-separated case names from the runner's plan.
Retain the plan, real-editor observations, native process/database ownership,
addon PID/parent-PID events, cleanup results, and final process scan under
`artifacts/ai-test-data/`, and summarize them in an `artifacts/ai-fuzzy/` ledger.
The deliberately uncooperative Promise plugin can require a birth-verified forced
stop during the shutdown case; distinguish this bounded fixture cleanup from a
surviving or unverified process.

### Database isolation

Require [isolated editor state](ai-test-workflow.md#isolate-editor-state-as-well-as-the-backend)
and a dedicated database under `<varro-root>/artifacts/ai-test-data/`. Launch, preparation,
verification, live work and cleanup check `/path` where applicable and prove the listener owns
the database. Reject production storage, symlink/hard-link aliases and mismatched paths. Never
assume port 4096 or bypass a failed check. Use `lsof` on macOS/Linux; on Windows use the shared
native IPv4/IPv6 listener-only helper for explicit endpoints and read-only Restart Manager for
database ownership. Never call its shutdown/restart APIs.

With `VARRO_AI_SERVER_URL` unset, `scripts/launch-ai-vscode.mjs` starts a dedicated server
using `VARRO_OPENCODE_TEST_BINARY` or `opencode2` then `opencode`. It copies global provider/model
config and credentials with owner-only permissions, never session rows. V1 uses `auth.json`.
V2 reads the host credential table read-only, initializes the new schema, inserts credentials
while the test server is stopped, then restarts it. Explicit URLs and replay keep their own config.
The editor inherits model-list preferences from standard VS Code or `VARRO_AI_HOST_USER_DATA`.

For subsequent commands use the printed URL and data directory as `VARRO_AI_SERVER_URL` and
`VARRO_AI_DATA_DIR`. Load `OPENCODE_SERVER_USERNAME` and `OPENCODE_SERVER_PASSWORD` into the
environment from the private `controller-env.json` without printing values. Record the server PID,
verify it before stopping it and remove all test credential copies during cleanup.

For manual V1 setup, use a fresh test root, a tracked process and a free port. Example:

```sh
XDG_DATA_HOME="$PWD/artifacts/ai-test-data/data" \
XDG_CONFIG_HOME="$PWD/artifacts/ai-test-data/config" \
XDG_STATE_HOME="$PWD/artifacts/ai-test-data/state" \
XDG_CACHE_HOME="$PWD/artifacts/ai-test-data/cache" \
OPENCODE_DB="$PWD/artifacts/ai-test-data/data/opencode/opencode.db" \
opencode serve --hostname 127.0.0.1 --port 49001
```

Provision only the required existing provider entry in the verified test directory, owner-only.
Never print or change source credentials, copy session storage or ask for needless reauthentication.
Use the automatic launcher for V2. For the example, set `VARRO_AI_SERVER_URL=http://127.0.0.1:49001`
for launcher and controllers (`--server` also works for preparation), and
`VARRO_AI_DATA_DIR="$PWD/artifacts/ai-test-data/data/opencode"`. The data directory is mandatory
through cleanup on V2 and when V1 `/path` omits `data`. Set the same authentication environment
on server and controllers; launch metadata excludes secrets. The launcher pins the verified origin,
isolates CLI storage and disables automatic startup and updates. Health detection records the exact
version. V2 history, prompts, status, pending inputs, forks and cleanup use the extension adapter.

Keep production metadata, permissions and timestamps untouched. Only an explicit request for the
specific production change authorizes a separate repair or migration. Use isolated copies or
regenerate histories. Reject production-backed manifests.

### Live host and observation

1. Follow [fixture setup](#repository-fixture-safety). Record PID, profile, workspace and debug
   endpoint at each launch. Verify `../opencode` in metadata. The host
   [stays in the background](ai-test-workflow.md#keep-test-windows-in-the-background) on macOS.
   A manual development host needs the same clean fixture, isolation, identity checks and reliable
   control. Never reuse a production window.
2. Reuse the live host and reload it after rebuilds. Use separate hosts for replay and required
   cold profiles. Close the previous host first unless concurrency is explicitly required. F5 can
   retain state: restart for cold loads and leave the target unopened until observation.
3. Start with a 430-500 CSS px secondary sidebar and window height at least 800 CSS px. Record
   dimensions, zoom, sidebar side, panel visibility, theme and font scaling. Use `VFZ <seed>` for
   new sessions unless reopening prepared history. Verify model access with a small marked request
   in a disposable session. Absence from `/provider`'s `connected` list alone proves nothing.
   Inspect the isolated setup and exact error before asking for credentials.
4. Enumerate matching CDP targets. Match `__initialWebviewState.webviewContext` by `surface`,
   stable `viewId` and session route. Rebind by that ID after hide/reveal or reload. Never pick
   by list order. Stop on ambiguity or absence, attempt recovery, then block unless evidence
   establishes a defect.
5. Observe the entire run directly. Keep DevTools closed initially; record instrumentation when
   diagnosing or measuring. Record the scenario, step, marker and preceding actions at first
   suspicion and after settling. Screenshots are optional unless required, including AI-05's
   companion and DIF.
6. A painted marker must intersect the viewport after clipping by every ancestor and the
   transcript scrollport, including `overflow: clip` entrance wrappers. Track the same message ID
   plus render key or unique descendant. If reflow preserves another visible item, record both.
   Neighbor or containing-row movement alone cannot prove a jump.

### When VS Code Is Blocked

Do not stop after noticing that no Extension Development Host is already running. Attempt recovery in
this order:

1. Try the [fixture launcher](#repository-fixture-safety) and verify `[Extension Development Host]`.
2. If launch fails, inspect the command output and running processes. On macOS, an IPC socket error such
   as `longer than 103 chars` means the user-data path is too long; use the launcher rather than a long
   hand-written `--user-data-dir`. A regular VS Code window without the development-host title usually
   means the existing VS Code singleton consumed the request; use the launcher's isolated profile.
3. Verify [native input](#reproducible-fuzzing) against the isolated process and webview.
   A preview page cannot establish VS Code access.
4. If the host launches but desktop mouse/keyboard event automation cannot control it, ask the user
   before ending the run:
   **"The Extension Development Host is running, but I cannot control its VS Code window. Would you
   like to enable/approve editor automation, perform the listed native actions while I record results,
    or stop and record the affected AI cases as blocked?"**
5. If credentials, model access, a clean `../opencode` fixture, required prepared history, or another
   precondition needs user action, ask one concrete question describing the missing prerequisite and
   the available choices.
6. If the user stops, declines, or the problem remains unresolved, mark affected scenarios `BLOCKED`
   and coverage incomplete. Determine the overall result from evidenced issues, not the block itself.
   Preserve diagnostics and the recovery attempts in the ledger.

## Reproducible Fuzzing

Fuzzy means varied, not unrecorded. Generate choices with a deterministic PRNG seeded by the run seed.
If no helper is available, derive each choice from successive hexadecimal pairs in a SHA-256 hash of
`<seed>:<scenario>:<step>` and take the value modulo the option count.

Record every chosen action before performing it. Use these action sets:

| Dimension | Options |
| --- | --- |
| Wheel delta | `-32`, `-96`, `-180`, `96`, `180`, `420` |
| Pause after action | `0`, `1`, `2`, `4`, or `12` animation-equivalent frames |
| Width | `360`, `430`, `486`, `720` CSS pixels |
| Transcript key | `ArrowUp`, `ArrowDown`, `PageUp`, `PageDown`, `Space`, `Shift+Space`, `Home`, `End` |
| Content mutation | stream reasoning/text, start/complete tool, update todo, edit file, expand/collapse disclosure, toggle Thinking, open/close diff |
| Focus owner | transcript, composer, inline editor, diff, nested tool scroller, session list |

Throughout this playbook, `native` means an actual desktop-style browser/Electron input event delivered
to the exact tracked VS Code webview: mouse click, mouse wheel, key event, pointer drag, or workbench
resize. It does **not** mean literal hardware input, trackpad-only input, touch input, or a requirement to
move the visible macOS/Windows cursor. CDP `Input.dispatchMouseEvent` and `Input.dispatchKeyEvent` are
valid when they target the isolated Extension Development Host or its Varro iframe and produce the same
event path as desktop mouse/keyboard control.

Do not replace a wheel, keyboard, click, resize, or scrollbar input event with a DevTools evaluation
that assigns `scrollTop`, calls `scrollTo()`, invokes `.click()`, or directly mutates layout/state. The
ownership transition and browser event ordering are part of the test. DOM and CDP evaluation remain
valid for inspection and geometry sampling.

### Frame-Level Flicker Observation

Flicker is a regression, not cosmetic tolerance. Observe the complete streaming lifecycle, with special
attention to boundaries where Varro changes the projection of the same underlying content:

- Thinking starts, receives deltas, collapses, expands, moves into Explored, or becomes hidden
- parallel tools enter, complete out of order, become retained/exiting, group into Explored, or yield
  space to streamed text
- todo rows update or disappear while another tool or response is streaming
- file edits first appear, merge into a file stack, open as a diff, receive focus, and settle
- command output grows into or out of a nested scroller
- final prose begins after tools, the active tray disappears, and Worked replaces the trailing state

Sample consecutive animation frames before, during, and after each boundary. Track stable part/message
identities and bounding rectangles where possible, while also directly observing opacity, visibility,
order, duplicate mounts, and transient text. A one-frame disappearance and reappearance, stale label,
double render, order swap, collapsed gap, or surrounding-content shift fails the scenario even if the
same final DOM eventually returns. A final screenshot, settled geometry assertion, or successful model
response cannot by itself prove that flicker did not occur.

### Recorded Session Playback Variation

AI-07 and AI-08 automatically retain the selected session's `server/event` messages, initial history,
and final canonical history in `<manifest>.<scenario>.R<prompt-run>.capture.json`. The manifest records
the path. Capture runs on failed attempts too, when the editor remains reachable, so a missed timing
window can be investigated without buying another model response. Partial captures and unsupported
events still need inspection before replay; capture success is not a scenario pass.

To also retain a named entry in the local playback database, add a label:

```sh
node scripts/ai-fuzzy-live.mjs run --manifest <manifest-path> --launch <launch.json> --scenario AI-07 \
  --playback-label "parallel tools completing around file edit"
```

The controller stores the session metadata, canonical transcript before and after the turn, and timed
webview events in `<varro-root>/varro-playback.db`. Use `--playback-db <path>` to select another database.
The default database and its SQLite sidecar files are ignored by Git. A capture can contain prompts,
model output, command output, and source snippets. Inspect it before retaining or sharing it. Do not
capture credentials or private repository content.

For existing local history use [guarded selection](ai-streaming-verification.md#select-history).
It checks ownership, activity, completeness and foreign references before choosing a response.
`import-history` lacks those checks. Never use it to bypass a blocked selection. For an already
verified isolated copy, specify its database explicitly:

```sh
node scripts/ai-session-playback.mjs import-history --source <isolated-copy.db> --session <session-id> --message <assistant-message-id> \
  --label "reason this turn is useful"
```

`HISTORY` estimates cadence and reconstructs tool states as described in the selection guide.
Use live captures for original sub-frame spacing.

List and replay retained captures with:

```sh
node scripts/ai-session-playback.mjs list
node scripts/ai-session-playback.mjs replay --id <capture-id>
```

Normal E2E runs use deterministic mocked sessions and never load the local playback database or recorded
capture files. The local replay CLI reads the database and runs `e2e/local/session-playback.spec.ts` through
`playwright.config.ts` with `VARRO_E2E_MODE=playback`. Both paths share the same frame assertions and
canonical transcript check; recorded captures are only used by this explicit local AI test invocation.

Playback reuses one harness server. E2E mode disables Vite's development WebSocket as well as HMR;
disabling HMR alone still allows a dropped socket to reload the page during replay. The CLI gives
Playwright the compressed timeline duration plus 180 seconds for startup, replay, and teardown. A
deadline or interruption terminates owned processes and removes the temporary fixture. Failed local
playback traces are retained under `tmp/playwright-playback/` until the next local replay.

`e2e/tests/playback-runner.spec.ts` covers server reuse with a generated fixture and socket loss during
an active browser evaluation. `scripts/ai-session-playback.test.mjs` covers the subprocess deadline,
interruption, descendant cleanup, and fixture cleanup without relying on a working browser.

Apply the [timing contract](ai-streaming-verification.md#timing-contract). Playwright samples
consecutive frames through normal webview handlers. Fail blank frames, duplicate message/activity
IDs, disappear/reappear flashes, rising exit opacity or a final canonical mismatch. It replays
events only. Keep native wheel, keyboard, resize and workbench actions in the seeded editor run.
A browser replay pass cannot satisfy AI-07 or change the live verdict. For real-editor reproduction
use the automatic JSON with [continuous and checkpointed replay](ai-test-workflow.md#replay-checkpoints).

## Transcript Recipes

Prefix every generated prompt with a unique marker such as `[VFZ:<seed>:T07]`. Markers make visual
anchors and failed turns searchable after reload.

Synthetic payloads remain useful for deterministic height coverage, but they do not replace realistic
agent streaming. During the standard run, observe both a controlled text stream and an OpenCode task
that interleaves reasoning, tool starts/completions, file edits, test commands, diff rendering, and final
text. Sample every animation frame around each projection change; a transient wrong frame is a failure
even when the settled layout is correct.

### Varied Height Turn

Send this template, replacing the marker and rotating the requested form by seed:

```text
[VFZ:<seed>:T<number>] Respond with only the requested test payload. Use one of these forms:
1. one sentence;
2. 12 short numbered lines;
3. a 5-column markdown table with 14 rows;
4. two fenced code blocks of different languages plus a short explanation;
5. eight paragraphs whose lengths alternate between 8 and 90 words.
Do not summarize or omit rows. End with END-<number>.
```

### Controlled Text Stream

```text
[VFZ:<seed>:STREAM] Produce 80 numbered sections. Alternate a one-line section with a paragraph of
90-130 words, insert a 20-row markdown table after section 20, and insert fenced TypeScript and shell
blocks after section 40. Emit every section in order and end with VFZ-STREAM-END. Do not use tools.
```

### Tool And Activity Stream

```text
[VFZ:<seed>:TOOLS] Work only in the current OpenCode repository. Investigate one real, bounded code
quality or test-coverage issue, explain the approach in reasoning, inspect the relevant implementation
with three to five separate read/search operations, make the smallest justified edit to one to three
existing source or test files, and run a focused test plus any broader check warranted by the change.
Use parallel tool calls only for genuinely independent work. Do not pad activity with sleeps, no-op
commands, duplicate status calls, or deliberately slow work. Keep a todo list and continue producing
brief progress text between tool groups. Do not spawn subagents or delegate work.
Open and review the resulting diff, fix any issue found by the checks, and finish with a concise report
containing VFZ-TOOLS-END. Do not commit, change branches, install or upgrade dependencies, generate
dependency trees, touch files outside this repository, or undo changes you did not make.
```

Choose a task that naturally exercises several content forms instead of instructing the model to emit
decorative Markdown. The timed observation must include all of these if the model supports them:

- visible Thinking/reasoning updates before and between tool groups
- parallel and sequential reads/searches with overlapping active items
- at least one real file edit followed by an inline file card or diff
- command output or concurrent activity when it occurs naturally
- a failed or corrective intermediate check when it occurs naturally; do not manufacture failures
- completion transitions from active tools into Explored/Worked plus final response text

Do not rely on one general prompt and then mark the scenario blocked. Use the bounded live controller
after opening the run fork in the dedicated host:

```sh
node scripts/ai-fuzzy-live.mjs run --manifest <manifest-path> --launch <launch.json> --scenario AI-07
node scripts/ai-fuzzy-live.mjs run --manifest <manifest-path> --launch <launch.json> --scenario AI-08
```

The controller allows three prompts by default and at most four when explicitly requested. Every prompt
is a new turn and must request the complete minimum gate set: a virtualized active stream, sticky marked
prompt, file edit and expandable diff when required, and retained disclosure. Retry prompts emphasize
gates that the previous turn missed, but never assume a gate from an
earlier turn carries into the new turn. It polls the real Varro DOM while the model is busy, begins native interaction as soon as
the gate is simultaneously true, verifies the nested-to-outer wheel handoff if a scrollable activity tray
occurs naturally, and executes AI-08's
recorded 50-action plan. It waits for bounded stream settlement and records the resulting fixture status
in the manifest so cleanup has exact changed-path evidence. Stop prompting as soon as the gate is reached.

Bounded AI-07 and AI-08 prompts must forbid subagents and delegation. The controller inventories the
root session's descendants before and after each scenario, records every new descendant, and fails the
scenario if one appears. Preserve the failed controller check as a `FAIL` and identify model
noncompliance separately from any demonstrated Varro defect. Never infer ownership from recency
or delete an unrecorded descendant. ACT-08 and AI-18 require real delegation.

Report each attempt's missing gates and first unavailable native action. Apply the
[recovery budget](#scenario-recovery-budget). Never substitute injected DOM state or Varro edits.

### Long Session Preparation

The normal virtualization threshold is 50 messages, inclusive. Verify actual virtualization.
Create at least 32 user/assistant turns with the varied
height recipe for ordinary virtualization. A real cold pagination run needs more than the production
200-message initial window. Prepare at least 110 completed turns in one session, preferably 210 turns
to cross two full boundaries. Compact outputs are acceptable except every tenth turn, which must use
a tall form.

Preparation may be performed before the timed run. Record the session ID or exact title, turn count,
model, and whether the history has ever been opened. Do not describe a 32-turn transcript as a
pagination test.

#### Reusable Golden History

Use the precondition helper instead of regenerating long history for every run:

```sh
node scripts/ai-fuzzy-preconditions.mjs prepare-run --seed <seed> --model openai/gpt-6-luna-fast
```

The helper validates a workspace `VFZ GOLDEN` history (`--golden <session-id>` for a chosen
source) or generates one with the specified model. It forks without opening the webview, then
records static checks and a deterministic 50-action plan in an ignored manifest. Repair failed
checks before timing. Static readiness prepares AI-01 through AI-06; AI-06 still needs a live
stream. AI-07/08 each need their own live edit, disclosure and virtualized state.

The manifest separates `golden` from `runSessions`. Never target a completed golden for session
deletion. Reuse it while its isolated database exists. A run-owned database goes away in machine
cleanup, including its golden and copied credentials. Never remove an existing shared fixture.
An incomplete `VFZ <seed> golden-build` still needs guarded cleanup by recorded ID.

After launching or restarting the dedicated host, verify that the fork survived into the exact server
instance before opening it in Varro:

```sh
node scripts/ai-fuzzy-preconditions.mjs verify-run --manifest <manifest-path>
```

This check reads the fork through the workspace-scoped REST API, validates its title and complete
history, checks the clean fixture commit, and leaves the webview cold for AI-05. A missing fork is a
setup failure to repair before timed interaction, not a scenario that should consume model budget.

After deleting any additional run-created sessions, clean the recorded fork with the exact manifest
path printed during preparation:

```sh
node scripts/ai-fuzzy-preconditions.mjs cleanup --manifest <manifest-path>
```

Cleanup checks listed roots by prefix and descendants by ancestry, then rechecks the scoped
session list. Follow [temporary session cleanup](#temporary-session-cleanup) for archived IDs.

#### Scenario Recovery Budget

Preparation and execution are separate states. A scenario whose static gate passes is not allowed to
remain incomplete merely because the next native action was not attempted.

1. Re-establish cheap deterministic state, such as latest position, detached midpoint, sticky prompt,
   or prompt-number visibility, with the recorded seed.
2. Retry a failed native targeting action once after refreshing read-only geometry. Do not retry a
   correctly targeted action that exposed a product invariant failure.
3. If an active stream settles too early, start at most two fresh bounded streams with the same seed.
   AI-07 and AI-08 use the targeted live controller above instead of repeating the full general prompt.
4. Mark `BLOCKED` only with the exact attempts and terminal condition: exhausted retries, lost
   host/session, unavailable prerequisite, control or scroll range, unsafe fixture, user stop or
   exhausted run budget. Mark untouched cases "not started". Preserve any demonstrated failure.

## Standard scenarios

Use [AI-01 through AI-08](ai-scenarios.md#standard-scenarios) and the
[diff cases](ai-scenarios.md#required-diff-scrolling-coverage) in the order specified by the
[controller loop](ai-test-workflow.md#controller-loop).

## Extended scenarios

Match changes and observed behavior against [AI-09 through AI-19](ai-scenarios.md#extended-scenarios).
Record each applicable case, its preconditions and any omissions.

## Failure Oracle

Treat any of the following as a failure even if the final screen settles correctly:

- Any one-frame flicker, flash, disappearance/reappearance, duplicate projection, stale projection, or
  order swap in streamed content. This includes Thinking, todo items, active/retained/exiting tools,
  Explored/Worked summaries, inline file cards, diffs, command output, Markdown, and final response text.
- A tool-to-Explored, reasoning-to-text, edit-to-diff, or streaming-to-Worked handoff briefly collapses
  space and shifts surrounding content before restoring it.
- A marked row visibly jumps without matching direct input.
- Content reverses the direction of a mouse-wheel, keyboard, pointer-drag, or scrollbar input.
- A frame shows a blank viewport, overlapping rows, duplicate rows, or the wrong sticky prompt.
- Sticky navigation lands on the wrong card, overlaps the next prompt, or resumes after destination
  interaction.
- Streaming steals a detached viewport or fails to follow while genuinely bottom-pinned.
- A disclosure, image, diff, font, or width change leaves stale empty space or clips content.
- History loading repeats, stalls, skips markers, or makes the real top unreachable.
- Session switching leaks messages, activity, permissions, sticky state, or pending navigation.
- The webview freezes for more than two seconds during ordinary input. Exclude known model/network
  waits with responsive UI. Shorter stalls still need the [DIF checks](ai-scenarios.md#required-diff-scrolling-coverage):
  sustained drag pauses fail and gaps or long tasks above 100 ms require reproduction and attribution.

A visual suspicion is not yet a root cause. Preserve the observation time, marker, preceding actions,
and layout. Capture a screenshot when available, then replay before editing production code.
Flicker can exist for only one animation frame, so a settled screenshot or final DOM state cannot clear
a suspected failure. Sample consecutive animation frames across every tool start/completion, streamed
delta, reasoning visibility change, file edit, diff mount, activity grouping, and Worked transition.
Record which exact element disappeared, duplicated, changed order, or changed its viewport rectangle.
For resize and measurement suspicions, first prove that the same painted element moved. Text lookup on
an outer row, a first-intersecting-row heuristic, or movement of a neighboring card is insufficient
when the active anchor may be a visible assistant render item inside that row.

## Run Ledger

Create `artifacts/ai-fuzzy/<timestamp>-<seed>.md` from this template:

```md
# Varro AI Fuzzy Run

- Overall result: PASS | FAIL | BLOCKED
- Overall result reason:

| Scope | Tested behavior | Issues found | All cases complete |
| --- | --- | --- | --- |
| AI scenarios | OK in tested cases / Has issues / Not verified | None found / issue summary / Unknown | Yes or No, counts and blocks |
| DIF-01 through DIF-07: <backend/capture> | OK in tested cases / Has issues / Not verified | None found / issue summary / Unknown | Yes or No, counts and blocks |
| Action matrix: <backend version> | OK in tested cases / Has issues / Not verified | None found / issue summary / Unknown | Yes or No, counts and blocks |
| Automated checks | OK in tested cases / Has issues / Not verified | None found / issue summary / Unknown | Yes or No, counts and blocks |

- Date:
- Tester/agent:
- Commit:
- Existing worktree changes:
- OS and VS Code version:
- Varro version:
- OpenCode version:
- Model/provider per scenario:
- Target surface, stable viewId, and session route per live scenario:
- Seed:
- Fixture path, baseline commit, and initial status:
- Run-created fixture paths and rollback verification:
- Window and webview dimensions:
- Zoom, theme, sidebar side, panel state:
- Session title/ID and prepared turn count:
- Run-created session IDs and deletion verification:
- Per machine: temporary paths removed, shutdown checks, retained evidence, remaining paths and reasons:
- Observed descendants and guarded cleanup verification:
- Observation method and optional screenshots:
- Optional playback capture ID, label, database path, and replay result:

## Preflight

| Command | Result | Duration/notes |
| --- | --- | --- |

## Scenarios

| ID | Result | Action sequence or seed derivation | Evidence | Notes |
| --- | --- | --- | --- | --- |

## Failures

### <failure title>

- First failing scenario/step:
- Visible marker and viewport offset:
- Expected:
- Actual:
- Minimal replay actions:
- Reproduction rate:
- Observation time and optional screenshot path:
- Related deterministic test:
- Suspected owner, not assumed root cause:
- Recommended fix or next diagnostic:
- Verification after the fix:

## Recommendations

- Product fixes for each evidenced issue, or no product fixes indicated by tested cases.
- Follow-up verification for incomplete coverage, separate from fixes.

## Omissions And Blocks

- None.
```

Repeat backend rows per version and attach the planned and observed ACT cells.
Do not write `PASS` without evidence that the scenario reached its precondition. Record unavailable
attachments, insufficient history, missing controls, credentials, or model access as explicit blocks.
For AI-07 and AI-08, also record the realistic task, actual reasoning/tool/edit/test/diff content
observed, changed OpenCode paths, and frame-level flicker sampling points. Synthetic Markdown-only
streaming cannot satisfy those scenarios.
For AI-18, attach the full controller plan and evidence for target selection, root/child routing,
model/permission synchronization, queue source views and item IDs, hidden/closed handoffs, inline-file
toggle samples, reload duplicate samples, canonical delivery order, queue counts, leakage checks, and
final focus owner.
For AI-19, attach permission synchronization samples, the exact queue item and owner IDs, paused/edit
state samples, hide/reveal `viewId` evidence, manual-steer delivery, and the final composer draft check.

## Turning A Fuzzy Failure Into A Regression

1. Replay the exact seed, prepared transcript, dimensions, focus, and action prefix in the real editor.
2. Identify the first visible failing frame and the message marker that should have remained stable.
3. Determine the active scroll owner and the mutation: append, prepend, measurement, resize,
   disclosure, sticky navigation, edit, session replacement, or direct input.
4. When implementing a regression, reproduce that ordering with the smallest existing harness fixture. Prefer extending an
   existing scenario over creating a near-duplicate fixture.
5. Assert the same message ID and its viewport top across every relevant frame. Also assert viewport
   coverage and bounded mounted rows for virtualization failures.
6. Prove the new deterministic test fails against unchanged production code for the same reason.
7. Fix the invalid state or ownership handoff, rerun the deterministic regression, then rerun the
   original real-editor seed end to end.
8. Link the ledger and deterministic test in the final report. Do not commit ignored captures or
   credentials.

Likely deterministic homes include:

- `src/webview/components/MessageList.*.test.ts`
- `src/webview/components/message-list/virtualization.test.ts`
- `e2e/tests/scroll-auto-scroll.spec.ts`
- `e2e/tests/scroll-streaming.spec.ts`
- `e2e/tests/scroll-viewport-coverage.spec.ts`
- `e2e/tests/scroll-diff-preview.spec.ts`
- `e2e/tests/scroll-multi-agent.spec.ts`
- `e2e/tests/layout.spec.ts`
- `e2e/tests/settings.spec.ts`
- `e2e/tests/performance.spec.ts`

## Reporting

Apply [results and recommendations](ai-test-workflow.md#results-and-recommendations) at the top
of the ledger and final response. Include each issue's marker, seed, dimensions, minimal action
prefix, reproduction rate and artifact path. List passed and blocked scenarios, recovery attempts
and every command. Distinguish Playwright, host-only sandbox and interactive editor results.
