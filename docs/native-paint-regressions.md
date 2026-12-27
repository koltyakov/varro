# Native paint regressions

Run these checks in an isolated VS Code host, with no model or production database:

```sh
npm run build && node scripts/ai-native-paint.mjs
node scripts/ai-native-paint.mjs --fixture retained
node scripts/ai-native-paint.mjs --fixture retained-control
```

The default capture is generated, contains paginated history and multi-file edit metadata,
and never executes its recorded tools. The first run prepends 70 messages. When the held
thumb stays at zero, that page can replace every visible paragraph and leave the retained
text check `BLOCKED`. The second run keeps the same initial 200 messages and prepends
one turn. This gives the pixel check a shared paragraph before and after pagination.
Keep both results: the short prepend cannot clear a cold failure on the larger page.

`retained` requests regular workbench presentations by moving a 4 px square above
the webview at 20 steps per second. Each recording removes it on stop, with a 15 s
limit on the animation. `retained-control` uses the same input without the square.
An idle workbench can emit very few frames. Both runs use `Page.screencastFrame`
only. The setup screenshot never contributes to the verdict. Extra presentations
can reuse a webview surface, so do not use assisted capture for performance claims
or as a count of independent transcript repaints.

To replay an existing capture read-only against an already-built extension:

```sh
node scripts/ai-native-paint.mjs --capture <capture.json> --checkpoint <event-count>
```

Use `--extension-root <built-worktree>` to run the same current driver and paint
oracles against a frozen baseline build. The selected worktree supplies the isolated
launcher and replay server. Results record its commit, working-tree status, webview
asset version and extension bundle hash. Build it first; this option never rebuilds
or modifies the selected source.
`firstDragWork` records target-scoped Chromium performance counters around the first
drag. Compare work counts only with the same driver and capture. Tracing, screenshots
and geometry probes add overhead, so these counts do not establish an uninstrumented
latency or streaming-performance pass.

Each invocation creates a new directory under `artifacts/ai-streaming/native-paint-*`.
An explicit `--output` must name a directory that does not exist. Captures and images can
contain private text; do not commit these artifacts.

## Checks and evidence

- **Cold body:** keep native workbench compositor frames from the initial grab through
  movement, the one-second destination hold, and another second after release. A verified
  bright baseline precedes the blank-body oracle. The body crop excludes scrollbar,
  sticky top chrome, and composer. Both solid bright and solid dark frames count as blank.
  Every blank frame stays in the result.
- **Retained text:** learn a glyph mask only from a painted paragraph before prepend.
  The initial mask must have ink in both outer quarters of the text range. A fragment
  from a preceding scroll position can exceed the pixel-count minimum on its own.
  This rule applies only when learning a mask. A later fragment is still compared.
  Compare the same message and exact paragraph text at fully visible bounds that are stable
  within each layout's DOM samples. The glyph search allows at most 2 CSS px of displacement
  around the matched bounds. Correct DOM text does not clear missing painted glyphs.
  The mask comparison penalizes extra bright pixels as well as missing glyphs.
  Both bracketing samples must record the actual opaque sticky top, shell and solid-gap
  rectangles. Text overlapping either footprint, including its 2 px comparison margin,
  is excluded and recorded as `sticky-occluded`, not reported as missing glyphs.
  Hit testing alone cannot establish exposure because the solid gap ignores pointer events.
  The translucent fade is not treated as opaque. Older captures without measured sticky
  coverage cannot establish retained-text eligibility and remain unverified.
  Record message IDs at the replay server, before the bootstrap proxy streams the page.
  Mark prepend when the oldest loaded message first changes to an ID from a completed page,
  even if that page was fetched before recording or the banner stays visible.
  Learn references only before the last sample that still showed the old loaded boundary.
  While the thumb is held at the same scroll offset, the DOM can report the new boundary before
  the screencast shows it. An exact match at the exposed old positions of every displaced
  witness, with no match at their new positions, identifies a whole old-layout frame. Record
  it separately and do not count it toward post-prepend coverage. After new positions are
  presented, later frames cannot fall back to the old layout. Missing pixels without that
  positive old-layout evidence still fail an eligible comparison.
  Missing pre-prepend references or no qualifying post-prepend frames cannot establish a pass.
  A glyph mismatch before prepend is retained in `prePrependMismatches` for diagnosis. Only
  comparisons after verified prepend decide the retained-text verdict.
  A pass requires comparisons in at least three distinct post-prepend compositor frames.
  Paragraph counts describe coverage within those frames and do not advance that threshold.
