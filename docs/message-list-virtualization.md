# Message List Virtualization

This document defines the invariants and verification requirements for `MessageList` range selection,
scrolling, pagination, sticky prompts, activity transitions, responsive resizing, inline editing,
post-message chrome, and virtual row measurement.

The message list is not a normal scrolling column. It combines variable-height rows, prefix-sum
virtualization, paginated history prepends, asynchronous media, sticky overlays, compact activity
transitions, responsive reflow, inline composer relocation, post-message flow chrome, and
bottom-follow behavior. A change that works for one of those features can still break another unless
the shared invariants below remain true.

## Core Invariants

### Message Identity And Position

- Message IDs are stable identities. Array indexes are transient positions.
- Any `messageId -> index` lookup must react to structural message changes: append, prepend,
  removal, filtering, session switch, and history merge.
- A memo that derives indexes must directly read the reactive message collection or a structural
  version. An information-only version is not sufficient.
- `untrack` must not hide the collection dependency unless an explicit structural signal is read
  first.
- Prepending one history page changes every existing message index. Treat stale indexes after a
  prepend as a correctness bug, not a tolerable cache delay.
- A row-local render item may refine an anchor only while it remains in the captured message row.
  If grouping moves that item to another row during a prepend, preserve the captured message ID.
- Parent history is not necessarily inserted at array index zero. Interleaved child-session rows may
  split the parent subsequence. Reconciliation must preserve the order, object identity, and part
  identity of retained parent and child entries.

### Virtual Range And Rendering

- The current range constants are centralized: `VIRTUALIZE_THRESHOLD` is 50 rows,
  `DEFAULT_ITEM_HEIGHT` is 160 px, and `OVERSCAN` is 9. Overscan is converted to pixels as
  `OVERSCAN * DEFAULT_ITEM_HEIGHT`, so the message list extends its range 1,440 px beyond each
  viewport edge rather than by a row count. Changing one requires range-boundary,
  viewport-coverage, mount-count, and performance verification.
- Virtualization starts at the threshold with a bounded mounted range. Initial bottom-follow selects
  the tail directly and keeps it selected while measurements settle. Never mount the full initial
  page to measure offscreen rows. Unmounted rows use provisional heights, never fabricated exact
  measurements; mounted content receives exact, pixel-aligned measurements before paint. Complete
  render-empty projections supply an exact zero without waiting for observer delivery. Appends and
  prepends retain virtualization and use the same provisional-height and anchor-compensation rules.
- On session open, measure only the tail viewport first. Give the loader a paint before expanding
  to the ordinary buffer while initial positioning still owns the bottom. Finish measuring and aligning
  that buffer before revealing the transcript, including restored follow-ups. Expanding on reveal
  makes a completed response scroll into place as if it had just streamed.
- When a followed append first crosses the threshold, capture the visible message and its offset
  and read the already-mounted rows at their current width before unmounting any. A shorter virtual
  prefix must not turn the old scroll position into trailing reserve.
- Every unmeasured nonzero row uses the same aligned provisional height used to construct the prefix.
  Range lookup must skip zero-height runs at exact boundaries and must return physical coverage for a
  nonempty list.
- Effective row heights, prefix entries, placeholder heights, and spacer heights are whole CSS pixels.
  Fractional natural layout must receive a matching row-box correction so CSS geometry and virtual
  geometry cannot drift apart. At fractional editor zoom, ResizeObserver can report a corrected
  row alternately 1/64 CSS px above and below its target. Keep an existing positive correction
  within that tolerance instead of rewriting the spacer every frame.
- Coalesce observer-triggered row-box correction writes into the next animation frame. Microtasks
  still run within ResizeObserver delivery and resizing an observed row there invalidates both it and
  its shallower track observer. Mount and explicit layout measurements must instead align before
  paint, so history and wheel anchors never see integer prefixes paired with fractional row boxes.
  After applying corrections, reconcile the active bottom-follow target as well as width-resize
  and explicit view-change anchoring. Do not add a generic detached anchor that competes with
  measurement or history compensation. Flush pending rounding before a scrolling key establishes
  its destination or a detached scroll saves a new visible anchor. Otherwise a later patch can
  shift the reader by the sum of fractional corrections above that anchor.
  `scroll-detached-edit-anchor.spec.ts` checks pending and completed patches after a wheel.
  Reduced-motion following must not oscillate
  between virtual ranges while those writes settle. Cancel pending correction writes on disposal.
  Streamed entrance height updates also defer observer-triggered writes.
   Consuming a trailing reserve also resizes the observed track, so observer-triggered reserve
  reconciliation runs in the next animation frame. Immediate bottom-follow from that observer must
  skip its usual synchronous reserve reconciliation too. The latest painted follow destination is a
  lower bound while the reserve is consumed. Measured entrances retain a fractional natural height
  rather than rounding it up, so animation cleanup does not shrink the range by a painted pixel.
  `scroll-resize-observer.spec.ts` and `scroll-streaming.spec.ts` check
  browser error events and bottom-follow, including reduced motion.
- `start/end` define the mounted overscan range. `coreStart/coreEnd` define the rows near the painted
  viewport. Off-core overscan rows remain real message rows; lightweight mode may suppress expensive
  presentation and animation but must not remove assistant parts or change identity.
- During a touch pan and its momentum, retain overlapping rows from the previous range up to
  5,760 px from each viewport edge. This lets a reversal reuse tool summaries. Fresh mounts still
  use 1,440 px of overscan. Discard the overlap on a change of message IDs, a pinned anchor,
  a disjoint jump or another input mode. Never extend the core to cover retained rows.
- Following must not depend on pointer or touch events. A recording from a phone matches frame by frame
  what happens when Chrome for Android pans the transcript and the page gets none of them. Why they were
  missing is unknown. On touch screens, scroll movement that no recorded write, range clamp or
  known input explains is the reader's. The first such movement only holds automatic scrolling, because
  a clamp that the layout has already undone looks the same. A second one in the same direction claims
  the scroll. So every write to `scrollTop` must record its destination in `lastObservedScrollTop`:
  an unrecorded one, repeated over two frames, stops following. `scroll-touch.spec.ts` hides all
  events of the finger from the page.
- While such a movement is held, a writer that would undo it must give up before it reserves space
  (`undoesUnheardMovement`, `unheardPanHeld`). A reserve without its write looks like missing space on
  the next pass, so it grows without limit and hangs the page. Pending history anchors move along with
  the reader and are always restored.
- After a touch, being near the end does not resume following. Only movement toward the end that
  arrives there does. A finger that turns back a few pixels, or a removed message, otherwise pulls the
  transcript to the end while output streams.
- Copying reads the DOM, so in a virtualized chat below `VIRTUALIZE_THRESHOLD` keep every row that a
  text selection covers mounted, with all rows between it and the viewport. Select All must mount the
  transcript during `selectstart`, before the browser selects. VS Code runs it as a document command,
  without a key event in the webview. A selected row also keeps its core rendering when it leaves the
  core: switching to lightweight mode replaces code block text nodes and drops a selection inside them.
  Mounting held rows above a followed bottom moves the follower with them. It is not new output to ease
  toward. Release the rows when the selection collapses. A hold survives growth past the threshold, but
  a chat already at the threshold keeps its bounded range and never starts one.
  `transcript-selection.spec.ts` and the `transcript-selection` VS Code sandbox scenario cover this.
- A native thumb step larger than two viewports can cross the entire mounted range. Without a
  pinned anchor, probe with 160 px of overscan on both cold and warm jumps. Recompute from
  measured heights and batch any newly exposed core rows before paint. Keep the full range
  at the tail. Near the head, keep the first row mounted and limit the lower buffer through
  the final short step and any held-thumb prepend. After the first batch for a new head,
  expand only if the measured range no longer covers the core. A negative virtual top can
  mean physical zero. Resume normal range selection on movement or release. Claim history without
  replaying streamed entrances. Already mounted rows can still reveal new parts.
  When a cold interior jump encounters a large amount of text, measure the prefix first. A single
  answer can occupy the entire range and make mounting the later rows wasted work. Recompute the
  range with the measured heights and fill it in the same scroll event, before anchor capture or
  paint. Text length limits the first batch only. Long Markdown can render as one short line.
  Leave overlapping rows mounted across both passes. A gap used only for this measurement has
  no pinned anchor, so it must not leave retained placeholders behind.
  A one-pixel rounding event can follow the jump. Restore ordinary overscan on slower movement or
  release without moving the painted anchor. Batch the returning rows on release and check the
  painted row after prefix compensation. `scroll-scrollbar-activity.spec.ts` checks the mount
  count and the anchor across release.
- Lightweight Markdown preserves compact file-link labels. Replacing them with full paths changes
  wrapping and can repeatedly move a row into and out of the core. The September 12 replay exposed
  alternating 1,320 px height changes from this cycle. `scroll-streaming-markdown.spec.ts` preserves
  the streamed core-boundary regression and its every-frame link-count and row-height assertions.
- Markdown table layout belongs in the sanitized HTML before mounting: the scroll wrapper, short-column
  classes, and path break opportunities. Adding layout during hydration lets gesture-driven row
  measurement cache a table at its pre-hydration height.
  The issue #36 replay repeatedly shrank a remounted row by 178 px, then unmounted it during resize
  delivery. `scroll-resize-observer.spec.ts` checks that table rows have their final column layout at
  every measurement and retain their height through virtual remounts.
- An ordinary older page is published once, but its rows are built in steps. Collapsed tool steps have
  no height, so the 1,440 px above the reader can cover a whole 200-message page: 28 rows in one task
  in the compact tool fixture. The prepend mounts only rows on screen. Each following frame then
  mounts `PREPEND_ROWS_PER_FRAME` more visible rows until the ordinary overscan is full. Rows on screen
  never wait for a step. The next page can be requested while rows still wait. They keep mounting at
  the same rate until that page arrives, however slow it is, also when a message arrives at the
  bottom. Each step measures its rows together, before paint. Initial fills, a held
  native thumb and inline edits are not limited. Do not split the page data instead: about 55 ms of a
  105 ms prepend, at 5x CPU throttling, was independent of the page size and would repeat for each part.
- A page boundary can split a turn. Its visible tool steps then join a group in an earlier row, and
  the row that held them collapses. While history owns the anchor and the first loaded prompt is on
  screen below such a turn, anchor to that prompt. Anchoring to the collapsed row pulled the
  transcript 12-36 px against a finger. `scroll-touch.spec.ts` checks rows per frame, the prompt's
  position, blank space and the final buffer for a resting and a moving finger.
- A distant history anchor may extend the mounted range beyond ordinary overscan. Only the viewport,
  forced rows, and pinned anchor require full content; the intervening gap may use prefix-sized inert
  placeholders.
- A native held thumb also outranks pending history restoration. When a prepend changes the captured
  prefix, invalidate its history owner before range selection so the list does not mount an obsolete
  content destination and then return to the native numeric destination. Do not revive that owner on
  release. A gesture released before delivery still uses normal history anchoring. Continue measuring
  the actual numeric viewport; neither guessed prefix correction nor skipped visible rows is valid.
  Clear the remembered detached anchor when retiring the history owner. The prepend can leave
  `scrollTop` unchanged, so no scroll event refreshes the anchor before a later width change.
  `scroll-cold-prepend.spec.ts` checks viewport reconstruction, competing history writes, continued
  native movement, a hold beyond the input timeout, release, and a resize after release.
- Activity map membership alone must not hydrate that gap. Only groups connected to the real
  viewport/overscan or pinned row require their cross-message content; unrelated completed groups stay
  inert. Otherwise a prepend can temporarily mount thousands of historical tools while still reporting
  a virtualized list. Keep the bounded pinned-gap mount regression in the virtualization perf suite.
- Retain pinned-gap placeholders through pin removal while direct input, pointer ownership, sticky
  navigation, or editing still owns geometry. A placeholder that enters the real viewport must hydrate
  immediately and must not become blank again when ownership ends.
- Never record an `.interactive-item-virtual-placeholder` block size as an exact content measurement.
  Rows required for sticky navigation, invalidated-height hydration, visible placeholder replacement,
  or cross-message activity ownership must bypass placeholder rendering.
- Ordinary overscan is not a placeholder. Anchor protection may create bounded placeholder shells,
  but fully rendered expensive content must remain bounded to viewport overscan, forced rows, and the
  pinned anchor.
- Visual adjacency uses the previous nonzero projected row, not the immediately preceding array entry.
  Render-empty rows must not break assistant-response spacing or cross-message activity continuation.
- Response adjacency padding must also exclude physically empty rows. A pending activity can render
  no DOM before its semantic empty flag catches up; overriding the base `:empty` reset creates a
  transient 6 px gap above Thinking. `thinking-activity.spec.ts` checks this fallback and rehydration.
- Outer virtualization operates on message rows only. A mounted assistant row renders its complete
  part sequence; do not add inner paging or truncation that changes row semantics.
- Wheel and scroll hot paths must use prefix lookup and mounted-row maps rather than synchronously
  scanning or measuring the full transcript. Coalesce DOM geometry work to animation frames.
- Batch bootstrap and idle mount measurements in one pre-paint microtask. Publishing per row
  synchronously reconciles the virtual range and interleaves mounting, layout, and scroll corrections.
  Drop disconnected/replaced rows and never measure inert placeholders. The threshold bootstrap
  observer setup also measures its connected snapshot as a batch. While history owns an exact anchor,
  measurement publication must not queue a competing generic anchor after direct input becomes idle.
   Gesture-driven range updates collect mounted rows during the scroll handler's reactive batch, then
    measure them together before saving the destination anchor. Coalesce mounted sticky-preview checks
     at the same boundary. Other gesture-driven mounts still measure synchronously. Never defer height
     compensation above the viewport until after the handler has remembered an already-shifted destination.
    The actual prepend that retires a held native thumb's history anchor also uses that pre-paint
    microtask and one sticky check per connected batch. Its marker belongs to the current history
    transaction and session/window generation, not every invalidated anchor. Keep the retired anchor
    invalid after release, measure the real numeric viewport, and leave wheel/touch compensation and
    unrelated streaming mounts on their existing paths.

### Height Accounting

- `measuredHeights` is keyed by message ID and contains the current rendered block size for that
  message.
- Reopening a previously measured transcript may bootstrap virtualization from retained numeric
  estimates, bounded to 2,000 rows across four session/window generations. Restore only an identical
  ordered message window. Explicit history resets invalidate that scope. Retain no DOM, message
  bodies, or reactive owners. Estimates survive appends within the mounted session but never count
  as exact measurements; fresh mounted measurements win, and current projection alone certifies
  zero height. Layout invalidation removes both exact measurements and retained estimates.
  `session-remount.spec.ts` checks cold and warm transient mount/read counts, changed-width reopening,
  native Home/End through never-measured rows, viewport coverage, and exact integer row boxes.
- A thought can finish after the answer has already scrolled its activity group owner out of range.
  When invalidating that owner's height, preserve the followed answer's position across the prefix
  change before paint. Sample immediately around prefix publication so the tray's own correction
  is not counted twice. Compensate only the movement left after browser clamping, translate the
  follow animation by the actual scroll offset, and yield to direct input. `reasoning-follow.spec.ts`
  samples the same paragraph across this transition.
- `knownZeroHeightMessageIds` may override `measuredHeights` only while the complete row projection is
  known to render no message content, transition content, model-change chrome, dialog summary, or
  other row-local UI. The CSS row box and virtual prefix must agree on that zero.
  Derive this set before the first prefix lookup and row selection after a prepend. Publishing it
  in an effect mounts collapsed members only to discard them before paint. Keep cache cleanup in
  the effect when a row becomes visible again.
- Removing a semantic zero-height classification makes any cached zero provisional. Delete the stale
  measurement, dirty the prefix from that row, and force bounded hydration so newly visible content
  cannot remain trapped behind a zero-height virtual range.
- Manual compaction actions and failed automatic compactions have a measured nonzero height. Keep the
  preceding turn's summary in its measured message row before a manual action. Running automatic
  compaction uses the live status slot. A successful automatic compaction joins adjacent Explored
  activity without adding a count or a standalone row. Its marker belongs to the preceding activity,
  or the start of the following group if it comes first. Include markers in expanded row measurements
  only. An isolated marker has no disclosure and takes no space.
- Synthetic user-role text uses expandable tool-style automatic actions, never editable user cards.
  Mixed messages keep these actions outside the real prompt. Action-only messages join adjacent
  Explored groups through a presentation-only projection preserving message and part IDs. Non-owner
  rows can be zero-height while collapsed; expansion and group ownership invalidate their heights
  using the same rules as tool activity. They do not receive prompt numbers or sticky
  navigation entries. Preserve explicit attachment chips while keeping generated prompt text out of
  user previews and edit drafts.
  Native subagent result notifications render as ordinary automatic-action tools inside Explored,
  not as a second standalone subagent task card. Preserve their result text, status, and native IDs;
  the original task card remains the subagent navigation entry.
- Native goal kickoffs are an exception to synthetic-action rendering. Show the `/goal` objective as
  the user's prompt under the native message and part IDs, including while it waits in the inbox.
  It owns subsequent assistant replies. Hide internal goal continuations and resume instructions;
  the backend-driven goal row above the composer shows their current state and controls.
