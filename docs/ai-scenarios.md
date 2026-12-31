# Editor verification scenarios

Choose the [suite](ai-test-workflow.md#choose-the-suite) and follow the
[controller order](ai-test-workflow.md#controller-loop), including cold starts and clean fixtures.
For live work read [setup and model authorization](ai-fuzzy-verification.md#trigger-contract)
and the [input recipes](ai-fuzzy-verification.md#transcript-recipes). Use the selected route
in every example. Check [extended cases](#extended-scenarios) for additional coverage.
[Live actions](ai-action-matrix.md) and [streaming replay](ai-streaming-verification.md)
have separate evidence requirements. Apply the [failure criteria](ai-fuzzy-verification.md#failure-oracle)
and [cleanup procedure](ai-test-workflow.md#clean-up-each-run-on-every-machine) on every run.
Use [seeded choices and native input](ai-fuzzy-verification.md#reproducible-fuzzing)
and [frame-level observation](ai-fuzzy-verification.md#frame-level-flicker-observation).

## Standard Scenarios

Run `AI-01` through `AI-08` for the default trigger. Start each scenario from its stated precondition,
record every fuzzy choice, and preserve the first failing sequence without improvising around it.
Also complete [required diff scrolling coverage](#required-diff-scrolling-coverage),
`DIF-01` through `DIF-07`. Use retained editor playback for those rendering checks when the live
interaction window is too short; report playback separately from the live AI-07/08 verdicts.

### AI-01 Virtual Range And Height Bootstrap

Precondition: a completed 32-turn varied-height session, opened at the latest message.

1. Confirm the latest response and its `END-<number>` marker are painted.
2. Slowly wheel upward for 20 seeded steps, pause, then wheel downward for 20 seeded steps.
3. Drag the native scrollbar to approximately 25%, 75%, and 50% in that order.
4. Hold `Alt` or `Option` to expose prompt numbers and verify their ordering at each location.
5. Return to the bottom with the visible jump-to-latest control when available.

Repeat wheel and held-thumb checks with diffs off and on, including full drags to the top,
return through unloaded rows and frame-level responsiveness. If the initial history has no
diffs, perform and record this required repeat under DIF-03 through DIF-05. Score the AI-01
base sequence separately; the three fractional drags alone cannot satisfy DIF.

Pass invariants:

- The viewport is never blank and the scrollbar thumb does not collapse or grow discontinuously.
- Rows do not overlap, duplicate, reorder, or leave persistent empty gaps.
- A marker under observation moves only with the requested gesture; it does not jump again while
  settling.
- Prompt numbers increase toward the latest turn and do not change for the same marker.
- The latest marker is reachable and fully painted.

### AI-02 Height Reflow And Invalidations

Precondition: the same session, detached near the middle with a marker at a recorded viewport offset.

1. Resize the sidebar through the seeded width sequence, including `360` and `720` CSS pixels.
2. Toggle the VS Code bottom panel and primary sidebar twice.
3. Change VS Code zoom out one step, back to the original zoom, then in one step and back.
4. Toggle `/thinking`, expand a Thinking or Explored disclosure, and toggle inline file previews if
   those controls are present.
5. Scroll one viewport down using `PageDown`, then resize once more while settling.

Pass invariants:

- The recorded marker remains visually fixed during reflow until direct movement requests a new
  destination.
- The recorded marker must be the same painted element before and after reflow. Movement of a row box
  is not a failure when wrapping above the actual visible anchor changes that row's geometry while the
  observed anchor element remains fixed.
- Wrapped text, code, tables, diffs, and tool cards are neither clipped nor overlapped.
- No stale blank row appears after changing a setting that alters offscreen heights.
- Native `PageDown` reaches a new destination and a later resize does not undo it.
- Mounted content remains responsive; no multi-second freeze or full transcript flash is visible.

### AI-03 Sticky Prompt Selection And Navigation

Precondition: at least three marked prompts followed by tall answers. Include one normal text prompt
and, when available, prompts containing an image, editor context, and terminal selection.

1. Place the source prompt just above the viewport and confirm its sticky preview appears.
2. Slowly approach the next prompt with small seeded upward and downward wheel deltas.
3. Verify the sticky yields before touching or covering the next real prompt.
4. Click the sticky preview and observe the entire settling period.
5. Click the aligned real card to enter inline editing, then use a nested attachment or tool scroller.
6. Repeat for each available attachment kind.

Pass invariants:

- Sticky text and attachment metadata belong to the same marked source prompt.
- The overlay never covers the next prompt and does not flicker between prompt identities.
- Clicking aligns the real user card to the sticky gap, not an attachment summary or estimated row.
- The target remains fixed after settling; clicking it transfers ownership to editing without a second
  navigation jump.
- Wheel input in a nested destination scroller cancels sticky settling without stealing outer scroll
  when the nested scroller can consume it.

### AI-04 Navigate By Prompt Number

Precondition: the long session has complete prompt-number history.

1. Hold `Alt` or `Option` until absolute prompt badges appear.
2. Record three target numbers selected by seed: one near the beginning, one near the middle, and one
   in the newest window.
3. If the conversation-turn navigation controls are hidden at the baseline narrow width, widen the same
   tracked sidebar until they appear (currently at least `1100` CSS pixels). Keep the same surface,
   `viewId`, and session route, and record both widths.
4. Use the visible prompt-number navigation behavior to visit each target, including an unloaded old
   target when the UI offers it.
5. During one settle, click or wheel at the destination to cancel programmatic ownership.
6. Navigate back to the newest selected prompt, then restore the baseline narrow width.

Pass invariants:

- Every target resolves to the prompt with the matching stable marker and badge.
- Loading remains visibly associated with the requested target and cannot be cleared by an obsolete
  request.
- Final alignment is to the real prompt card and remains stable for two seconds.
- User input cancels settling immediately and is not reversed by a later frame.

If the current UI exposes prompt numbers but no direct numbered navigation action at any supported
width, mark the direct navigation step `BLOCKED`, verify badge stability and sticky click navigation,
and record the missing interaction rather than inventing one. Do not mark the step blocked only because
responsive layout hides the controls at the baseline narrow width.

### AI-05 Cold Scroll To Real Top

**First reveal and window reload.** Before the wheel traversal, run this companion in its own
disposable Extension Development Host on every target, with the current build:

```sh
node scripts/ai-fuzzy-cold-open.mjs artifacts/ai-fuzzy/<seed>/cold-open-<attempt>
```

It replays a busy 502-message turn whose newest page collapses to less than one viewport. It delays
older pages by 390 ms, observes before opening the chat, runs **Developer: Reload Window**, and
attaches to the recreated sidebar before releasing its history. No model call or production database
is involved. Review both screenshots and the frame series in `open.json` and `reload.json`. Record
the first visible frame, page sizes, maximum gap, missing replies, reply-bottom drift and final sticky
prompt separately for each trial. Require a filled viewport at reveal, no clipped or missing latest
reply, gap at most 1 CSS px, drift at most 2 CSS px and the original sticky prompt without input.
A correct final position alone cannot pass. Mark a missing precondition or unobserved first frame
`BLOCKED`. A visible intermediate jump is `FAIL` even if the view recovers. Continue the live
traversal independently.

**Cold wheel traversal.**

Precondition: a prepared session with more than 200 messages. The target Extension Development Host
has just started, and this session has not been opened in that host run.

1. Begin direct observation before opening the session. Watch the latest message from the first
   visible frame until history settles, without scrolling upward.
2. Use only desktop pixel-wheel events between 32 and 96 pixels upward.
   OS mouse automation or CDP mouse-wheel dispatch to the exact Varro webview is valid; touch events and
   direct scroll-position mutation are not.
3. At each history boundary, keep one marked row under observation through loading and insertion.
4. Continue through every boundary until the real first prompt and history-start state are visible.
5. Scroll down one viewport, close the session, and reopen it to verify the loaded history remains
   coherent. To repeat the first cold boundary, use a second fresh host or an untouched prepared fork
   with the same action seed; the same webview runtime intentionally caches loaded history.

Pass invariants:

- The observed marker preserves its viewport position while older pages prepend. A scrollbar
  coordinate change by itself is allowed.
- Every request boundary makes progress without requiring a scroll away and back.
- No blank viewport, stale placeholder, full-list flash, repeated page, or skipped marker appears.
- The first prompt is reachable and the history banner disappears at the true beginning.
- The replay follows the same marker order, even if response latency differs.

### AI-06 Controlled Streaming And Bottom Follow

Precondition: the 32-turn session is at the bottom.

1. Send the [controlled text stream](ai-fuzzy-verification.md#controlled-text-stream).
   Record any model variation. Make no input for the first 20 visible sections.
2. Wheel upward beyond one viewport while the model is still streaming and record a visible marker
   offset.
3. Wait for 10 more sections, then scroll slowly farther upward.
4. Return near the bottom with downward wheel input, then use jump-to-latest if shown.
5. While pinned, send one small downward wheel tick and let the stream complete.

Pass invariants:

- Before detachment, the latest streamed content remains visible without oscillation.
- After upward input, streaming below the viewport does not move the recorded marker.
- Programmatic follow never reverses an upward user gesture on a later frame.
- Genuine downward movement near the bottom re-engages follow; zero-delta or layout-only movement does
  not.
- The final `VFZ-STREAM-END` marker is reachable and the trailing Thinking/Worked area does not double
  mount or leave a permanent gap.
- No streamed paragraph, code block, table, Thinking block, status label, or trailing summary disappears,
  reappears, swaps order, or flashes in a different projection for even one sampled frame.

### AI-07 Activity, Tools, And Sticky Streaming

Precondition: the Extension Development Host workspace is the clean `../opencode` fixture, the session
is virtualized, and the latest user prompt can become sticky. The live turn must produce real reasoning,
tool activity, a file edit, and a retained disclosure. A scrollable active tray is optional because
models may serialize otherwise independent tool calls. AI-16 owns required live nested-scroller
stress. The deterministic layout suite always verifies native-style nested-to-outer wheel ownership.

1. Send the [tool and activity recipe](ai-fuzzy-verification.md#tool-and-activity-stream). Record the clean fixture baseline
   and every changed path before timed interaction continues.
2. Keep the source prompt just above the viewport while reasoning text and tool cards appear.
3. Expand an activity disclosure when available and wheel the outer transcript. If the active tray has
   real scroll range, also verify nested-to-outer wheel ownership before continuing.
4. Let at least two tool operations complete while detached from the bottom.
5. Return to the bottom before the final tool completes and observe the transition into Explored or
   Worked.

AI-07 uses the existing binary utility tests. After the focused edit and diff review, the model checks
search, lower-bound insertion and their composition in separate shell calls. Each check covers the
same bounded set of sorted inputs, including duplicates and out-of-range keys. Keep these checks
inline and out of the fixture's regular suite. A completed shell part with a nonzero exit does
not count as a successful detached operation. Short diff and test commands can complete between
samples. Do not pad commands with sleeps, repeated work or artificial delays.

Retain edit-heavy output for DIF-01 through DIF-07. Verify rapid edit arrivals, delayed detail hydration,
and wheel/held-scrollbar ownership through that playback even when the live model does not produce a
long enough burst. A settled replay or synthetic burst cannot establish a live active-stream action.

After verifying the native upward wheel, the controller checks detachment using the measured distance
from the bottom. Jump-to-latest visibility is not a follow-state indicator: the button intentionally
hides near the bottom. Return uses that button when available, otherwise native `End` on the
transcript. A dispatched input counts only after measurements confirm the bottom was reached while
a tool was still running. The action record includes the attempted inputs even when return fails.

Tool completion does not end scroll observation. Continue measuring until the viewport reaches the
bottom or the scenario deadline expires. After two detached completions, require the same tool part
to remain running across at least 100 ms of consecutive samples before dispatch. Reset the window
on a gap or part change. If the deadline catches a still-running but unconfirmed candidate, record
`no-stable-tool-before-dispatch` and retry within budget. If no tool remains after the wait
for another running tool, record `no-running-tool-before-dispatch` with no inputs. If the stream ends
with fewer than two completions while still detached, record `settledWhileDetached`. Retry either
outcome or `active-window-ended` with a fresh turn within the prompt budget. For a dispatched return, record
`reached-while-active`, `active-window-ended`, or `bottom-not-reached`, including the first sample where
the running-tool window ended. Only `reached-while-active` satisfies live coverage.
`active-window-ended` means the timing precondition was exhausted,
not that scrolling is broken; it must not be reported as a product scrolling failure or used to
unlock AI-08. Smooth return can legitimately outlast a short tool call.

Pass invariants:

- The sticky prompt remains the same marked prompt throughout unrelated activity height changes.
- Active items do not duplicate, disappear before completion, or replay entrance animation after a
  virtual remount.
- When a scrollable active tray occurs, nested wheel movement stays local while possible and outer
  movement immediately takes ownership when requested.
- A detached visible marker remains fixed through completion and grouping.
- At the bottom, disappearing activity space is replaced without a one-frame jump and releases after
  streamed content consumes it.
- Thinking, active items, completed items, file cards, diffs, Explored, Worked, and final text never
  disappear and reappear, render twice, swap order, or flash through a stale intermediate projection.
- Every run-created OpenCode edit appears in the expected file/diff UI and remains stable while tool
  completion and response text stream around it.

### AI-08 Seeded Mixed-Ownership Fuzz

After a held drag to bottom, newly revealed output can take several seconds to follow. The controller
allows two seconds without a new best gap at least 2 CSS px closer to bottom, capped at 30 seconds
total. Arrival still requires a held thumb, visible rows and the original bottom tolerance.

Precondition: an active realistic repository stream in a virtualized session with at
least one file edit and one expandable disclosure.
AI-08 establishes these gates independently. It can start from the clean recorded baseline or reuse
edits whose commit, status, exact changed paths, and content hash equal the latest fixture exit evidence.
An AI-07 timing miss does not block it. Unknown edits or a changed commit still block fixture reuse.

AI-08 starts with inline diffs enabled, so its first planned visibility transition hides them and its
second shows them. Setup distinguishes the exclusive Show/Hide command state from mounted previews;
an already-enabled setting with no mounted diff is not an unavailable-command failure. The action
oracle still requires an actual preview visibility transition for both timed toggles. The command
reaches the webview through the extension, and Show must also mount previews, so the controller polls
for the expected state every 50 ms for up to 1.5 seconds and judges the first matching sample. A single
snapshot 34 ms after the command missed transitions that landed at about 100 ms. Each toggle records
mounted standalone edit cards, inline previews, and edits folded into Explored or the active tray, and
classifies a miss as a precondition, controller timing, or a candidate product defect.
`DiffView` shows Expand changes only for previews longer than its collapsed line count, so the AI-08
prompt asks for at least one edit of ten or more contiguous lines in a single file. Native composer
sends select all and verify the replacement text before Enter, rather than appending to a restored draft.

Generate and record all 50 seeded actions before starting the stream. Reserve an early position for the
session switch so the model cannot normally finish before that action.
Perform exactly those 50 actions and ensure the sequence contains at least one of every category:

- upward and downward wheel input
- `PageDown`, `Space`, and `Shift+Space` on the transcript
- the same keys while the composer is focused; settled inline-edit coverage belongs to AI-03 and AI-10
- sidebar width resize
- disclosure expansion and collapse
- file-card and diff expansion, focus, and collapse
- file-diff visibility toggles at bottom and while detached
- a held native scrollbar drag during edit/tool arrivals
- sticky click or jump-to-latest
- session switch away and back
- outer transcript movement after disclosure interaction

An unavailable or mis-targeted action does not count toward the 50. If the model settles before every required active-stream
action, restart the scenario with the same seed and a fresh realistic stream rather than completing the
sequence against settled content.

Scope disclosure, diff, file-card, and activity actions to message IDs, part IDs, and render keys from
the current marked turn. Count an action only after its pre/post samples prove the intended effect, such
as changed expansion state, correct focus owner, transcript movement, or measured
width. A successfully dispatched mouse or key event is not an executed action by itself.

For transcript keys and wheels, compare hit-tested Markdown blocks within the same message before
input, after dispatch and at settle. Match unique text prefixes so repeated lines cannot substitute
for one another. A collapsing activity tray can move the row origin while its prose stays within
2 CSS px. Use row positions when no paragraph matches, including for older captures. Conflicting
directions do not verify a move. Check the 1 CSS px physical bottom gap separately.

Pass invariants:

- The transcript-scrolling keys move the transcript only when focus is outside editable controls.
- No prior owner later reverses the most recent direct user destination.
- Session switching never mixes messages, sticky previews, loading states, or streaming status.
- Focus remains usable and the composer accepts input after the sequence.
- The viewport has painted rows at all times and returns to a coherent latest state.
- No content form flickers during the sequence, including Thinking, todo updates, activity trays,
  inline edits, changed-file summaries, diffs, command output, streamed prose, and Worked state.

On failure, stop the random sequence. Save the exact action prefix, then replay only that prefix from
the scenario precondition with the same seed. Use delta debugging: remove contiguous halves of the
prefix until removing any remaining action makes the failure disappear.

## Extended Scenarios

Run these when the changed area, observed behavior, or user request calls for them.

| ID | Scenario | Required when |
| --- | --- | --- |
| `AI-09` | Async image load and remount | Attachments, row measurement, image preview, or sticky image behavior changed |
| `AI-10` | Inline edit, delete, and replacement | Inline editing, optimistic messages, append transitions, or navigation ownership changed |
| `AI-11` | Diff toggling, deferred remounts, rapid edits, wheel/held-thumb scrolling, and editor focus; complete DIF-01 through DIF-07 | File changes, diff previews, deferred content, row measurement, virtualization, disclosure anchoring, or bottom follow changed; shared DIF coverage is also required in default runs |
| `AI-12` | Thinking visibility while offscreen | Thinking, activity grouping, settings invalidation, or width batching changed |
| `AI-13` | Parent/child agent streaming during history prepend | Subagents, session reconciliation, pagination, or attention state changed |
| `AI-14` | Theme, font, high contrast, and DPI reflow | Typography, CSS, icons, scrollbar geometry, or VS Code theme integration changed |
| `AI-15` | Abort, reconnect, and reload during streaming | Transport, abort, persistence, server lifecycle, or busy state changed |
| `AI-16` | Huge code, table, terminal, and nested scrollers | Markdown, tool cards, terminal attachments, or wheel ownership changed |
| `AI-17` | Duplicate delivery during send and streaming | Webview bridge startup, listener lifecycle, optimistic messages, or event delivery changed |
| `AI-18` | Multi-webview editor tabs and queue ownership | Editor chat tabs, cross-webview state, queue ownership, title routing, or inline-file settings changed |
| `AI-19` | Permission and queued-edit lifecycle | Permission modes, manual steering, editor hide/reveal, queued editing, or ownership transfer changed |

For each extended scenario, combine the named mutation with `AI-02` reflow, `AI-06` detached
streaming, the realistic `../opencode` workflow when tools or edits are relevant, and the ownership
invariants relevant to the changed component.

### AI-17 Duplicate Delivery During Send And Streaming

Precondition: clean fixture baseline and dedicated Extension Development Host with the prepared
run session open at latest and the authorized model selected. Forbid delegation and tools.

Run the frame-level duplicate oracle through the live controller:

```sh
node scripts/ai-fuzzy-live.mjs run --manifest <manifest-path> --launch <launch.json> --scenario AI-17
```

The controller reloads the Extension Development Host through the native command palette, reconnects
to the recreated Varro iframe, sends one marked prompt through native composer input, requests 21
unique tokens, and samples the real Varro DOM on every animation frame until the stream settles.
Use `--restart-count <1-10>` to perform consecutive workbench reloads before the single observed send
when investigating listener or state accumulation across restarts.

Pass invariants:

- The marked user prompt appears in exactly one user row in every sampled frame after it first appears.
- The response occupies exactly one assistant row in every sampled frame.
- Every required token appears in the new assistant's answer text. No token appears more than once
  across its answer parts in any sampled frame. Reasoning mentions neither satisfy nor fail this check.
  Count answer text during entrance animations and while clipped. The first violation records message
  IDs, render keys, available part IDs, and part and marker visibility for diagnosis.
- The stream enters busy state, settles, creates no descendants and leaves the fixture unchanged.
- Canonical session history contains exactly one marked user and exactly one assistant whose
  `parentID` is that user. The assistant has `finish: stop`, a completion time, and no error.
- Canonical assistant text contains every requested token exactly once and in the requested order.

### AI-18 Multi-Webview Editor Tabs And Queue Ownership

Run through the live controller:

```sh
node scripts/ai-fuzzy-live.mjs run --manifest <manifest-path> --launch <launch.json> --scenario AI-18 \
  --surface sidebar --view-id sidebar --model openai/gpt-6-luna-fast
```

Precondition: the fixture is at its clean baseline or matches the latest recorded fixture exit evidence,
including content hash. The sidebar can open the root. The controller asks the model to launch one
real child, inventories it and uses its edit for the diff-toggle check. No AI-07 verdict is needed.
Verify the recorded ancestry before deleting the child.

The child appends one uniquely marked comment to `packages/util/src/bom.ts`. Use
`--fixture-edit-path <workspace-relative-path>` for a different pinned fixture layout. The controller
validates the regular, unlinked target and saves its original bytes beside the manifest before creating
or navigating child/editor state. It rechecks those bytes before sending and requests the exact append
string, including its line endings and no extra blank line. It waits for the
child to become idle, saves the observed edit, and restores only that file while the commit remains
unchanged. It then verifies the original commit,
status, changed paths, and content hash. Unexpected content remains a failed containment check even
after restoration; a still-running child never permits restoration. The model is not responsible for
undoing its own edit.

The controller records its deterministic plan before acting, then performs these operations through the
real webviews and native VS Code workbench commands:

1. Select the sidebar by `surface=sidebar`, `viewId=sidebar`, and the prepared root route.
2. Select and verify the requested model and permission mode in the sidebar.
3. Open the root in a chat editor, record its stable editor `viewId`, then route the child and root through
   that same editor. Verify the editor title and transcript route each time.
4. Start a real root stream. Queue marked turns from the sidebar and editor while that stream remains
   active, recording source view IDs, queue item IDs, displayed counts, and enqueue order.
5. Hide the editor with a native workbench command, verify ownership transfers to another ready view,
   reveal it through the real session UI, and bind the recreated iframe by its stable `viewId`.
6. Toggle Hide and Show File Diffs through the command palette and sample the current turn's
   actual file-change rendering before and after each command.
7. Reload the workbench, restore and rebind the editor by `viewId`, and sample marked rows for duplicate
   delivery. Close the editor while queued work remains and verify the final handoff.
8. Wait for ordered dispatch and settlement. Compare canonical messages with the recorded queue order,
   sample both session routes for leakage, verify queue counts, and focus the surviving composer.

Pass invariants:

- Sidebar and editor evidence names the requested `surface`, stable `viewId`, and session route. No target
  selection is ambiguous or based on target-list order.
- Opening, revealing, reload restoration, root title routing, and child title routing all use real editor
  panels and preserve the editor `viewId`.
- Model and permission mode remain synchronized across the sidebar and editor.
- At least two distinct view IDs enqueue during a real stream. Hidden and closed editor handoffs preserve
  every item and dispatch claim.
- Canonical marked users and linked assistants appear exactly once in recorded enqueue order. Displayed
  queue counts equal the recorded queue and reach zero after dispatch.
- Root content never appears in the child route, and child content never appears in the root route.
- Inline file changes hide and return on the exact current-turn file card.
- Reload sampling finds no duplicate marked user or assistant rows, and the surviving composer accepts
  focus and input.

### AI-19 Permission And Queued-Edit Lifecycle

Run the focused lifecycle controller with the authorized model:

```sh
node scripts/ai-fuzzy-live.mjs run --manifest <manifest-path> --launch <launch.json> --scenario AI-19 \
  --surface sidebar --view-id sidebar --model openai/gpt-6-luna-fast
```

Precondition: the fixture is at its clean baseline or matches the latest recorded fixture exit evidence,
including content hash. AI-19 prepares its own live queue state and does not require AI-07.

The controller opens the same root in the sidebar and an editor, changes permission mode from each
surface, starts a real stream, pauses and edits an editor-owned queue row, hides the editor, and sends
the transferred paused row manually as a steer from the sidebar. It then reveals the same editor by its
stable `viewId` and checks the composer and canonical session history.

Pass invariants:

- A sidebar permission change reaches the editor, and a later editor permission change reaches the
  sidebar.
- The queue row retains its exact ID, owner, paused state, and edit content through the hide handoff.
- Manual steer dispatch removes the paused transferred row and creates exactly one canonical user and
  one valid linked assistant.
- Revealing the same editor does not restore the removed queued edit as an ordinary composer draft.
- The model remains exact, no descendant session appears, and the repository fixture remains unchanged.

## Required diff scrolling coverage

Follow the [native input rules](ai-fuzzy-verification.md#reproducible-fuzzing) and
[sample consecutive frames](ai-fuzzy-verification.md#frame-level-flicker-observation)
even in replay. Assigning `scrollTop` or calling `.click()` bypasses the interaction under test.

Default AI/fuzzy and streaming runs must include the cases below in the isolated real VS Code host.
They are also required for targeted changes to file previews, deferred content, row measurement,
virtualization, or scroll ownership. Use retained playback for rendering cases; live tool execution
remains a separate requirement of AI-07 and ACT-07. The basic `runAi01` sequence alone does not cover
this matrix.

Prepare virtualized, varied-height history containing multiple multi-file diffs and repeated edits to
the same file. Include deferred details and enough history to completely unmount diff rows. Verify
those preconditions. For rendering, try this run's AI-07/08 capture, then a suitable retained
capture, then [guarded history selection](ai-streaming-verification.md#select-history) within
scope. For ACT-07 match captures to each target backend and report provenance separately.
Keep streaming's own selection requirements. Block uncovered variations if inputs run out.

| Case | Required actions | Pass evidence |
| --- | --- | --- |
| DIF-01 | At physical bottom, toggle file diffs off/on repeatedly, both settled and during playback. Include details arriving after the initial summary has settled. | Every toggle/hydration frame reaches the new physical bottom without easing or removed-content reserve; bottom gap is at most 1 CSS px. Separate unrelated later stream growth from the toggle boundary. |
| DIF-02 | Repeat off/on while detached with a recorded painted marker. While details are pending, wheel away from bottom. | The same marker stays anchored during the setting change; subsequent hydration does not undo the gesture or restart bottom follow. |
| DIF-03 | With diffs off, then on, wheel up/down using small and large deltas across core, overscan, and full-unmount boundaries. Pause after each sequence. | Visible content follows native input without an additional settling jump, blank viewport, or alternating summary/diff heights. Record native deltas and shared-marker movement. |
| DIF-04 | With diffs off, then on, drag the native scrollbar slowly and quickly in both directions, to the top and back down. Hold the thumb for at least 350 ms before moving, then for 1 second at its destination; observe another second after release. Repeat with diffs on while edits/tools arrive. | Confirm actual thumb movement. No owner fights the held pointer, visibly reverses it, trembles at the destination, or snaps back after release. Record per-frame input responsiveness, including the long drag to top. |
| DIF-05 | Load and measure diffs, move them out of the core and fully out of the mounted range, then return while details reload. | Mounted overscan retains geometry. Unloaded content reserves exactly its previous measured height until hydration; a summary/placeholder never overwrites that exact measurement. Record row IDs, node identity, loaded/reserved heights, and remounts to detect eviction/refetch loops. |
| DIF-06 | Observe successive edits to several files and repeated edits to one file while bottom-following, wheel-detached, and holding the scrollbar. Toggle diffs during the sequence. | Edits remain ordered and appear once; no repeated entrance, collapsed/reappearing diff, stale height, escalating follow lag, or loss of direct-input ownership. Record actual update counts and gaps. |
| DIF-07 | Expand a scrollable diff, wheel inside it, then close it and resume outer scrolling. | Inner wheel movement stays local while it has range; expansion, focus, and closure do not leave a stale outer-scroll owner. |

Run these deterministic checks alongside editor observations. Verify each requirement below and
report uncovered checks as `BLOCKED`:

```sh
npm run test:e2e -- e2e/tests/scroll-diff-preview.spec.ts e2e/tests/scroll-burst-follow.spec.ts
```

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
Retain a minimal reproduction and specify a deterministic regression for each confirmed failure.
When implementing a fix, [add and verify the regression](ai-fuzzy-verification.md#turning-a-fuzzy-failure-into-a-regression).
