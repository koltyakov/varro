# Running AI verification without supervising setup

Start here for AI, fuzzy, streaming, and parity requests. The detailed scenario definitions live in
[AI fuzzy verification](ai-fuzzy-verification.md), [streaming verification](ai-streaming-verification.md),
and the [action matrix](ai-action-matrix.md).

The controller owns setup, recovery, evidence, and cleanup. Ask the user only when a missing credential,
denied automation permission, or conflicting user-owned fixture requires their decision. A short tool
call, hidden control, missing capture, or incomplete previous scenario is work for the controller.

To verify the runner itself in one command:

```sh
npm run build && node scripts/ai-streaming-smoke.mjs
```

This builds Varro, launches an isolated VS Code instance with generated input, verifies checkpointed
delivery against the real webview, saves snapshots, and verifies host shutdown. It needs no provider
credentials or production database. Evidence stays in `artifacts/ai-streaming/runner-smoke-<timestamp>/`.
Use it to diagnose runner setup; it is not a visual or live-model suite verdict.

For targeted native cold-scroll, retained-text paint, and pagination-top checks, see
[native paint regressions](native-paint-regressions.md). Those checks keep failed frames
even when a later pagination re-grab succeeds.

Verify the controller against each installed v1/v2 executable with:

```sh
VARRO_OPENCODE_TEST_BINARY=/absolute/path/to/opencode node --test scripts/ai-opencode-client.integration.test.mjs
```

Build first and add `VARRO_AI_TEST_EDITOR=1` to also verify the authenticated editor launcher and a
native composer follow-up. This test uses a local fixture provider and separate database; it verifies
runner compatibility without consuming provider credentials. It does not replace GPT-6 Luna Fast/Sol scenarios
run through the OpenAI subscription. Use the OpenAI subscription for all AI test model calls.

## Isolate editor state as well as the backend

Use the existing launchers. They set `VARRO_TEST_STATE_ROOT` to a disposable profile
directory, separating server claims and v2 annotation locks from production editors.
They also isolate home, local app-data, state, and temporary directories used by
older builds. Each independent test profile gets a separate root. Launch metadata
records `varroTestStateRoot` for the AI launcher.

