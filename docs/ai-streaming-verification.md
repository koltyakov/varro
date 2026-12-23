# AI streaming tests in VS Code

Start with the [controller workflow](ai-test-workflow.md). The controller handles launch, native input,
and recovery without asking the user to perform routine setup. Use its
[supervisor](ai-test-workflow.md#run-long-work-through-the-supervisor) for series of captures.

Use this playbook when the user asks to **Run streaming tests**, case-insensitively. This is a
separate extension of [AI/fuzzy testing](ai-fuzzy-verification.md), not an alias for its live-model
suite. It selects existing OpenCode responses and replays their output through the normal extension
transport in a disposable VS Code Extension Development Host. No model is called and no recorded
tool is executed.

A streaming case passes only after an AI watcher observes the actual editor during playback and reviews
the frame and timing evidence. The runner deliberately reports `NEEDS_AI_REVIEW`, even after successful
delivery and canonical transcript comparison. Missing editor access or incomplete required coverage
makes affected scenarios `BLOCKED`, not failed. Reserve overall `FAIL` for evidenced issues and follow
the [results and recommendations contract](ai-test-workflow.md#results-and-recommendations). Browser-harness
tests, host startup assertions, or a final screenshot cannot substitute for watching the stream.

## Performance captures

For an uninstrumented process-CPU baseline, launch `run` with `--observer off`.
While that isolated host is armed or running, use:

```sh
node scripts/ai-performance.mjs --control <run>/control.json --output <run>/idle.json --duration 10000 --scenario visible-idle
```

The report contains target-scoped main-thread counters, heap slope, DOM/listener
growth, and browser process CPU when Electron exposes it. Missing metrics remain
unavailable. Extension-host and OpenCode attribution is not inferred from process
names. Scenario labels describe controller actions, not automated navigation.
Use settled history for idle measurements; an unfinished assistant still renders
working animations even when no events arrive.

Add `--diagnostic true` for bounded attribution of callbacks scheduled after probe
installation and long-task collection. Existing timers are outside its coverage.
The probe restores scheduling functions when it stops. Compare repeated ordinary
runs of the same build/capture to calibrate variance before assigning budgets;
diagnostic timings include instrumentation overhead.

## Default scope

1. Record the tested commit, existing worktree changes, run seed, active-session status evidence, and source
   workspace. Do not discard unrelated changes. Read the message-list identity, clipping, and
   scroll-ownership rules in [Message List Virtualization](message-list-virtualization.md).
2. Run the preflight below, then prepare responses from three of the longest eligible histories in the requested
   workspace. Without an explicit source workspace, use the current project. Inspect coverage and
   selection reasons before launching the editor.
3. Run `STR-01` through `STR-04` with AI observation. Reuse a capture and seed when reproducing a
   failure. Each capture run has a fresh workspace/profile and stops its owned host before the next
   run. Do not start simultaneous hosts merely to parallelize scenarios.
4. Write `artifacts/ai-streaming/<run>/ledger.md` with the findings/coverage summary table at the top,
   scenario results, selection manifest, capture hashes, source IDs/model, observer identity, VS Code
   version, viewport, timing parameters, actions, failed boundaries, metrics, cleanup evidence, and
   recommended fixes or diagnostics for evidenced issues.

The default selection is a recommendation, not proof of scenario preconditions. If reasoning, edits,
large output, or enough visible history is missing, increase the selection count or ask for another
source scope. Do not silently claim unavailable content was exercised. Never generate new sessions
as a fallback without asking; that belongs to the live AI suite.

## Preflight

```sh
npm run build
node --test scripts/ai-streaming-selection.test.mjs scripts/ai-streaming-server.test.mjs scripts/ai-streaming.test.mjs scripts/ai-session-playback.test.mjs scripts/vscode-launch-process.test.mjs
npm run test -- src/webview/lib/streaming-pipeline.fuzz.test.ts
npm run test:e2e -- e2e/tests/scroll-streaming.spec.ts e2e/tests/scroll-tool-flicker.spec.ts e2e/tests/performance.spec.ts
```

Run the focused script command and the streaming unit/E2E suites for an unqualified request. Record
any scope reduction. After code changes also run the repository lint and type-check requirements.
Script tests use generated data; normal test discovery never reads the user's session database.

When changing the editor controller, run `npm run build && node scripts/ai-streaming-smoke.mjs` as well. It checks the real VS Code
launch, checkpoint delivery, snapshots, and cleanup using generated data without model calls.

## Select history

```sh
node scripts/ai-streaming.mjs prepare \
  --source "$HOME/.local/share/opencode/opencode.db" \
  --directory "$PWD" \
  --seed <seed> \
  --count 3 \
  --output artifacts/ai-streaming/<run>/selection
```

No session ID is required. Omit `--source-session` to select distinct sessions by descending total
persisted message count, with session ID breaking length ties. Use `--source-session <id>` to restrict
the source to one session; it still yields at most one response. `--controller-session <id>` is an
optional additional exclusion, never a substitute for automatic activity checks.

Before opening SQLite, the runner reads `GET /session/status?directory=...` from the source workspace's
known OpenCode server. It discovers loopback listeners belonging to `OPENCODE_PID` with `lsof -nP`
and requires exactly one valid status endpoint. IPv6 loopback listeners retain their `[::1]` address.
Before requesting status, it resolves the source database's real path and uses `lsof -a -p <pid>`
with that file selector to verify the listener owner has the database open. This checks OS file
identity, not stored-session recency or an empty status response. The manifest records the PID,
canonical database path, and association method. These checks do not read database contents.
These `lsof` checks apply on macOS/Linux. On Windows, discovery reads `netstat.exe -ano` for
`OPENCODE_PID` listeners and the shared native listener-only TCP-table helper for an explicit URL.
Database ownership uses the read-only Restart Manager resource query.
If discovery is unavailable or ambiguous, supply `--server-url http://127.0.0.1:<port>` or
`--server-url 'http://[::1]:<port>'`. Explicit URLs require a numeric loopback address and exactly one
listener owner, discovered by port and address; that PID must also hold the source database open.
An authenticated source server returns HTTP 401 until `OPENCODE_SERVER_PASSWORD` (and
`OPENCODE_SERVER_USERNAME` when it is not `opencode`) is exported for `prepare`. A Varro-managed server
keeps these in its private `.credentials` companion ([server ownership](server-ownership.md)); ask the
user before reading it, and otherwise use retained captures. There is no operator-assertion bypass. Missing `lsof` on macOS/Linux, inaccessible process metadata, an unheld
database, or ambiguous ownership blocks preparation before SQLite opens. Status failures also block preparation;
no fallback treats completed stored history as proof of inactivity. Busy and retry sessions are
excluded automatically, including a controller whose latest persisted response is already complete.
Status is a point-in-time check, not a lock or proof that another server has no activity. If other
servers serve the same source workspace, resolve that scope before preparing.

Directory matching is exact and does not include child or unrelated projects. The selector opens
SQLite read-only, ranks at most 500 sessions, and examines at most 50 recent assistant responses per
session. It checks for incomplete assistant messages across each entire session and excludes those
sessions, plus responses without a same-session user parent. Scan limits and truncation are recorded;
the longest-history claim applies only to eligible histories within these bounds.

Eligibility also checks the response, its user parent, and the exact imported baseline for recursive
`sessionID`/`sessionId` references to another session, including completed task metadata. These
responses are rejected as `foreign-session-reference` before choosing the longest eligible subset.
Historical prose that mentions another session is preserved. The replay server independently rejects
foreign routing in supplied captures; preparation does not rewrite existing captures or source data.

Session-level `parentID` and `fork` ancestry are detached when replay creates its isolated session.
They are not event destinations. Foreign `sessionID`/`sessionId` references inside message parts,
tool metadata, and event payloads still reject the capture.

Retained native v2 captures can replay prompt admission/promotion, synthetic context, steps,
text/reasoning, and tool input/running/progress/completion events directly. The native wire order and
offsets are retained; normal short-gap/long-wait scheduling still applies. The replay server projects
partial REST history as events arrive, so pause, reconnect, and pagination cannot expose future tool
output or text. Recorded terminal snapshots supply projection-only fields at their terminal event,
with content and ordering validation. Unknown native event families fail before listening rather than
being dropped. A `HISTORY` reconstruction remains an estimated-timing input, not a native recording.

The longest `--count` eligible sessions form the subset first. Selection then greedily adds weighted
response coverage within that subset for reasoning, text, tools, edits, large output, Markdown,
and baseline history above 50 messages, choosing one response per session. Seeded hashes break
response ties; richer responses in shorter sessions cannot displace the longest subset. The AI reviews these reasons and
checks that selected content actually exercises the requested UI. Stored message counts alone do not
prove more than 50 rendered rows, because Varro can group or hide rows.

The output contains `manifest.json`, a local `playback.db`, and `capture-<id>.json` files. The manifest
records selected/rejected IDs, coverage gaps, scan truncation, hashes, provenance, and durations.
Output files are created exclusively and are not overwritten. A shortfall or empty selection needs
explicit resolution before the suite can pass.

Historical imports contain one assistant message plus its user parent and up to 120 preceding
messages. They do not reconstruct an entire multi-message agent turn. Text/reasoning cadence is estimated
over valid persisted part start/end times, falling back to database creation/update times. Adaptive,
nonempty chunks preserve the full span with gaps at most 250 ms when text length and the 4,096-chunk
limit allow it. Sparse text or extreme spans can still have gaps compressed by the scheduler; no empty
deltas pad idle time into streaming. Without a trustworthy span, the estimate uses 32 ms spacing,
shortened when needed to finish by the next part or message completion. Tool transitions retain
pending/running/completed states and persisted timing. Long idle CLI/subagent waits are capped at
1,500 ms without globally speeding up concurrent streams. Existing captures are never rewritten;
prepare a new selection or reimport to use this timing. Command output may arrive as a single
terminal snapshot. These captures are labeled `HISTORY`, not exact live SSE recordings. Retained
live capture JSON in the same format can also be passed to `run` when exact delivered-event order
matters. Unsupported events or foreign child-session routing fail before playback.

Captures contain real prompts, outputs, and source snippets. Keep them in ignored local artifacts,
review for secrets before sharing, and do not upload them to an external watcher without permission.
Replay reads use unauthenticated loopback HTTP. Run only on a trusted local machine; artifact
permissions and the control token do not prevent another local process from reading the replay API.

## Launch and watch

Run one selected capture in a long-running terminal task. Build first; `run` does not build for you.
Owned-process cleanup verifies host birth time and argv before signaling: macOS/Linux use `ps`, and
Windows reads PowerShell `Win32_Process` creation time and command line.

```sh
node scripts/ai-streaming.mjs run \
  --capture artifacts/ai-streaming/<run>/selection/capture-1.json \
  --output artifacts/ai-streaming/<run>/str-01 \
  --short-gap-ms 250 --max-gap-ms 1500
```

The controller creates a disposable workspace and isolated profile, binds a loopback replay server,
and starts the real VS Code launcher. Bootstrap exposes an inert replay provider so onboarding does
not hide the transcript. All model, tool, edit, abort, delete, and other HTTP mutations are rejected.
Source session IDs are remapped; source sessions and source databases are never changed.
The launcher verifies the read-only replay endpoint before starting VS Code, pins all extension
transport traffic to that origin, and isolates OpenCode CLI data/config/state/cache paths. It must
fail rather than fall back to a production server. Neither test startup nor permission recovery may
change production session metadata. Only an explicit user request for those production changes
authorizes a separate repair or migration; a streaming-test request does not.

The command prints a private `control.json` path immediately and reports `phase: armed` after it has
opened the replay session in the exact Varro sidebar. The run's `run.json` identifies the host,
debugging endpoint, inner frame, session route, workspace, and profile. Use only those targets for
inspection and native input. An absent or ambiguous target is a failure, not permission to use the
production editor or a browser preview.

Attach the AI watcher before issuing `start`. The controlling AI can watch directly. If separate
watchers are available, assign one to streaming correctness and one to performance evidence; share
the exact target and planned actions. Only one controller sends input. The CLI does not spawn a model
or automatically award an AI verdict.

```sh
node scripts/ai-streaming.mjs status --control artifacts/ai-streaming/<run>/str-01/control.json
node scripts/ai-streaming.mjs start --control artifacts/ai-streaming/<run>/str-01/control.json
```

Start/status/stop requests authenticate with a token in the owner-readable control file. Defaults are
90 seconds for setup, five minutes for watcher attachment, and ten minutes for playback. Override with
`--setup-timeout-ms`, `--start-timeout-ms`, or `--replay-timeout-ms`. Start is single-use. If a watcher
misses a boundary, run a fresh copy rather than resetting state while the stream is active.

Stop only the owned run when needed:

```sh
node scripts/ai-streaming.mjs stop --control artifacts/ai-streaming/<run>/str-01/control.json
```

If editor automation is unavailable, attempt the real launcher and inspect diagnostics, then ask
whether the user wants to enable automation, perform the specified native actions while the AI
observes, or stop with affected cases `BLOCKED` and coverage incomplete. Do not leave a host waiting
indefinitely.

### Checkpointed interaction and AI investigation

Inspect a selected or automatically retained live capture before launching:

```sh
node scripts/ai-streaming.mjs inspect --capture <capture.json>
```

The output lists part creation, tool-state transitions, status changes, and diff boundaries with exact
`afterEvents` counts. It includes timing and identities, without printing tool output. Use those counts
to stop at repeatable states:

```sh
node scripts/ai-streaming.mjs run --capture <capture.json> --output <new-output> --checkpoints 12,34
node scripts/ai-streaming.mjs start --control <new-output>/control.json
node scripts/ai-streaming.mjs status --control <new-output>/control.json
node scripts/ai-streaming.mjs snapshot --control <new-output>/control.json
node scripts/ai-streaming.mjs resume --control <new-output>/control.json
```

Counts must be increasing, unique, and between zero and the capture's event count. Zero pauses before
delivery; the final count pauses after the last event and before host cleanup. Check `playbackState` for
`paused`. A checkpoint freezes event delivery, not the editor. Use native inputs to establish the next
interaction, then resume and observe its response to the remaining events. `pause` can also interrupt a
running replay when the AI notices an unexpected behavior. Each resume preserves the remaining source
gap rather than delivering overdue events in a burst.

`snapshot` works while armed, running, or paused. It writes owner-readable `snapshot-N.json` and a
workbench PNG containing route, scheduler position, mounted-row text/rectangles, and transcript geometry.
DOM rectangles are inspection evidence, not a clipping-aware visibility oracle. Read the screenshot
and relevant frame evidence too. The control log and server result retain pauses and event counts so
an exploratory branch can become a repeatable action sequence.

The replay deadline includes paused time. Increase `--replay-timeout-ms` for a planned investigation;
stop and cleanup still work while paused. The runner continues to return `NEEDS_AI_REVIEW`.

Keep checkpointed interaction results separate from uninterrupted timing/performance results. Pausing
changes wall-clock cadence and gives animations time to settle. A checkpointed run cannot clear a
flicker or latency failure from continuous playback, and frozen busy state is not live-model coverage.
Use both runs when a required interaction window is too short for the AI to target reliably.

## Timing contract

Gaps of 250 ms or less keep their source spacing. Longer gaps are capped at 1,500 ms, never increased.
Thus 32 ms stays 32 ms, 300 ms stays 300 ms, and a 30-second idle wait becomes 1,500 ms. Both limits are
configurable, with `0 <= short-gap-ms <= max-gap-ms`. Keep the cap well above the transcript's
600 ms Thinking reappearance delay. The former 500 ms cap shortened or hid Thinking after completed
tools and text; a replayed wait must show the Thinking row a live wait shows, so watch for it. Events retain their order and zero-gap bursts.
Payload timestamps remain historical and are not rewritten into a fabricated model duration.

The server schedules against cumulative monotonic deadlines, not one AI/tool call per event. It
records scheduled and actual emission times plus lateness. OS scheduling and the extension's normal
batching can affect observed delivery. A compressed replay tests rendering under that schedule, not
original model latency or exact raw-SSE cadence. Do not equate wall-clock speedup with a UI performance
improvement. Re-run with the same capture hash, timings, host dimensions, and actions for comparison.
Zero-gap bursts yield in bounded batches so cancellation remains responsive. A subscriber with more
than 8 MiB of queued output fails explicitly rather than growing an unbounded buffer.

## Scenarios and oracles

| ID | Required content and actions | Watch for |
| --- | --- | --- |
| `STR-01` | Text/Markdown and reasoning. Start at latest, observe uninterrupted output through settlement. | Missing or duplicate chunks, transient disappearance, incorrect Markdown transitions, bottom-follow oscillation, stale busy/Worked state. |
| `STR-02` | Tool-heavy response with an edit and retained disclosure. Observe pending/running/completed transitions; expand a disclosure and recorded inline diff when available. | Duplicate activity, order swaps, one-frame collapse/reappearance, incomplete command output, tool-to-text transition jumps. |
| `STR-03` | Large output with verified virtualized history. Record a painted marker, detach using native wheel input during playback, resize, then return to latest. | Lost anchor, blank viewport, unbounded row mounts, freezes, input reversal, or follow resuming without user intent. |
| `STR-04` | Edit-heavy virtualized history. Complete [DIF-01 through DIF-07](ai-test-workflow.md#required-diff-scrolling-coverage): diffs off/on, delayed hydration, wheel and held-thumb scrolling including top, full remounts, rapid successive edits, and nested diff scrolling. | Animated toggle positioning, loss of exact placeholder height, eviction/refetch loops, trembling or low-frame-rate thumb movement, release snapback, and edit bursts overriding direct input. |

Select enough edit history to meet STR-04's content and timing preconditions. Its off/on and settled/
streaming variations require separate evidence; record unavailable variations as blocked. Keep the
deterministic delayed-response and rapid-burst regressions required by the shared matrix as additional
coverage, not substitutes for observing the real editor.

Record native actions and their playback-relative offsets before performing them. Never use DOM
mutation, `.click()`, or assigned `scrollTop` as substitutes for input. When stream duration is too
short to reach a required action, select a longer capture or increase the long-gap cap and record it.
Short gaps still retain their timing. Do not complete active-stream actions after settlement and count
them as streaming coverage.

Use consecutive frame observation around reasoning, tool completion, diff expansion, and final-text
boundaries. Follow the clipping-aware painted-element rules in the AI/fuzzy playbook. A stable final
DOM does not excuse an intermediate flash. The built-in observer records mounted-row duplicates,
frame gaps above 50 ms, hidden frames, and long tasks when Chromium supports them. It is not a complete
painted-visibility, anchor, or flicker oracle. Inspect those visually and with read-only geometry.

`server-result.json` compares the in-memory server transcript with the expected capture and records
emission timing. It does not prove the client received or rendered every event. The watcher must
verify the final visible response and activity against the expected content, plus stream settlement.
`observer.json` contains frame evidence. Missing/hidden observation, zero sampled frames, truncated
samples, target loss, or unsupported long-task instrumentation must be reported, not silently ignored.

For performance, record the maximum frame gap, gaps over 50 ms, long-task count/duration, scheduler
lateness, and visible input responsiveness. A gap above 100 ms or a long task above 100 ms requires a
same-capture reproduction and attribution to rendering, host load, or instrumentation before a pass.
Report measured values even when below those investigation thresholds. Do not call a synthetic or
single short-response run a long-session performance pass.

## Evidence and cleanup

The controller records launcher logs, launch metadata, the route, observer output, server result, and
cleanup errors. It handles stop requests, interruptions, setup deadlines, and playback deadlines. It
checks the owned host's process identity before signaling, waits for exit, and verifies the debug
port is closed. `launch-intent.json` records recovery identifiers before launch handoff. If an
interrupted launch cannot be resolved to a host, cleanup is reported as unverified, not successful.
Control endpoints close when the run ends; inspect artifact files afterward.
The runner leaves workspaces and profiles on disk for diagnosis. After saving the evidence, follow
[per-machine cleanup](ai-test-workflow.md#clean-up-each-run-on-every-machine) for every attempt.
Never abort/delete a source or controller session, and never bulk-kill VS Code processes.

Before the final report, verify every launched host stopped and every run reached a terminal state.
Any cleanup error must be prominent, with exact remaining IDs/paths. Write watcher verdicts separately
from the runner's `NEEDS_AI_REVIEW`. Lead the ledger and final response with the tested behavior outcome
and the required Markdown table with `Issues found` and `All cases complete` columns. Include recommended
fixes or next diagnostics and verification for each evidenced issue, then list passes, blocked coverage,
timing provenance, and artifact paths. Incomplete coverage alone is not a failure.