- **One-turn prepend:** `anchor` tracks the original paragraph and first text node
  through release. With the thumb held at zero, expect the two new row heights
  minus the removed banner and margin. Report that movement separately from drift.
  Require a webview commit-and-draw trace event and a subsequent comparison within
  150 ms of prepend, plus a comparison after release. `webviewDraws` uses the PID
  and clock of the webview's trace marker. Times are approximate. These events do
  not identify every compositor update or prove which draw supplied a given frame.
- **Reading during layout changes:** both short fixtures then expand the next
  Explored group, widen the sidebar in two steps, and replay 12 text deltas below
  a detached reader. The first two checks begin at the history top. A one-line
  prompt lets the answer rewrap without moving its first line. The streaming check
  uses a separate finished answer near the end. Each action needs a painted prefix
  before input, stable original nodes and position within 2 CSS px, and evidence
  of the change: a taller expanded row, fewer lines in the paragraph, or multiple
  rendered text lengths during delivery. Resizing accounts for sidebar movement
  on screen. `changingWidth` lists frames whose DOM samples disagree on width;
  their pixels cannot be registered reliably. These cases do not check an expanding
  row above the anchor, a wrapping prompt at the top, or every line of the answer.
- **Sampling:** `anchor` and `readerActions[].paint` require at least three distinct
  compositor timestamps and gaps of at most 150 ms, including the edges of the
  observation window. Reader actions require another three samples after the
  action finishes. Resize and streaming also require three during the action.
  A synchronous click can finish before the first expansion paint.
- **Top targeting:** distinguish reaching the currently loaded top from complete history.
  Use actual replay-server pagination response headers, cursor exhaustion, and the first
  message's viewport position. Numeric history compensation is valid. Allow at most one
  separately named `pagination-regrab`, using fresh thumb geometry after the first action.
  Its result never replaces the original paint results.

The generated driver pauses above the history trigger to acquire a native painted text
reference. In the short fixture, if the native thumb lands more than 300 px from the
top, the driver makes one correction toward 200 px while still holding the thumb.
`referenceArm` and `correctedReferenceArm` record both positions.
If prepend did not occur in the first grab, its separately labelled re-grab
can arm that reference with a native wheel movement before the grab. These generated-only
preconditions do not alter retained-capture input cadence or erase earlier cold failures.

`result.json` records each check as `PASS`, `FAIL`, or `BLOCKED`. An earlier failed paint
stays failed even if later coverage is incomplete. A nonzero exit also covers incomplete
checks and controller errors; it does not by itself prove a product defect. Consult the
individual results and `errors`. `frames.json` indexes native images by compositor timestamp;
`dom-evidence.json` contains application-world identities, geometry, events, and mutations.

The pixel checks currently require dark-theme, unscaled 1:1 native images. Text comparisons
only cover stable bracketing DOM bounds; moving or clipped text remains outside their
automatic coverage. Expanded diff previews have a separate recorded gate. A missing diff
gate does not turn a text-only cold-scroll check into diff coverage. Review the images,
especially any reported failures, before assigning a visual verdict.

## Wheel jumps up to 800 px

```sh
npm run build && node scripts/ai-native-wheel-paint.mjs
```

The generated fixture (`nativeWheelFixture`) has 70 completed text turns followed by a
still-busy turn of six `apply_patch` steps. Inline diffs render only for the working
trailing turn, so replay pauses after the edits and before idle. The runner brings the
test window to the front, because a hidden window presents no frames. It then runs the
same native wheel sequence with file diffs shown and hidden: upward through the diffs into
text history, then back down, with every delta at most 800 px.