- `virtualMetrics.prefix.at(index)` must describe the same ordered ID list used by the renderer.
- Published prefixes are immutable snapshots. Large prefixes share complete 256-entry chunks;
  a dirty suffix copies its partial boundary chunk before writing. Earlier snapshots must remain
  readable by scroll anchoring after any append, prepend, removal, or measurement correction.
- Cached prefix entries may only be reused while both the ID order and all earlier effective heights
  remain valid.
- A row measurement correction above the visible anchor must preserve that anchor's viewport
  position.
- A held native scrollbar owns its numeric destination. Do not apply inferred prefix-height scroll
  corrections or generic measurement-anchor restoration against that destination, including after the
  input-intent timeout. Chromium reconciles the thumb on its next move and reverses competing writes.
  Continue measuring and publishing the bounded mounted range. Wheel and touch retain above-viewport
  compensation. `scroll-scrollbar-activity.spec.ts` covers cold remounts, a long hold, and release.
  During a slow upward drag a cold overscan row can shrink by more than a native step. Keep the
  excess in the track's top padding, which is part of the virtual content origin, not a row height.
  Spend at most three quarters of a step on that correction, bounded by one viewport and half
  the distance to the top. Keep any remainder through release so neither the paragraph nor the
  thumb snaps back. Convert it to ordinary coordinates before wheel, key or touch scrolling.
- Content below the anchor may change `scrollHeight`, but it must not move the anchor.
- Completing a short new turn must retain any bottom reserve needed by the current viewport.
  Clearing the new-turn reserve outright can shrink the scroll range and clamp already-painted
  content backward before the completion follow loop runs. Transfer it to the current scroll target;
  ordinary reserve consumption and host resizing still release it.
- The trailing Thinking, empty-reserve, and Worked states share one bottom slot outside virtual row
  prefixes. Switching states must not briefly mount both the loading label and dialog summary.
  The background-waiting card is taller than the rows that replace it, so a followed transcript holds
  the difference as append reserve. `scroll-background-handoff.spec.ts` covers each way it can end.
- Asynchronous content must reserve its final layout space where practical. Images are the primary
  example: loading an image after its row remounts must not add hundreds of pixels to the row.
- Remote Markdown images default to `ask`; `off` shows alt text and application-scoped `on` loads
  only near the viewport. Both enabled modes reserve a 384 px-wide, 16:9 frame before hydration.
  Load image and response-scoped Load all replace only the frame's contents with bounded host-generated
  thumbnails. Automatic and bulk requests share a two-request queue; disposal or disabling automatic
  loading cancels queued work. Ask-mode remounts never fetch, and cached thumbnails prevent repeat
  downloads in on mode. Switching between off and enabled invalidates mounted and unmounted rows,
  preserving detached anchoring. `remote-images.spec.ts` checks consent, frame geometry, preview opening,
  virtual remounts, and setting changes above a detached viewport. Raw HTML images remain blocked
  and the webview CSP does not admit remote sources.
- Local Markdown image paths load automatically near the viewport, independently of the remote-image
  setting. Relative paths resolve against the message's session directory; absolute paths and `file://`
  URLs use the same canonical, open-workspace checks as file reads. Reserve the same 384 px-wide,
  16:9 frame before loading and keep its geometry on thumbnail arrival. An unavailable image hides
  its frame, and its paragraph when the image was the only content, instead of showing an error box.
  Failures are remembered per path, directory, and session for the webview lifetime, so remounted rows
  collapse during hydration without reserving the frame or repeating the request. Request original
  raster bytes only while opening the image preview; a failed original keeps the thumbnail preview.
  Raw HTML image elements remain blocked.
- History file parts carry scoped content references. Request bounded image thumbnails only near the
  viewport, and request the original only for an open preview or an edit draft. Single thumbnails reserve
  a 384 px frame, capped by the available width, with the existing 16:9 aspect ratio. Their intrinsic
  dimensions must not resize the row on arrival. Unsupported formats retain a placeholder until opened.
  Thumbnails are generated on demand in a lazy host-side ImageMagick WASM worker, including for uncached
  sessions created in other clients. The bounded memory cache has fixed expiry and periodic cleanup;
  generation must not depend on cache contents. See `docs/thumbnail-distribution.md` for runtime limits,
  lifecycle, packaging and licenses.
- Sending attachments preserves their image slots through local-to-server acknowledgement, repeated
  events, and overlapping history refreshes. Replacing local part IDs with deferred references must
  neither duplicate images nor consume another pending attachment. Keep an already-painted local
  image until its thumbnail is decoded; release that local preview on replacement or unmount.
  `image-send-handoff.spec.ts` checks count, order, DOM identity, decoded content, and tile height every
  frame while three pasted images are acknowledged and assistant text streams.
- Completed reasoning and tool bodies use short history summaries. Disclosure requests own their local
  detail data and release it on collapse or unmount; they must not replace canonical streaming parts.
  Streaming tool snapshots and native tool events also carry bounded summaries. Drop native tool-returned
  image bodies and redundant output aliases before webview transport. Bound cumulative pending input,
  preserve tool status, file-change summaries, search counts, and child-session links, and fetch full
  details only for an open disclosure or an exposed inline diff. Open disclosures coalesce stream-driven
  refreshes to one request at a time and at most ten per second; collapsed tools make no detail requests.
  Preserve file-change identities and counts in summaries. Inline diff preferences may request details
  for mounted full-content rows. Cancel obsolete requests and expose retryable errors in the disclosure.
  The current upstream message APIs still send complete message records to the extension. Apply the
  webview payload budget after projection, retaining the separate upstream response limit.
- A view setting that changes rendered row content must participate in height invalidation even when
  the affected row is unmounted. This includes thinking visibility, inline file previews, disclosure
  state, and any future lightweight rendering mode.
- An unmounted height invalidated by a view change becomes provisional. It must not remain marked as
  an exact measurement from the old view.
- Deferred file-change summaries participate in inline-preview layout signatures even when their
  patch bodies are unloaded. Otherwise hiding previews discovers stale heights one mounted range at
  a time, repeating mount, measurement, and layout before the next paint.
- Pin a detached layout-change anchor before applying measurement compensation or publishing the
  invalidated prefix. Keep intervening rows as bounded placeholders and suppress competing generic
  measurement anchors until settling ends. Release the pin on direct input, owner replacement, or
  session change; an already-unmounted anchor cannot provide exact DOM restoration.
- Capture a diff-toggle anchor before DOM replacement can clamp the scroll range. Capture through the
  app instance's before-change subscription in `setShowFileDiffs`, not a reactive effect whose
  scheduling could run after removal. Remove the subscription when the message list is disposed.
  Detached readers may need a temporary bottom deficit reserve; its target must follow the retained
  marker when the
  trailing summary slot changes, even if the reserve's size is already sufficient. Native scroll
  detachment must cancel stale go-to-latest requests so they cannot block this anchor owner.
  Prefer a fully painted prose block over the first row's virtual top. If that row exposes only the
  tail of a diff, preserving its offscreen top while hiding the diff can scroll the next visible
  paragraph out of view. Fall back to the row coordinate when no stable painted block exists.
  `scroll-diff-preview.spec.ts` covers consecutive tool-step rows and samples the paragraph every frame.
  Keep that detached anchor while deferred preview requests remain pending. Pause bounded settling
  when waiting and wake it from detail completion before paint; do not expire it after twelve idle
  frames or poll indefinitely. New direct input cancels the retained owner and pin.
  Deferred summaries publish their details from an animation frame, after that frame's settle
  pass. A preview mounting there, including one sibling of a row still loading others, repeats
  the pass before paint; other wakeups keep the scheduled frame. A later layout pass, such as a
  live edit below the reader, shares the still-settling anchor rather than capturing the first
  visible row, whose hydration would push the reader down. `scroll-diff-detached-hydration.spec.ts`
  samples painted frames for both orders.
  While siblings are loading, select the mounted range from the pinned row's position in the
  published prefix. The DOM scroll offset can already include a partial preview's growth. Using
  that offset with the older prefix can evict the growing row at the overscan boundary and
  replace it with a shorter spacer for one paint.
  For wheel or keyboard movement, transfer its saved paragraph identity and translate the saved
  destination by the actual movement from the last observed scroll coordinate. Reconcile partial
  hydration against that destination before recapturing genuinely exposed earlier prose. A passive
  wheel callback may already see native movement and unpresented growth; neither its live rectangle
  nor an additional predicted wheel delta describes the presented destination.
  Exact painted-anchor selection for diff-preview owners must exclude the sticky prompt's opaque
  card and solid gap. Width reflow and thinking anchors share the selector but keep the topmost
  block: excluding the overlay there moves the reader's text after PageDown and a resize, which the
  `performance.spec.ts` width-reflow cases cover.
  A paragraph behind that overlay can enter the scrollport after a wheel tick without
  becoming visible. Preserving it during hydration moves the genuinely visible prose
  below its growing diff. Once earlier prose is actually exposed, it may own the new
  destination. The deferred diff-tail regression covers both cases with native input.
  Do not include the translucent fade or additional sticky collision safety margin in
  this paint cutoff. Prose below the solid gap remains exposed through the fade.
- Publish changed heights and the anchor's new virtual scroll coordinate in one batch. Range
  selection must not mount the old numeric destination against the new prefix and then discard it
  during anchor restoration. Read the mounted batch's rectangles before writing row corrections.
- Toggling inline file diffs while bottom-follow owns the viewport positions at the new physical bottom
  before paint, without streaming easing or retaining removed content as trailing reserve. Pending
  row rounding must not recreate reserve while this view-change owner is active. Bounded
  settling covers virtual row hydration and yields to direct input, session replacement, editing, and
  diff focus. Detached readers keep their visible anchor instead of returning to latest.
  Stable summary heights do not complete this transition while inline diff details are still loading.
  Apply the same rule when direct input returns to the exact bottom and remounts pending previews.
  For example, after Home and a sidebar resize, End may land on rows measured at the old width.
  Position the rewrapped rows at the new bottom before paint. Rounding can clamp the range while End
  is still recent. Only a new input epoch hands scrolling back to the user during that clamp.
  Their arrival must position immediately before paint too, even while a newly appended step is
  easing in. That append keeps its own motion, so the step's later growth still eases.
  A step can arrive empty and get its rows much later. Time the append spends at rest does not count
  toward that growth. Details push the step's row down and are placed at once; growth of the step
  alone is left to its motion, even in the frames that follow the last details. While this owner only
  waits for details, other growth uses the ordinary follower.
  `scroll-diff-preview.spec.ts` covers these arrival orders.
  Mounted overscan rows retain loaded
  inline diffs when entering lightweight mode; core membership must not collapse and refetch them.
  When an unloaded diff remounts at the same width, reserve its last measured row height until
  details replace the summary. At a different width, combine the current prose height with the
  loaded row's non-prose footprint, then round once. Keep this reservation separate from exact
  row measurements. A loading summary must never replace the loaded measurement.
  A mounted running diff retains its preview when completion replaces the streamed body with a
  deferred summary. Keep the latest tool status and replace the preview when details arrive;
  a reserved row height alone does not prevent the painted diff from disappearing.
  When a live edit's summary has settled at the followed bottom, place its delayed patch there
  before paint even if previews were already enabled. Leave an in-progress append, a new input
  destination, or a different session in control. End this settle after the loaded batch.
  Waiting for other pending rows would suppress their running-card removal reserve and let
  Chromium clamp the transcript backward before their own details arrive.
  Only reserve a departing file card when its own inline preview is already mounted. On session
  return, replacing a summary with its first preview grows the row. A collapse reserve would mask
  that growth and leave the latest message offscreen. `scroll-session-return.spec.ts` checks this.
  Establish that reservation before mount measurement, and publish hydrated heights before the
  next virtual-range reconciliation. Waiting for ResizeObserver can repeatedly evict and remount
  a boundary row, replacing its cached diff height with its shorter summary on each pass.
  Coalesce reentrant wakeups with the executing settle pass. A new sibling preview can mount before
  the previous preview's scheduled frame. Promote that frame to a pre-paint microtask for the new
  mount, but keep unmounts on the scheduled frame to avoid starving paint during range churn.
- Before releasing a deferred diff row's temporary `min-height`, reserve the actual scroll-range
  shortfall against its natural in-flow child geometry. A successful streamed patch can remove its
  status card while the hold still supplies that height; consuming its first removal reserve before
  the hold ends otherwise clamps the viewport backward when details arrive. Publish the replacement
  reserve before removing the hold, without acquiring a collapse owner. Explicit diff-view bottom
  replacement keeps its own physical-bottom policy; a held scrollbar keeps its range owner.
- While diff-view bottom-follow owns replacement, departing summaries must not acquire an activity
  collapse target or append reserve. Those owners block immediate physical-bottom correction until a
  later frame. The individually delayed sibling-preview case in `scroll-diff-preview.spec.ts` releases
  details separately after 400 ms and checks every frame for a bottom gap of at most 1 px and no reserve.
- Width reflow owns a stable visible message captured before the first changed-height batch is
  applied. Deferring prefix publication must not make later resize batches classify rows against an
  already-adjusted `scrollTop` and stale prefixes. If native layout clamps the destination before
  the host resize arrives, use the last observed position with the old prefixes unless there has
  been new input.
- Delayed, retained, and exiting render states are layout inputs. Their transitions must invalidate
  affected mounted and unmounted heights just like a user-controlled view setting.
- Layout invalidation signatures describe rendered geometry, not arbitrary data changes. They must
  include preview mode, thinking visibility, disclosure ownership and expansion, activity transition
  state, and any other value that changes row projection without dirtying rows for information-only
  updates.
- A preference that synchronously removes content, such as `/thinking`, captures a visible anchor
  before mutating the preference. That explicit anchor remains available to every layout-signature
  invalidation caused by the same synchronous state change; one pass must not consume it and let a
  second pass restore a competing generic anchor. Hiding file diffs in the same batch as a live
  edit follows this rule too. Retain the pre-toggle marker through that batch, yielding immediately
  to new input. If hiding previews exposes the end of the preceding turn above an anchored prompt,
  keep the prompt on Show while it remains in place. For reading within a response, capture the
  topmost fully painted prose on each toggle.
  `scroll-diff-preview.spec.ts` and `scroll-scrollbar-activity.spec.ts` exercise the
  same edit burst while following, wheel-detached and holding the native thumb.
- A layout invalidation that already owns an exact anchor must not queue a second generic row anchor
  while publishing measurements. Generic measurement callbacks queued around `/thinking` defer to its
  pending exact anchor. Releasing the temporary virtual pin reconciles that same marker before paint.
- Publishing row measurements must not capture a generic anchor between prefix-height scroll
  compensation and spacer publication. That intermediate DOM position applies the same height
  delta twice when restored, especially after a slow mount outlives the direct-input window.
  Explicit history, layout, and structural owners retain their normal precedence.
- Layout invalidation must not acquire a settling anchor while a scrollbar or touch pointer owns
  scrolling. Activity updates after pointerdown otherwise capture its current input epoch and restore
  an old position against later drag movement. `scroll-scrollbar-activity.spec.ts` covers this during
  continued tool grouping and completion, including a hold beyond the input-intent window.
- Touch momentum sends no further input events, so a layout anchor taken during it carries the current
  input epoch. Native movement must cancel that anchor, as it does after wheel and key input.
  Otherwise the settle pass writes every frame of the fling back. `scroll-touch.spec.ts` covers a
  fling during an edit burst.
- The compositor keeps a fling going while a long task keeps the page from drawing. Its movement then
  arrives with one late scroll event. Count the idle limit of momentum from the frame after the last
  movement, not from the movement itself. Otherwise a task longer than the limit, such as a history
  prepend, makes that event look like a layout shift, and the history anchor undoes it: in recordings
  by up to 1,648 px. `scroll-touch.spec.ts` covers a page that holds up drawing during a fling.
- A resize batch is a pure width reflow only when every reported inline size changed or the container
  font changed. Concurrent streaming, expansion, or content mutation makes it a content resize and
  uses normal height-correction ownership.
- CSS owns the webview root's responsive width. Never pin it to pixels read in a resize event:
  native iframe layout can precede that event, leaving a stale cap for a painted frame and retaining
  incorrect shrink-to-fit prompt margins after reflow. Hidden or temporary 300 x 150 iframe viewports
  must not become stored width constraints that survive reveal. Measure the actual container for
  reflow and anchor calculations. Viewport media queries and root sizing must switch together;
  a desktop sidebar inside an old narrow cap can squeeze the transcript to one character per line.
- The sticky prompt and its solid lower gap stay opaque while the preview rewraps on restore. Only
  the final decorative tail fades into the transcript; keep the overlay background transparent at
  that edge so it cannot flatten the gradient. The preview's own text may also fade when truncated.
- Width measurements may be deferred only while the mounted range still brackets the viewport.
  Publish pending metrics early if stale prefixes could leave uncovered space above or below the
  rendered range. When a detached width anchor owns the viewport, select its neighbors in the
  same prefix snapshot as the anchor. A corrected DOM offset can already reflect thousands of
  pixels of reflow above it. Use that pinned range for sticky prompt selection too.
  `performance.spec.ts` checks coverage and prompt identity while widening past a tall reply.
