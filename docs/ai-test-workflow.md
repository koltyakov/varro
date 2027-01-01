# AI verification workflow

## Choose the suite

Match requests case-insensitively. Use the scope the user requests, then any standing scope
they have specified for this checkout. Otherwise use the table below. Announce the scope and
record omissions. A focused run still requires each selected case's prerequisites, companion
checks, isolation, supervision, evidence and cleanup. Never report it as full coverage.

The controller owns setup and bounded recovery. Ask only for decisions such as missing credentials, denied
automation or a conflicting user fixture. Recover hidden controls, short tool windows and missing
captures within budget. Continue independent cases.

| Request | Required coverage |
| --- | --- |
| Run AI tests / Run fuzzy tests | [Fuzzy preflight](ai-fuzzy-verification.md#automated-preflight), [AI-01 through AI-08](ai-scenarios.md#standard-scenarios), [DIF-01 through DIF-07](ai-scenarios.md#required-diff-scrolling-coverage), [ACT-01 through ACT-17](ai-action-matrix.md), plus [AI-09 through AI-19 when triggered](ai-scenarios.md#extended-scenarios) |
| Run streaming tests | [Streaming preflight and STR-01 through STR-04](ai-streaming-verification.md), including DIF. Use native input during read-only replay. No live models or recorded tool execution. |
| AI parity or live regression | [Action matrix](ai-action-matrix.md) on each target backend, including DIF for ACT-07, plus requested scenarios |
| Startup only | [Focused startup verification](ai-fuzzy-verification.md#focused-startup-verification) |
| Explore only | [Exploratory harness check](ai-fuzzy-verification.md#exploratory-harness-check). No editor or model. |

State target backends before launch. Without a specified binary the live launcher looks for `opencode2`
then `opencode`. Record the exact version actually tested. Compare the same rows across the requested
versions for parity; never infer parity from one backend or substitute a version for missing coverage.
Use the [live model rules](ai-fuzzy-verification.md#trigger-contract) for all test model calls.

Preserve unrelated work. A verification run produces artifacts and temporary fixture changes.
Keep proposed fixes and regressions in the report unless implementation is also in scope.
Never modify production sessions or their metadata as part of testing.

### Check the runner

```sh
npm run build && node scripts/ai-streaming-smoke.mjs
```

This smoke test checks checkpoint delivery to the real webview, snapshots and isolated VS Code
shutdown using generated input. It needs no provider credentials or production database and gives
no visual or live-model verdict. See `artifacts/ai-streaming/runner-smoke-<timestamp>/`.

For targeted native cold-scroll, retained-text paint, and pagination-top checks, see
[native paint regressions](native-paint-regressions.md). Those checks keep failed frames
even when a later pagination re-grab succeeds.

Verify the controller against each installed v1/v2 executable with:

```sh
VARRO_OPENCODE_TEST_BINARY=/absolute/path/to/opencode node --test scripts/ai-opencode-client.integration.test.mjs
```

Build first and add `VARRO_AI_TEST_EDITOR=1` for the authenticated launcher and native composer
follow-up. This compatibility check uses a local fixture provider and separate database.

## Isolate editor state as well as the backend

Use the launchers. Each profile gets a separate disposable `VARRO_TEST_STATE_ROOT` for claims
and V2 annotation locks, plus isolated home, app-data, state and temp paths for older builds.
AI launch metadata records `varroTestStateRoot`. Custom hosts require an absolute root alongside
`VARRO_TEST_SERVER_URL` or state access fails closed. Never copy, delete or repair production locks.
Still verify the endpoint and [database isolation](ai-fuzzy-verification.md#database-isolation).
See [mixed-version limits](server-ownership.md#editor-distributions-and-test-isolation).

## Keep test windows in the background

On macOS the test launchers keep VS Code behind other apps and never activate it, so it cannot take
keyboard focus. It is still the real editor: covered windows keep painting, and pages report focus,
so controllers can click, type, reload and take screenshots over CDP as usual.

| Request | Environment |
| --- | --- |
| Default | None. The window opens behind other apps and needs no virtual display. |
| "Use the secondary screen" | `VARRO_TEST_DISPLAY=secondary`, or part of a display name. The window is visible there and still takes no focus. The launch fails if the display is not connected. |
| Physical keyboard input or macOS activation is under test | `VARRO_TEST_FOREGROUND=1`. Tell the user before launching, because this takes focus. |

Background windows have no Dock icon and cannot become the active app, even when clicked. Displays can
differ in scale and refresh rate, so compare rendering and timing only between runs on the same display.

`scripts/vscode-test-window.mjs` implements this for `launch-ai-vscode.mjs`, the VS Code sandbox and the
compatibility UI check. One-off launchers must use it too:

```js
const testWindow = await prepareTestWindow();
const child = spawn(executable, [...testWindow.args, ...vscodeArgs], options);
await testWindow.start(); // VS Code stays paused until this call.
```

## Run long work through the supervisor

On every machine put each step that can exceed two minutes through `scripts/ai-run.mjs`,
including individual replays, setup and cleanup. Treat commands below and in the playbooks as
plan inputs when long. Never wait silently, chain unbounded `spawnSync` calls, write sleep loops
or wait on machines in sequence.

For native interactions driven directly without a runner, set a scenario deadline, bound every
wait and update the user between scenarios. Supervise any long commands they start.

Generate the standard plans, then add run-specific steps to the JSON when needed:

```sh
node scripts/ai-standard-plan.mjs preflight --out <preflight.json>
node scripts/ai-standard-plan.mjs live --manifest <manifest> --launch <launch.json> --out <live.json>
```

`live` generates only the scripted subset, in order AI-17, AI-07, AI-08, AI-18, AI-19.
Use `--scenarios AI-07,AI-08` when none of the extended cases apply. Plan the remaining scenarios,
ACT, DIF and cleanup separately. Use `--model` or the explicit user override in the fuzzy guide.

Commands are argument arrays, not shell strings. Keep one scenario per step, so that a stuck one
cannot hide the results of the others:

```json
{
  "budgetMinutes": 90,
  "steps": [
    {
      "id": "ai07",
      "command": ["node", "scripts/ai-fuzzy-live.mjs", "run", "--scenario", "AI-07", "--manifest", "<manifest>", "--launch", "<launch.json>"],
      "timeoutMinutes": 20
    },
    { "id": "custom", "command": ["node", "<probe.mjs>"], "doneMarker": "^done \\d+ pass", "timeoutMinutes": 8 }
  ]
}
```

Keep session deletion in a separate final plan. `--only` repeats `always` steps, even when
interactive checks still need those sessions. After rollback and deleting extra sessions, run:

```json
{
  "steps": [
    { "id": "cleanup", "command": ["node", "scripts/ai-fuzzy-preconditions.mjs", "cleanup", "--manifest", "<manifest>"], "always": true }
  ]
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `budgetMinutes` | 90 | Limit for the whole run. Remaining steps are recorded as skipped. |
| `timeoutMinutes` | 15 | Limit for one step. The step's whole process tree is stopped. |
| `quietMinutes` | 3 | Marks a step without new output as `QUIET`. It does not stop the step. |
| `doneMarker` | none | Final-output regular expression. If the process has not exited 15 seconds (`lingerSeconds`) after printing it, it is stopped and recorded as `lingered`. |
| `needs` | none | Earlier steps that must pass. `lingered` does not count. Leave it out for independent cases. |
| `always` | false | Runs even after a stop request, an interrupt, or an exhausted budget. Use it for cleanup. |
| `cleanupMinutes` | 15 | Shared limit for all `always` steps, on top of the budget. |

Custom probes must exit nonzero on failure. The supervisor tracks descendants and stops them
after every step, even when the command has already exited. Keep any helper that needs to stay
alive in the same step as its consumer. Limits exclude machine sleep. On macOS the runner
prevents idle sleep; closing the lid still suspends it.

1. Start the run in a background shell on its machine. Use a new `--out` directory for each attempt.
   On a worker, use a tracked Control task with a timeout above the run and cleanup limits combined.
   Use the Node.js version pinned under `volta` in `package.json` on every machine, and record
   `node -p "process.execPath + ' ' + process.version"` with the results. On Linux workers start it
   through a login shell (`bash -lc`) or by its full path: a plain `node` can be the distribution's
   build. Ubuntu's 24.19.0 package delays idle `fetch` calls by up to 30 seconds:

   ```sh
   node scripts/ai-run.mjs run --plan <plan.json> --out artifacts/ai-fuzzy/<run>/mac-1
   ```

2. List all machines in one sources file. A remote command prints that worker's status, and output
   wrapped by `control call` is accepted:

   ```json
   [
     { "name": "mac", "out": "artifacts/ai-fuzzy/<run>/mac-1" },
     {
       "name": "ubuntu",
       "command": ["control", "call", "ubuntu", "exec.run", "{\"command\":\"<node>\",\"args\":[\"<checkout>/scripts/ai-run.mjs\",\"status\",\"--json\",\"--out\",\"<worker-out>\"]}"]
     }
   ]
   ```

   The remote status command needs a free execution slot on the worker, in addition to the run's own.

3. Watch in the **foreground**, with a shell timeout of at least 360000 ms for the default watch:

   ```sh
   node scripts/ai-run.mjs watch --sources <sources.json>
   ```

   It checks all machines together. The default wait is four minutes, shorter on failure, timeout,
   lingering, silence, completion, death or lost contact. Follow its last line.
   For interactive work, budget each scenario and supervise its runner in the background. Use
   `watch --minutes 1` with the same sources while waiting for setup. Check the replay's own
   `status` for `armed`; the supervisor doesn't announce it. Attach before `start`. Drive and
   observe timed input without blocking on a watch. Report between scenarios and resume foreground
   watches during waits through shutdown.
4. After **every** watch, report finished, running and blocked work in one or two sentences even
   if nothing changed. Keep watching through completion. Never end the turn with an active run.
5. Investigate failures as reported while independent steps continue. Rerun only changed or
   unfinished steps with `--only <id,id>` and a new `--out`.

| Signal | Response |
| --- | --- |
| `QUIET` | Inspect log and process. If stuck, `node scripts/ai-run.mjs skip --out <directory> --step <id>` advances. `stop --out <directory>` ends the run with `always` cleanup. |
| Timeout or `lingered` | Treat as a controller problem until evidence shows otherwise. Count logged checks before the stop and block the rest. |
| `left a process behind` | The runner confirmed a live survivor and reports its PID and command. It skips to cleanup. Verify ownership before stopping it. |
| `cleanup could not be verified` | Process inspection failed. Check the recorded step and its descendants before continuing. |
| `RUNNER DIED` | Verify no interrupted process remains, then rerun unfinished steps with `--only`. |
| Other long Control tasks | Check `outputProgress.silentSeconds` via `control task get` on current workers. Running state alone cannot show progress. |

### Keep the run in proportion

`npm run test:e2e` allows one run per checkout, including raster and diagnostics. A second run
prints the owner's PID, start time and stop command. Use Ctrl+C in the original terminal and
wait for cleanup. The next run reclaims a stale `tmp/e2e.lock` after checking the PID and start
time. `--list`, CI shards and playback are exempt. Set `VARRO_E2E_ALLOW_CONCURRENT=1` only for
intentional parallel runs. A different `VARRO_E2E_PORT` alone does not bypass the lock.
If a Vite process from this checkout already holds port 4174, verify the reported PID before
stopping it. The launcher leaves existing servers alone.

- State the plan before starting: machines, steps, time budget, and what is left out.
- Run the preflight for the [selected scope](#choose-the-suite) once per source revision.
  After a fix, run its focused tests. Rerun all suites in scope once more at the end.
- Report results as they arrive. A slow machine never holds back another machine's findings.
- When the budget ends, clean up and report the untested cases as `BLOCKED`. Offer a follow-up run
  instead of extending the current one without asking.
- Use maintained controllers. When implementing missing coverage, extend them instead of copying
  an earlier run's harness from `artifacts/`.

## Choose the input that exercises the behavior

| Behavior | Input in the isolated VS Code host |
| --- | --- |
| Rendering, Markdown, tool transitions, bottom follow, anchor preservation | Retained capture, first with continuous playback, then with checkpoints for interaction or diagnosis |
| Cold pagination and long-history navigation | Verified long history, opened cold in the host |
| Send, queue, steer, cancel, questions, permissions, actual subagents | Real model and isolated backend, using disposable sessions |
| File edits and diff creation | Real model in the clean sibling `../opencode` checkout; retain the resulting stream for future rendering checks |

Label each result by execution mode. Playback cannot prove live tool execution, permission
acknowledgement or queue consumption. Reuse captured rendering boundaries before spending more prompts.

## Controller loop

Record revision and existing changes before preflight. Identify the build actually loaded.
Run focused checks for concurrent changes without restarting the whole suite.

For a full fuzzy run, use this order. Narrower runs retain the same preconditions:

1. Run the disposable AI-05 companion first. Follow [live setup](ai-fuzzy-verification.md#real-editor-setup)
   with a separate host and database per backend. Verify server, version, fixture, host identity,
   agent and actual model request. V2 requires `VARRO_AI_DATA_DIR` and native ownership checks.
   Beware inherited Plan selection: Build permissions won't make Plan ask.
2. Prepare and verify the fork. Observe AI-05 cold. Then run AI-01 through AI-04 and AI-06.
3. If triggered, run AI-17 before AI-07. Both need a clean start. For AI-07 retry missed tool
   windows within budget (no active tool at dispatch or arrival after completion). Preserve and
   diagnose a failed invariant or failure to reach bottom. Never retry until green.
4. Run AI-08 and applicable AI-18/19 independently of AI-07. Only these three can reuse edits
   exactly matching the latest exit evidence: commit, status, paths and content hash.
5. Give remaining extended cases and ACT their own sessions and preconditions. Verify `../opencode`
   rollback before ACT-07, other clean starts and backend changes. Complete live cleanup before
   separate DIF replay hosts. Retain AI-07/08 captures beside the manifest for reproduction.
6. Finish every independent case, collect cleanup evidence and report findings and coverage.

For every editor case use native input on the isolated CDP target bound by surface, `viewId`
and route. Refresh geometry when targets change. After widening, inspect transition paints
separately and wait for measured content geometry before asserting settlement. CSS owns root
sizing; a resize-event cap must never lag iframe layout. Geometry alone cannot clear host clipping.

## Reproduce a boundary

### Latest-message navigation

Call `goToLatest` in `scripts/ai-fuzzy-navigation.mjs` with expected session and final rendered
message IDs. After one native input require the visible final marker at bottom and stable geometry
across samples within 30 seconds. Save diagnostics on failure. Button disappearance and fixed waits
can't prove arrival (a 110-turn case took 2.4 seconds).

Only for active text use `streaming: true`. Require the same session, visible latest row,
non-reversing follow and gap at most 64 CSS px throughout. Use the stationary check for final
settlement and history. Live setup shares this check. For AI-01 pass a bound `CdpController`
on isolated long history to `runAi01` for seeded wheels, native scrollbar, Option counter and
return. The caller owns paint observation and evidence.

### Replay checkpoints

Follow [launch and watch](ai-streaming-verification.md#launch-and-watch) and
[checkpoint commands](ai-streaming-verification.md#checkpointed-interaction-and-ai-investigation)
for retained and historical captures. Keep continuous evidence for cadence and flicker. Label
interactive results `checkpointed replay` and verify the effect through resumed events.

## Required diff scrolling coverage

Use [DIF-01 through DIF-07 and the deterministic checks](ai-scenarios.md#required-diff-scrolling-coverage)
for default fuzzy and streaming runs, ACT-07, and targeted changes to file previews, deferred
content, row measurement, virtualization or scroll ownership.

## AI judgment beyond the script

When layout, labels, focus or metrics look wrong, save the event count and stable identities.
Investigate within budget. Record extra actions and reproduce from the same capture and checkpoint.
Keep the original sequence and result. Preserve useful discoveries as captures or focused
regressions without expanding every future run.

Treat heuristics as leads. A shorter Markdown string alone cannot establish disappearance.
Check the same element's clipped geometry and painted frames. See [webview resize clipping](webview-resize-clipping.md)
for the host reproduction and plain-HTML control. Report absent optional AI-03 attachments as
untested without blocking the base case. Explicit attachment requests require a prepared case.

## Results and recommendations

Lead every AI, fuzzy, streaming and parity ledger and final response with tested behavior:

- `PASS`: "No issues found in tested cases". Claim a full pass only with complete applicable coverage.
- `FAIL`: "Issues found". Require an evidenced violation or confirmed failed check. A known cause
  is unnecessary. Keep suspicions as leads.
- `BLOCKED`: "Not verified". No relevant behavior could be verified.

Score each case too. Missing prerequisites, unmet gates, unavailable variations, elapsed budgets
or unexecuted actions alone block affected cases without failing the run. Record exact recovery
attempts. A failed invariant remains `FAIL` even if later steps could not run. Describe partial
success only for checks verified.

Include this Markdown table in both places:

| Scope | Tested behavior | Issues found | All cases complete |
| --- | --- | --- | --- |
| Example: AI scenarios | OK in tested cases | None found | No, 5/8 complete; 3 blocked |
| Example: action checks | Has issues | 1 confirmed queue-order issue | Yes, 17/17 complete |
| Example: streaming | Not verified | Unknown, no checks verified | No, editor access unavailable |

Replace examples with actual scopes and counts. Completion requires preconditions and a verified
verdict for every required applicable case, including completed failures. Separate optional omissions.
Dispatch, canonical-only results or unrelated automated checks cannot complete a visual case.

Separate product/backend, controller, automated-check and cleanup issues. For each give severity,
affected behavior, expected and observed results, evidence or minimal reproduction, recommended
fix and verification. If cause is unknown recommend a diagnostic or regression test. If no issues
were found, state that tested cases indicate no product fixes. List coverage follow-ups separately
and link the detailed ledger.

## Clean up each run on every machine

Cleanup is part of the run, including retries, failed setup, stopped runs and work delegated to
another agent. Do it on the controller and **each** worker. Closing VS Code leaves its profile and
the replay workspace on disk. Apply the [deletion rules](#delete-only-verified-paths) on every
machine and include them in every cleanup helper's instructions.

1. Before launch, record the run ID, machine, initial worktree status, fixture revision, output
   directories and any newly created checkout, staging path or transfer ID. Give each attempt its
   own directory. Record each cleanup root's absolute and resolved paths when you create it.
   Save `launch-intent.json`, `launch.json` and `run.json` as launches complete.
   Collect the same inventory from helpers before they finish.
2. Save the draft ledger and requested deliverables locally. Retain the minimal evidence needed for review:
   the input or seed, failing and fixed boundaries, measurements, verdicts, and cleanup receipts.
   Verify the local copies before deleting worker copies. Keep paths in the ledger accurate. References
   to removed raw output are historical, not links to available evidence.
3. Once writers are idle, verify [fixture rollback](ai-fuzzy-verification.md#repository-fixture-safety),
   then [delete temporary sessions](ai-fuzzy-verification.md#temporary-session-cleanup) before
   closing the last live host. Stop only verified run-owned editors, servers, watchers and dev
   servers. Confirm exit and debugger shutdown. Preserve files for ambiguous or surviving owners
   and report the blocker.
4. For each launch, match the profile's own `launch.json` against the saved launch metadata, including
   PID, birth identity, workspace and debug port. Check `hostCleanup.hostExited` and
   `hostCleanup.debugEndpointStopped` for replay. Remove the recorded temporary `profileRoot`
   (`vfz-…`) and, **only for read-only replay**, its generated `workspace` (`vstream-…`). Verify
   both are real directories immediately under that machine's temp root, not symlinks or junctions.
   Live launches often point `workspace` at `../opencode`: never delete that checkout.
5. Remove this run's isolated databases, credential copies and settings, sandbox profiles, Playwright output, bulky
   traces, frame dumps, extracted packages, duplicate builds and scratch trees. Remove temporary
   worker checkouts only after verifying their recorded roots and contents. Release owned forwards,
   grants and staged transfers; delete only run-created, unshared artifacts. Do not remove shared
   caches, existing fixtures, production data, user files, or another run's evidence.
6. Recheck every recorded path, process and endpoint on its original machine. Check the fixture
   against its baseline again. Finalize the ledger with removed counts, deliberately retained evidence and exact
   remaining paths or IDs with reasons, including on unreachable workers. A successful cleanup
   command alone is not verification.

Use recorded ownership, never a wildcard deletion of temp directories or an age-based sweep.
`artifacts:prune` does not clean the current run's OS temporary files or worker copies.

### Delete only verified paths

Never build a recursive delete as a command string or pass it through another shell. This includes
`cmd /c`, `powershell -Command`, `bash -c` and remote commands over `ssh`. Quoting rules differ
between shells and can change the target. Run a script directly on the machine that holds the
files. Pass one path as a separate argument, including in Control tasks.

Before each recursive delete, the script must:

1. Match the argument to an absolute path in this run's inventory. Reject empty or relative paths,
   wildcards and targets selected by searching the filesystem.
2. Require a real directory. Reject symlinks and junctions at the target. Resolve its parent,
   then append the directory name. The result must equal the resolved path recorded when this
   run created the cleanup root or fall strictly inside it. Compare whole path components,
   never string prefixes.
3. Reject drive and filesystem roots, home and user profile directories, the system temp directory,
   shared checkouts and any ancestor of these paths.
4. List the directory contents. Stop if ownership of any entry is uncertain.

Delete only the verified directory with `fs.rm(path, { recursive: true })` in Node or
`Remove-Item -LiteralPath $path -Recurse` in a PowerShell script. Verify that the target is gone
and its parent still exists.

If a check or deletion fails, leave any remaining files in place and report the path. Never retry
with a broader path, another shell or elevated privileges. If anything outside the target is
missing, stop all work on that machine and tell the user immediately.

## Pruning old evidence

Run output accumulates quickly: isolated databases under `artifacts/ai-test-data/`, streaming runs under
`artifacts/ai-streaming/`, and adapter runs under `artifacts/opencode-adapters/`. To list what can go:

```sh
npm run artifacts:prune
```

This is a dry run. It keeps the newest 10 directories in each location and anything changed in the last
24 hours, and protects the directory named by `VARRO_AI_DATA_DIR`. Pruning is separate maintenance.
Review ownership and protect active or shared fixtures before using `npm run artifacts:prune -- --apply`.
Use `--keep <n>` or `--min-age-hours <n>` to adjust. It does not touch `artifacts/ai-fuzzy/` ledgers,
`opencode-adapters/verified.json`, or any `tmp/` fixture.