Each compositor frame between two DOM samples of one wheel step is judged on the
transcript body, excluding sticky chrome, the scrollbar, and the jump-to-latest control.
A solid body is a failure. `PASS` requires a painted baseline, actual movement, and more
than five judged frames; the shown setting also requires painted diff lines. Failures
record `uncovered`, the gap at the edges of the mounted range at the next DOM sample. Zero
alone does not establish that the destination was mounted before the wheel moved.

For zero-based steps 7 through 10, the replay measures the **destination before input**. It
checks for holes between real rows and records which nodes cover the viewport at the first
native scroll event. Step 9 is the first +800 px reversal; keep the preceding upward sequence.

To compare `will-change: scroll-position`, use separate runs of the same built extension:

```sh
node scripts/ai-native-wheel-paint.mjs --scroll-hint baseline
node scripts/ai-native-wheel-paint.mjs --scroll-hint scroll-position
```

The trial adds a stylesheet only in the disposable webview, targeting the scroll container
when its direct child track is virtualized. Both modes record the computed hint, judged
frames per step, and a `cc` trace for each diff setting. `settings.on.steps` and
`settings.off.steps` in `result.json` include row IDs and the webview renderer's checkerboard
events and summed missing-tile counts. A tile missing on two draws counts twice. Missing
markers, unverified movement, or a lossy trace leave the comparison incomplete. The
unchanged plain HTML control remains available via `npm run test:e2e:raster`.

On November 28, 2026 this check failed in VS Code 1.148 on macOS. The recorded runs showed
mounted-but-unpainted single frames: with diffs hidden, on the first downward 800 px step
after the upward run; with diffs shown, on several steps in both directions. Larger single
deltas beyond the 1,440 px overscan also land outside the mounted range. Four paired
runs on November 30 found 28 missing-tile reports at steps 7 through 10 both with
and without `will-change: scroll-position`. The hint stays in the diagnostic only.

Virtualized transcripts on macOS mix local and scroll background attachments to
make Chromium repaint with native scroll updates. Linux uses the same rule only during
pointer ownership. The first long drag on Ubuntu could present a blank transcript on
alternating frames even without reported missing tiles. Leaving the rule active during
streaming stalled programmatic bottom follow. Compare both continuous playback and
the full drag, short prepend and wheel traces with the same inputs. Check
the actual scroll deltas, missing tiles and pictures in both diff settings. The static
HTML diagnostic is a separate browser control and does not use Varro's styles.

## Compositor attribution

`compositor-trace.json` is a browser-level Chrome trace spanning only the first drag and
prepend, not image export or the optional re-grab. It includes input, timeline, `cc`, `viz`,
raster tasks, and timeline events. Verbose disabled-by-default invalidation categories are
excluded from the default budget; targeted investigations can supply explicit categories
to `startPaintTrace`. `trace-summary.json` retains event counts,
process names, and relevant events. The probe emits epoch-labelled timeline timestamps
to correlate trace clocks with frames and DOM samples.
If prepend first occurs in the generated re-grab, `compositor-prepend-trace.json` records
that interval separately. The trace buffer and exported file are capped at 512 MiB.
Export streams directly to a private no-overwrite file. Completion has a separate 60-second
deadline and stream export a 120-second deadline; stop is one-shot even after failure.
Completion/export durations and peak buffer usage are retained. `dataLoss` is reported,
and a lossy trace cannot support conclusions based on absent events.

Check exposed range coverage before blaming raster:

1. At the first native movement, compare the compositor's position with the previous
   mounted rows and virtual spacers. A destination outside that window is a range deficit.
2. Locate application scroll delivery, DOM publication, paint, commit, activation,
   raster tasks, and frame submission for the webview renderer, not just the workbench.
3. For prepend, compare retained paragraph identity and bounds with paint invalidation
   and compositor frames. Raster tasks alone do not prove that a particular glyph tile
   was valid or presented.

Tracing and geometry probes add work. These runs are correctness/attribution evidence,
not performance passes. Never infer an exact display-list or raster cause solely from
event counts. The runner owns host cleanup even on failure; `editor/run.json` and
`editor/server-result.json` retain cleanup and canonical delivery results.

Unit tests for the fixture, failure-preserving oracles, and trace summary:

```sh
node --test scripts/ai-native-paint.test.mjs
```