- Do not clear all offscreen height measurements during live resize. Keep them as provisional
  estimates while mounted rows reconcile. A structural ID change cancels the width owner before it can
  restore into a different ordered list.
- Host viewport resize and local container resize have different reserve semantics. A host resize
  releases synthetic bottom reserves; local panel growth or shrink reconciles and consumes reserves
  against the existing pinned bottom target.
- While bottom-follow owns the viewport, width reflow and its final measurement publication position
  at the new bottom before paint, without easing. Full-screen-to-narrow transitions must not animate
  through older content. A range shrink can clamp a recent PageDown destination before resize
  delivery. Without new input, that clamp at the physical bottom must not detach the reader.
  When two keys share a scroll event, measure the second movement from the first key's actual
  destination so returning to the bottom restarts follow. Recent input that restored follow must
  not delay the final width correction. Detached readers keep their anchor through the rounding
  of remounted rows above it. Subsequent content growth resumes normal easing.
  `scroll-auto-scroll.spec.ts` covers host and container narrowing in short and
  virtualized transcripts.
- Scrollbar inset is layout geometry. Track padding, sticky chrome, and bottom overlays must use the
  same current `offsetWidth - clientWidth` inset.
- Disable native browser scroll anchoring whenever Varro owns bottom-follow, measurement, history
  loading, activity exit, or edit geometry. Native anchoring and explicit anchor correction must not
  compensate the same mutation.

### Coordinate Spaces

- Virtual prefixes are row-only coordinates. `prefix.at(0)` is the start of the first message, not the
  start of the scroll container or track.
- Container `scrollTop` includes flow content before the first message. Today that content is track
  top padding plus the optional history banner and its margins.
- Every range lookup, first-visible lookup, metric fallback, and metric-based navigation target must
  convert between container coordinates and row-only virtual coordinates explicitly.
- Derive the row origin from structural chrome. Do not infer it from a row whose measured height or
  prefix may already be stale.
- A row can be visible while `scrollTop` is greater than its row-only prefix if pre-message chrome is
  still in the viewport. Such a row is not "above the anchor" for height correction.
- Virtual prefixes and `totalHeight` include message rows only. Pending-action rows, the trailing
  status/summary slot, append reserve, and activity-exit reserve are post-message flow chrome. Bottom
  distance includes their actual container height, but range lookup does not.
- Jump-to-latest is an overlay outside the scroll track. It must not change row measurement,
  `scrollHeight`, or prefixes.

### Visible Position Is The User-Facing Truth

- `scrollTop` is an implementation coordinate, not the visual result.
- Prepending history can legitimately increase `scrollTop` by thousands of pixels while keeping the
  same message at the same screen position.
- Tests for visible jumps must track the same mounted row and compare its `getBoundingClientRect().top`
  before and after scrolling or measurement.
- A scrollbar-coordinate jump is not automatically a content jump. A stable `scrollTop` is not
  proof that content stayed stable either.

### Scroll Ownership

- At any moment, one subsystem should own programmatic scrolling: bottom-follow, sticky navigation,
  history anchoring, edit visibility, or a direct user gesture.
- Programmatic settling must be bounded and conditional. Do not repeatedly call `scrollIntoView()`
  when the target is already aligned.
- Sticky navigation refreshes its remembered detached anchor after final alignment settles. Virtual
  core measurement can move the initial destination; retaining that earlier offset makes the next
  width resize restore a stale position. `scroll-sticky-reflow.spec.ts` covers this handoff.
- Answer jumps use the same bounded navigation ownership. Align the final or streaming text below
  the opaque part of the sticky prompt, skipping earlier progress in the same row. A downward jump
  keeps that answer's footer visible even when later turns follow it. See `answer-navigation.spec.ts`.
- Once navigation hides the sticky overlay for its source card, stale coalesced viewport geometry
  must not recreate that overlay while navigation still owns scrolling. The terminal-attachment
  navigation case in `layout.spec.ts` checks every frame of this handoff.
- Deferred bottom corrections retain the direct-input epoch as well as the session/request identity.
  A newer gesture cancels a queued forced correction even when the original request ID is unchanged.
- User interaction with the destination cancels navigation settling before editing or attachment
  actions change its geometry.
- Inline editing may keep its panel visible, but edit visibility corrections must not reactivate
  sticky navigation or bottom-follow.
- Expanding a compact activity disclosure or tool call takes ownership from bottom-follow so the
  clicked header stays fixed while its details grow below it. This includes running commands and
  Code Mode calls in the active tray, even when details arrive later.
- Collapsing that disclosure reserves any scroll-range shortfall before removing details below the
  summary. A later correction cannot undo a frame already clamped by the browser. Tool headers,
  including running commands in the active tray, reserve their `aria-controls` detail height the same
  way and keep the expansion anchor so the header stays fixed. `running-command-expand.spec.ts`
  covers opening, progress updates, scrolling back to the bottom, and bottom-pinned collapse.
- Capture disclosure geometry before releasing bottom-follow. Transfer any active exit reserve to the
  append reserve at the current viewport target, and keep departing activity out of reserve-consumption
  calculations until its exit ends. Clearing that space during the handoff clamps the viewport before
  the expansion anchor can restore it. `scroll-expansion-reserve.spec.ts` checks this transition.
- Once expansion geometry is restored, return to bottom-follow if it was active before the click and
  the viewport is still at the physical bottom. Opening Explored while its details fit must not leave
  later tool activity and streamed text unfollowed. An expansion that hides newer content stays detached.
- A tool's loading row can fit in the previous collapse reserve even when the details will overflow.
  Wait for the details or error before checking the bottom, without extending the geometry anchor's
  lifetime. Closing the tools inspected since follow paused also resumes follow if the viewport returns
  to the bottom. A tap can close a tool. A pan or other outer scroll input cancels the handoff;
  already-detached reading, editing, and diff focus must not re-enable follow.
- Expansion ownership is bounded and yields to direct outer wheel, transcript-scrolling keyboard, touch,
  scrollbar, or pointer movement. A stale expansion owner must not suppress a later view-change anchor.
  Wheel events consumed by a nested scroller do not transfer outer expansion ownership.
- Expanded reasoning is a nested scroller with its own follow state. Live reasoning opens at its latest
  line, eases toward growth with `BottomFollowMotion`, detaches on upward movement, and reattaches at
  its bottom. Completed reasoning opens at the top, and a followed block returns there on completion.
  Part snapshots must update the mounted block; recreating it loses the reader's position.
  A history refresh defers completed text to a bounded summary. An open block keeps the text it shows
  until its details load; replacing it with a loading label moves the transcript when a step starts.
  Live text streams beside the committed part, while row projection reads only committed text. Commit
  reasoning when it first becomes visible, or it stays hidden until it ends. An inline thought counts as
  output even when it is its step's only part. With automatic expansion, thoughts share the
  retention rule of inline file edits: each one that ran while the chat was open keeps its own row through
  later prompts, title-only ones included, and folds into Explored when the chat is reopened. An expanded
  thought stays open when it finishes.
  Collapsing or regrouping it would either move the transcript or leave reserved blank space. A remounted
  open block holds its last painted height while its details reload.
  `reasoning-follow.spec.ts` covers opening, growth, native wheel handoff, width reflow, history
  refreshes, automatic expansion, virtual remounts, and the next prompt.
- `chat.groupActiveEdits` opts file edits out of that retention. Running edits, patches included,
  use the active tray like any other tool and render there as compact rows. Toggling the setting is a
  layout mutation: capture a detached anchor before publishing, invalidate retained offscreen rows
  once, reserve inline edit rows leaving a bottom-pinned viewport, and promote running edits into the
  tray so they never vanish for a collection interval. Edits that finished before it was enabled group
  without a preview. Grouped edits never merge with consecutive edits to the same file, within a
  message or across steps: merging let a hidden newcomer represent the run, which dropped the grouped
  edit from Explored and painted it inline until the tray admitted the newcomer. Edits from one assistant message, such as parallel GPT or claude-agent calls,
  accumulate in that segment's slot as one block: each joins the visible block instead of queuing or
  being skipped as a short preview. Once the block spans two or more files it is one standard-height tool
  row stating the file count and finished line totals. Its file rows stay mounted and laid out
  behind that row, hidden and out of flow, so tray measurement and per-member exit reserves are
  unchanged and the tray keeps one row's height as files join. Every member stays until
  the last has run and had its preview, so the block collapses once. Edits from separate steps still
  take the slot one at a time. `group-active-edits.spec.ts` checks every frame for each backend's edit shape
  (claude-agent `edit`/`write`, v2 `patch`, v1 `apply_patch`) with the setting off, on, and toggled
  mid-turn; `VARRO_GROUP_EDITS_MATRIX=1` adds preview and thinking combinations.
- A structural anchor correction is allowed during a slow user gesture. It preserves the result of
  that gesture; it does not replace it. An intervening user-owned movement epoch cancels the queued
  correction.
- Preserve the direct-movement anchor's scroll coordinate when applying a structural correction.
  Otherwise the next scroll event can count the same correction again as user movement and retain
  a stale painted position for later layout invalidations.
- History ownership covers layout-driven movement only. Native keyboard scrolling, scrollbar
  movement, and trackpad momentum can continue after a prepend without another input event. Actual
  movement while input is still active immediately transfers ownership back to the user.
- Input intent without outer movement does not cancel history anchoring. An upward wheel at the
  physical top still needs the pending anchor while the page request runs.
- PageDown, Space, Shift+Space, Home, End, and arrow movement establish a user-owned destination once
  the browser moves the transcript. Later history, expansion, or resize compensation may account for
  content inserted above that destination but must not undo the native movement. Scrolling keys inside
  editable controls do not own the transcript.
  Native movement may precede its scroll notification. Defer the old destination's restoration,
  and translate it before measurement compensation advances the observed scroll coordinate.
  A corrected range can mount another overscan row after the scroll batch. If that row rewraps
  shorter and clamps the viewport, compensate from the corrected range's pre-clamp destination.
  Applying the entire height change to the clamped DOM position counts the clamp twice.
- A downward user movement during an append transition is a new lower bound. A later animation frame
  must never interpolate to a smaller `scrollTop` and visibly reverse the gesture.
- Width-resize anchoring is established before applying the first resize measurement. Wheel,
  keyboard, or scrollbar input publishes pending measurements and releases that resize anchor.
- When upward movement reveals an earlier message row above a still-visible assistant anchor,
  transfer the direct-movement anchor to that row and retire the pre-wheel resize prediction.
  Keep deliberate user-card anchoring. Keeping the old assistant row pinned farther down the viewport
  lets reflow move the newly visible content. `scroll-arrow-up-growth.spec.ts` checks this through
  repeated width changes before ArrowUp and subsequent streamed output.
- After direct movement, refine a tall-row anchor within its whole render item, ignoring both its
  saved element and descendant recovery tag. Otherwise refinement can stay trapped in the old,
  now-clipped block, whose wrapping shifts the next visible block during width reflow.
  `performance.spec.ts` covers both default and main-thread-first native wheel delivery.
- A width correction can synchronously change the virtual core and reflow a remounted row. Recheck
  the same anchor in a bounded synchronous settle before yielding, rather than exposing the first
  correction until the next animation frame.
  Range changes commit after the resize callback. They can unmount a rewrapped row whose new height is
  not published, so its spacer restores the old height above the anchor. Settle the anchor once more
  in a microtask after that commit. Keep it bounded and queue it only from resize delivery: the settle
  can mount rows, and their measurement must not queue another one. `performance.spec.ts` covers the
  jump with fixed row heights, and the inline-file-change reflow case in `layout.spec.ts` the loop.
- A bottom-pinned activity exit may temporarily reserve the disappearing flow space and freeze its
  existing bottom target. The reserve is a bounded geometry owner, must not compete with bottom-follow,
  and yields immediately to direct user movement, session replacement, or transition cancellation.
  A follower still easing through a burst, farther from the physical bottom than the removed space
  plus pending measured entrances, cannot be clamped by that exit or tray collapse. Do not arm an
  exit target, summary anchor, or reserve for it: freezing there reset the follower's momentum on
  every running edit that completed in the Mac DIF-06 D1 replay.
  Restoring its summary reserves only the scroll target's actual shortfall. Growth above the summary
  already extends the scroll range; adding the same position delta as reserve double-counts it and can
  accumulate more than a viewport of empty space. Keep the target at the requested coordinate, not the
  coordinate plus its shortfall. `scroll-activity-collapse.spec.ts` checks repeated reachable growth.
  Appended assistant steps must not start a measured append transition while this owner or its
  retained summary anchor is active. A group-collapse settle restores that summary instead of
  briefly jumping to a different bottom target and letting the summary undo it next frame.
  When continuation text releases that owner, transfer the hidden Thinking row's measured height
  into the consumable append reserve and collapse its placeholder. Keeping both the blank Thinking
  slot and entering text makes a short replacement scroll the preceding summary after the exit
  reserve is exhausted. Restore the row's normal height when Thinking is visible again, and clear
  the transfer on row removal or session replacement. Check every continuation frame, not only the
  exit frames or a single text-visible sample; combined reserved space must not grow during transfer.
  A summary below a separate active tray cannot own that tray's geometry, including when the tray
  belongs to an earlier assistant step. Release an already-retained summary owner before restoring
  it against that preview's growth, and do not recapture it on collapse. Preserve the painted scroll
  target and consume existing reserve instead.
- While following a standalone question, keep its answer controls stationary. Apply growth above it
  before paint, let the scroll range shrink when a tool exits, and keep the hidden Thinking slot
  collapsed. Detached readers and held scrollbars still own their positions.
- Reaching the physical bottom during an exit that began while detached reserves the remaining
  animated tray height. Otherwise the shrinking scroll range reverses the just-completed gesture.
- Transcript-scrolling keys release the old activity-exit target and summary anchor while handing its
  reserved space to the append reserve. The old exit target must not undo a downward key destination.
  If downward movement enters the reserved exit range, reserve the remaining animated height at the
  new destination before the next frame, even when it stops short of the physical bottom. Otherwise
  the shrinking range clamps the viewport backward. `scroll-activity-collapse.spec.ts` captures the
  keyboard destination synchronously and checks every subsequent exit and Thinking-handoff frame.
- Grabbing the scrollbar or beginning a touch scroll also releases the activity-exit target, retained
  summary anchor, and queued collapse correction without shrinking the scroll range. Bottom-follow
  yields while the pointer owns scrolling, including beyond the input-intent timeout.
  Disable native CSS scroll anchoring during this hold too: a detached non-virtualized list can
  otherwise let browser anchor adjustments fight its thumb position during activity growth.
  Restore the stylesheet's anchoring policy on release without writing a scroll position.
  Hold the track at its grabbed height for the whole gesture, with equal `min-height` and
  `max-height` and vertical `overflow: clip`. Chromium maps the held thumb's pixel position through
  the scroll range, so any range change remaps it, sometimes backward for a frame. That includes
  genuine growth and a reserve that reaches the page a frame after a replacement row. The fixed
  height absorbs detached tool churn in the same layout, and growth below it stays clipped until
  release. Capture the height on press. Between the endpoints, setting even an identical height
  during pointerdown can swallow the first native thumb move. Keep any existing spacer in place
  until the first scroll or track mutation, then apply the constraints and remove the spacer
  together. A click released without either leaves the original reserve alone. Disconnect the
  one-shot observer on release or teardown. `scroll-scrollbar-activity.spec.ts` checks a single
  move followed by a stationary hold both near the bottom and after dismissing a survey.
  Fold any existing reserve into the held height, and do not publish held-range reserve
  while it is in place. Measure content from in-flow children only: out-of-flow and sticky children
  paint where they are positioned, not where the content ends.
  On pointer release or cancellation, hand the held height's blank part to the bottom reserve before
  removing it, then discard reserve wholly below the viewport even if no further scroll or resize
  event arrives. Otherwise a later drag can inherit that obsolete range and land below every
  message. Preserve reserve intersecting the viewport and do not write a scroll position.
  If a correction leaves at least a viewport of empty range, shrink the held height to the content
  when the downward thumb first crosses the real bottom. Waiting until the last visible line disappears
  lets the user drag past it, then moves that same line backward when the browser clamps. Preserve
  partial reserve under a stationary thumb. If the whole viewport is already empty, let the browser
  clamp immediately. When hiding inline previews under a grabbed thumb, keep their space on
  the mounted rows until release, unmount, or re-enabling previews. Holding only the track
  can leave all the summaries above a stationary viewport, with no scroll or resize to recover.
  `scroll-scrollbar-activity.spec.ts` covers both the drag and the stationary toggle.
  When a bottom-pinned gesture releases ownership, refresh the follow target from its actual
  destination. A pre-drag target can describe a longer cold range and must not become append reserve.
  Finish activity-entry height animations immediately while the pointer owns scrolling. Their
  incremental growth otherwise changes native thumb mapping even when no JavaScript scroll write
  occurs. Preserve animation-end cleanup and restore normal entry timing on release.
  Cancel any measured append animation on pointerdown and reject new append animations while the
  pointer owns scrolling; their direct scroll writes must obey the same hold as the ordinary follower.
  A layout-driven bottom scroll event during that gesture must not recapture the exit anchor.
  `scroll-scrollbar-activity.spec.ts` uses native thumb drags during and after collapse, then checks
  detached streaming and explicit return to latest.
