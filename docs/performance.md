# Performance principles

Check where CPU work moves across the extension host, VS Code workbench renderer, webview
renderer and GPU. Preserve [message-list virtualization](message-list-virtualization.md),
[permission lifecycle](permission-lifecycle.md) and [Windows startup](windows-startup.md)
before accepting a saving.

## Measure before changing

- Count style recalculations, affected elements, layouts, mutations, observer notifications,
  allocations and bytes. Compare the same scenario or capture against baseline. Headless
  timings apply only to that fixture.
- For editor comparisons build `HEAD` in a separate `git worktree` with a `node_modules`
  symlink. Run the same driver. Never stash, reset or rebuild over the user's tree for a baseline.
- Time a production harness build. In a scratch build override `build.rolldownOptions.input`
  with `e2e/harness/index.html` before `vite build --mode e2e`. Mode alone leaves
  `src/webview/index.tsx` as the entry. Attribute profiles with an unminified build. The dev
  server skips minification, including CSS.
- `vite.config.mts` disables Solid Performance tracks in `e2e` mode. Recording every recomputation
  can cost more than the app updates: one Windows drag took 83 s for 30 frames and missed its
  250 ms timer. Use `npm run preview:webview` to see tracks.
- For editor CPU follow [performance captures](ai-streaming-verification.md#performance-captures).
  Launch replay with `--observer off`, then run `scripts/ai-performance.mjs` while the host is
  armed or running. Use checkpoints for repeatable states, settled history for idle and
  uninterrupted playback for cadence. Report target
  counters and available process CPU separately.
- Reproduce the right state. Appending deltas to a completed idle message created trailing-summary
  churn absent from the busy `multi-agent-large-streaming` fixture.

### Diagnose a frame gap

1. Use native press/release timestamps. A phase label can outlive a held drag. Pair callback-entry
   age with renderer tasks, GC, compositor delivery and trace-clock markers. CDP responses outside
   the gap prove nothing inside it. The Long Tasks API missed a 97.2 ms post-release V8 major GC
   while the workbench kept rendering.
2. Inspect observer `heartbeats`, `server/event` `messages` and `maxHeartbeatSpacingMs`. Near
   50 ms spacing bounds main-thread stalls to roughly the timer interval without identifying
   the cause. Shorter blocks remain invisible. Counts can hide catch-up and throttling can
   widen spacing. Compare the same observer
   version and disable it for work counts.
3. Read `lifecycle` for hidden intervals. rAF rarely runs hidden, so `hiddenFrames` can miss them.
   Stacked CDP hosts can both report `focused`. Live captures use the observer frame clock, offset
   by controller round trips between starts.
4. Check workbench frames and overlay styles too. In VS Code 1.145, hiding the overlay stopped
   webview rAF for the hide plus 4-22 ms despite `visibilityState` staying `visible`, ongoing
   timers, messages and workbench rAF, and no long tasks.
5. For gaps near 1,000 ms, trace browser `viz` and read `SendBeginFrameDecision.reason`.
   Chromium can withhold BeginFrames for a second after more than three undrawn frames or ten
   unacknowledged BeginFrames.

Chromium commits DOM changes on the main frames running rAF. Don't add a streaming flush timer
without painted-frame evidence of earlier display. It adds work even when a hidden view could idle.

## Animations and idle cost

Main-thread CSS animations trigger style, prepaint, layerization and commit every frame.
`steps()` reduces paints only. Infinite indicators must use `transform`, `opacity` or discrete
updates from `src/webview/lib/stepped-animation-clock.ts`. Keep clock selectors, root attributes
and static CSS step rules aligned. Retain CSS animation fallback.

Never loop `background-position`, `content`, `width`, `height` or `mask-position` indefinitely.
During busy work, filter `document.getAnimations()` to running animations. Expect only
compositor-friendly animations and intentional smooth exceptions.

## Solid reactivity

- Fresh objects, sets and maps notify observers even with equal contents. For scroll, measurement
  and streaming use stable references or `equals` with `sameKeys`, `sameValues` or `sameEntries`
  in `src/webview/components/message-list/history-segments.ts`. Prefer per-ID memos with structural
  equality over global-map props that rerun every mounted row.
- For full scans use `src/webview/lib/record-snapshots.ts`. Keyed per-record memos track nested
  changes and preserve references; 128-record chunks bound dependencies. Use immutable views for
  derivations only. Canonical objects own rows, anchors, editing and mutations. Respect frozen,
  recent and trailing ranges so tail updates leave settled history alone.
- Use `createMessageSnapshots` for messages. It shares one prompt parse per snapshot. Never edit
  a snapshot's parts in place: the cached parse would go stale. In the trailing turn only completed
  steps use scan views. Present and measure unfinished steps through canonical fine-grained fields. Track range and
  lookup accessors before untracked stream traversals. A structural version can miss a later
  derived update. Keep first-send and following-text regressions in `scroll-short-transcript.spec.ts`
  and `scroll-tool-grouping.spec.ts`.
- Memoize expensive work such as prompt regexes separately. A compiled element reruns bindings
  together and `class={...}` writes even unchanged values. Count same-value writes with
  `MutationObserver`. For fan-out, instrument `writeSignal` in a scratch unminified build only.
  Never edit sources or `node_modules` for diagnosis.
- `HUGE_FAN_IN` means one computation tracks at least 2,000 sources. Passing work counts don't
  justify those subscriptions. Never suppress globally or file-wide. Use
  `src/test/expected-solid-diagnostics.ts` only in deliberately extreme tests, with explicit
  computation names and a reason. Restore output after setup when interactions must stay bounded.
  Keep warnings for ordinary pagination, the 60-row scroll case and unknown names.

## Layout and scrolling

- Budget one layout per frame. A forced `scrollHeight` or `getBoundingClientRect()` read can
  consume it. Avoid extra write/read/write cycles. Coalesce sticky geometry into one pass;
  never measure every mounted row on each scroll or notification.
- During touch pan with held track height, detect an empty viewport by scanning in-flow boxes
  from the tail until one reaches below viewport top. Thumb mapping and release need exact
  content height. Exclude coarse pointers from the desktop mixed-background workaround.
  Android also reports Linux.
- Use one non-repeating transparent local pixel. A repeating gradient over a 35,866 px track
  cost up to 499 ms per tile during an Ubuntu VS Code drag. Check worker `RasterTask` and main
  layout counts. Verify both [native paint fixtures](native-paint-regressions.md) for blank frames.
- Let offscreen placeholders hydrate before comparing repeated swipes. In the production Chromium
  harness at 448 x 998 with 615 messages and 1,503 tools, a round trip fell from 23,887 rectangle
  reads and 136 mounts at `931c3fd4` to 9,624 and 48. Collapsed automatic notices accounted for
  60 of 91 peak rows. Omit only where the activity group owns the content elsewhere. See
  `scroll-touch.spec.ts` and `message-list-virtualization.perf.test.ts`.
- On Android with at least 50 collapsed rows apply the one-pixel layer **before** touchstart
  through momentum, except during streaming follow. Starting at touchstart or later missed
  first-fling blanks. Verify pixels as well as row bounds.

## CSS

- Boxes that scroll inside the transcript get `overscroll-behavior: contain` only while they
  overflow. Since Chromium 144 it also traps the wheel in a box with nothing to scroll. See
  `scroll-nested-boxes.spec.ts`.
- Match `build.cssTarget` to the webview. Older targets introduce `:is()` wrappers that prevent
  Chromium class indexing and raise specificity. Prefer state classes over rightmost `:is()`
  lists and row-container `:has()` in hot paths.
- Compare computed styles in every harness scenario across CSS builds, including `::before`
  and `::after`. Screenshots miss specificity changes. Measure before adding workarounds:
  removing duplicate Tailwind `color-mix()` fallbacks showed no measurable recalculation saving.
- Reset row-only `--interactive-item-block-correction` at `.rendered-markdown` while preserving
  inheritance for spacers and outer activity guides. One retained math remount's rounding pass
  went from 8,531 affected elements to 91 without reducing the pass count.
- Defer offscreen KaTeX MathML with `content-visibility: auto` only with VS Code's accessibility
  signal and screen-reader mode inactive. It reduced initial style work from about 8,477 to
  6,576 elements and dirty layout objects from 11,487 to 8,373 but removes offscreen MathML from
  Chromium's accessibility tree. Disable for `vscode-using-screen-reader` and standalone views.
  Verify real-editor mode changes restore every formula without moving rows or scroll position.

## Webview transport

VS Code runs a per-value JSON replacer in the host, parses on the workbench UI thread and clones
into the webview. Send large JSON as bytes via `encodeLargeApiResponse` in
`src/extension/webview-session.ts`. Use `TextEncoder`; Node `Buffer` serializes as JSON objects.
Keep delta coalescing in `src/extension/server-event-bridge.ts`. Never add per-event `postMessage` calls.

Send lists with only the fields the webview reads. `src/extension/util/list-reply-projection.ts`
removes permission rules from listed sessions, and request settings and described command templates
from catalogs. Before removing a field, search `src/webview` **and** `src/shared` for readers: the
composer derives the prompt cache lifetime from `api` and `options.cache.ttl`, and prompt suggestions
rank variants by their reasoning settings.

## Hidden and returning views

- VS Code can hide a view while `document.visibilityState` stays `visible`. The host reports it as
  `visible` in `view-attention/update`. Gate redundant polls on `isViewShownByHost()` too.
  Keep status, question and permission recovery running: a hidden view can own automatic replies.
- Every click from the editor into the chat is a `focus` event. `registerFocusStateTracking` limits
  the catalog reloads it causes and runs a delayed one, so an external change is still picked up.

## Session list reads on OpenCode V2

Status checks run every second while a chat runs, and need to know which chats belong to the
workspace. Listing 4,400 chats takes 4.6 MB, so a list is reused for up to 60 seconds while
`sessionListRevision` stays the same.

- The revision advances with each V2 event in `SESSION_LIST_EVENTS`. Add an event there when a new one
  can change which chats are listed or where they live.
- It is undefined on V1 and while the event stream is down. The old five-second lifetime then applies.
- Each view reaches the server through a wrapper in `sidebar-provider.ts`. A server member that the
  wrapper lacks reads as undefined. Make new members required in `RestProxyCallbacks`, so that types
  catch the omission, and confirm the effect with request counts from real VS Code.

With 4,400 chats and one running, full list reads over the same isolated run fell from 25 to 7. Extension
host CPU over 64 seconds fell from 4.25 to 1.44 seconds in a visible view and from 1.91 to 0.62 in a hidden one.

## Bundles and startup

- A static import loads its entire `codeSplitting` group. Inspect direct imports after build:
  `grep -o 'from"./chunks/[^"]*"' dist/webview/webview.mjs`. Use distinct import queries for
  lazy catalogs like agent icons so static uses stay with importers.
- `webview.imports.json` includes only static imports, including transitive chunks. Preload
  those hashed URLs without changing cache keys or evaluating early. Keep lazy features out.
  Measure transcript readiness independently of entry size, downloads and composer appearance.
  Measure extension compilation and evaluation before splitting activation code.

## Memory

- Reopen with bounded numeric height estimates scoped to session, ordered message window and
  reset generation. Invalidate on layout change. Keep separate from exact mounted measurements.
  Count transient mounts too. See AI-08 evidence under `artifacts/ai-fuzzy/ai08-remount/`.
- Finalized Markdown caches share 2 MiB with 256 entries per cache. Keep page reuse and byte
  budget regressions together. A 100-entry cap evicted rendered content from a 200-message
  page during native scrolling despite free bytes, forcing another parse/sanitize pass.
- Size history synchronously after reconciliation, including materialized queued text, optimistic
  rows and extra parts. Compare each retained row's `snapshot()` inside the transaction. Proxy
  identity misses nested writes. For unchanged ordered suffixes reuse byte count and visited
  weak set. Walk new prefix newest first, charge array keys separately and count shared objects
  once per entry. Recount changed snapshots, plain data and cursor-bearing pages.
- Cache sanitized stable/tail HTML on stream completion only across validated independent
  boundaries. Never combine contextual HTML, reference definitions or unfinished fences.
  Reparse on core/overscan changes only when code or diagram rendering changes. Reuse code-free HTML.
- After repeated virtual scrolling expect no detached DOM in heap snapshots and leveling heap
  growth. Investigate steady per-cycle growth.

## Acceptance

Keep changes local. Rerun targeted E2E and AI checks. Report work counts and same-input
comparisons by environment: headless harness, retained editor replay or live editor.