A custom test host must supply an absolute `VARRO_TEST_STATE_ROOT` alongside
`VARRO_TEST_SERVER_URL`; otherwise default state access fails closed. Do not copy,
delete, or repair production lock files to unblock a test. Database isolation and
verified endpoint checks are still required. See [server ownership](server-ownership.md#editor-distributions-and-test-isolation)
for mixed-version limitations.

## Run long work through the supervisor

Every AI, fuzzy, streaming, or parity step that can take more than two minutes goes through
`scripts/ai-run.mjs`, on the controller and on each worker. This replaces hand-written `spawnSync`
chains and `until`/`while ... sleep` waits. In one run, a scenario printed `done 27 pass 1 fail`
but a leaked debugger socket kept its process alive. The driver had no timeout and the controller
waited silently, so finished results from two other machines went unreported for over two hours.

Generate the standard plans, then add run-specific steps to the JSON when needed:

```sh
node scripts/ai-standard-plan.mjs preflight --out <preflight.json>
node scripts/ai-standard-plan.mjs live --manifest <manifest> --launch <launch.json> --out <live.json>
```

`live` covers AI-07, AI-08, AI-17, AI-18, and AI-19, and `--scenarios AI-07,AI-19` narrows it. When the
user names a model outside the default list, pass `--user-requested-model <provider/model>`; do not
patch the controller. The live plan leaves out cleanup, because interactive scenarios still need the
editor and its sessions. Run cleanup as the last plan.

Commands are argument arrays, not shell strings. Keep one scenario per step, so that a stuck one
cannot hide the results of the others:

```json
{
  "budgetMinutes": 90,
  "steps": [
    {
      "id": "ai07",
      "command": ["node", "scripts/ai-fuzzy-live.mjs", "run", "--scenario", "AI-07", "--manifest", "<manifest>", "--launch", "<launch.json>"],
      "timeoutMinutes": 12
    },
    { "id": "custom", "command": ["node", "<probe.mjs>"], "doneMarker": "^done \\d+ pass", "timeoutMinutes": 8 },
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

A step fails on a nonzero exit, so custom probes must exit nonzero when a check fails. A step that
exits normally may leave a detached process running, as the editor launcher does intentionally.
Record those and stop them in cleanup. Time that a machine spends asleep does not count toward any
limit. The runner prevents idle sleep on macOS, but closing the lid still suspends it.

1. Start the run in a background shell on its machine. Use a new `--out` directory for each attempt.
   On a worker, use a tracked Control task with a timeout above the run and cleanup limits combined:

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

3. Watch in the **foreground**, with a shell timeout of at least 360000 ms:

   ```sh
   node scripts/ai-run.mjs watch --sources <sources.json>
   ```

   It polls every machine at once and returns within four minutes, or sooner when a step fails, times
   out, lingers, or goes quiet, or when a machine finishes, dies, or becomes unreachable. The last
   line says what to do next.
4. After **every** watch, tell the user in one or two sentences what finished, what is running, and what
   needs attention, even if the answer is that one step is still working. Then watch again. Do not end the
   turn while a run is active: a finished worker does not wake the controller by itself.
5. Look at a failure when it is reported, while the other steps continue. Rerun only what changed with
   `--only <id,id>` and a new `--out`. This also repeats `always` steps.

A `QUIET` step may still be healthy. Check its log and process. If it is stuck, run
`node scripts/ai-run.mjs skip --out <directory> --step <id>` to continue with the next step; `stop`
ends the run but still performs `always` steps. `left a process behind` means that a stopped step may
still be using the editor. If the step's own process survives, the runner skips to cleanup. Verify and
stop leftovers before starting more scenarios. After
`RUNNER DIED`, verify that no process from the interrupted step remains, then rerun the unfinished
steps with `--only`.

A timeout or `lingered` result is a controller problem until evidence shows otherwise. Read the log:
the checks printed before the stop still count, and the rest are `BLOCKED`.

For any other long Control task, `control task get` reports `outputProgress.silentSeconds` on current
workers. `state: running` alone does not show that work is progressing.

### Keep the run in proportion

- State the plan before starting: machines, steps, time budget, and what is left out.
- Run the complete preflight once per source revision. After a fix, run its focused tests. Run the
  complete suites once more at the end, not after every fix.
- Report results as they arrive. A slow machine never holds back another machine's findings.
- When the budget ends, clean up and report the untested cases as `BLOCKED`. Offer a follow-up run
  instead of extending the current one without asking.
- Use the maintained controllers and extend them when a scenario is missing. Do not copy an earlier
  run's harness from `artifacts/`; its fixes and leaks are not maintained.

## Choose the input that exercises the behavior

| Behavior | Input in the isolated VS Code host |
| --- | --- |
| Rendering, Markdown, tool transitions, bottom follow, anchor preservation | Retained capture, first with continuous playback, then with checkpoints for interaction or diagnosis |
| Cold pagination and long-history navigation | Verified long history, opened cold in the host |
| Send, queue, steer, cancel, questions, permissions, actual subagents | Real model and isolated backend, using disposable sessions |
| File edits and diff creation | Real model in the clean sibling `../opencode` checkout; retain the resulting stream for future rendering checks |

An unqualified AI request still covers the standard scenarios and action rows. Record the execution mode
for each result. Playback can establish a rendering result, but cannot establish that a real model ran a
tool, acknowledged a permission, or consumed a queued message. Do not spend more live prompts trying to
recreate a rendering boundary already available in a capture.

## Controller loop

1. Record the source revision and existing changes once. Run the required preflight once for that
   revision. Concurrent source changes do not force a restart of the entire suite; state which build
   the editor actually loaded and run focused checks for the later changes.
2. Prepare inputs before starting timed scenarios. Inspect capture boundaries with `node scripts/ai-streaming.mjs inspect`.
   Verify the isolated server, fixture, host identity, and actual model request for live work. Check the
   backend version explicitly. The live and precondition clients detect v1/v2 and use the extension's
   v2 adapter for native v2 requests. Isolation records the exact backend version. V2 requires
   `VARRO_AI_DATA_DIR` because its location endpoint does not expose the database path; native listener
   and database ownership checks still apply. Never substitute a different backend for requested coverage.
3. Start the isolated host using the existing launcher. Use its CDP target for native mouse and keyboard
   events. The controller can use this without asking the user to manipulate the editor. Bind by surface,
   viewId, and session route. Re-read geometry when a target changes; do not keep retrying stale selectors.
   Select and verify the scenario's agent as well as its model. New chats can inherit the preceding
   test's Plan selection; configuring Build read permissions does not make a Plan read ask for approval.
    After widening, wait for measured content geometry before asserting settled layout, and inspect
    transition paints separately. CSS owns root sizing; a resize-event pixel cap must not lag the native
    iframe layout. DOM geometry alone cannot clear the host-surface clipping regression.
4. Run independent cases even after another case fails. AI-08 establishes its own live gates. AI-18/19
   establish their own action state. None requires an AI-07 scrolling verdict. Dirty fixture reuse still
   requires exact commit, status, paths, and content hash from the latest exit evidence.
5. Recover a missed tool window within the bounded prompt budget. AI-07 retries when no running tool
   remains before dispatch or the return reaches bottom after the tool finishes. A viewport that never
   reaches bottom or violates an invariant is a failure to preserve and diagnose, not a reason to retry
   until green.
6. Use the automatic AI-07/08 capture beside the manifest for rendering reproduction. Inspect it, replay
   continuously, then pause at exact event counts when the AI needs time to inspect a diff, position an
   anchor, or choose an additional action. Resume to observe the transition. No model or recorded tool
   runs during replay.
7. Finish every independent case, capture cleanup evidence, and report product failures separately from
   incomplete coverage. Do not repeatedly ask whether to continue ordinary recovery steps.

## Reproduce a boundary

### Latest-message navigation

Use `goToLatest` from `scripts/ai-fuzzy-navigation.mjs` with the expected session and final rendered
message IDs. It dispatches one native input, then waits for that message to be visible at the bottom
and for geometry to settle across samples, with a 30-second deadline and diagnostic samples on failure.
The disappearing jump button is not proof of arrival. A 110-turn reproduction took about 2.4 seconds
to reach the final marker, so a fixed 400 ms sleep produced false failures.

During a confirmed active text stream, pass `streaming: true`. This checks the same session and visible
latest row, non-reversing follow movement, and a bottom gap of at most 64 CSS pixels throughout the
observation window. It permits smooth-follow lag while new lines arrive. Keep the default stationary
check for settled history and final arrival; streaming arrival does not prove final settlement.

`runAi01` in the same module owns the seeded wheel, native scrollbar, Option-counter, and return-to-latest
sequence. Call it with a bound `CdpController` after selecting an isolated long history; the caller owns
the paint observer and evidence storage. Live fixture setup also uses the shared arrival check.

### Replay checkpoints

```sh
node scripts/ai-streaming.mjs inspect --capture <capture.json>
node scripts/ai-streaming.mjs run --capture <capture.json> --output artifacts/ai-streaming/<new-run> --checkpoints 12,34
```

Use `afterEvents` values from inspection, not the example numbers. The host arms before delivery. The
inspector includes native v2 text/reasoning starts and tool pending/running/completed/error boundaries,
as well as v1 part updates, without exposing their bodies. The
controlling AI attaches to the target in `run.json`, starts playback, and manages the remaining commands:

```sh
node scripts/ai-streaming.mjs start --control <run>/control.json
node scripts/ai-streaming.mjs status --control <run>/control.json
node scripts/ai-streaming.mjs snapshot --control <run>/control.json
node scripts/ai-streaming.mjs resume --control <run>/control.json
```

At a checkpoint, `playbackState` is `paused`. The editor remains interactive, and the server exposes only
events already delivered. `snapshot` saves the exact route, mounted-row geometry/text, scheduler position,
and a workbench screenshot. Use native input against the recorded target and record its effect, then
resume. `pause` also works during delivery when the AI notices something unexpected. The replay deadline
includes time spent paused, so use `--replay-timeout-ms` for a longer investigation.

Checkpoints preserve event ordering and exclude paused time from the playback clock. They deliberately
change the wall-clock cadence. Keep an uninterrupted run for flicker and performance evidence. A paused
busy indicator does not prove an action occurred during live streaming. Verify the effect through the
next resumed events and label the result `checkpointed replay`.

## Required diff scrolling coverage

Default AI/fuzzy and streaming runs must include the cases below in the isolated real VS Code host.
They are also required for targeted changes to file previews, deferred content, row measurement,
virtualization, or scroll ownership. Use retained playback for rendering cases; live tool execution
remains a separate requirement of AI-07 and ACT-07. The basic `runAi01` sequence alone does not cover
this matrix.

Prepare virtualized, varied-height history containing multiple multi-file diffs and repeated edits to
the same file. Include deferred details and enough history to completely unmount diff rows. Verify
those preconditions rather than substituting text-only history or a short transcript.

| Case | Required actions | Pass evidence |
| --- | --- | --- |
| DIF-01 | At physical bottom, toggle file diffs off/on repeatedly, both settled and during playback. Include details arriving after the initial summary has settled. | Every toggle/hydration frame reaches the new physical bottom without easing or removed-content reserve; bottom gap is at most 1 CSS px. Separate unrelated later stream growth from the toggle boundary. |
| DIF-02 | Repeat off/on while detached with a recorded painted marker. While details are pending, wheel away from bottom. | The same marker stays anchored during the setting change; subsequent hydration does not undo the gesture or restart bottom follow. |
| DIF-03 | With diffs off, then on, wheel up/down using small and large deltas across core, overscan, and full-unmount boundaries. Pause after each sequence. | Visible content follows native input without an additional settling jump, blank viewport, or alternating summary/diff heights. Record native deltas and shared-marker movement. |
| DIF-04 | With diffs off, then on, drag the native scrollbar slowly and quickly in both directions, to the top and back down. Hold the thumb for at least 350 ms before moving, then for 1 second at its destination; observe another second after release. Repeat with diffs on while edits/tools arrive. | Confirm actual thumb movement. No owner fights the held pointer, visibly reverses it, trembles at the destination, or snaps back after release. Record per-frame input responsiveness, including the long drag to top. |
| DIF-05 | Load and measure diffs, move them out of the core and fully out of the mounted range, then return while details reload. | Mounted overscan retains geometry. Unloaded content reserves exactly its previous measured height until hydration; a summary/placeholder never overwrites that exact measurement. Record row IDs, node identity, loaded/reserved heights, and remounts to detect eviction/refetch loops. |
| DIF-06 | Observe successive edits to several files and repeated edits to one file while bottom-following, wheel-detached, and holding the scrollbar. Toggle diffs during the sequence. | Edits remain ordered and appear once; no repeated entrance, collapsed/reappearing diff, stale height, escalating follow lag, or loss of direct-input ownership. Record actual update counts and gaps. |
| DIF-07 | Expand a scrollable diff, wheel inside it, then close it and resume outer scrolling. | Inner wheel movement stays local while it has range; expansion, focus, and closure do not leave a stale outer-scroll owner. |

For DIF-01 and DIF-05, include a deterministic delayed-response regression that outlasts the initial
settle window, at least 350 ms. For DIF-06, also exercise a deterministic burst of at least ten edit
updates within one second, including same-file replacement and multi-file growth. Keep synthetic
timing tests separate from editor playback/live evidence. Do not alter a retained capture's short
gaps or inject synthetic state into a live editor to claim the real-editor case passed.

For the isolated DIF-06 followed burst, pass the segment's `{ frames, events, dropped }` to
`scoreBurstFollow` in `scripts/ai-burst-follow.mjs`. Record its status alongside edit and hydration
checks. Sample through at least 700 ms after the last tool update. Check forward movement above
64 px of lag, reversals, arrival within 1 px in strictly under 700 ms and continued settlement.
Per-update peak gaps are diagnostics only. Report a window with no paint as `null` with zero
samples. Two updates can share a frame, and one height change can span several update windows.

Observe consecutive frames around each boundary, not just the final position. Pair screenshots with
clipping-aware geometry of the same painted marker. A `scrollTop` correction accompanied by equal
growth above a stationary marker is valid compensation, not input reversal. Height reservations must
match the measured row exactly; any visible drift tolerance must be stated in the ledger, no more
than 2 CSS px, and must not hide repeated oscillation or accumulating drift.

Record frame-gap distributions and maximums during wheel/drag input, gaps above 50 ms, long tasks,
mounted-row counts, and visible anchor motion. Sustained low frame rate or pauses during a drag are
failures even if the final destination is correct. A gap or long task above 100 ms requires a
same-capture reproduction and attribution before a performance pass. Preserve full metrics and mark
capture/export overhead separately; do not silently discard it or use a good average FPS to clear
height oscillation.

For detached diff-toggle attribution, verify mounted previews before Hide File Diffs and their removal
afterward. Include deferred summaries whose patch bodies are unloaded outside the mounted range. Trace
the first toggle as well as warm repeats; a settled snapshot with no mounted previews is not a valid
substitute for the original interaction. Inspect repeated mount/measurement and layout passes, not just
the longest JavaScript stack.

Put each DIF case and its settled/streaming, diffs-off/on, and execution-mode coverage in the ledger.
Missing deferred content, rapid edits, native thumb movement, or frame evidence leaves that case
`BLOCKED`, not passed. Continue the independent cases and use the normal bounded recovery workflow.
Retain a minimal reproduction and a deterministic regression for every confirmed failure.

## AI judgment beyond the script

Scenario steps are minimum coverage, not a prohibition on investigation. When the AI sees an unexpected
layout, stale label, focus loss, or suspicious metric, save the event count and stable identities first.
Add a bounded exploratory branch, record its inputs, and reproduce from the same capture and checkpoint.
Keep the original sequence and result. Useful discoveries should become retained captures or focused
regressions rather than another permanent prerequisite for every future run.

Treat heuristics as leads. For example, a Markdown text-length decrease alone does not establish a painted
disappearance. Review the same element's clipping-aware geometry and rendered frames around that event.
For the known host-level resize clipping reproduction and its plain-HTML control, see
[webview resize clipping](webview-resize-clipping.md).
Optional attachment forms that are absent do not block an otherwise complete AI-03 base scenario; report
those variations as untested. Explicitly requested attachment coverage still needs its own prepared case.

Reports must say what ran, what failed, and what could not run. A `BLOCKED` row is incomplete coverage,
not a demonstrated product defect. It cannot become a pass through a different backend or a settled
screenshot. Include the exact recovery attempted and continue all independent rows before finishing.

## Results and recommendations

Keep findings separate from coverage in every AI, fuzzy, streaming, and parity ledger and final response.
Lead with what the tested behavior showed, not whether every planned case ran:

- `PASS`: the exercised checks found no issues. Say "No issues found in tested cases", not "the full
  suite passed" unless all required applicable cases completed.
- `FAIL`: evidence establishes an issue, such as an observed invariant violation or a confirmed failed
  check. Missing prerequisites, unmet scenario gates, unavailable variations, controller deadlines, and
  unexecuted actions alone are not issues and must not make the overall result `FAIL`.
- `BLOCKED`: no relevant behavior could be verified. Say "Not verified" rather than claiming either a
  failure or that the behavior is OK.

Keep per-case `PASS`, `FAIL`, and `BLOCKED` verdicts. An incomplete case remains `BLOCKED`, even when
the run found no issues in other cases. A failed invariant makes that case `FAIL` even if later steps
could not run. Partial observations can be reported as OK only for the specific checks actually verified.
Suspicions without enough evidence remain investigation leads, not confirmed issues. A known root cause
is not required to report an evidenced failure.

Include a Markdown summary table in both the ledger and the final response, with these columns:

| Scope | Tested behavior | Issues found | All cases complete |
| --- | --- | --- | --- |
| Example: AI scenarios | OK in tested cases | None found | No, 5/8 complete; 3 blocked |
| Example: action checks | Has issues | 1 confirmed queue-order issue | Yes, 17/17 complete |
| Example: streaming | Not verified | Unknown, no checks verified | No, editor access unavailable |

Use actual scopes and counts, not these example values. "All cases complete" means every required
applicable case reached its preconditions and received a verified verdict; a completed failing case
still counts as complete. List omitted optional variations separately. Never count a dispatch, a
canonical-only outcome, or an unrelated automated check as completion of a required visual case.

For each issue, include severity, affected behavior, expected versus observed result, evidence or minimal
reproduction, and a concrete recommendation for what needs fixing and how to verify the fix. Identify
product/backend issues, test-controller problems, automated-check failures, and cleanup issues separately;
do not label a run-infrastructure issue as a Varro regression. If the cause is unknown, recommend the next
diagnostic or regression test instead of inventing a fix. Recommendations for blocked coverage belong
under follow-up verification, not product fixes. When no issues were found, say that no product fixes are
indicated by the tested cases and note any remaining verification. Link the detailed ledger.

## Clean up each run on every machine

Cleanup is part of the run, including retries, failed setup, stopped runs and work delegated to
another agent. Do it on the controller and **each** worker. Closing VS Code leaves its profile and
the replay workspace on disk.

1. Before launch, record the run ID, machine, initial worktree status, fixture revision, output
   directories and any newly created checkout, staging path or transfer ID. Give each attempt its
   own directory. Save `launch-intent.json`, `launch.json` and `run.json` as launches complete.
   Collect the same inventory from helpers before they finish.
2. Follow the [live cleanup contract](ai-fuzzy-verification.md#temporary-session-cleanup) for
   disposable sessions and verify fixture rollback. Check the **recorded** editor, server, watcher
   and dev-server identities and confirm exit and debugger shutdown. Stop only verified owned
   processes. If an owner is ambiguous or still running, preserve its files and report the blocker.
3. Save the ledger and requested deliverables locally. Retain the minimal evidence needed for review:
   the input or seed, failing and fixed boundaries, measurements, verdicts, and cleanup receipts.
   Verify the local copies before deleting worker copies. Keep paths in the ledger accurate. References
   to removed raw output are historical, not links to available evidence.
4. For each launch, match the profile's own `launch.json` against the saved launch metadata, including
   PID, birth identity, workspace and debug port. Check `hostCleanup.hostExited` and
   `hostCleanup.debugEndpointStopped` for replay. Remove the recorded temporary `profileRoot`
   (`vfz-…`) and, **only for read-only replay**, its generated `workspace` (`vstream-…`). Verify
   both are real directories immediately under that machine's temp root, not symlinks or junctions.
   Live launches often point `workspace` at `../opencode`: never delete that checkout.
5. Remove this run's isolated databases and settings, sandbox profiles, Playwright output, bulky
   traces, frame dumps, extracted packages, duplicate builds and scratch trees. Remove temporary
   worker checkouts only after verifying their recorded roots and contents. Release owned forwards,
   grants and staged transfers; delete only run-created, unshared artifacts. Do not remove shared
   caches, existing fixtures, production data, user files, or another run's evidence.
6. Recheck every recorded path, process and endpoint on its original machine. Check the fixture
   against its baseline again. Report removed counts, deliberately retained evidence and exact
   remaining paths or IDs with reasons, including on unreachable workers. A successful cleanup
   command alone is not verification.

Use recorded ownership, never a wildcard deletion of temp directories or an age-based sweep.
`artifacts:prune` does not clean the current run's OS temporary files or worker copies.

## Pruning old evidence

Run output accumulates quickly: isolated databases under `artifacts/ai-test-data/`, streaming runs under
`artifacts/ai-streaming/`, and adapter runs under `artifacts/opencode-adapters/`. To list what can go:

```sh
npm run artifacts:prune
```

This is a dry run. It keeps the newest 10 directories in each location and anything changed in the last
24 hours, and it never selects the directory named by `VARRO_AI_DATA_DIR`. Add `--apply` to delete, and
`--keep <n>` or `--min-age-hours <n>` to adjust. It does not touch `artifacts/ai-fuzzy/` ledgers,
`opencode-adapters/verified.json`, or any `tmp/` fixture.