- While the thumb is held, tray exits, grouped activity, and other bottom collapses must not arm an
  exit target, summary anchor, or collapse settle. A downward drag is not upward intent, so
  bottom-follow stays pinned and every arming check still passes. An owner armed then captures the
  grab position, restores it against the thumb on each frame and track mutation, and snaps back after
  release (issue #35). Keep only the range the collapse removes, as append reserve at the current
  position. The same trap applies to any new bottom-pinned owner: pinned bookkeeping is not evidence
  that the viewport is at the physical bottom while an owner freezes the bottom target.
  `scroll-scrollbar-activity.spec.ts` drags down from a held exit with growth below it while tools keep
  finishing, then checks every held frame and the frames after release for reversal.
- Non-append insertion, removal, filtering, or view replacement may use a bounded structural owner.
  Capture before publishing the changed visible collection and restore after row reconciliation only
  when no stronger owner exists. Pure appends belong to bottom-follow or append-transition ownership.

The effective ownership order is:

| Owner | Starts from | Must yield to |
| --- | --- | --- |
| Direct user movement | wheel, keyboard, touch momentum, scrollbar drag | nothing except bounded geometry compensation for content above the anchor |
| Sticky navigation | sticky prompt activation | wheel, keyboard, pointer interaction, destination click, or a nested destination scroller |
| History anchoring | a page request at the upper boundary | actual user movement, session change, edit ownership, or explicit bottom follow |
| Edit visibility | entering inline edit | direct user movement, edit cancellation, or explicit bottom follow |
| Diff interaction | focusing or expanding diff content | direct movement, focus exit, collapse, or explicit bottom follow |
| Expansion anchoring | expanding a disclosure or diff | outer wheel, transcript keyboard, touch/scrollbar/pointer movement, or expiry |
| Structural reconciliation | non-append visible collection change | direct movement, stronger owner, session/order change, or bounded completion |
| Width resize | changed row inline size or container font | direct movement, structural change, navigation, or settled publication |
| Activity exit reserve | a bottom-pinned compact activity begins exiting, never under a held scrollbar thumb | direct user movement, session change, transition cancellation, or completion |
| Bottom follow | initial load, send, or explicit jump to latest | upward user movement, sticky navigation, editing, or expansion ownership |

Direct input acquires ownership only when it can affect the transcript:

- Normalize wheel line and page units before classifying movement.
- Let nested scroll containers consume wheel movement they can handle.
- Ignore transcript-scrolling keys from inputs, textareas, selects, and editable composer content.
- Mouse pointer ownership begins from the scrollbar gutter or another explicit transcript interaction;
  touch owns the scroll surface.
- Native panning emits `pointercancel` while the finger is still down. Retain touch ownership until
  `touchend` or `touchcancel`, and use passive touch movement to release bottom-follow on upward outer
  intent before the native scroll event. Nested scrollers and horizontal swipes do not detach follow.
  A tap retains follow; upward reading stays detached through momentum and later streamed output.
  Listen on the original touch target for the duration of the gesture. If a row or sticky preview
  unmounts, the remaining events still reach that element but no longer bubble to the document.
  Keep the minimum track height during a pan, but allow growth. The fixed maximum used for a
  scrollbar thumb would clip a history prepend and clamp its anchor correction.
  `scroll-touch.spec.ts` covers release, native cancellation, history arriving under a finger,
  fling reversals, detached streaming, and return to latest.
  When retained placeholders hydrate after release, measure them together. If the shorter content
  clamps the viewport, compensate from the pre-clamp destination for that input epoch.
- A finger can move the transcript without a registered press: it came down while the opening
  transcript was empty or covered, the `pointerdown` was lost, or it was not the primary pointer. Take
  touch ownership from the first movement or scroll event of that finger, before follow can write
  over it. If the browser does not pan with such a finger, keep following. `scroll-touch.spec.ts`
  covers the lost and non-primary press, `sticky-cold-open.spec.ts` the opening transcript.
- Nested wheel input still cancels sticky settling because the user has interacted with the
  destination, even when it does not own the outer transcript.

### Bottom Follow, Editing, And Flow Chrome

- Programmatic scroll events that match the expected target do not disengage bottom follow. Layout
  drift without upward-user evidence does not disengage it either. A follow lock yields only to
  intentional upward movement or another explicit owner.
- Bottom follow remains active frame by frame while streaming or geometry is unsettled. It may stop
  only after track height, bottom target, and distance from bottom stabilize; stream observation
  requires consecutive stable frames.
- Upward outer wheel intent releases bottom-follow even for subpixel trackpad deltas before native
  movement. Confirmed upward user movement takes precedence over the expected-target tolerance;
  matching a recent programmatic destination must not swallow the gesture. While following live output,
  deliver wheel intent with a non-passive listener and apply its first upward step during the ownership
  handoff. Otherwise Chromium can add an already-submitted follow write to the native destination even
  after the follow loop is cancelled. Idle and detached reading use passive wheel delivery unless
  `varro.chat.answerScrollGestures` is enabled and the user holds Cmd on macOS or Ctrl elsewhere.
  Confirm the modifier through keyboard or pointer input because Chromium also sets `ctrlKey` on
  pinch events. Only intercept a gesture over an answer when the requested edge is hidden and a
  nested scroller cannot consume it. Suppress the rest of that fling after the jump.
- Initial positioning also requires consecutive stable frames. Keep initial measurement corrections
  immediate until then, so row sizing delivered after the first frame does not start animated follow.
  Leaving a busy chat can start the follower before the next transcript arrives. Do not count frames
  of the empty list toward settlement. `scroll-session-return.spec.ts` delays the reply and checks
  the running command's position on every visible frame.
- Settlement compares against the position the browser can reach, not the one requested. At fractional
  zoom, `scrollHeight - clientHeight` can exceed the maximum `scrollTop` by more than the 1 px
  tolerance, which kept the loading cover up forever (#87). A clamped bottom write records that
  shortfall for its exact geometry, and `getDistanceFromBottom` subtracts it. Do not widen the
  tolerance instead. A viewport that grows during initial positioning also moves the bottom without
  changing the track height, so refresh the recorded bottom in both cases.
- Every path that puts the loading cover up must leave a scheduled owner that takes it down. A failed
  folder switch returns the old rows when the pending selection clears, so positioning waits for that
  change as well as for message loading. Chromium keeps an in-flight wheel gesture on the list it
  started in, even while that list is hidden, so the end of a trackpad scroll reaches the next
  session. Downward input must not cancel the initial positioning frame; upward input releases the
  cover. If the opening buffer has yet to mount, translate a mounted row by the actual scroll
  movement before shorter rows can clamp the destination. The scroll event can arrive after
  measurement. `scroll-auto-scroll.spec.ts` covers both event orders with 60 px rows and a
  160 px estimate. Drop that row once a scroll leaves it outside the mounted range. If the start of
  the list blocks its correction, hold the row painted there instead. Either one kept as the anchor
  moves the reader as soon as an older page makes room above. The same spec delivers that page after
  a first wheel that jumps or overshoots.
  A width reflow that ends early must restart the follower it suspended.
- Returning from a hidden editor catches bottom-follow up before paint, without easing through output
  accumulated while hidden. Keep late restoration measurements immediate until consecutive stable
  frames agree, then restore normal easing. A follow-frame gap of at least 1,000 ms also catches up
  immediately because host occlusion can suspend frames without a visibility event. This must not
  reattach detached readers or override editing, navigation, diff, or pointer ownership.
- The extension does not send live text to a hidden view, and VS Code can hide a view without a
  `visibilitychange` event inside it. When VS Code shows the view again, the host posts `view/shown`,
  so output that follows appears without easing, and then the missed text as one delta per part,
  before any newer text. Do not rely on `document.hidden`, or on a transcript read alone: a read is
  discarded when newer text arrives before it completes, which is the normal case while a reply
  streams. `MissedStreamText` drops text that a finished part delivered in full. The host does not
  replay after the view reloaded or opened another chat, because that read the transcript already.
- Stable frames do not mean the reader is caught up. Over a remote connection, output missed while
  hidden or disconnected arrives with the next transcript, long after the layout settled. Until a
  transcript requested since the return has been rendered, follow stays immediate and new text, tools,
  and rows skip pacing and entrance animations. A failed, discarded, or older request does not end
  that state, so nothing may leave it waiting on chance: a reply discarded by a new message is
  requested again at once, and a failed request is retried after 1, 4, and 15 seconds while the same
  session is open. `scroll-missed-transcript.spec.ts` delays, loses, and discards the reply, checks
  every painted frame, and checks that live text eases again afterwards.
- A host can set `hostCapabilities.holdsTextOnReturn`. A follower then keeps the text on screen instead
  of moving to the new end. `ReturnHold` in `MessageList.tsx` detaches the follower and saves the
  topmost painted block when the page is hidden, or just before a transcript missed during a
  disconnection is applied to a visible page. It does not detach when a sync is only expected: an
  expectation can stay open while live text continues. Ordinary detached and structural anchoring
  keep the block in place. Once the page is visible, nothing is missing, and the height has settled,
  less than a third of a viewport of new output resumes following with normal easing. More stays
  below, behind the New replies button. Any request for the end wins, also while the missed
  transcript is on its way, and a transcript that no longer contains the held row opens at its end
  before paint. A waiting question or permission does not move the text: the button names it.
  Never enable this by default, as VS Code catches up instead. `scroll-return-hold.spec.ts` checks
  the held text on every painted frame.
- Resumed bottom-follow retires pre-suspension activity-collapse targets and trailing reserves before
  choosing its destination, including late restore measurements until the follower settles. A completed
  turn can otherwise remain at the physical bottom with every real row above the viewport. Check the
  final answer's visible bounds, not only bottom distance. `scroll-hidden-completion.spec.ts` completes
  a turn with suspended frames and checks short and virtualized histories, with and without visibility
  events, while retaining detached reading positions.
- While that resumed follower is pending, a short-lived track mutation observer reconciles trailing
  DOM growth that lands after resize delivery and before the next follow tick. Disconnect it on
  settlement, cancellation, session/input ownership changes, or unmount. At-bottom mutations must not
  reset settlement. The hidden-activity regression includes late 24 px chrome growth and a native
  wheel handoff before that growth; the latter must preserve the reader's new position.
- Activity-summary settling and bottom-follow share the pending-frame clock. Cancelling or replacing
  the follower must not reset a rendering gap while its summary owner still has a pending frame.
  Both owners detect resumed rendering and release obsolete reserves before restoring an old target.
  Reset the clock when settling becomes idle, on direct scroll cancellation, and on session replacement;
  ordinary idle time is not evidence of suspended rendering. Repeated tray collapses reserve only the
  actual target shortfall after accounting for replacement growth, even before frames resume.
  Do not restore a summary against a zero-height scrollport. `scroll-hidden-activity.spec.ts` checks
  busy activity, completion just before reveal, and detached reading at narrow and desktop widths
  without a visibility event or inflated tool heights.
- Keep the transcript hidden behind its loading indicator through initial positioning and any initial
  viewport-filling history fetch. Reaching the end of the first page is not a ready-to-paint state when
  compact tool rows leave that page shorter than the viewport. Reveal only after the final bottom
  position settles; direct user ownership releases this initial visibility hold. An active turn can
  reveal immediately when its snapshot fills the viewport, but must not reveal a short page or an
  intermediate prepend while the initial fill is underway. `sticky-cold-open.spec.ts` checks the
  latest reply on every visible frame.
- Leaving a session while detached saves a DOM-free anchor and the newest message ID in
  `lib/reading-positions.ts`. Capture in an effect's compute phase or on list cleanup, while the
  outgoing rows are still mounted, and only for a transcript that was revealed. A switch to a session
  in another folder removes them when `pendingSessionSelectionId` is set, before the active session
  changes. Unmounting removes the
  composer first, so the list has already grown and may be clamped to its new bottom: correct the
  distance and anchor to the last observed viewport before judging them. Leaving at the bottom deletes
  the entry. An ordinary return makes `readingRestore` the only scroll owner behind the loading
  cover: bottom follow is off, the virtual range is selected from the anchor on the first render, and
  measurement, changed-layout, width, and structural owners wait. Any owner that normally yields only to
  bottom follow must also yield to it, or it records an anchor at the unpositioned `scrollTop`. It loads
  at most two older pages, then falls back to the bottom. Direct input or a scroll-to-bottom request ends
  it. After the reveal, a structural anchor holds late row work. Host-opened sessions, sends, waiting
  permissions, and waiting questions open at the bottom, including a prompt that arrives while the
  position settles. Selection reads questions before the reveal when a position is saved. `reading-position.spec.ts` checks the same
  text block on every visible frame.
- User-detached follow reattaches after genuine downward movement reaches the reattachment threshold, or
  an explicit outer downward wheel at the physical bottom. That wheel resumes disclosure-paused follow
  even when the expanded transcript still fits and the browser cannot emit a scroll event. It respects
  edit and diff-focus ownership and does not interrupt active follow. Zero-delta and resize-generated
  scroll events cannot reattach.
- Pure bottom-followed assistant appends below the virtualization threshold may claim a one-time row
  entrance. Sent user rows and image rows mount at their final geometry immediately: a user card must
  remain continuously painted through optimistic acknowledgement and the Thinking handoff. Once
  measurement is active, append rows publish final heights immediately and any reveal transition moves
  only the viewport. Advance this reveal by at most 20 ms per frame so a missed paint does not
  produce a catch-up jump. A suspended editor still catches up immediately after a gap of at least
  1,000 ms. Remounting history must not replay entrance animation.
- Sending in an existing chat preserves the conversational context: the new user card enters from the
  bottom while the preceding response remains visible. It must never align the new card to the
  transcript top. This established behavior applies to typed prompts, generated actions such as
  "Implement plan", and queued follow-ups, and must not change at the virtualization threshold.
  If the reader is detached, the send request positions at the existing bottom synchronously before
  publishing the optimistic card. Only the appended content uses the normal smooth reveal, not the
  trip through older history. The request hook runs inside the send batch before row reconciliation.
- Only the first turn in an empty chat may align its user card to the message-jump inset and create
  enough trailing reserve to make that destination reachable. Assistant growth consumes that reserve
  while direct transcript input cancels destination settling. Measured appends retain their
  viewport-only transition so provisional row reconciliation cannot create a large jump.
- Steering, including a queued message sent as a steer, preserves the current follow owner rather
  than issuing a send-time jump. An admitted steering card releases a retained activity-summary
  anchor so bottom-follow can reveal it. Admission can also group a running tool after the card
  has mounted; never capture a summary anchor with a user card below it. Its complete optimistic
  text, image, or terminal attachment leaves nothing to change the held signature, so the card stays
  below the fold until an unrelated mutation. `steering-large-scroll.spec.ts` covers these sends.
  A reader detached before steering or while admission is
  pending stays detached; neither admission nor queue removal may reattach them.
- A first turn that already fits at scroll position zero keeps that position without an alignment
  reserve. Track `min-height` can hide a small unreachable target, and repeated reconciliation then
  accumulates blank reserve until the scrollbar appears. `scroll-short-transcript.spec.ts` covers
  the native first send, its initial settling, and subsequent activity every frame.
- Composer growth from wrapped text, new lines, or attachments immediately reconciles bottom-follow
  before paint, without easing. Detached readers retain their position. Later transcript growth keeps
  normal follow motion.
- A font change can shrink both the transcript and the composer. When following the bottom, use the
  new content height before the composer resize is observed. Reserving the old position can leave an
  entire viewport of blank space even at zero bottom gap. `scroll-resize-observer.spec.ts` checks the
  last reply and the reserve on every frame while increasing and resetting the font.
- Unannounced composer shrinkage, such as an active-editor chip leaving when its tab closes, is
  handled by the container observer. Layout has already clamped the bottom-followed viewport by then.
  Commit the lost-space reserve spacer before restoring the previous bottom; a scroll write against
  the uncommitted range keeps the clamp for a painted frame. This runs only on container delivery,
  so the spacer's track resize is still delivered in the same frame. A detached reader closer to
  the bottom than the growth is clamped too: when its last observed position became unreachable and
  the clamped position is the new maximum, reserve only that shortfall at the reader's own position,
  then restore it without arming bottom-follow. Size that reserve from in-flow content when the
  transcript stops overflowing; track `min-height` otherwise hides the missing room. Release it once
  user movement reaches the top of content that fits without it. Keep an existing reserve target if
  it is larger. Yield to direct input from the last idle window that no scroll event has observed
  yet, so a pre-movement position never undoes it; older input that moved nothing must not disable
  the protection. Also yield to width reflow, the scrollbar thumb, sticky navigation, editing, diff
  focus, expansion, structural, and history owners. `scroll-auto-scroll.spec.ts` samples closing and
  reopening from a later observer, before each paint. It covers pinned, detached, barely overflowing,
  horizontally wheeled, 125%-scale, and same-task layout-forced readers, plus movement in the same
  frame as the shrink. A layout read after the shrink commits, such as the composer measuring a
  cleared draft, clamps before the frame, so the clamp's scroll event arrives before the observer.
  The scroll handler records upward movement without new input that lands on the maximum, outside a
  held thumb, and the observer pass restores that pre-clamp position. Clearing a multi-line draft
  covers this order.
- A composer block can leave in the same update that appends a message. The follow write for that
  message runs before the container observer and would record the clamped position as the bottom, so
  ordinary follow first reserves viewport growth the observer has not seen. Explicit navigation,
  host and width resizing, initial positioning, editing, and a transcript that shrank by more than
  the viewport grew keep their own destination. Composer growth sizes the remaining reserve from its
  fixed target, because a follow write earlier in the frame can already have reconciled it with the
  smaller viewport. Subtracting the resize again clamps the viewport backward.
  `scroll-composer-reserve.spec.ts` checks a visible paragraph on every frame for both directions.
- The fixed-target branch of activity-summary restoration has not been observed across a paint.
  Exit completion is queued as a microtask in the task that publishes `is-exiting`, which is
  `display: none`, so exiting keys and the held target are cleared before the next paint. Geometry
  reads earlier in that chain can still force layout. A November 26 investigation shrank the
  composer inside that task and found no clamped frame. Recheck this branch's reserve-then-write
  ordering if exits ever span frames again.
- Send-time composer collapse eases its held minimum height over 220 ms. Before each shrinking frame,
  reserve only the scroll-range shortfall at the current painted scroll position. Reserving the whole
  height delta makes bottom-follow chase temporary space and leaves an unnecessary trailing reserve.
  Predict the integer `clientHeight` from the borderless scrollport's fractional height plus the
  disappearing slice. Rounding each slice up can create a persistent 1 px reserve even when the
  scrollport's integer height does not change. Keep genuine rounded shortfalls until content consumes
  them; do not clear other owners' reserves when the composer finishes.
  Keep the toolbar against the bottom border throughout the hold and collapse. Measure natural height
  by subtracting the divider's auto-margin space without releasing the hold. Reduced motion releases
  immediately; session replacement and disposal cancel the frame loop.
  `composer-send-collapse.spec.ts` and the send-time panel case in
  `scroll-auto-scroll.spec.ts` cover the height transition and transcript position.
- The append reserve is general bottom-pinned flow geometry, not only activity-exit state. It may
  replace space lost from trays, todo collapse, external panels, or local container changes. Real
  appended growth consumes it while its original bottom target remains fixed.
- Removing a message block below a detached reader must reserve any scroll-range shortfall before
  removal, without arming a bottom-follow or collapse scroll owner. Activity trays follow the same rule:
  a finishing tool otherwise clamps a reader just above the bottom, and the later reserve and anchor
  corrections move them again. `reasoning-follow.spec.ts` checks every frame of three tool completions. Dismissing follow-ups near the
  bottom otherwise clamps the already-painted answer backward. `followups.spec.ts` checks both
  viewport preservation and subsequent native upward movement at narrow and wide widths.
- Reserve consumption accounts for pending row-rounding reductions. A queued tool entering a freed
  tray slot can otherwise consume the last reserved pixel before a deferred correction removes it,
  clamping the viewport backward. A deferred rounding write must recreate the required reserve even
  when replacement growth has already consumed the spacer completely.
  Do not seed a rounding reserve at scroll position zero. Track minimum height can hide unused room,
  so repeated fractional tool corrections otherwise accumulate a pixel per collapse despite that room.
  `scroll-auto-scroll.spec.ts` checks the same anchor every frame
  through this replacement and the subsequent full collapse.
- A fixed collapse target does not consume reserve, but it still reserves pending row-rounding
  reductions. A fractional tray reserves its exact height while its row also loses a whole-pixel
  correction; the October 2 v1 and v2 replays clamped bottom-pinned transcripts by 1 px on most
  tool groupings. `scroll-tool-grouping.spec.ts` amplifies the tray fraction and checks every frame.
  Reasoning exits also reserve the source row's already-applied rounding correction before
  publishing exit membership. An explicit measurement can remove that correction before it becomes
  a pending observer reduction, including below the virtualization threshold.
  When the last non-exiting item leaves a tray, reserve the tray wrapper's own block padding once.
  Padding inside the measured item is already included; wrapper padding is not. Fractional wrapper
  padding must not leave the scroll range a pixel short when the wrapper is finally removed.
  `scroll-reasoning-exit.spec.ts` checks the pre-exit budget and a painted marker through the handoff.
- Commit a newly recreated reserve spacer before applying a reducing row-rounding correction.
  Solid's deferred signal publication can otherwise leave no spacer in the DOM during the style
  write, even though the next rendered frame reports a sufficient reserve. That ordering produced
  a one-pixel browser clamp during ordinary streamed text after tools.
  `scroll-streaming-patch-failure.spec.ts` checks both this correction and delayed diff-height release
  with previews enabled and disabled.
- Automatic todo completion and removal announce their disappearing block, margins, and parent gap
  before changing the layout. A later ResizeObserver correction is insufficient: the September 11
  editor replay briefly clamped the transcript backward by 139 px when its todo panel disappeared.
  `scroll-auto-scroll.spec.ts` checks automatic completion and clearing at removal and frame boundaries.
  Grouped composer blocks sit in `display: contents` slots, so the parent gap comes from the nearest
  ancestor that lays them out. A block hidden behind another composer tab has no box and reserves
  nothing.
- The trailing Thinking, loading, empty-reserve, and Worked states share one post-message slot. The
  slot stays invisibly reserved while inline edits replace its label, and takes no height while an
  active tool is visible so no space opens below the tool. Active tools appear and leave immediately,
  without a fold animation. Content never scrolls backward at these swaps, and Thinking keeps its
  normal distance from the content above it. Do not show a tool-specific Waiting indicator. The
  normal Thinking verb cycle resumes when eligible.
  Its elapsed time counts from the latest completed
  text, reasoning, tool, or assistant event in the current turn, falling back to the turn's loading start.
  Ordinary streaming activity does not reset it. Verb rotation and the initial 1-second elapsed-label
  delay count from the turn's loading start, falling back to its prompt creation time on hydration.
  Completions do not restart the verb cycle or hide an elapsed label after that initial delay.
  The loading row also omits the elapsed label when the immediately
  preceding rendered active tool displays its own duration, regardless of the timer values. Completed
  tool durations do not suppress the loading timer. Preserve its shimmer, dots, and
  24 px slot; compaction and the Background process card retain their existing priority. Historical
  running parts must not affect the current turn's loading indicator. The slot may also remain
  invisibly reserved while streaming text or retained previews replace its label. Debounce
  label reappearance and reserve release so short transitions do not collapse and regrow the bottom.
  Transferring the hidden slot into the append reserve flushes the collapse and the added reserve
  together. Reserve reconciliation reads committed values, so a deferred write let it drop the
  transferred height and clamp a short transcript back by the slot's 24 px when a tray handed off to
  an edit card with previews enabled.
- V2 background shell work keeps that slot in a Background process card after a terminal assistant response. A completed
  tool call only confirms that the process was launched. Suppress Worked until the process finishes
  and the resumed response settles; preserve the card while the new assistant message is being loaded.
  Use the standard tool-card border and hourglass, with the process's elapsed time aligned on the right.
  Restore this state from the running-shell snapshot on reload, and retain the existing scroll owner.
  A successful model execution does not clear session-owned running shells. Keep waiting through
  each command's exit and automatic follow-up; only apply the missed-follow-up grace after the last
  command exits. Do not guess that a command is detached from its name or elapsed time. Unowned
  processes do not affect session completion; interrupted or failed executions must not be restored
  as waiting by a stale shell snapshot.
  Metadata-only and automatic user notices do not end the preceding dialog or replace its final
  response candidate. Keep the background slot and suppress Worked through split notice delivery;
  only a real prompt or the resumed assistant changes that ownership. Explicit resume markers still
  preserve the existing pause-summary boundary.
   `scroll-background-handoff.spec.ts` checks short and measured transcripts frame by frame.
  Clicking the card opens a process dialog owned outside the loading slot. Preserve
  the transcript's geometry and scroll owner, keep loaded logs through completion and server
  cleanup, and release the dialog on close or session switch. Fetch only session-owned process
  details and bounded output chunks while the dialog is open; never rerun recorded commands.
  The card includes a bounded, single-line command summary from the background status, with
  ellipsis for narrow views. Keep its timer and disclosure arrow visible, and retain the command
  through the shell-exit and resume handoff without carrying it into another session.
  Output preserves lines by default with horizontal scrolling and optional wrapping. Its own
  follow control yields when the reader scrolls up, resumes on explicit Follow, and never changes
  the transcript's scroll owner. Presentation controls must not issue additional log requests.
  Wait for completion is an explicit, persisted Varro choice. Disabling it marks the process as a
  service without stopping it or changing OpenCode's exit notifications. Only awaited shells keep
  the loading slot pending or stop with the chat; services stay inspectable in compact queue-style
  rows above the composer, outside the scrolling transcript, and can
  be stopped individually. A service must not clear another job's completion handoff or hide active
  model execution. Process mutations verify session ownership and update controls only after success.
  Stopping the last running process closes the dialog after acknowledgement. Failed stops keep it
  open with the error; stopping one of several running processes keeps the dialog and retained logs.
  A bounded, tool-free one-shot judgment uses the owning session's model to classify new processes.
  Persistent servers and watchers become non-blocking automatically; finite jobs stay awaited.
  Ambiguity, missing model/generation support, invalid output, and judge failures leave work blocking.
  Do not delay status snapshots for the judgment or overwrite an explicit choice with a late result.
  The sessions list shows running-service counts; the chat header does not.
  Automatic choices are reviewed at 5, 10, 20 and 30 minutes from launch, then every 30 minutes.
  Persist the next review separately from manual ownership. A manual wait/no-wait choice cancels
  scheduled and in-flight automatic work and remains authoritative after reload or in another view.
  Reviews refresh live shells before judging, stop after exit/deletion, and publish changed status
  without creating prompts or modifying the owning session's messages or timestamps.
  Service rows and list badges use process-owned counts, not optimistic busy/idle/retry state.
  Sending, queueing, steering and terminal text must not clear them or require session reselection.
  Clear counts only on explicit authoritative zero or a current server snapshot; protect those
  updates from older snapshots independently of the chat status mutation clock.
- A failed assistant attempt with retry metadata is not a final response while the turn is working,
  even if it has completed partial text and `finish: error`. Keep the loading slot through retry and
  the next empty attempt; do not briefly insert Worked. `automatic-retry.spec.ts` checks that handoff
  and the gap from the retry notice to Thinking every frame.
- The trailing Worked summary and final-answer marker require settled execution and presentation.
  A message completion timestamp or `finish: stop` alone does not prove the session is finished.
  Revoke both when work resumes, including a retained summary, and keep them absent through
  background notices and continuation loading. Show them only for the settled continuation.
  Earlier completed turns keep their summaries and markers while a new turn runs.
  `MessageList.rendering.test.ts` covers busy, retry, local loading, child execution, streaming,
  and background handoffs.
- Follow-ups use that same settled final-response identity. New inference requires an observed
  unfinished assistant or new live prompt, or an unread opening captured before acknowledging it.
  Unread eligibility compares answer completion with the previous seen timestamp. A busy snapshot
  alone, an idle read-history load, or a virtual row mount must never admit inference.
  Cache-only retrieval restores current suggestions without model calls. The host persists admission
  before inference and caches results, abstentions, failures, and explicit dismissals across reloads.
  Completed results committed to the cache survive reloads; a pending admission is not a durable
  generation job. Once admitted, closing the originating editor does not cancel the bounded attempt
  while its extension host remains alive. Unfinished generation is not guaranteed to recover after
  whole-host shutdown, even if the backend survives. Readers stop waiting after a bounded interval and
  may return empty. Expiry of the pending-wait grace period must not release admission or trigger
  regeneration: the original request may already have consumed tokens or subscription quota.
  Navigation and invalidation do not persist dismissal; closing the card or an accepted action does.
  An accepted new turn clears prior suggestion contents and retires pending results for that session,
  retaining compact admission metadata. Rejected sends do not clear the cache.
  Follow-up persistence lives in Varro's shared `followups/cache.json`, not workspace state. All
  admissions, dismissals, completions, retirements, and legacy workspace merges share a cross-process
  lock and atomic file replacement. Migration preserves admission and lets dismissal win; it removes
  the old workspace key only after committing. Retiring suggestion text must not remove admission.
  Only source responses explicitly identified as Build are eligible, in both the webview and host.
  Follow-ups default to enabled; the application-scoped `chat.followupsEnabled` opt-out gates both
  display and host inference. An unset `chat.followupModel` uses the current session model and reasoning
  variant. Model, reasoning, or enabled-state changes invalidate pending presentation without admitting
  another inference for the same turn.
  The model supplies a bounded plain-text summary with zero to three title/prompt pairs; prompt hints
  use the shared tooltip component, and the close control uses the shared icon.
  Suggestions are optional post-message flow chrome outside row-only prefixes. Arrival leaves focus
  and detached anchors unchanged. Opening existing history keeps its initial loading cover through a
  cache-only lookup and final bottom positioning, so cached suggestions are included in the first
  revealed layout. The lookup never generates or waits for pending inference and holds reveal for at
  most two seconds. A miss releases the cover before requesting suggestions; later results and fresh
  live-turn suggestions use normal smooth bottom-follow. Never re-hide an already-open transcript,
  snap to a late card, or reattach detached readers. `followups.spec.ts` samples from before startup to
  catch an answer-only frame followed by a layout shift, not just the card's arrival frames.
  Replies have no "files changed" summary. It was fetched after its row mounted, so it appeared late,
  under interim replies, and moved the transcript. File edits show only in their own tool cards.
  Dismissal reserves disappearing space through the existing block removal handler. Clicking an action
  sends its prompt immediately without a confirmation dialog,
  using the normal session-targeted send path while preserving the main draft and attachments.
  Remove the suggestion card in the same optimistic-publication batch that inserts its compact
  action row, not after network admission. On rejection, restore it only while the original source
  and view still own the send; do not persist dismissal until admission succeeds.
  Collapsed sent follow-ups use the same compact play-icon action styling as Implement the plan.
  Clicking the title expands a read-only panel with the sent prompt and a copy button. All follow-ups
  shows the individual instructions as a numbered list. Copy preserves the complete original prompt.
  Expansion belongs to the message ID and survives virtual remounts. Explicit `followupTitle` attribution
  travels with the optimistic message and native V2 metadata, surviving inbox delivery and history
  reloads. The full text remains the model input. Follow-up actions do not receive prompt numbers,
  sticky prompt ownership, navigation dots, composer-history entries, or user edit controls. Never
  infer action attribution from matching prompt text or hide attached content under an action label.
  Pending sends disable the card buttons; rejected sends retain the card with an inline retryable
  error and do not persist dismissal. Model, workspace, session, source text,
  pending input, editing, or renewed work invalidates suggestions without automatic retry.
- A terminal parent response does not finish the turn while any descendant session is busy or retrying.
  Suppress the trailing Worked summary, including a retained summary, until those sessions settle.
  Keep the existing loading slot and the composer's subagent-waiting status. Show that status when
  at least one working descendant has no running card header half-visible in the viewport. Shared
  intersection observation accounts for scroll clipping and virtual unmounts without scanning on scroll.
- Starting the next turn moves the previous Worked summary from the shared trailing slot into its
  assistant row. Its painted top must remain fixed across that ownership handoff; row-local spacing
  must match the spacing previously supplied by the assistant row boundary.
  The row's whole-pixel correction spacer stays between the answer and Worked in both places. Behind
  Worked, it let the summary jump up by the corrected fraction. `followups.spec.ts` checks every frame.
- While inline editing is active, keep the top of the inline editor at or below the sticky message-jump
  inset. Measure the composer slot that replaces the aligned card. The row also includes spacing above
  the card, so clamping the row moves the transcript when editing an aligned prompt.
  Clamp native and wheel movement at that boundary and settle for bounded frames. Editing never
  re-enables bottom follow. Hide the older-history banner during editing but keep its layout space.
  Removing its height and margin shifts the clicked prompt when older pages are still unloaded.
- Entering inline edit reveals the relocated composer when it lands below the fold, such as when
  editing the latest prompt. Scroll only as far as that boundary allows; the editor top wins when the
  composer is taller than the viewport. `message-edit-hover.spec.ts` covers the latest prompt.
- Submitting an inline edit suppresses the abandoned turn's Worked summary before replacement
  publication. Announce that disappearing block before removing it and reserve only the scroll-range
  shortfall, without changing the edit scroll owner. Restoring the summary or publishing replacement
  content consumes the reserve. `scroll-auto-scroll.spec.ts` checks every delayed-deletion frame.
- The inline composer replaces a real prompt card and remains a sticky collision boundary. The
  preceding sticky prompt must yield to it so the edit banner and Cancel control stay actionable.
- Focused diff content owns local interaction geometry and pauses bottom follow. Resume only if follow
  was active before focus and no user movement superseded it. Expanding or collapsing a diff
  disengages follow. Opening an overlay hides composer panels. Reserve the lost scroll range so
  the reader keeps the same position through open and close, whether they clicked the header or
  the preview. Moving focus to the overlay's close button must not resume follow.
- Diff blur decides whether to resume follow after the current native event finishes propagating.
  Blur can occur during wheel capture, before the transcript receives the same upward input. Cancel
  that resume on outer upward-wheel intent even when diff focus has already disabled auto-scroll.

### Animated Row Transitions

- A compact activity part follows `delayed -> visible active/completed -> retained -> exiting -> grouped`.
  Tool previews appear at full height and opacity without an entrance animation and skip `exiting`:
  after retention, group them immediately without a disappearing or height-collapse animation.
  Reserve their disappearing flow space before publishing removal, and
  admit the next queued tool in the same update. When one preview replaces another, reuse its tray
  and skip the replacement's entrance animation, including completed previews waiting to group.
  Reasoning still passes through `exiting`, but without a visual animation: the exiting item is
  `display: none`, and exit completion moves it to `grouped` on the next microtask.
  Newly observed live tools share a 100 ms collection interval and a 1,200 ms preview deadline.
  Admit them one at a time, at least 120 ms after the preceding admission's painted-frame callback.
  Nonempty text and standalone content split activity into segments, and each segment owns one slot.
  At most one item occupies a segment's tray, including retained and exiting items. Queue the rest
  until an exit frees that slot, and give each admitted item at least 600 ms of preview time. The one
  exception is an accumulated block of grouped edits from one message, described above. Running
  tools retain their actual state. Queued completed tools with a known duration below 500 ms group
  directly when another ungrouped tool in the same segment is running or has a known duration of at
  least 500 ms. Keep short previews when no such alternative exists, and never guess unknown
  durations or interrupt an already painted preview. Tools joining an existing burst do not extend its deadline. Already-running
  activity discovered on initial hydration takes its slot at once, with 2,000 ms retention. Delaying it
  paints Thinking below the revealed transcript, then scrolls the tool into view.
  `scroll-session-return.spec.ts` checks every frame after reopening a session with a running command.
  Following text or standalone content immediately groups preceding completed tools, including queued
  and exiting tools. An explicitly opened tool stays visible until closed. Completed history does not
  replay previews.
- Once a visible tool has run for 3,000 ms and another preview in its segment is queued, alternate
  one-second slots: the next queued tool, the long-running tool, then the next queued tool. Use known tool
  start time, falling back to observation time, and start each slot from its painted frame. Running
  tools rotated out of the tray remain hidden, not completed or grouped. Completed queued previews
  group after their slot; already-previewed hidden tools group when they complete. Rotation preserves
  the one-item limit per segment and does not animate removal or replay the incoming tool's entrance.
  Reuse the mounted tray within the same activity segment so its content switches at full height and opacity.
  Pausing a running tool for its replacement must skip the collapse reserve and summary hold.
  With fewer than 30 frames between swaps, restarting that hold can stall bottom follow indefinitely.
  `scroll-streaming-presentation.spec.ts` checks the same 8 px of growth with one and three running tools.
  Never rotate between segments: their trays paint on opposite sides of the content, so alternating
  moves that content every second. Running tools in different segments stay visible together.
  Inspecting a tool suspends its segment's rotation until closed;
  stop timers when no alternatives remain, on interruption, or when the session/turn is replaced.
- A height animation publishes intermediate row heights. If it runs above a detached viewport, every
  frame must preserve the same visible anchor; checking only the final grouped layout is insufficient.
- Transition identity is part identity, not the current group owner or array position. Moving an
  activity part from running to retained, exiting, and grouped must not hide its source row before the
  exit completes.
- Exploring and Explored share the same painted top, including when idle arrives before the final
  reasoning snapshot and the tray groups directly. Summary entrance may fade but must not translate.
  `activity-summary-settle.spec.ts` samples both event orders frame by frame at the reported width.
- Tool-state object replacement and tray splits must preserve the active item's DOM. An exiting
  sibling must keep its exit phase when a completed middle item splits the tray.
  Flush pending animation styles before moving a connected item with `moveBefore`; keep its source
  connected until the destination takes ownership.
- A bottom reserve compensates only for space actively disappearing from flow. It is inert structural
  chrome, does not become part of row-only virtual prefixes, and is removed when no exit remains.
- Activity collapse at scroll position zero needs no bottom reserve. Accumulating the removed height
  in a short transcript eventually fills the unused viewport and flashes the scrollbar on subsequent
  tool entrances and exits. `scroll-short-transcript.spec.ts` checks repeated previews every frame.
- When bottom-pinned activity leaves flow, including a direct active-tray collapse into Explored,
  hand its disappearing height to the append reserve so the transcript stays fixed until subsequent
  streamed content consumes that space. Transfer the reserve before removing the final exiting row;
  a one-frame gap between those updates is a visible jump. Include row padding when the source row
  becomes semantically empty and its Explored summary is rendered by another row. Keep the original
  bottom target fixed; raising it with later `scrollTop` growth prevents streamed content from
  consuming the reserve.
- The single-item exit path must reserve the outer flow gap when a separate Explored summary survives
  the tray. Reserving only the item height lets removal clamp the scroll range before a later anchor
  correction.
- A card that mounts in the same update as a tray collapse is measured at its final height, but its
  measured entrance starts at zero before paint. Exclude marked pending entrances from the range that
  can absorb the collapse, or the viewport clamps. The reserve shrinks as the card grows.
  `scroll-activity-edit-entrance.spec.ts` checks every frame for edit stacks and early Editing cards.
- Flow spacing includes the summary margin after a bordered block. A tray removed above its Explored
  summary also removes that margin; the October 2 v1 replay clamped by 4 px when the next step's text
  grouped such a tray. The margin is the `--assistant-summary-after-bordered-gap` custom property so
  reserve calculations read the same value as CSS.
- Completing an inline file edit removes its running status card. Reserve that card, its parent gap,
  and the preview's conditional leading margin before removal when bottom follow owns the visible
  transition. Do not reserve removals above the viewport or override detached/edit/diff ownership.
- Timer, CSS animation, and cleanup paths must share a bounded completion contract. Cleanup must still
  run when the row unmounts, the session changes, or user input takes ownership.
- While an activity exit holds a fixed scroll target, summary-anchor restoration may restore that
  target and reserve its physical scroll-range shortfall, but must not add reserve for summary drift.
  Space below the summary cannot correct its position, and observing the resulting spacer mutations
  can starve frames and exit cleanup forever.
- Active tray items have no entrance or exit animation. An exiting item is `display: none`, and
  `afterExit` queues its completion as a microtask in the task that publishes `is-exiting`. The
  `ACTIVITY_EXIT_MS` deadline plus grace interval is an idempotent bounded backstop, not a competing
  visual completion path.
- Cancelled or rejected animation promises, unmount, and session replacement must still clear timers,
  transition state, and reserves exactly once.
- A running part outside the active trailing turn groups immediately rather than replaying tray
  transitions. A new running part contiguous with an expanded group joins that group directly without
  a one-frame duplicate tray.
- The active tray is a bounded nested scroller. Limit visible items, follow the newest item after DOM
  mutation and item resize, and show the focused expanded item. Its wheel movement must remain
  local while the tray can scroll. Ease its following through one bounded frame loop, including item
  height growth. Disable native anchoring in that scroller and cancel its follow on direct
  wheel or pointer input. Arrival must not snap the nested viewport to its new bottom.
- Off-core activity stays semantically present but does not run height-affecting tray entrance or exit
  animation. Pause indefinite cosmetic activity animation outside the virtual core.
- If an exiting tray item merely reveals another clipped item, freeze the bottom target for one frame
  without adding false reserve. A complete tray collapse reserves tray height, changed flow gaps, and
  source-row padding before projection changes. A partial tray collapse reserves only the visible item
  height and any leading item gap that disappears while surviving activity remains mounted.
- A routine activity segment has one summary. Delayed, queued, rotated-out, visible, retained, and
  exiting previews are not group boundaries. Completed tools on both sides of an active tool share
  that summary; never render adjacent Explored/Exploring summaries for the same segment. Only real
  content boundaries such as response text, inline edits, or interaction prompts split it. Keep hidden
  previews out of summary counts until grouped, preserve the logical key through rotation and
  completion, and retain the existing scroll owner when old split groups coalesce. A later row
  can hold the summary while the first part exits its preview. Release that pin when the first
  part groups so every expanded detail follows its collapse header, including notifications.
- Animation identity is a one-time message/render-key claim, not current DOM position. Virtual remount,
  completed-history reopening, or appending to an existing file-edit stack must not replay a claimed
  entrance.
  A tool first painted as Editing without file metadata shares its entrance claim with the eventual
  file-edit stack. Completion or late input must not collapse the painted card and replay its height
  animation. `thinking-file-edit.spec.ts` checks the preceding paragraph every frame through completion
  in short and measured transcripts.
- File-edit stack entrances in a virtualized transcript publish their final height.
  Bottom-follow owns their reveal, as it does for measured message-row appends. Animating those inner
  heights leaves fractional row corrections after the content settles and briefly increases the
  Thinking gap. `thinking-file-edit.spec.ts` checks that gap at every frame.
- Standalone tool cards follow the same measured-entrance rule, including the early Editing card before
  patch input identifies any files. Animating that card's height can briefly reverse bottom-follow
  by one pixel as row rounding and activity reserves reconcile. `thinking-file-edit.spec.ts` tracks
  the preceding paragraph through the reasoning-to-Editing handoff in short and measured transcripts.
- Deduplicating consecutive edits to the same file preserves the first edit's render and preview-state
  keys while displaying the newest tool's unchanged ID and payload. Appending another edit must not
  unmount an opened diff, restart its entrance, or reset its scroll position. The streaming diff
  regression covers both a new edit arriving and an existing edit completing; completion alone does
  not exercise deduplication's change of displayed tool. A newer edit with deferred details keeps
  the run's painted preview, retained under that preview-state key, until its own details arrive.
  The DIF-06 burst replay painted the summary card list for two frames on every such edit.
  `DeferredContent.test.tsx` covers completed and running newcomers.
- A retained activity-summary anchor owns scrolling until replacement content arrives. Replacement
  includes inline edits and other standalone response parts, not only Markdown text. Bottom-follow
  must not write a competing position during that hold, and queued restore callbacks must verify the
  anchor is still current before scrolling.
- Do not capture that anchor for a separate summary below a visible active tray. Collapsing the tray
  above it must let the summary rise while the bottom reserve holds the viewport; restoring its old
  top scrolled the October 2 v2 and OpenChamber replays back by 49 px.

### Streaming presentation queue

- `message-list/streaming-presentation.ts` owns presentation for the visible trailing turn. Canonical
  parts, streaming deltas, and tool status stay separate from presentation delays. The webview bridge
  groups consecutive part snapshots and projected tool events into batches of at most 64 events or
  16 ms. Apply every event in order within one Solid batch, preserving IDs and durable sequences.
  Flush before any other message, so permissions, questions, completion, and RPC replies remain
  immediate ordering barriers. Cleanup discards buffered events.
- Nonempty text and standalone parts group preceding completed activity and compact reasoning before
  the new content paints. Some providers end reasoning after the answer has started. Waiting for that
  event removes the Thinking box and gap above already painted prose, moving it even when the row
  and scroll position stay fixed. Keep inspected thoughts open and running tools in their own segment.
  `reasoning-follow.spec.ts` checks both sides of this handoff after a native wheel gesture.
  Each newly queued part has a 2,000 ms maximum admission wait. For overlapping open text
  streams in one message, count from the last update of the waiting part.
  Subsequent standalone parts wait for preceding text to catch up so edits do not overtake prose.
- Compaction-only user records do not replace the active prompt identity. Keep
  presentation and active-turn activity attached to the real prompt through compaction and continuation,
  so already-visible assistant content never re-enters the streaming queue. Include even folded markers as
  ordered presentation boundaries so preceding completed previews, queued tools, and exits group
  immediately and never replay below compaction.
- Automatic user-role notices, including background command completion, also retain the real prompt
  identity. A metadata-only arrival cannot establish a new prompt before its content arrives. Switching
  to a notice and back when the next assistant arrives clears presentation, hides already-painted
  content, and can turn several thousand pixels of disappearing rows into blank bottom reserve.
  `MessageList.presentation.test.ts` covers complete and split notification delivery.
- Older pages can extend the very same active turn. Admit the parts before the previous first message
  as history, without replaying old tools or pacing old text. The existing tail and new live parts
  keep their presentation queue throughout the prepend.
- Text uses a target string and displayed prefix. Release readable chunks every 32 ms and adapt their
  size to catch up within 256 ms after admission. A shorter or divergent canonical correction discards
  the queued suffix. Keep Markdown's streaming parser active while displayed text is behind.
  Empty placeholders do not claim admission. When adjacent open parts stream concurrently,
  let the first one finish or go quiet for 500 ms before revealing its sibling. Never scroll or
  clip paragraphs independently. Unchanged painted paragraphs must keep their relative spacing.
- During a gap between queued previews above painted prose, keep the vacated space in the flow
  until the next admission. Do not also open the loading row or add a bottom reserve. When a tray
  above the viewport finally disappears, compensate only the displacement left after browser clamping.
  `e2e/tests/diagnostics/streaming-bursts.spec.ts` checks painted paragraphs independently of scrollTop.
- Rendering, text visibility, hidden-part projection, and zero-height classification share the same
  presentation. Mounted row observers measure actual Markdown commits; timed releases invalidate
  offscreen height caches without starting a second structural reconciliation for canonical changes.
  A presentation read first synchronizes its source memo so a new canonical part cannot briefly mount,
  consume its entrance claim, and disappear before its first queued chunk.
- Reserve simultaneous preview exits and direct tray collapses as one set. Measuring each disappearing
  item against the same clipped tray can miss the complete tray's height and reverse the viewport.
- The Worked summary waits for the presentation queue to drain. Permissions, questions, and errors
  bypass pacing. An actionable prompt also keeps unrelated running tools visible. Stop flushes
  available content before awaiting the remote abort. Hydration, session
  replacement, and disposal invalidate old timers and animation completions. Hidden views and reduced
  motion publish the available presentation immediately. Both keep running tools in their slots,
  because grouping is final and a grouped tool stays missing until it completes. Neither rotates:
  each segment shows one running tool until it finishes, then the next. Completed tools group without
  a preview unless opened. Stop still groups everything, hidden or reduced.
- Reduced motion follows growth on the next animation frame, like eased following, but lands in one
  step. Scrolling inside the update that added the content measures a reserve spacer that is not
  committed yet: it drops the transferred Thinking space and clamps backward, or overshoots and leaves
  blank space. `scroll-streaming-presentation.spec.ts` checks every frame when text in the same or the
  next message replaces a finished tool.
- Hidden incomplete Markdown tokens must not reserve their raw-text height. A long path or URL can
  become a short link on completion; invisible wrapped lines would then collapse the scroll range and
  move already-painted content backward. Reveal the completed token at its parsed geometry and let
  bottom-follow own its growth. `scroll-streaming-markdown.spec.ts` checks every-frame same-paragraph
  geometry for inline file paths and Markdown link destinations.
- A list item whose only content is a hidden pending token is itself a hidden pending block, as is a
  list containing only that item. Its zero-height box still paints a marker that overflows the item;
  a measured entrance read that overflow from `scrollHeight`, held it as height, and released it on
  cleanup. The October 2 replay of `ses_fd36df443ffe3uYRdWBz2pwPfb` clamped the bottom-followed
  transcript backward by 22 px. A trailing empty bullet marker is pending text for the same reason:
  painting it gives the preceding paragraph list spacing that a following hidden token removes again.
  `markdown-streaming-append.spec.ts` checks the entering row every frame for whole and split
  deliveries and requires no painted orphan bullet.
- Deeply nested and quoted marker-only suffixes follow the same pending-block rule. An unfinished
  nested `-` must not temporarily turn the preceding item into a setext heading, and a quote-only
  suffix must not paint an empty bordered block. Preserve literal code and completed Markdown syntax.
  A boundary replay of the reported `ses_dfde9136fffeaRG6Zgn3qN4oED` response reproduced backward
  movements of up to 20 px when these temporary blocks disappeared.
- Incomplete HTML tag suffixes must not paint as temporary prose. Opening and closing tags such as
  `<details` and `</summary` otherwise lose a line when `>` arrives. Omit these suffixes before parsing;
  a hidden marker at the root of a raw HTML segment can itself change trailing-block spacing.
  `markdown-streaming-append.spec.ts` streams the complete disclosure response one character at a time
  and checks the preceding paragraph on every frame. Escaped tags, comparisons, and code remain literal.
- Prose, list items, and headings use ordinary wrapping during streaming and after completion.
  `text-wrap: pretty` and `balance` redistribute earlier words whenever the unfinished block grows.
  Do not switch wrapping policy on settlement or virtual remount. The Markdown streaming regressions
  compare each already-delivered word's position relative to its block after every appended word.
- Markdown adjacency crosses its `display: contents` stable/tail boundary. Paragraph-to-paragraph,
  paragraph-to-list, and list-to-paragraph margins must match their ordinary sibling rules from first
  partial paint through promotion into the stable segment. Otherwise new paragraphs shift upward by
  2, 6, or 10 px as later blocks arrive. The streaming regressions measure the inter-block gap every
  frame, independently of scrolling and word wrapping.
- Cross-segment spacing reads `data-markdown-tail-tag` from the stable segment. The renderer updates
  it from the tail's first element after DOM publication, only when that tag changes. Do not replace
  this with sibling `:has()` queries: Chromium 144 in JCEF invalidates unrelated transcript blocks
  on each append. Preserve empty-tail final margins and paragraph/list spacing when updating it.
- Blank lines inside a list are not stable/tail boundaries. Keep the whole list in the streaming
  segment until a separate block follows, including when a numbered marker arrives in pieces.
  Otherwise the unfinished item gains an 18 px list margin that collapses to 1 px on promotion.
  Hidden-only pending paragraphs contribute no margins and do not count as the tail's first visible
  block or displace the final visible block's margin reset. `markdown-streaming-append.spec.ts`
  measures both list-item gaps and the trailing Thinking gap every frame.
- Bold-only paragraph styling uses a parser-assigned class. CSS `:only-child` ignores text nodes
  and misclassifies prose with inline emphasis as a heading. Keep ordinary paragraph gaps fixed
  when emphasis arrives, through stable-segment promotion and completion. The verification prose
  regression in `markdown-streaming-append.spec.ts` covers both gaps reported in
  `ses_f6c4e6120ffehkoebwhpaN9ye6`.
- Opening an active tool's details takes [scroll ownership](#scroll-ownership) and keeps that tool
  visible until closed. It releases the answer gate and does not run a retention timer indefinitely.
- Opening an activity group applies expansion to every completed canonical member, including queued siblings.
  Closing it must not replay those siblings as new previews or move the group's painted summary.
- Bottom growth uses the existing bottom-follow owner, which eases toward the measured destination
  even without a recent paced text release. Standalone blocks and delayed layout must not snap the
  preceding content upward. Initial positioning, browser clamp corrections, and reduced motion remain
  immediate. The final easing step reaches the destination before the one-pixel settle threshold.
  The viewport follower uses critically damped motion with a 220 ms smoothing time and a
  1,100 px/s speed limit. While paced text is releasing, the follower targets at most 64 px of lag,
  catching up continuously at up to 2,200 px/s. During paced following, upward frame-speed changes
  are limited to 6,000 px/s² across both the spring and catch-up branches, including repeated
  threshold crossings.
  A large burst may temporarily exceed the preferred lag while velocity builds; never enforce that
  lag by snapping or bypassing acceleration. The final <=2 px settlement remains immediate.
  When the spring already trails by more than 64 px and growth over 1 px takes the total gap
  beyond the speed-limited range (1,100 px/s x 220 ms), keep bounded catch-up for the rest of
  the motion. Count growth grouped into one layout even if text pacing expires before the next
  frame. A single tall block keeps ordinary 1,100 px/s easing.
  An inline preview can arrive before the first paced prose. Hand off the nearly empty append
  to the ordinary spring at preview commit, counting at most one idle step before the next frame.
  Preserve direct-input, history and pending-preview ownership. During catch-up, publish fractional
  steps that round to a new pixel. `scroll-burst-follow.spec.ts` checks both arrival orders.
  Finish an active spring even when Chromium rounds the remaining gap to one pixel. Otherwise
  the loop can neither advance nor settle, and later live edits ease instead of landing immediately.
  `scroll-auto-scroll.spec.ts` covers the final fractional step.
  Preserve velocity across incoming blocks, retain fractional progress between
  painted frames, and reset momentum after interruption. Use animation-frame timestamps so rendering
  work does not turn a late callback into a sudden speed change. Do not replay an ease-out curve at
  full initial speed for each arrival.
  Each frame starts at the current position, including newer downward user movement. Direct input,
  editing, disclosure ownership, and activity exit still take precedence. Content arriving after
  canonical completion must release the old activity-summary anchor just like a live delta.
  An append interpolates only its original destination. Hand later growth to normal easing from
  the current position, including growth just after a downward wheel reached the bottom.
- An explicit return to latest positions immediately at any distance rather than scrolling through
  intermediate rows. A detached send first jumps to the existing bottom; its new card and subsequent
  growth retain normal easing. A newer direct gesture still cancels the queued return or reveal.
- `MessageList.presentation.test.ts` and `streaming-presentation.test.ts` cover canonical/display
  separation, grouped fast previews, completion, interruption, hydration, and cancellation.
  `e2e/tests/scroll-streaming-presentation.spec.ts` records every-frame preview, text, anchor, and scroll
  measurements for 3-, 32-, and 128-tool bursts at narrow and wide widths. It requires spaced admissions,
  at most one preview, smooth nested scrolling, immediate content handoff, paced text,
  continued easing after height settles, complete disclosure contents, and no backward scroll frame.

### Sticky Prompts

- Steering messages belong to the original turn even when assistant activity intervenes. They do not
  increment the turn counter or create navigation dots. Option/Alt shows the original prompt as `1`
  and its steering messages as `1.1`, `1.2`, etc.; the next ordinary turn is `2`. Reset the steering
  ordinal at each new turn, and carry turn identities and ordinals across transcript segments and
  prefetched history. Automatic user entries do not consume numbers or split a group. The left
  navigation has one dot per turn and targets its original prompt. Only original turn prompts receive
  sticky previews; steering messages never replace them. Steering badges remain muted, including image captions.
- Messages from other sessions (`originSessionID`) have no turn number or steering ordinal. Keep
  the preceding local prompt sticky as they pass beneath it. Skip them during collision checks,
  turn navigation and boundary prompt prefetch, even when their delivery mode is `queue`.
- The navigation rail keeps fixed-size dots within its available height, using earlier/later controls
  when the full set does not fit. Keep visible groups in the displayed navigation window.
  Wheel and trackpad input over an overflowing rail move its dot window, with delta-mode normalization
  and fractional accumulation. Consume that input at both ends so it never scrolls the transcript.
  Highlight all groups with visible prompt or response content, while retaining one primary turn for
  accessible current-step navigation. Determine visibility from mounted row geometry within the core
  range, and map response rows to their prompt group without rescanning history on scroll.

- Sticky selection uses current painted row geometry. Intersection-observer bounds and virtual metrics
  are fallbacks for anchoring or hydration, not proof of a row's current viewport position. Suppress
  sticky UI below the minimum supported viewport height.
- A sticky prompt is a derived overlay for a real user message. Its message ID must remain the sole
  navigation identity.
- A prompt at or after a staged rewind boundary cannot remain sticky, including an unloaded boundary
  prompt that would otherwise survive a prompt refresh. Cancel a pending jump to it too: its row can
  never mount, and the jump would page to the start of the session.
- Automatic notices and child-session handoffs do not end that prompt. If one is the first visible
  row, retain the preceding real prompt; collision checks consider mounted turn-start cards only.
  Steering cards never hide the sticky prompt, even when they overlap it.
- Navigation aligns the real `.user-message-card`, not an estimated row position or attachment
  summary.
- The destination uses the same top gap as the sticky box.
- Terminal selections, image-only prompts, context-only prompts, and normal text prompts must all
  follow the same navigation path.
- Boundary prompt selection must consider all cached unloaded prompts in order and skip empty prompts.
  Prefetch must continue past an empty newest prompt until a previewable prompt or the beginning of
  history is reached.
  Steering messages, generated follow-up actions, and automatic notices do not satisfy that boundary
  either. Continue through those pages until the original prompt is cached, without inserting
  those prefetched rows into the visible transcript or advancing its history cursor.
  Verify cold open without wheel, keyboard, or scrollbar input. A prompt that appears only after
  loading transcript pages does not satisfy the initial boundary-prefetch contract.
- Wheel input consumed by a nested scroller inside the destination still cancels sticky settling.
  The outer transcript does not need to move for the user to have taken ownership.
- Sticky navigation and its loading owner belong to one message-window version. Cancellation releases
  that owner immediately, and an obsolete request cannot clear a newer owner's loading state.
- During an active stream without recent user movement, transient source-row geometry from virtual
  metric invalidation must not hide the current sticky prompt, even if layout correction briefly
  changes bottom-follow flags. Direct user movement and verified next-prompt collisions still take
  precedence.
- A stale sticky page may retry only while its session, window version, cursor boundary, and
  non-failed state remain current, using the same bounded policy as ordinary pagination.
- Coalesce sticky viewport position, viewport size, placeholder hydration, and geometry refresh into
  one animation-frame pass. The hot scroll path must not rescan and republish sticky state for every
  native event.
- Derive structural sticky inputs such as subagent session IDs outside that frame pass and reuse them
  until message structure changes. Prompt text and attachment parsing remain live so previews cannot
  become stale.
- Collision uses the full painted overlay, including solid/fade gap and safety buffer. During upward
  movement, hide predictively before the source enters and defer reappearance until the source clears
  the full release boundary or the gesture becomes idle.
- Metric navigation may move far enough to hydrate a destination, but final alignment always uses the
  mounted `.user-message-card`. Continue until mounted geometry and measurement versions are stable
  for consecutive frames, subject to a bounded attempt limit. Finish any width-resize owner first.
- While a sticky jump is pending, its preview and loading state remain authoritative even if ordinary
  sticky selection changes. An unloaded boundary preview may stay mounted during prompt refresh until
  live geometry proves it should hide or its owner becomes obsolete.
- Width resize may defer ordinary sticky refresh, but live mounted geometry can immediately hide an
  overlay already proven stale. Deferred publication must not preserve a known collision.

### View Scoping

- Steered user messages with `pendingDelivery: 'steer'` belong to the read-only queue above the
  composer, not the visible transcript or its virtual rows. Inbox history and optimistic sends retain
  this marker until OpenCode publishes the actual message. Delivery preserves the message ID and
  removes the marker, so the message enters the transcript only once.

- Row-local actions and adjacency derive from the same visible message collection as the renderer.
  Hidden child-session messages must not change the visible parent's Retry action, latest plan action,
  model transition, or preceding file-event context.
- Steering bubbles use neutral request colors, including image-text bubbles.
  Retain explicit delivery mode in new V2 prompt metadata; infer it from the session's unfinished turn
  for older history, continuing that classification across history segments. Queued follow-ups after
  a terminal response remain ordinary prompts. Delivered
  steering is read-only: inline editing deletes later history and resends a root prompt, which would
  detach the instruction from its original turn. Keep unsent queued drafts editable and pending inbox
  steers in their existing read-only queue. Styling must not change row geometry or prompt identities.
- All-tree messages may be used only by features that intentionally aggregate the tree, such as
  subagent dialog summaries and token statistics.
- Switching a view mode must preserve stable message IDs and invalidate only the heights whose
  rendered content can change.
- Inline file-edit retention is a session-view layout input. Edits from the active or awaiting trailing
  turn remain inline, including when that turn completes while open. Reopening may compact them, and
  the transition invalidates every affected owner row.
- Activity-summary labels are width-dependent geometry. Read all affected widths before applying
  compact labels, replace labels deterministically, and let outer row measurement observe the result.
- Assistant read mode belongs in a portal outside the message track. Opening it must not change source
  row height or virtual prefixes.

### Structural Reconciliation And History

- A generic structural owner covers non-append insertion, removal, filtering, and visible-view
  replacement. It captures a mounted anchor before publishing the new collection and restores after
  reconciliation only while session identity and the user-ownership epoch remain current.
- History anchoring starts before the request can mutate the reactive collection. Keep the old
  viewport anchor mounted and align it during every relevant child-list mutation and animation frame
  until inserted rows and exact measurements settle. Final correction after the request continuation
  is too late if estimated geometry can paint first.
- Mutation observers and pre-paint frame loops are bounded owners. Disconnect observers and cancel
  scheduled frames on success, error, session/window replacement, invalidation, or ownership transfer.
- After a prepend, select the virtual range around the current history anchor before restoring
  `scrollTop`. The old coordinate points into the new page and can mount rows far from the reader.
  If a pinned range still spans a distant gap, use placeholders there and keep the anchor and
  viewport in full content.
- If neither the mounted history anchor nor its metric fallback can restore, preserve the prior
  viewport with the nonnegative change in `scrollHeight`. Never apply a negative fallback delta.
- Expansion may refresh an in-flight history anchor and advance its ownership epoch. Entering edit
  transfers that pending history anchor to the edited row instead of leaving the old viewport target
  active.
- History requests are deduplicated per session, active generation, and message-window version.
  Loading state is released only by the exact owner that acquired it. Switching A to B and back to A
  must not reuse A's obsolete request or anchor.

### Pagination Progress

- Cached transcript snapshots and prefetched pages share a 24 MiB approximate retained-size budget
  in addition to their count limits. Eviction releases cached payloads without clearing pagination
  cursors, prompt-number readiness, or the active transcript. Oversized snapshots are not cached.
- A successful HTTP response is not necessarily visible pagination progress. Empty pages,
  duplicate-only pages, and stale invalidated responses can leave the DOM unchanged while a cursor
  still points to valid history.
- If a page advances the cursor without adding rows, ordinary pagination continues automatically.
  It must not require the user to leave the boundary and scroll back.
- Confirmed upward wheel movement starts a page within three viewport heights of the top. Keep
  the 24 px boundary for thumb jumps, keys and retries after a failed load. While a request is
  pending, compensate new measurements against the wheel destination until its anchor has been
  refreshed.
- A touch fling ends for good at the first loaded row, but adding a page during it holds up drawing.
  Add pages while the transcript rests after an upward touch movement, until 7,000 px are loaded
  above the reader. An ordinary fling on a phone travels about 5,500 px. During a movement, start a
  page only if the fling needs it: within 1.5 viewports plus 700 ms of travel at the current speed.
  Take the speed over at least 50 ms, because two scroll events can follow each other within a
  millisecond. Both rules belong to the input epoch of the upward movement. A new press, a finger
  that turns back and nested scrolling end them. `scroll-touch.spec.ts` covers the rest and a fling
  that turns back.
- If the initial window cannot overflow, an upward wheel at `scrollTop === 0` must still request
  history even though the browser cannot emit a scroll event.
- A bottom-following initial window with valid history must load through enough settled pages to
  fill the viewport. Provisional heights for compacted rows must not end that fill early.
- A stale response is retried only while the same session, generation, cursor boundary, and
  non-failed load remain current. Retry loops are bounded for responses that make no progress.
- Once a page adds rows and the list overflows, ordinary scroll pagination returns to one-page
  behavior. Full-history and direct navigation are the only paths that intentionally walk all pages.
- Prompt-boundary prefetch may share the matching in-flight cursor page with scroll pagination, but
  scroll pagination must not wait for prompt discovery to continue through later cursors.
  Reopening the same session can reuse a page from the previous selection. The new selection must
  own its own search for the original prompt if the old selection is no longer current.
- A staged rewind can hide every loaded message when its prompt is on an older page. With no rows to
  scroll, load older pages automatically through the ordinary history owner until rows before the
  boundary fill the viewport or history ends. Start that walk once per session, window version, and
  boundary. Route changes stop it, and a failed page shows Retry in the empty view instead of looping.
  The empty view has no reading position, so its first returned rows open at the bottom even if the
  user scrolled while waiting. Later movement and Restore keep normal detached ownership.
  A repeated `/undo` needs the turn before the boundary and shares the same page requests. It pages
  only while no loaded answer precedes the boundary, and stops if the boundary changes meanwhile.
  `undo-long-turn.spec.ts` covers page counts, held requests, route changes, repeated undo, and
  Restore.
- Parent-session pagination and resync replace only that session's message subsequence. Loaded child
  messages and active parent or child streaming state must survive the operation.
- Parent history insertion must preserve retained child entry and part references, not only equal IDs.
- Ordinary boundary loading uses the production page size and cursor order. Historical incidents may
  describe older page sizes; do not copy those counts into current fixtures.

### Prompt Number Readiness

- On Windows, cancel bare Alt keydown and keyup in capture before the webview host forwards them to
  the native menu bar. Ctrl alone must not reveal counters; modifier combinations remain uncanceled.
- Absolute prompt numbers are ready only when the prompt cursor is exhausted for the current message
  window version.
- Until then, the turn rail uses prompt previews without numbering. Once ready, rail labels and
  prompt badges use the same absolute numbers, and rail selection stays keyed by prompt ID.
- A failed or invalidated prompt page leaves counters hidden. A later modifier hold retries the load.
- Resetting the active session's message window invalidates prior readiness even when the session ID
  does not change.
- A reset window is not ready while its replacement fetch is pending. An obsolete prompt request must
  not block a new request for the replacement window.

## Incident: Paginated Session Scroll Jumps

Session `ses_045a23ef2ffeXu328sxHwVSNwW` exposed two concrete defects.

### Stale Index Map

The initial window contained 50 messages. Loading older history prepended another 50 messages, then
the final page. This is a historical configuration; current production verification uses 200-message
windows. `messageIndexById` was derived behind `messageInfoVersion`, which did not represent structural
message changes. Existing indexes therefore remained offset by 50 after the first page and by 100
after the second.

Row-height corrections compared measured row positions against those stale indexes. Corrections for
rows above the visible message were skipped or applied to the wrong boundary. The exact paginated
session produced visible errors as large as 886 pixels.

The required rule is simple: index maps derive directly from the reactive ordered messages. Do not
manually guess which non-structural signal will invalidate them.

### Unreserved Image Height

Image message `msg_fbad00d87001m3yammtHDkoUp0` was measured at 273 pixels before its image loaded.
When the row remounted, the loaded image increased the row to 537 pixels. That 264-pixel change could
overwhelm a small upward wheel gesture.

Single-image messages now reserve the same fixed preview frame used by the image carousel before the
image loads.

## What Was Missed

### Sequential Tool Exits Removed Unmeasured Sibling Spacing

Three visible tools completing during a busy turn exposed an 18 px reserve deficit. Changing the
first tool to `is-exiting` also removed the next non-exiting tool's 9 px leading padding through a
CSS sibling selector. Sequential exit measurements then saw three 33 px items instead of the
original 33, 42, and 42 px. The browser clamped the shrinking scroll range before Thinking returned.

Reserve the next surviving item's computed leading padding before changing the first non-exiting
item's class. Count that gap once; later measurements must see its already-reserved removal. Keep
clipped-tray handling distinct so revealing hidden items does not create false reserve.

`e2e/tests/scroll-activity-collapse.spec.ts` exercises real busy-turn completion events at normal and
artificially amplified spacing, including retained, staggered, virtualized, and clipped trays.
Preserve its same-message frame samples and lifecycle assertions. One-tool fixtures, idle-only
collapse, mock-persistence-only updates, and settled-only assertions do not reproduce this defect.
Do not widen tolerances or change the existing CSS spacing/animation to make this regression pass.

### Approximate Fixtures Replaced The Real Reproduction

Generic 50-row fixtures and an all-at-once 129-message replay passed while the real extension path
still failed. The production path loads 200 messages and prepends older pages. Loading all messages at
once bypassed the structural transition that caused stale indexes.

Principle: reproduce the same data, pagination, viewport, and interaction order before changing the
implementation.

### The Wrong Metric Was Used

Early diagnostics treated large `scrollTop` changes as visible jumps. History anchoring often changes
`scrollTop` intentionally. The correct measurement is the viewport position of the same visible row.

Principle: define the user-visible invariant first, then instrument that invariant directly.

### Partial Fixes Were Declared Complete

Image reservation removed one deterministic jump but did not fix the repeated page-related jumps.
Sticky alignment and settling changes addressed symptoms around navigation without proving the
underlying virtual metrics were correct.

Principle: rerun the complete original reproduction after every candidate fix. Passing a targeted
fixture is supporting evidence, not completion.

### Multiple Scroll Owners Were Allowed To Compete

Repeated navigation settling could continue after the destination was clicked and editing began.
The geometry change from editor relocation then looked like more navigation drift.

Principle: programmatic scrolling requires explicit ownership and cancellation on user interaction.

### Reactive History Mutation Painted Before Async Settling

A history response can update the reactive message collection and DOM before the awaiting pagination
function resumes. A correction performed only after the promise continuation allows provisional
prefix geometry to paint first.

Principle: history alignment begins before the request and observes each reconciliation mutation until
the owner settles or is cancelled.

### Seeded Expanded Fixtures Bypassed Ownership

Loading an already-expanded fixture verified one final layout but bypassed real disclosure click
capture, expansion ownership, animation, and the later handoff to `/thinking`.

Principle: setting regressions that depend on disclosure state must open the real control before
changing the setting.

### One View Change Started Competing Anchor Passes

Hiding Thinking changed both thinking and compact-activity layout signatures. The Thinking pass
restored its pre-mutation anchor, then the compact-activity pass restored a stale generic anchor and
undid the correction in the same frame.

Principle: an explicit pre-mutation view anchor belongs to the complete synchronous state-change turn.
Every resulting layout-signature pass must share it before it is released.

### Expansion Ownership Outlived Direct Movement

A real disclosure click armed expansion anchoring, but downward outer movement did not release it.
The stale owner could then suppress a later Thinking anchor even after the expanded group was
offscreen.

Principle: expansion ownership yields immediately to outer wheel, transcript keyboard, touch,
scrollbar, or pointer movement.

### Nominal Duration Was Not Animation Completion

A timeout matching a stylesheet duration can fire before a delayed, paused, or rescheduled CSS
animation visually completes.

Principle: the named animation's completion is authoritative; timers provide idempotent bounded
fallback cleanup.

### Idle Placeholder Release Could Expose Blank Rows

Pinned history placeholders protected performance, but an idle-only release policy could leave an
inert shell visible while pointer ownership delayed normal hydration.

Principle: any placeholder entering the viewport hydrates before paint even while ordinary release is
blocked, and its metric-derived height is never accepted as content measurement.

### Warm Pagination Missed Repeated Boundary Frames

A warmed cache, direct jump to top, or all-at-once fixture does not reproduce a cold traversal through
multiple deferred cursor boundaries.

Principle: walk every current production boundary with user-sized movement, sample every insertion
frame, verify request order, and preserve bounded rendering through the real beginning of history.

## Required Debugging Workflow

The September 9 mixed-content streaming reproduction exposed a retained summary anchor restoring an
old scroll position after inline edit cards began appearing. The completed-turn replay produced
`scrollTop` sequences such as `130 -> 85 -> 131` on consecutive frames with nearly unchanged content
height. The exit owner watched only response text and therefore missed inline edits. Normal
bottom-follow continued writing a newer position while the summary settle callback restored the old
one. `e2e/tests/scroll-activity-handoff.spec.ts` reduces this to an existing Explored group, one running
read that exits, and a following inline edit. Preserve its every-frame same-element reversal check
both during settling and after the retained hold begins.

The same replay also exposed a short-transcript reserve error. Clamping the unreserved bottom to zero
discarded the space between the natural content bottom and the viewport bottom. When an entering text
block replaced the reserve, the scroll range briefly became too short and Chromium clamped the
position backward. Preserve that negative unreserved offset when calculating the required reserve,
and do not consume append reserve from temporary exit space while its departing tray still exists.
The handoff regression covers both overflowing history and history just below the overflow boundary.

1. Reproduce with the reported session or an exact serialized equivalent.
2. Match extension pagination: initial 200-message window and `before` page prepends.
3. Match the reported viewport width because wrapping and image preview height affect rows.
4. Identify the user-facing invariant and its owner before changing code.
5. Record, for every scroll step:
   - requested wheel delta
   - first visible message ID
   - that same row's viewport top before and after
   - `scrollTop`, `scrollHeight`, top spacer, and bottom spacer
   - mounted row IDs and measured heights
   - core range, mounted overscan, pinned index/gap, and placeholder IDs
   - active scroll owner, user-ownership epoch, pending view/resize anchors, and synthetic reserves
6. Separate page insertion, row measurement, view invalidation, sticky navigation, and bottom-follow
   events.
7. For a view setting, record every layout-signature pass caused by the same state change and the
   anchor selected by each pass.
8. Identify the first frame where the visible-row invariant fails.
9. Encode that frame and interaction order as a deterministic regression.
10. Run the new regression against unchanged production code and record the expected failure.
11. Only after step 10, fix the state or geometry that becomes invalid on that frame.
12. Rerun the exact session from bottom to top, including every async settle frame.
13. Reproduce container-specific timing in an actual isolated VS Code Extension Development Host when
    browser fixtures cannot match webview layout or animation ordering.
14. Run the broader unit, scroll, streaming, layout, and performance suites.

A production fix must not be written first and justified by a passing test afterward. If the problem
is browser-only, add a Playwright reproduction or a deterministic unit harness for the same event
ordering, prove it fails, then change production code. A test that fails for a different reason is not
a valid reproduction.

## Regression Preservation Rule

- Do not weaken, delete, or replace an established geometry assertion to make a new implementation
  pass unless the user-visible contract intentionally changed.
- Add the smallest new fixture that reproduces the missing transition. Keep existing fixtures for
  already-correct behavior.
- Assert both sides of ownership handoffs: the old owner stops and the new owner's visible position
  remains stable.
- Sample every animation frame for width reflow, navigation settling, append transitions, and history
  settling, compact activity transitions, and synthetic reserve release. A final settled assertion can
  miss a one-frame jump.
- Exercise the production interaction that establishes ownership. A pre-expanded fixture is not a
  substitute for a real disclosure click; a direct `scrollTop` assignment is not a substitute when
  native PageDown, Space, touch, or wheel ordering is the reported trigger.
- For named CSS transitions, test actual animation completion and the fallback path. The nominal timer
  duration alone is not a valid visual-completion assertion.
- Assert the same row ID before and after a transition. "Some row is visible" proves coverage, not
  stability.
- Preserve bounded DOM row counts while adding anchor protection. Rendering the full transcript is
  not an acceptable scroll fix.

## Required Regression Coverage

### Native Wheel Raster Contract

The user-approved split for the native `-720px` streaming-detachment regression keeps the
mandatory test in `e2e/tests/scroll-viewport-coverage.spec.ts`. It still uses native wheel input,
samples DOM coverage and the same message anchor every animation frame, bounds mounted rows,
checks continued streaming, and requires more than 600 px distance from bottom. After streaming
stops and four settling frames pass, a screenshot must have no blank scanline run over 80 px.
The screenshot and `coverage.json` are saved in the test output directory.

Run the mandatory coverage with:

```sh
npm run test:e2e -- e2e/tests/scroll-viewport-coverage.spec.ts
```

The strict per-frame screencast contract is a separately runnable diagnostic:

```sh
npm run test:e2e:raster
npm run test:e2e:raster -- --repeat-each=5
```

The script selects `VARRO_E2E_MODE=raster` in `playwright.config.ts`. This mode reuses the same
application test with strict capture enabled and runs `e2e/tests/diagnostics/viewport-raster.spec.ts`,
the plain static HTML reproduction without
Varro code, streaming, containment, or virtualization. The standard config explicitly ignores
the diagnostics directory and does not enable strict capture. The diagnostic uses one worker,
no retries, and the unchanged standard browser launch settings. Both fixtures retain every
captured frame in the pixel check, assert a maximum gap of `<= 80`, and save `coverage.json`
and failing `partial-viewport-*.png` images under `tmp/viewport-raster-diagnostic/`. Failing
images are also Playwright attachments. A reproduced gap exits nonzero; it is not an expected-failure
annotation or a passing visual check.

The September 8, 2026 investigation found a 410 px first-scroll gap in Varro and a 244 px gap
in plain HTML while the application DOM, anchor, mount, and streaming checks passed. A compositor
trace without image capture also reported a missing tile. Local evidence and experiments are in
`tmp/viewport-raster-investigation.md`; these ignored files are not required to run either test.
This is evidence of Chromium raster checkerboarding, not proof of a capture-only artifact or
proof that an application workaround is impossible.

The mandatory pass catches persistent blanks but does not certify uninterrupted compositor paint
during the wheel gesture. DOM rectangles alone cannot establish painted coverage, and CDP does not
record every OS-displayed frame. Restore strict per-frame coverage to the mandatory suite only
after a demonstrated browser/raster fix or application paint fix passes repeated runs of both
fixtures under the supported standard launch configuration, with the native gesture, scan region,
80 px limit, and unfiltered captured frames preserved. Verify the real editor visually as well.
Do not restore it by filtering frames, substituting synthetic scrolling, relaxing the limit, or
adding launch flags that synchronize away the failure.

Changes to `MessageList`, `VirtualizedContent`, row measurement, message windowing, sticky prompts,
attachments, or inline editing should run at least:

```sh
npm run test -- src/webview/components/MessageList
npm run test -- src/webview/components/message-list/virtualization.test.ts
npm run test -- src/webview/hooks/useOpenCode.sessionState.test.ts
npm run test:e2e -- e2e/tests/scroll-auto-scroll.spec.ts
npm run test:e2e -- e2e/tests/scroll-viewport-coverage.spec.ts
npm run test:e2e -- e2e/tests/layout.spec.ts
npm run test:e2e -- e2e/tests/settings.spec.ts
npm run test:e2e -- e2e/tests/performance.spec.ts
npm run lint:check
npm run typecheck
```

Also run the suites that own the changed contract:

| Changed area | Additional suites |
| --- | --- |
| Parent/child history reconciliation | `src/webview/lib/state-messages.optimistic.test.ts`, `src/webview/perf/state.perf.test.ts` |
| Width batching or mount bounds | `src/webview/perf/message-list-virtualization.perf.test.ts`, `e2e/tests/performance.spec.ts` |
| Diff, sticky, width, and pagination interaction | `e2e/tests/scroll-diff-preview.spec.ts` |
| Thinking or disclosure visibility | `e2e/tests/settings.spec.ts` |
| Activity tray lifecycle or reserves | `e2e/tests/layout.spec.ts`, `e2e/tests/scroll-streaming.spec.ts`, `e2e/tests/scroll-auto-scroll.spec.ts`, `e2e/tests/group-active-edits.spec.ts` |
| Placeholder/range coverage | `e2e/tests/scroll-viewport-coverage.spec.ts` |

Tool-card rendering tests are supporting coverage only. They do not replace activity entrance, exit,
reserve, or anchoring tests.

Relevant browser regressions must cover:

- heterogeneous row heights after paginated history prepends
- a cold newest-page window slowly crossing every deferred cursor boundary to the real top
- request page size, cursor order, request count, banner removal, viewport coverage, and bounded mounts
- upward wheel scrolling without same-row viewport jumps
- image space before and after loading
- sticky navigation to text, terminal, and image messages
- edit entry while the source row is partially hidden
- cancellation of navigation settling when the destination is clicked
- bottom-follow remaining disengaged during manual upward scrolling
- one-way width narrowing while the same detached row remains at the same viewport top
- structural insertion and removal above the viewport during slow wheel input
- native movement after a prepend but before its settle frame
- native PageDown, Space, and Shift+Space movement while history or width settling is pending
- downward input during append animation without reverse movement on the next frame
- pre-message chrome when classifying the first visible row
- non-scrollable initial windows and cursor-only pagination progress
- active parent and child streaming state during parent pagination
- offscreen height invalidation for every view mode that changes rendered content
- Thinking hidden after opening the real disclosure, moving it offscreen, and capturing a
  non-clampable mid-transcript anchor
- semantic zero-height rows gaining message content, model-change chrome, or dialog summaries
- running activity moving through retained and exiting states into a group owned by another message
- detached anchors and bottom-pinned content across every activity-exit frame and reserve release
- active-tray DOM mutation and item resize keeping the newest item visible, and exit completion on the
  queued microtask with the bounded deadline fallback
- pinned-gap placeholders retained during input, hydrated when visible, and never measured as content
- width narrowing and widening as one transaction, including font reflow, bounded mounts, bottom
  follow, and direct user detachment
- hidden child messages not affecting visible parent row actions
- empty boundary prompts, nested destination scrollers, prompt-load failures, and same-session window
  resets

## Review Checklist

- Does every derived index react to message order changes?
- Does every cache state which ordered ID list produced it?
- Did virtualization bootstrap from exact current-window measurements without remounting the full
  transcript during later appends or prepends?
- Do core range, overscan, pinned rows, and pinned-gap placeholders retain their distinct semantics?
- Can a visible placeholder remain blank, or can its virtual height be promoted to an exact content
  measurement?
- Are container and row-only coordinates converted at every virtual lookup?
- Can asynchronous content change a mounted row's height after measurement?
- Can a view setting change an unmounted row while leaving its old height marked exact?
- Can a semantic zero-height row gain any row-local chrome without clearing its cached zero and forcing
  hydration?
- Is a visible anchor preserved when height changes occur above it?
- Was a width anchor captured before the first changed measurement was applied?
- Is width publication deferred only while the mounted range still covers the viewport, and does
  direct input release the width transaction?
- Is the test checking row viewport geometry rather than only `scrollTop`?
- Does the test sample intermediate frames rather than only the settled result?
- Does the test use pagination if production uses pagination?
- Does history alignment begin before reactive DOM mutation and clean its observer/frame loop on every
  cancellation path?
- Does parent pagination preserve interleaved child entry and part identity?
- Can an empty, duplicate, stale, or non-scrollable page leave valid history unreachable?
- Does a session-local response preserve other loaded sessions and their streaming state?
- Can another scroll owner run at the same time?
- Does direct transcript movement release stale expansion ownership before a later setting or resize
  captures geometry?
- Can one preference change start multiple layout-signature passes, and do all of them share the same
  explicit pre-mutation anchor?
- Does a compact activity transition preserve part visibility and release any bottom reserve on every
  completion, cancellation, and user-ownership path?
- Does activity exit complete on its queued microtask, with the bounded deadline as an idempotent
  fallback?
- Does the bounded active tray keep the newest item visible after DOM mutation and item resize without
  leaking nested scroll ownership?
- Can native movement continue without another wheel or key event after ownership was assigned?
- Are PageDown, Space, and Shift+Space excluded from transcript ownership inside editable controls?
- Are post-message flow chrome and jump-to-latest excluded from row prefixes and row measurement?
- Does user interaction cancel settling before changing layout?
- Are visible row actions derived from the rendered thread rather than hidden tree messages?
- Was the original reported session or an exact equivalent rerun end to end?
