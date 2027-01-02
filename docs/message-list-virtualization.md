# Message list virtualization

When `MessageList` follows output, keep the latest content in view. When the reader scrolls away
from the bottom (detaches), keep the same text at the same viewport offset until they move again.
Check every painted frame. A prepend can change `scrollTop` by thousands of pixels without moving
the text. A paragraph can also jump inside a stationary row.

## Core invariants

1. **Identify content by ID.** Derive positions, actions and measurements from the same ordered
   projection the reader sees.
2. **Keep geometry consistent.** The row boxes, prefix sums and spacers must describe the same
   layout. Estimates can select a range. Only measured content or a proven empty projection gives
   an exact height.
3. **Cover the viewport with bounded work.** Mount visible content before paint. Never mount the
   entire history to measure it or protect a distant anchor.
4. **Give one owner control of scrolling.** Capture its destination before mutation. Preserve the
   reader's actual movement, compensate only the remaining layout shift and cancel stale writes.
5. **Reserve disappearing space before removal.** Keep the current destination reachable without
   making the follower chase empty space.

| When changing | Read |
| --- | --- |
| Scrolling or layout | [Ownership](#scroll-ownership), [measurements](#height-accounting), [input](#direct-input), [reserves](#reserving-space) |
| Touch momentum or wheel input | [Touch](#touch), [wheel and keyboard](#wheel-and-keyboard), [native raster checks](#native-wheel-raster-contract) |
| Expanding content or remounts | [Images](#images-and-attachments), [disclosures](#disclosure-and-diff-interaction), [inline diffs](#inline-diffs), [diff cases](ai-scenarios.md#required-diff-scrolling-coverage) |
| Session or turn navigation | [History](#structural-reconciliation-and-history), [sticky prompts and editing](#sticky-prompts), [bottom follow](#bottom-follow) |
| What a message displays | [Streaming and activity](#streaming-presentation-queue), [row content](#row-content), [turn completion](#turn-completion) |
| A reported regression | [Debugging workflow](#required-debugging-workflow), [required coverage](#required-regression-coverage) |

### Message identity and position

- Key rows by message ID and transitions by part ID. Refresh `messageIndexById` on append, prepend,
  removal, filtering, merge and session switch. Read the reactive collection directly or read an
  explicit structural signal before `untrack`. `messageInfoVersion` cannot track order.
- Parent pagination and resync replace only the parent's subsequence. Children can be interleaved.
  Preserve retained order, entry and part references, other loaded sessions and all live streams.
- Derive adjacency, Retry, latest plan, model transitions and preceding file events from the visible
  thread. Only explicit aggregates such as subagent summaries and token counts use the whole tree.
  View changes keep IDs and invalidate only affected rows.
- Use the previous nonzero projected row for spacing and activity continuation. Physically empty rows
  also keep the `:empty` padding reset, even before their semantic flag updates.

### Coordinate spaces

`prefix.at(i)` sums the heights of message rows before index `i`. Its zero is the first message.
Convert explicitly for every range, first-visible lookup, metric fallback, navigation target and
above-anchor comparison:

```text
row origin = track top padding + preceding flow (history banner and margins)
virtual top = scrollTop - row origin
container target = row origin + row-only target
```

Derive the origin from structural layout. A negative virtual top can mean physical zero. A row whose
prefix is less than `scrollTop` may still be visible.

| Geometry | Counts toward |
| --- | --- |
| Message rows, including row-local UI | Prefix, `totalHeight` and physical scroll range |
| Preceding flow, pending actions, trailing status or summary, follow-ups and reserves | Physical range and bottom distance only |
| Jump to latest, sticky overlay and assistant read-mode portal outside the track | Neither row height nor `scrollHeight` |

### Scroll ownership

The scroll owner chooses the destination. Use the precedence and handoffs below. Disable native
browser anchoring while Varro controls the geometry, including measurement and pointer holds.
Never let two owners correct the same change.

| Owner | Destination | Yields to |
| --- | --- | --- |
| Direct movement | Actual wheel, key, touch, momentum or thumb destination | Only bounded compensation above the reader, with separate [thumb rules](#native-scrollbar) |
| Sticky or answer navigation | Mounted destination | Wheel, key, pointer, destination action or nested scroll |
| History | Visible anchor captured before requesting a page | Actual movement, session change, edit or explicit follow |
| Inline edit | Relocated composer | Direct movement within the edit boundary, cancellation or explicit follow |
| Diff interaction | Focused or expanded content | Movement, blur, collapse or explicit follow |
| Disclosure expansion | Clicked header | Outer scroll input, pointer movement or expiry |
| Structural reconciliation | Mounted anchor before a non-append collection change | Movement, stronger owner, session or order change, or completion |
| Width reflow | Visible content before the first changed measurement | Input, structural change, navigation or final publication |
| Activity exit | Existing bottom target at risk of clamping | Movement, session change, cancellation or completion |
| Bottom follow | Initial load, send or return to latest | Upward input, navigation, editing, diff focus or disclosure |

[Saved reading positions](#opening-and-restoring-a-session) own initial placement exclusively.
An explicit view change owns its entire synchronous update. Measurement may capture a fallback
visible anchor only when no other owner is active. Even after input goes idle, never queue one
during history, structural reconciliation, layout changes, reading restoration or diff focus.

### Preserving a visible anchor

1. Capture a mounted message ID and viewport offset before publishing a change. Within a tall row,
   prefer stable painted prose. Fall back to the row coordinate. A render item may refine the anchor
   only within that message. If grouping moves the item elsewhere, keep the captured message ID.
2. Pin the anchor while needed. Select its range, neighbors and sticky prompt in the same prefix
   snapshot. Publish changed heights and the new virtual destination together. Selecting the old
   offset against the new prefix can mount an unrelated page.
3. Restore before paint. Correct only displacement above the anchor that remains after browser
   clamping. Changes below it may change the range without moving it. If a later mount clamps an
   already corrected destination, start from that pre-clamp destination. Never capture an intermediate
   position between compensation and spacer publication.
4. Record every `scrollTop` write in `lastObservedScrollTop`. Keep the movement anchor's coordinate
   in sync so the next event cannot count the correction as input. Check session, window generation,
   request, owner and input epoch before deferred writes, even forced ones.
5. Settle only while needed, with bounded attempts. Skip aligned `scrollIntoView()` calls. Recheck
   the same marker before paint when dropping a pin. Release observers, timers and frames on success,
   failure, cancellation, replacement, ownership transfer or disposal. Only the acquiring owner may
   clear loading state.

## Height accounting

| Source | Rule |
| --- | --- |
| `measuredHeights` | Current rendered block size by message ID. Fresh connected measurements win. Ignore replaced or disconnected nodes and inert placeholders. |
| `knownZeroHeightMessageIds` | Override measurements only when the complete projection has no content, transition, model change, summary or other local UI. CSS must agree. Derive before the first prefix lookup after prepend. |
| Former zero | In the cleanup effect, delete the stale zero, dirty the prefix from that row and force bounded hydration. |
| Unmeasured content | Use the same aligned provisional height in the prefix and the rendered range. Skip zero runs at exact boundaries and cover physical content whenever present. |
| Reopened transcript | Retain only numeric estimates for an identical ordered window, up to 2,000 rows across four session/window generations. No DOM, bodies or reactive owners. Estimates survive appends within the session. Only the current projection certifies zero. Explicit history reset clears that scope. |

Published prefixes are immutable. Reuse entries only while ID order and all preceding effective
heights match. Share complete 256-entry chunks and copy the dirty suffix's partial boundary chunk
before writing. Anchors must still be able to read older snapshots.

### Virtual range and rendering

- Virtualize at `VIRTUALIZE_THRESHOLD` (50 rows) and stay bounded through initial load, appends and
  prepends. When a followed append crosses the threshold, capture the visible ID and offset and
  measure mounted rows at their current width before unmounting. Never turn a shorter prefix into
  trailing reserve.
- `start/end` include overscan of `OVERSCAN * DEFAULT_ITEM_HEIGHT` (9 × 160 = 1,440 px per edge).
  `coreStart/coreEnd` cover the painted area. Verify boundaries, coverage, mount counts and
  performance when changing these values.
- Ordinary overscan contains real rows. Lightweight rendering may suppress costly presentation and
  animation, but preserves identity, compact link labels and every assistant part. Virtualize
  messages only. Never page or truncate a mounted row's parts.
- A distant pin may use prefix-sized inert placeholders in the gap. Bound full content to viewport
  and overscan, the pin and forced rows. Force sticky destinations, invalidated heights, visible
  replacements and cross-message activity connected to those ranges. Activity-map membership alone
  cannot hydrate unrelated groups.
- Retain gap shells after unpinning while input, navigation or editing owns geometry. Hydrate any
  shell entering the viewport before paint, even during a hold. Never revert visible content to a
  blank shell or measure `.interactive-item-virtual-placeholder` as content.
- Use prefix lookup and mounted-row maps on scroll and wheel. Coalesce geometry work per frame.
  Never scan or measure the full transcript on these paths.

In a virtualized chat below the threshold, keep selected rows and intervening rows to the viewport
mounted until selection collapses. Preserve selected rows' core text nodes. Mount the transcript for
Select All during `selectstart`, including VS Code document commands without key events. Move a
followed bottom with added rows immediately. An existing hold survives threshold crossing. Never
start one at or above the threshold.

### Measurement order

Read the batch's rectangles before writing. Align effective row heights, prefixes, spacers and
placeholders to whole CSS pixels. Correct fractional row boxes to match. Keep a positive correction
within 1/64 CSS px of target to prevent oscillation at fractional zoom.

| Trigger | When to measure or write |
| --- | --- |
| Bootstrap, threshold observer setup and idle mounts | Measure the connected snapshot together in one pre-paint microtask. |
| Gesture range update | Collect mounts in the scroll handler's reactive batch. Measure together and coalesce sticky checks before saving the destination. Measure other gesture mounts synchronously. |
| Prepend that retires a held thumb's history anchor | Use the pre-paint microtask and one sticky check per connected batch. Scope the marker to that history transaction and session/window generation. Leave wheel, touch and unrelated streams on their own paths. |
| Mount or explicit layout | Align before paint. Never expose fractional boxes alongside integer prefixes. |
| `ResizeObserver` | Coalesce row corrections, entrance writes and reserve reconciliation into the next animation frame. Microtasks still run inside delivery. Even immediate follow from this observer skips synchronous reserve reconciliation. Cancel pending writes on disposal. |

After corrections reconcile the active follow, width or explicit view target. Flush pending rounding
before a scrolling key sets its destination or detached scrolling saves an anchor. Keep reduced motion
stable across range changes. Preserve fractional natural entrance heights through cleanup.

### View changes and width

- Invalidate exact heights and retained estimates for every affected row, mounted or offscreen.
  Signatures track geometry: thinking visibility, preview mode, deferred file summaries even without
  patches, disclosure and group ownership, expansion, lightweight rendering, retention and all
  transition phases. Ignore information-only changes. Invalidated heights become provisional.
- Capture before synchronously removing content, including `/thinking` and inline previews. Use the
  app's before-change subscription in `setShowFileDiffs` and unsubscribe on disposal. Share the same
  marker across all resulting signature passes, measurements and concurrent edits. Pin detached
  content before compensation or prefix publication. New input, replacement or session change ends
  the hold. Never start a settling anchor under a scrollbar or touch pointer.
- CSS sizes the webview root in sync with media queries. Never persist resize-event pixel caps or
  transient hidden iframe sizes. Measure the actual container. Use the same current
  `offsetWidth - clientWidth` inset for track padding, sticky UI and bottom overlays. Read all
  summary widths before changing compact labels deterministically, then let rows report the result.
- Treat a batch as pure reflow only if all reported inline sizes changed or the container font changed.
  Concurrent content changes use normal height ownership. Capture before the first batch. If layout
  already clamped the viewport without new input, use the last observed position and old prefix.
  Keep that reference across batches and offscreen heights as provisional estimates.
- Defer publication only while mounts bracket the viewport. Publish early to avoid gaps. Recheck the
  same anchor synchronously within a bound, then once in a microtask after range commit. Only resize
  delivery may queue that pass. Wheel, key or thumb input publishes pending metrics and releases the
  anchor. Structural ID changes cancel it before restoration.
- A followed reflow, including final publication and remount rounding, lands at the new bottom before
  paint. Input that restored follow, including PageDown or End, must not delay that correction.
  A clamp cannot detach the reader without a newer gesture. Resume ordinary easing for later growth.
  Restart any suspended follower if reflow ends early.

## Direct input

Movement can precede its scroll event or continue without another input event. Defer old restores
and translate the saved destination by actual movement before measurement advances the observed
coordinate. A structural correction may preserve a slow gesture until newer movement supersedes it.
Native movement cancels stale layout settling even within the same input epoch.

After upward movement exposes an earlier row, transfer an assistant anchor there and discard the
pre-wheel resize prediction. Keep user-card anchors until the step lands. In the next frame, if it
exposed readable content above the remembered block, remember that content for a later resize.
Table rows count as blocks, since a long table is rarely visible in full. A prompt cut off at the top
gives way too, but only once it ends in the upper third of the viewport.
If a pending correction displaced the block, retry for up to three more frames. New input cancels
the old refresh, including a touch or thumb press before its first movement. Use binary search
within long Markdown answers whose blocks follow vertical order, including those in overscan.
Search the whole item, ignoring the previous element and descendant tag.

### Wheel and keyboard

- Normalize wheel line and page units. Let nested scrollers consume what they can. This cancels
  sticky settling at the destination but leaves outer expansion ownership intact.
- Upward outer intent, even subpixel, releases follow before native movement. Confirmed movement
  overrides expected-write tolerance. During live follow use a non-passive listener and apply the
  first upward step during handoff. Use a passive listener for idle or detached reading unless the
  reader is editing or holding the modifier for enabled answer gestures.
- `varro.chat.answerScrollGestures` uses Cmd on macOS or Ctrl elsewhere. Confirm via keyboard or
  pointer because pinch can set `ctrlKey`. Intercept only over an answer with the requested edge
  hidden and no nested consumer. Suppress the rest of that fling after jumping.
- PageDown, Space, Shift+Space, Home, End and arrows own the destination once the transcript moves.
  Exclude inputs, textareas, selects and editable content. If two keys share a scroll event, measure
  the second movement from the first key's actual destination.

### Pointer holds

Mouse ownership begins at the scrollbar gutter or an explicit transcript interaction. Touch owns
the scroll surface. Through the hold, even past the input timeout:

- Suspend follow writes. Cancel measured appends on press and reject new ones. Finish activity
  entries immediately with normal cleanup. Restore timing on release.
- Release exit targets, summary anchors and queued collapses without shrinking the range. Block new
  collapse owners, including on layout-generated bottom events. A pinned flag alone cannot establish
  physical bottom. Preserve only lost range at the current position.
- Restoring CSS anchoring on release must not itself write a scroll position. Refresh any pinned
  follow target from the actual destination.

### Touch

- Native panning can fire `pointercancel` while the finger is still down. Keep touch ownership and
  listen on the original target until `touchend` or `touchcancel`, even after unmount. Use passive
  movement to release follow on upward outer intent. Taps, horizontal swipes and nested scrolling
  leave it alone. Recover a missed or non-primary press on first pan movement or scroll, including
  during opening.
- On touch screens, the first movement unexplained by recorded writes, clamps or known input
  suspends automatic writes. A second in the same direction claims the scroll. Check
  `unheardPanHeld` and `undoesUnheardMovement` **before** reserving space for a conflicting write.
  Move pending history anchors with the reader and restore them.
- Start momentum's idle timeout on the frame after the last movement so a long task cannot turn a
  delayed fling event into a layout correction. Stay detached through momentum and streaming until
  movement toward the end reaches it. Proximity or content removal cannot reattach.
- Hold a minimum track height but allow growth for prepends. If measurement leaves the entire
  viewport blank, reduce the minimum to the content height. Batch placeholder hydration on release
  and compensate clamps from that input epoch's pre-clamp destination.
- During pan and momentum reuse overlapping rows up to 5,760 px per edge. Keep normal fresh overscan
  and core bounds. Drop overlap on ID changes, pinning, disjoint jumps or input-mode changes.

### Native scrollbar

The held thumb owns its numeric destination. Keep measuring and publishing the actual viewport.
Suppress inferred prefix corrections and generic restoration. Wheel and touch still compensate
above the reader.

1. Capture track height on press. Hold equal `min-height` and `max-height` with `overflow-y: clip`.
   Between endpoints, writing height during `pointerdown` can swallow the first native move. Apply
   constraints and remove the spacer together on first scroll or track mutation. A click without
   either preserves the reserve. Disconnect the one-shot observer on release or teardown.
2. Fold existing reserve into the hold. Avoid a second held-range spacer. Measure only in-flow,
   non-sticky children. Keep hidden inline previews' space on mounted rows until release, unmount or
   re-enabling. Preserve partial reserve under a stationary thumb.
3. Keep the grabbed range fixed. Shrinking it makes the thumb outrun the pointer. On downward
   movement, distribute blank space into track top padding over the remaining travel before range
   selection. If a late measurement leaves the viewport empty under a stationary thumb, add enough
   top padding to bring the content bottom back to the viewport bottom.
4. On release or cancellation, transfer blank height to bottom reserve before removing constraints.
   Immediately discard reserve wholly below the viewport and keep intersecting space.
5. The hold clips cold rows that measure taller. If a release at its bottom reveals more than one
   viewport, land at the real bottom and keep late measurements immediate until settled. Ease less.
6. Viewport growth can clamp a thumb held at the bottom. Movement that still ends at the physical
   bottom is not upward input and keeps follow.

During a slow upward drag, use the same top padding to absorb excess cold-row shrinkage. Spend at
most three quarters of each step on correction. Cap new corrections at one viewport and half the
distance to the top. At a bottom-pinned release, subtract the remaining padding from both the origin
and `scrollTop` together. Otherwise keep it through release and convert before wheel, key or touch.

For an unpinned jump over two viewports, probe with 160 px overscan, cold or warm. Measure, recompute
and batch newly exposed core rows in the same event before anchor capture or paint.

- At the tail keep the full range. Near the head retain row one and limit the lower buffer through
  the last short step and held prepend. After the first new-head batch expand only for missing core
  coverage.
- For a text-heavy cold interior jump, measure a leading batch first. Text length limits only that
  batch. Keep overlapping rows mounted across passes and discard temporary gap placeholders. Claim
  history entrances without replay while allowing mounted rows to reveal new parts.
- Restore normal overscan on slower movement or release without moving the painted anchor, including
  after a one-pixel rounding event. Batch returning rows and check the anchor after compensation.

## Structural reconciliation and history

For non-append insertion, removal, filtering or view replacement, capture before publication and
restore after reconciliation only for the intended new order, the same session and movement epoch,
and no stronger owner. Pure appends belong to follow or its append transition.

For history, start anchoring **before the request**. Reactive DOM changes can paint before the
awaiting function resumes.

1. Deduplicate requests by session, active generation and message-window version. A switch away
   and back invalidates old owners. Keep the visible anchor mounted and select its range before
   restoring `scrollTop`. If a split turn can collapse into an earlier group and the first loaded
   prompt below it is visible, anchor to that prompt.
2. Align on each relevant child-list mutation and frame until exact measurements settle. Try the
   mounted anchor, then its metric fallback, then only the nonnegative change in `scrollHeight`.
   Intent without outer movement keeps the anchor. Actual movement takes priority. Compensate
   against the wheel destination until refresh. Expansion may refresh the anchor and epoch.
   Editing transfers it to the edited row.
3. If a prepend changes the captured prefix under a held thumb, invalidate that history owner and
   forget the detached anchor **before range selection**. Never revive it on release. Release before
   page delivery uses ordinary anchoring.
4. Publish each page once. Mount on-screen rows immediately, then fill overscan above the reader by
   `PREPEND_ROWS_PER_FRAME` nonzero rows per frame. Measure each batch before paint. Continue during
   tail appends and while requesting another page. Exempt initial fill, held thumbs and inline edits.

### Pagination progress

Use production 200-message windows and `before` cursor order. Snapshots and prefetched pages share
an approximate 24 MiB budget plus count limits. Skip oversized snapshots. Eviction preserves active
data, cursors and numbering readiness.

| Trigger | Request rule |
| --- | --- |
| Initial follow | Fill the viewport with settled pages while history remains. Provisional heights cannot end the fill. An upward wheel at zero still requests history without overflow. |
| Confirmed upward wheel | Start within three viewport heights of the top. |
| Keys, thumb jumps and retries after failure | Keep the 24 px boundary. |
| Upward touch | At rest build 7,000 px above the reader. In motion request only within 1.5 viewports plus 700 ms of travel, measuring speed over at least 50 ms. End on a new press, reversal or nested scroll. |
| Empty or duplicate page with cursor progress | Continue automatically without another boundary gesture. Once new rows overflow, resume ordinary one-page loading. Only full history and direct navigation intentionally traverse all pages. |
| Stale response or no progress | Bound retries. Require current session, generation, window, cursor boundary and non-failed state, including sticky requests. |

If staged rewind hides every row, use ordinary history loading once per session/window/boundary
until earlier rows fill the viewport or history ends. Stop on route change. Show Retry on failure.
Open the first returned rows at bottom even after input in the empty view. Later movement and
Restore respect detachment. Repeated `/undo` shares requests only while no loaded answer precedes
the unchanged boundary.

## Sticky prompts

### Turn identity and numbering

- Only original local prompts own sticky previews and navigation dots, keyed by message ID.
  Steering belongs to its original turn across intervening activity, segments and prefetched pages.
  Option/Alt shows `1`, `1.1`, `1.2`, then `2` for the next prompt. Reset steering ordinals per turn.
  Keep steering colors neutral and badges muted, including image captions.
  Long delivered steers share the prompt's six-line preview and Show more control. Keep
  them read-only and let the transcript own vertical scrolling when expanded.
- Automatic notices, generated follow-up actions and child handoffs never split or number a turn.
  Skip `originSessionID` messages even in queue mode for numbering, collision, navigation and boundary
  prefetch. Keep the preceding local prompt sticky through these rows. Exclude prompts at or after
  staged rewind, including unloaded ones, and cancel their jumps.
- Search cached prompts in order, past empty and ineligible entries, without moving the transcript
  cursor or inserting rows. Share matching in-flight pages without delaying scroll pagination. A new
  selection owns its search even when reusing a page.
- Opening or syncing a chat prefetches nothing older if its window contains a previewable original
  after the first row. The first row can be steering whose turn starts earlier. Otherwise search
  at most 400 rows above the transcript without input, counted across syncs. Once the reader scrolls
  up to rows whose original is still unknown, continue until it is found or history starts. Manual
  lookups never join the limited search.
- Show absolute numbers only after the current window's prompt cursor is exhausted. Until then use
  rail previews. Keep rail and badge numbers identical and select by ID. Failure or invalidation
  hides counters until a later modifier hold retries. Reset readiness immediately on window reset,
  even in the same session. Pending old requests cannot block replacements.
- On Windows capture and cancel bare Alt keydown and keyup before host menu handling. Leave modifier
  combinations alone. Ctrl alone never reveals counters.

### Selection and collision

- Coalesce viewport position, size, hydration and geometry into one frame pass. Cache structural
  inputs such as child IDs until structure changes. Keep text and attachment parsing live.
  Use current painted geometry for selection. Observer bounds and metrics are fallback aids only.
  Hide sticky UI below the minimum supported height.
- Keep fixed-size rail dots within available height using earlier/later controls. Keep visible groups
  in the window. Normalize and accumulate fractional wheel input over an overflowing rail and consume
  it even at endpoints. Highlight every group with visible core prompt or response content and expose
  one accessible current step. Map rows to turns without history scans.
- Collide only with mounted turn-start cards or their inline editors. Include the full overlay,
  solid gap, fade and safety buffer. Hide predictively on upward movement. Wait for full clearance
  or idle before reappearing. Recheck a predicted collision at idle even if a key and a wheel
  landed at the last published offset. Keep card and solid gap opaque during rewrap, with a transparent
  background under the fading tail. Truncated preview text may fade.
- During streaming without recent movement, ignore transient source geometry and follow flags.
  Verified collisions and direct movement win immediately, even during deferred width refresh.
  A boundary preview may survive refresh until live geometry or ownership invalidates it.

### Navigation and inline editing

- Finish width reflow first. A pending jump owns its preview and loading state for one window.
  Cancel immediately on interaction, including a nested wheel or destination click before layout
  changes. Stale viewport data cannot recreate a hidden source overlay.
- Use metrics to hydrate, then align the actual `.user-message-card` at the sticky top gap for
  text, terminal, image-only and context-only prompts. Wait within a bound for stable mounted
  geometry and measurement versions over consecutive frames. Refresh the detached anchor afterward.
- Answer jumps follow the same rules. Align final or streaming text below the opaque prompt,
  skipping earlier progress in that row. Downward jumps keep the answer footer visible even with
  later turns.
- On edit, anchor the detached position to the edited row. A wheel anchor captured before the scroll
  can be lower and would treat the editor's growth as content above the reader.
- Leave a fully visible composer in place. If its bottom extends below the fold, scroll
  only enough to reveal it. Keep the **composer slot** at or below the sticky jump inset, even when
  the editor exceeds the viewport height. Exclude the row's leading space and clamp native and wheel movement
  at that boundary. Keep the editor a collision boundary so Cancel remains usable. Hide the history
  banner but retain its height and margins. Bound settling and never restart navigation or follow
  from edit corrections.
- Before submitting a replacement, suppress the abandoned Worked summary. Announce removal and
  reserve the shortfall under edit ownership. Restoration or replacement consumes it.

## Bottom follow

Expected writes and layout drift preserve follow. Reattach after genuine downward movement reaches
the reattachment threshold. An explicit outer downward wheel at the physical bottom also resumes
detached or disclosure-paused follow, even when everything fits. Leave active follow, editing and
diff focus alone. Ignore zero-delta and resize events. Touch requires actual arrival. Jump to latest
positions immediately at any distance. New input cancels queued jumps and reveals.

While streaming or geometry changes, follow every frame until track height, target and bottom
distance stabilize over consecutive frames. Use the reachable bottom. Record a clamped write's
shortfall for that exact geometry and subtract it in `getDistanceFromBottom`. Keep the 1 px
tolerance. Refresh the bottom when the viewport changes even if the track does not.

### Opening and restoring a session

- Every loading cover needs a scheduled path to release, including when a failed folder switch
  clears `pendingSessionSelectionId`. Ignore empty waiting frames. For initial follow select the
  tail directly and keep it selected. Measure the viewport first, let the loader paint, then
  measure and align ordinary overscan behind it. Include initial page fill and restored follow-ups.
  Use immediate corrections through consecutive stable frames. An active snapshot filling the
  viewport can reveal immediately. Never reveal an intermediate fill.
- Direct takeover releases the cover. Residual downward wheel input must leave initial positioning
  scheduled. Upward input releases it. Before buffer measurement can clamp, translate a mounted
  anchor by actual movement even if notification is late. Drop it outside the mounted range. If
  the start blocks correction, keep the row actually painted there instead.
- When leaving a revealed, detached transcript, save a DOM-free anchor and newest ID in
  `src/webview/lib/reading-positions.ts`. Capture during effect computation or cleanup before rows
  disappear, including on pending folder selection. Correct for composer removal and clamping using
  the last observed viewport. Leaving at bottom deletes the entry.
- On ordinary return `readingRestore` selects the anchor on first render behind the cover. Disable
  follow and defer all competing owners, including measurement, structural, width and layout.
  Try at most two older pages, then fall back to bottom. Direct input or a bottom request ends
  restoration. After reveal use structural anchoring for late work.
- Host-opened sessions, sends and pending permissions or questions open at bottom, including arrivals
  during restoration. Check questions before revealing a saved position.

### Hidden views and missed output

- For an active follower, visibility return or a pending-frame gap of at least 1,000 ms means
  immediate catch-up before paint. Keep late measurements immediate until stable. Respect detached,
  editing, navigation, diff and pointer owners. Retire stale collapse targets before choosing the
  destination, including on late measurements. Verify the final answer is visible.
- On return keep only the append reserve that the last frame painted and the position still needs,
  then let new content consume it. Retire space added while frames were suspended. Immediate
  presentation groups a preview that was on screen, so count the space it leaves as painted. Jumps
  to the bottom keep none.
- Follow and summary settling share a pending-frame clock. Preserve gaps while either has work.
  Reset on idle, direct cancellation or session replacement. Never restore a summary into a zero-height
  viewport. During resumed follow, observe late track mutations through settlement without restarting
  it at bottom. Disconnect on every exit.
- VS Code may hide a view without `visibilitychange`. Relying on `document.hidden` or a transcript
  read alone can miss output. The host withholds live text, posts `view/shown` on return, then
  replays one missed delta per part before newer text. `MissedStreamText` drops text already
  delivered in full. Skip replay on reload or chat switch.
- After missed output or disconnection, keep placement immediate and skip pacing and entrances until
  a transcript requested since return renders. Older, failed or discarded reads cannot end catch-up.
  Immediately replace a read discarded by new text. Retry failures after 1, 4 and 15 seconds while
  the session remains open.
- `hostCapabilities.holdsTextOnReturn` is opt-in, off for VS Code. `ReturnHold` detaches a follower
  and saves the topmost painted block on hide or just before applying missed data while visible.
  An expected sync alone cannot detach. Use normal detached and structural anchoring. Once visible,
  current and settled, ease back into follow for less than one third of a viewport of growth.
  Otherwise leave new output below the viewport. The New replies button names any pending question
  or permission without moving text. Requests to jump to the end always win. If the held row
  disappears, open at the end before paint.

### Sends and appends

- In existing chats keep the preceding reply visible and bring the new card in from below at any
  list size. This includes typed, generated and queued sends. If detached, jump to the old bottom
  inside the send batch before optimistic publication. Ease only new content.
- Only the first turn in an empty chat may align to the jump inset with just enough trailing reserve.
  If it fits at zero, stay there with no reserve. Growth consumes reserve. Direct input ends settling.
- Steering, including queued steers, preserves follow or detachment through admission and queue
  removal. Release retained summaries on admission. Never capture a summary above a newer user card.
- Keep `pendingDelivery: 'steer'` in the read-only queue above the composer through optimistic and
  inbox history. Remove the marker on actual delivery and insert once under the same ID. Persist V2
  delivery mode. Infer older steering from the unfinished turn across segments. Queued follow-ups
  after a terminal answer are ordinary prompts. Delivered steers are read-only. Unsent drafts remain
  editable.
- Claim entrances once per message/render key. Only pure followed assistant appends below threshold
  may animate the row. Decide while the row mounts, against the transcript before that update:
  effects apply after the mount and are too late. Empty rows stay still and their parts reveal
  themselves. User and image rows paint at final size through acknowledgement and Thinking.
  Measured appends, virtual edit stacks and standalone cards publish final heights and reveal via
  the viewport. Limit reveal progress to 20 ms per frame except suspended catch-up. History and
  remounts never replay entrances.

### Follow motion

Ease measured growth, including standalone blocks and delayed layout. An append interpolates only
its original destination. Hand later growth to ordinary follow from the current position. A newer
downward gesture sets a floor. Preserve velocity and fractional progress across arrivals, publish
steps that round to a new pixel and reset momentum on interruption. Use animation-frame timestamps.
Publish the browser's actual `scrollTop` to virtualization so rounding cannot remount a prompt at the overscan boundary.
On slow displays let a moving spring integrate up to 96 ms between frames. Limit its first tick
and each frame's travel to 32 ms at the applicable speed. Brake a burst toward the bottom through
its last 64 px.

| Case | Motion |
| --- | --- |
| Ordinary growth, including one tall block | Critically damped, 220 ms smoothing, up to 1,100 px/s. |
| Paced text | Target at most 64 px lag, catch up to 2,200 px/s. Limit speed increases across both branches to 6,000 px/s². Allow temporary excess lag without snapping. |
| Sustained burst | If already over 64 px behind and growth over 1 px takes the gap beyond `1,100 px/s × 220 ms`, retain bounded catch-up through completion. Count coalesced growth even if pacing just expired. |
| Repeated edit previews | When a later preview in the same reply adds over 64 px while the previous glide is within 64 px of its target, advance one pixel before paint and retain bounded catch-up. Respect scroll ownership and bottom reserves. A lone preview stays on ordinary easing. |
| Preview before prose | At preview commit hand a nearly empty append to the spring. Count at most one idle step. Preserve input, history and pending-preview ownership. |
| Final step | Land immediately within 2 px. Finish the spring even at a rounded 1 px before declaring settlement. |
| Reduced motion | Land in one step on the next animation frame after spacers commit. Initial placement and clamp corrections remain immediate. |

## Reserving space

Use inert trailing space to keep a fixed scroll target reachable. **Before removing content**,
compute how much space the remaining in-flow content will need to reach that target. Preserve a
negative unreserved bottom when content is shorter than the viewport. Track `min-height` can hide
the deficit. Never add the shortfall to the target or reserve space for summary drift.

- Commit the spacer before reducing flow, including when recreating a fully consumed spacer before
  rounding. Count replacement growth once. Exclude departing activity and pending entrances that
  start at zero. Real growth consumes append reserve at its original target. While consuming it,
  keep the last painted follow destination as a lower bound.
- Transfer remaining new-turn or exit space to append reserve at the current target before removal
  or completion. Remove exit-only space when the exit ends. Reserve below detached readers before
  removing blocks, without arming follow or collapse. Never seed activity or rounding reserve at zero.
- Account for pending rounding reductions even under a fixed collapse target that cannot consume
  reserve. Include reasoning's applied row correction before exit membership changes. Commit
  replacement reserve and any hidden-slot collapse together.
- Host viewport resize releases exit reserves and keeps the part of the append reserve that the
  painted position still needs. Never add space, so a taller viewport follows its bottom edge. While
  content height and input stay the same, returning to the original size restores the position. Local
  panel and composer changes reconcile against the existing target.

### Composer and panels

- Before removing a block, including automatic todo completion, count its box, margins and gap from
  the nearest layout parent through `display: contents`. Hidden tabs with no box contribute nothing.
- Composer growth reconciles follow before paint without easing or moving detached readers. Size
  remaining reserve from the fixed target to avoid subtracting growth twice. On font change use
  the new content height before composer delivery.
- On unannounced shrink, the container observer commits missing space before restoring the previous
  position. If a forced layout delivers the scroll first, check the maximum before mounting rows.
  Restore a detached reader only if the last position became unreachable and the clamp landed at
  maximum without new input. Apply height corrections above the reader to the pre-clamp position.
  Reserve only the remaining deficit at resize delivery.
  Preserve any larger target.
  Release the deficit on reaching the top if content fits without it.
- Yield to recent input awaiting a scroll event, reflow, thumb, navigation, edit, diff, expansion,
  structural and history owners. Old input that never moved must not disable protection.
  If an append precedes observer delivery, ordinary follow first reserves unseen viewport growth.
  Exempt initial placement, explicit navigation, host or width resize, editing and content shrinkage
  exceeding that growth.
- Send collapse eases held minimum height over 220 ms. Before each frame reserve only the painted
  position's shortfall. Predict integer `clientHeight` from fractional borderless height plus the
  disappearing slice. Keep genuine shortfalls until consumed. Leave other reserves intact. Keep
  the toolbar against the bottom and subtract divider auto-margin when measuring under the hold.
  Release immediately for reduced motion. Cancel on session change or disposal.

### Disclosure and diff interaction

- Capture the clicked header before releasing follow. Keep it fixed as details grow, including
  running commands and Code Mode calls in the active tray. Transfer exit space to append reserve
  at the current target.
- Reserve the shortfall before collapse. For Explored, measure from its summary to the group's end,
  which can sit in a later message. If that end is unmounted, reserve for all content below.
  For a tool, measure the detail element named by `aria-controls` and retain the header anchor.
  For a sent follow-up or long prompt, record the closed row height on opening and reserve the
  difference on closing. Drop it when width or font changes and reserve all but one line instead.
  Add the extra top padding a follow-up's reply loses. When a prompt's top is above the jump inset,
  closing brings it there and reserves for that position, or only reserved space would stay visible.
- Release a detached Explored group's surplus reserve in the frame that first paints it closed. The
  track observer alone is one frame late, which moves the scrollbar thumb.
- After restoring geometry, resume previously active follow only at physical bottom. Wait for
  details or error before judging fit, without prolonging the anchor. Until outer scroll input
  cancels the pause, closing a tool, Explored, follow-up or long prompt also resumes at bottom.
  Closing does not depend on which were opened, since tools remount when they join Explored. Ignore
  tools already loading before the pause. Removing an open tool resumes like closing it when the last
  output ends in view. Only the status row and spacing may be below the viewport, so measure the
  output, not the scroll distance. Release surplus reserve first. A tap may close them. Never
  reattach an already detached reader, editor or focused diff.
- Diff focus pauses follow. Expansion or collapse disengages it. Decide on blur after native event
  propagation. Resume only previously active follow without intervening movement or upward wheel
  intent. Opening an overlay from header or preview hides composer panels. Reserve the loss through
  open and close. Focus on the close button cannot resume follow.

## Streaming presentation queue

`src/webview/components/message-list/streaming-presentation.ts` controls what the trailing turn
shows. Preserve canonical parts, deltas and tool state independently of display timing.

- Batch consecutive bridge part snapshots and projected tool events for at most 64 events or
  16 ms. Apply in order in one Solid batch with IDs and durable sequences intact. Flush before
  every other message, including permissions, questions, completion and RPC replies. Discard
  buffered events on cleanup.
- Store reads within that batch predate it. Take the input and start of a tool that ends in the batch
  that called it from its call event.
- A step's message appears only when its history loads, and that read can predate tool events that
  arrive meanwhile. Keep the newest call or end of each tool and apply it after the load, unless the
  loaded state is already as new. Don't request another load for it.
- Keep the real prompt through compaction, automatic notices and split metadata delivery. Treat even
  folded compaction markers as ordered boundaries. Admit prepended parts as history even within the
  active turn. Preserve the live queue and never replay painted content.
- Synchronize the source memo before reading presentation. Rendering, hidden parts, text visibility
  and zero classification share it. Measure mounted Markdown commits. Timed releases invalidate
  offscreen heights without a second structural reconciliation.
- Queue each part for at most 2,000 ms. Standalone content waits for preceding text. For concurrent
  open text in one message count from the waiting part's last update. Reveal the sibling when the
  first finishes or goes quiet for 500 ms. Empty placeholders claim no admission.
- Release readable prefixes every 32 ms, sizing chunks to catch up within 256 ms of admission.
  Drop queued suffixes on shorter or divergent corrections. Keep streaming parsing active while
  behind. Never scroll or clip paragraphs independently.
- Permissions, questions and errors bypass pacing. Actionable prompts leave unrelated running tools
  visible. Stop flushes available content and groups all activity before awaiting abort. Hydration,
  session replacement and disposal invalidate old timers and completions.
- Hidden views and reduced motion show available content immediately without rotation. Show one
  running tool per segment until it finishes, then the next. Group completed tools immediately
  unless inspected.

### Animated row transitions

Nonempty text and standalone content split activity into segments. Each segment has one summary
and one tray slot. Delayed, queued, rotated, visible, retained and exiting parts never split the
summary. Count only grouped members. Preserve the logical key through rotation and completion,
and the scroll owner when groups coalesce. [Grouped edits](#reasoning-and-file-edits) from one
message share a slot.

| Event | Tray rule |
| --- | --- |
| Live burst | Collect for 100 ms with a shared 1,200 ms preview deadline. Later arrivals cannot extend it. Admit singly at least 120 ms after the previous admission's painted frame. Give each admission at least 600 ms. Retained and exiting items occupy the slot. |
| Short queued completion | Group directly only if duration is known to be under 500 ms and another ungrouped tool in the segment is running or lasted at least 500 ms. Otherwise keep the preview. Never interrupt a painted preview. |
| Hydration | Show a running trailing tool immediately with 2,000 ms retention. Group older activity, including running parts outside the trailing turn, without replay. |
| Running part next to an expanded group | Join it directly without duplicating the part in a tray. |
| Following text, standalone content or compaction | Before paint group completed previews, queued completions, exits and compact reasoning, even if reasoning ends late. Keep inspected thoughts open and running tools in their segments. |
| Open one tool | Keep that tool visible until closed. Pause its segment's rotation, release the answer gate and stop indefinite retention timers. |
| Open an activity group | Expand every completed canonical member, including queued siblings. Closing the group preserves the summary position without replaying previews. |

After 3,000 ms running, a visible tool with queued alternatives alternates one-second slots with
them: next queued tool, long-running tool, next queued tool. Use known start or observation time.
Start each slot on paint. Hide rotated running tools without completing or grouping them. Group
completed queued previews after their slot and hidden previewed tools on completion. Never rotate
across segments. Stop timers when alternatives end, on interruption or turn/session replacement.
While a segment runs more than one tool, overlay their count on its tray without affecting tray
height. Exclude reasoning and keep the badge mounted through rotation.

- Reuse the mounted tray at full height and opacity without entry or exit animation. After retention,
  group the tool and admit its replacement in the same update. Rotation skips collapse reserve and
  summary hold. Reasoning alone goes through `is-exiting` with `display: none`. `afterExit` completes
  in the next microtask.
  `ACTIVITY_EXIT_MS` plus grace is an idempotent backstop.
- Preserve part identity and active DOM through state replacement, regrouping and tray splits.
  Keep source rows until exit completes and preserve sibling exit phases. Flush animation styles
  before `moveBefore` and keep the source connected through transfer. Release a later summary's
  pin when the first part groups so all details follow the header. Pin the previous summary owner
  only across messages. Within one message the tray carries the summary above its tool, and a pin
  would move it below and drop the tool by a row.
- Exploring and Explored share a painted top in either idle/reasoning event order. Fade only.
  Publish intermediate animated heights and preserve detached anchors every frame. Off-core rows
  keep their semantics without height transitions or indefinite cosmetic animation.
- Named animations finish on actual completion. Timers only bound cleanup. Clear timers, state
  and reserves exactly once, including cancellation, rejection, unmount, input and session change.
- Bound visible tray items. Disable native anchoring inside the tray. Follow the newest item after
  mutation or resize with one bounded easing loop and reveal focused details. Local wheel or pointer
  input cancels that loop. Keep consumable wheel movement local.

### Activity exits

Only freeze a followed target at risk of clamping. If the bottom gap exceeds the lost space plus
pending measured entrances, leave the moving follower alone. Never arm a target, summary or settle
under a held thumb. While a target or retained summary owns scrolling, suppress competing follow
writes and measured appends. Restore that same target on group collapse and verify ownership on
each callback. If exits ever span frames again, recheck that fixed-target restoration commits its
reserve before writing the position.

| Removal | Space to protect before the change |
| --- | --- |
| Simultaneous exits | Measure the disappearing set together against the clipped tray. |
| Complete collapse | Tray, changed outer gaps, source-row padding if emptied, and any lost `--assistant-summary-after-bordered-gap`, including when a separate summary survives. Count wrapper padding once as the last non-exiting item leaves. |
| Partial or sequential collapse | Only lost visible height and gaps. Before changing the first item's class, count the next survivor's disappearing computed leading padding once. If removal only reveals a clipped item, freeze for one frame without reserve. |
| Replacement | Exclude pending measured entrances until they grow. Keep a gap between queued previews above painted prose in flow until admission, without also showing loading or adding reserve. |
| Running file card | Reserve the visible followed card, parent gap and conditional preview margin only if its own preview is mounted. Skip removals above the viewport and respect detached, edit and diff owners. |

- Hold a summary until any replacement arrives, including inline edits, standalone content and
  post-completion deltas. A summary below a separate active tray cannot own it, even across steps.
  Release that summary before growth and skip recapture on collapse. Preserve the painted target
  and consume existing reserve.
- On continuation transfer the hidden Thinking slot's measured height to consumable append reserve
  and collapse its placeholder atomically. Combined space cannot increase. Restore normal height
  when visible and clear the transfer on removal or session change.
- Transcript keys release exit and summary targets and transfer their space. When downward input
  enters that range, reserve the remaining animated height at the new destination before the next
  frame, even short of bottom. Do the same on reaching bottom during an exit begun detached.
- For a followed standalone question, keep controls stationary. Apply growth above before paint,
  allow the range to shrink on tool exit and collapse hidden Thinking. Respect detached and thumb
  ownership.

## Row content

### Markdown

- Keep compact file labels in lightweight mode. Before mount include the table scroll wrapper,
  short-column classes and path break opportunities in sanitized HTML. Hydration must not change
  measured layout.
- Never reserve raw wrapped height for hidden incomplete paths, URLs or links. Reveal at parsed
  geometry under normal follow. Hide pending-only paragraphs, list items, lists and trailing empty
  markers, including nested or quoted suffixes. Avoid orphan bullets, temporary setext headings,
  empty quote borders and hidden margins. Omit unfinished HTML tag suffixes before parsing.
  Preserve escaped tags, comparisons, code and complete syntax.
- Use ordinary wrapping for prose, headings and lists through streaming, settlement and remount.
  Avoid `pretty` and `balance`. Use a parser class for bold-only paragraphs because `:only-child`
  ignores text nodes.
- Preserve ordinary paragraph and list margins across the stable/tail `display: contents` boundary.
  Keep lists in the streaming tail through blank lines and split numbers until a separate block
  follows. Ignore hidden-only blocks for first and last visible margins. On the stable segment,
  update `data-markdown-tail-tag` after DOM publication only when the first tail tag changes.
  Preserve empty-tail margins and avoid sibling `:has()` invalidation.

### Images and attachments

Reserve final layout before async work. Single previews use a 384 px wide, 16:9 frame capped by
available width. Thumbnail arrival changes contents only. Block raw HTML images and keep remote
sources out of the webview CSP.

- Remote Markdown defaults to `ask`. `off` shows alt text. Application-scoped `on` loads near the
  viewport. Both enabled modes reserve the frame before hydration. Load image and response-scoped
  Load all use bounded host thumbnails. Automatic and bulk work share two request slots. Cancel
  queued work on disposal or disabling automatic loading. Never fetch on ask-mode remount. Cache
  automatic thumbnails. Switching between off and enabled invalidates all affected heights and
  preserves detached anchors.
- Local Markdown images load near the viewport regardless of remote settings. Resolve relative paths
  against the message's session directory. Apply canonical open-workspace file checks to absolute
  paths and `file://` URLs. Hide unavailable frames and image-only paragraphs. Remember failures per
  path, directory and session for the webview lifetime. Collapse on remount without reserving or
  retrying. Request original raster bytes only for preview and keep the thumbnail on failure.
- Remote and local SVG skips the raster codec and reaches the webview as a bounded base64 data URL.
  Use it only as an `<img>` source, which disables scripts and external resources. Never inline it.
- History file parts use scoped references. Request bounded thumbnails near the viewport and originals
  only for open previews or edit drafts. Unsupported formats keep placeholders until opened. Generate
  on demand for any client in the lazy host ImageMagick WASM worker. Correctness cannot depend on
  the bounded, periodically cleaned, fixed-expiry cache. See [thumbnail distribution](thumbnail-distribution.md).
- When sending, preserve slot order, count, DOM identity and height across acknowledgement, repeated
  events and overlapping refreshes. Replacing local IDs with references cannot duplicate images or
  consume another pending attachment. Keep the local image until thumbnail decode. Release it on
  replacement or unmount.

### Deferred details

- Project completed reasoning, history tools, streaming snapshots and native tool events to bounded
  summaries. Strip tool image bodies and redundant output aliases before webview transport. Bound
  cumulative pending input. Keep status, file identities and change counts, search counts and child
  links. Budget after projection, separately from upstream limits on full records.
- Fetch full details only for open disclosures or exposed inline diffs on mounted full-content rows.
  Keep details local and canonical streams intact. Coalesce refreshes to one outstanding request and
  at most ten per second. Cancel obsolete work, offer retry on error and release disclosure details
  on collapse or unmount. Collapsed tools request nothing.

### Inline diffs

**Detached reading.** Use the [view-change anchor](#view-changes-and-width). Capture the topmost
fully painted prose per toggle, excluding only the opaque sticky card and solid gap. The fade and
collision buffer still expose text. Width and Thinking use the topmost block without this exclusion.
If hiding previews exposes an earlier turn above a stationary prompt, retain that prompt on Show.

- Keep the pin across pending details and later layout passes. Select from the pinned prefix while
  siblings load, even if DOM growth has changed the scroll offset. Update any deficit reserve target
  with the marker when the trailing slot changes, even at unchanged size. Native detachment cancels
  stale return-to-latest requests.
- Wheel or key takeover cancels the old owner. Transfer the saved paragraph and translate by actual
  movement since the last observed coordinate. Reconcile partial hydration before adopting earlier
  prose genuinely exposed below the solid gap. A passive callback's live rectangle can include
  unpainted growth. Never add a predicted wheel delta.

**Following.** On toggle or direct return to exact bottom, place rewrapped rows at the new physical
bottom before paint. Suppress easing, collapse targets and reserve for removed content, including
rounding reserve. Stay active through pending details. Only newer input supersedes the originating
gesture during a clamp. Yield to session change, editing and diff focus.

- Place each arriving preview immediately, including during an append. Ease only the append's own
  growth, even after the last detail. Exclude empty waiting time. While waiting only for details,
  leave other growth to ordinary follow.
- With previews already enabled, place a delayed patch immediately if its live edit summary settled
  at the followed bottom. Respect an active append, newer input or other session. End this settle
  after the loaded batch so unrelated pending rows retain removal protection.

**Measurement and scheduling.**

- Keep loaded previews through lightweight mode and through replacement of a running body by a
  deferred summary. Update status and swap the preview when details arrive.
- Before measuring an unloaded remount, reserve the last loaded height at equal width. At changed
  width combine current prose and loaded non-prose height, then round once. Keep reservations
  separate from exact heights. Loading summaries never overwrite loaded measurements.
- Before removing temporary `min-height`, commit the actual shortfall measured against natural
  in-flow children without taking collapse ownership. Explicit bottom replacement and held thumbs
  keep their policies. Publish hydrated heights before the next range reconciliation.
- Pause bounded settling during pending requests. Wake on completion before paint without polling or
  idle expiry. If a preview mounts after that frame's pass, repeat before paint. Coalesce reentrant
  work. Promote a pending frame to a pre-paint microtask for new sibling mounts. Keep unmounts and
  other wakeups on their scheduled frame.

### Reasoning and file edits

- Live reasoning streams beside the committed part. Commit at first visibility because row projection
  reads committed text. An inline thought counts as output even alone. Update the mounted block.
  Keep displayed text during history refresh and last painted height on open remount until details
  arrive.
- Expanded live reasoning opens at its latest line, eases with `BottomFollowMotion`, detaches upward
  and rejoins at its own bottom. Completed reasoning opens at top. A followed block returns there on
  completion. Keep expanded thoughts open. If completion invalidates an offscreen group owner, sample
  immediately around prefix publication, compensate residual answer movement before paint and shift
  follow motion by the actual scroll change. Exclude tray correction and yield to input.
- Retain inline edits from active or awaiting turns through completion and later prompts while open.
  Automatically expanded thoughts follow the same rule, including title-only thoughts. On reopen
  fold thoughts into Explored and allow edit compaction. Invalidate every affected owner.
- Consecutive inline edits to one file keep the first render and preview-state keys with the newest
  native tool ID and payload. Preserve open diff, scroll position and painted preview while details
  load. Early Editing and its eventual stack share one entrance claim through late input, append
  and completion.
- `chat.groupActiveEdits` opts edits and patches out of inline retention. On toggle capture detached
  geometry first, invalidate affected offscreen rows once, reserve departing followed edits and
  promote running edits immediately to the compact tray. Group previously completed edits without
  preview. Never deduplicate grouped edits, even across steps.
- Accumulate one assistant message's edits in its segment's visible slot without queuing or skipping
  short members. At two files show one standard-height row with file count and finished line totals.
  Keep member rows mounted and laid out hidden outside flow for measurement and exit accounting.
  Collapse once after every member has run and previewed. Separate steps still take turns.

### Compaction and automatic messages

- Measure manual compaction and failed automatic compaction as nonzero. Keep the preceding summary
  in its measured row before manual action. Running automatic compaction uses live status. Success
  joins adjacent Explored without a count or standalone row. Attach the marker to preceding activity
  or the following group's start. Measure only when expanded. Isolated markers have no space or
  disclosure.
- Render synthetic user text as expandable automatic actions outside real prompts. Project action-only
  messages into adjacent Explored without changing message or part IDs. Apply normal grouped zero
  and invalidation rules. Exclude generated text from previews and edit drafts. Keep explicit
  attachment chips. Native subagent results use those tools with original text, status and IDs.
  Only the original task card owns subagent navigation.
- Native `/goal` kickoffs are prompts, including in the inbox. Preserve objective, native IDs and
  reply ownership. Hide internal continuations and resume instructions. The backend-driven row above
  the composer shows state and controls.

## Turn completion

Thinking, loading, invisible reserve, background work and Worked share one post-message slot.
Never show loading and a summary together. Preserve spacing and prevent backward movement on swaps.

### Loading and Worked

- Preserve the 24 px Thinking slot, shimmer, dots and normal verb cycle. No tool-specific Waiting
  label. Keep compaction and Background process priority. Ignore historical running parts.
  Collapse the slot for visible active tools. Reserve it invisibly during brief replacements by
  inline edits, streaming text or retained previews. Debounce label return and reserve release.
- Count elapsed time from the latest completed text, reasoning, tool or assistant event in the
  current turn, falling back to loading start. Streaming alone never resets it. Show the timer
  beside the Thinking dots once a minute has elapsed. A completion hides the timer and restarts
  that minute. Rotate verbs from loading start, using prompt creation on hydration. Suppress the
  timer while the preceding rendered active tool shows its own duration. Completed durations do
  not count.
- Worked and the final-answer marker require settled execution **and** drained presentation.
  Timestamps, `finish: stop` and failed partial attempts during retry are insufficient. Revoke both,
  even retained summaries, on resumed work. Keep loading through empty retries, notices and
  continuation loading. Preserve earlier completed turns.
- Busy or retrying descendants keep the parent pending. Show composer waiting status if any working
  descendant lacks a running header at least half visible. Use shared intersection observation for
  clipping and virtual unmounts.
- On the next turn move Worked into its assistant row without shifting its painted top. Match prior
  boundary spacing and keep the whole-pixel correction spacer between answer and Worked in both
  locations. File changes appear only on tool cards, never as late reply summaries.

### Background processes

- V2 tool completion confirms launch only. Track session-owned shells through model success, each
  exit and automatic continuation. Keep the card through response loading and suppress Worked until
  settlement. Apply missed-follow-up grace only after the last awaited exit. Restore from running
  snapshots except after interruption or failure. Ignore unowned processes.
- Split automatic or metadata-only notices preserve dialog and final-response ownership until a
  real prompt or resumed assistant arrives. Explicit resume markers retain the pause boundary.
  Keep the scroll owner and reserve lost height when a shorter row replaces the card.
- Use the standard tool border, hourglass, right-aligned elapsed time, visible arrow and bounded
  single-line command with ellipsis. Retain the command through exit and resume within the session.
- Open a dialog outside the slot without changing transcript geometry or ownership. Request only
  session-owned details and bounded log chunks while open. Never rerun commands. Retain logs through
  completion and server cleanup until close or session switch. Preserve lines with horizontal scroll
  and optional wrapping. Local follow yields upward and resumes on Follow. Presentation controls
  issue no requests.
- Persist **Wait for completion**. Turning it off marks a service without stopping it or changing
  OpenCode notifications. Only awaited shells block completion or stop with chat. Services remain
  individually inspectable and stoppable in compact rows above the composer. Preserve other jobs'
  handoffs and active model status. Verify ownership and wait for acknowledgement before updating
  controls. Close the dialog automatically only after the last running process stops. A failed stop
  leaves it open with the error. Stopping one of several preserves the dialog and logs.
- Never show one service both at the end of the chat and above the composer. Match its tool card by
  the shell's `callID`. Show the row only once the card's end is at least one viewport above the end
  of the messages. Measure from the end, never from scroll position. Remember the last offset while
  virtualization or preview rotation unmounts a running card. Show the row for finished launches
  folded into an activity group and for services without a card in this chat. Keep it hidden until
  placement is known so it cannot flash. The matching card shows Running and opens the same dialog
  without disclosure ownership. Measure at most once per frame and only while services run. See
  [placement tests](../e2e/tests/background-service-placement.spec.ts).
- Classify new work with one bounded tool-free call to the owning session model. Only persistent
  servers and watchers become services automatically. Keep finite, ambiguous, unsupported, failed or
  invalid cases blocking. Never infer service status from name or elapsed time alone or delay
  snapshots for classification. Refresh live shells for reviews at 5, 10, 20 and
  30 minutes from launch, then every 30 minutes. Stop on exit or deletion. Never create prompts or
  mutate session messages or timestamps.
- Persist next review separately. Manual choices cancel scheduled and in-flight judgment and win
  across views and reloads. Service counts belong to processes, independent of chat status and its
  mutation clock. Show counts in the sessions list only, outside the header. Preserve rows and
  badges through sends, queueing, steering and terminal input. Clear only on authoritative zero or
  a current snapshot. Reject stale snapshots.

### Follow-ups

- Use the same settled response ID. Both host and webview require explicit Build attribution.
  Application-scoped `chat.followupsEnabled` defaults on and gates display and inference. Unset
  `chat.followupModel` uses the session model and reasoning variant.
- Admit generation only after observing unfinished assistant work, a new live prompt or an unread
  opening captured before acknowledgement. Compare completion to the previous seen timestamp.
  Busy snapshots, idle history and row mounts alone never qualify. Model, reasoning, setting,
  workspace, session, source, pending input, editing or renewed work invalidates pending presentation
  without retry or dismissal.
- Persist admission before the bounded attempt. Cache results, abstentions, failures and explicit
  dismissals in shared `followups/cache.json`. Lock all writers across processes and replace
  atomically. Merge legacy workspace state preserving admission and preferring dismissal. Remove
  the old key only after commit.
- Closing an editor leaves admitted work running while its host lives. Pending jobs may be lost on
  host shutdown. Readers may time out empty. Never release admission or regenerate on timeout.
  Accepted new turns retire prior text and pending results for that session but retain admission.
  Rejections leave cache intact. Persist dismissal only on explicit close or accepted action.
- On history open, allow at most two seconds behind the cover for cache-only lookup and include hits
  in initial placement. Never generate or wait for pending inference there. Reveal before requesting
  on a miss. When following, place late and live cards at the bottom on their first frame without
  easing. Preserve detached reading positions and focus. Reserve dismissal through normal block removal.
- Show a bounded plain-text summary and zero to three title/prompt pairs with shared tooltips and
  close icon. Send immediately to the owning session, preserving draft and attachments. Disable
  pending buttons. Replace the card with its action in the optimistic batch. On rejection restore
  only for the same source and view, with an inline retryable error.
- Preserve explicit `followupTitle` through optimistic state, V2 metadata, inbox and history.
  Never infer from matching text or hide attachments. Send and copy the full prompt. Use the compact
  Implement the plan play icon. The title opens a read-only copy panel, numbered for All follow-ups.
  Keep expansion by ID across remounts. Exclude actions from numbering, sticky prompts, dots,
  composer history and edit controls.

## Required debugging workflow

1. Reproduce the reported session or exact serialized equivalent, matching width, production
   pagination and interaction order. Start cold. Use the real disclosure, destination and native
   input that establish ownership. Use an isolated VS Code Extension Development Host when browser
   fixtures cannot reproduce host layout or timing.
2. Name the visible invariant and owner. At every step record requested wheel delta, first visible
   message ID, the same row's `getBoundingClientRect().top` before and after, and the painted block
   when content can shift within a row. Record `scrollTop`, `scrollHeight`, both spacers, mounted IDs
   and heights, core, overscan, pin and gap, placeholders, owner, input epoch, pending view and width
   anchors and reserves.
3. Separate insertion, measurement, view invalidation, navigation and follow events. Trace every
   signature pass and anchor from one change. Find the first bad frame. Encode that interaction
   and frame in the smallest deterministic Playwright or unit regression.
4. **Run it against unchanged production code and record the expected failure before fixing it.**
   A different failure proves nothing. Correct the state or geometry that first broke.
5. After every candidate fix rerun the complete original reproduction, bottom to top, including all
   asynchronous settling frames. Then run the broader unit, scroll, streaming, layout and performance
   suites below.

### Regression preservation rule

Keep established fixtures, geometry assertions, tolerances and mount bounds unless the visible
contract intentionally changes. Never change spacing or animation to pass a regression. Verify both
sides of each handoff: the old owner stops and the new destination holds. Sample the same ID and
painted element **every frame** through insertion, measurement, reflow, navigation, animation,
reserve transfer and release. Test actual animation completion and fallback cleanup.

## Required regression coverage

For changes to `MessageList`, `VirtualizedContent`, measurement, windowing, sticky prompts,
attachments or inline editing, run at least:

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

Run every suite listed for each affected area. Tool-card rendering alone cannot verify lifecycle,
reserves or anchoring.

| Changed area | Required suites |
| --- | --- |
| Parent/child history reconciliation | [Message state](../src/webview/lib/state-messages.optimistic.test.ts), [state performance](../src/webview/perf/state.perf.test.ts) |
| Width batching or mount bounds | [Virtualization performance](../src/webview/perf/message-list-virtualization.perf.test.ts), [browser performance](../e2e/tests/performance.spec.ts) |
| Diff, sticky, width and pagination interactions | [Diff previews](../e2e/tests/scroll-diff-preview.spec.ts) |
| Thinking or disclosure visibility | [Settings](../e2e/tests/settings.spec.ts) |
| Activity tray lifecycle or reserves | [Tool bursts](../e2e/tests/scroll-tool-burst.spec.ts), [layout](../e2e/tests/layout.spec.ts), [streaming](../e2e/tests/scroll-streaming.spec.ts), [auto-scroll](../e2e/tests/scroll-auto-scroll.spec.ts), [grouped edits](../e2e/tests/group-active-edits.spec.ts) |
| Placeholders or range coverage | [Viewport coverage](../e2e/tests/scroll-viewport-coverage.spec.ts) |

### History, input and layout

- Traverse every cold deferred boundary slowly to the real top. Check heterogeneous heights,
  page size, cursor order, request count, banner removal, coverage, bounded mounts, non-overflow,
  cursor-only progress and [rewind](../e2e/tests/undo-long-turn.spec.ts). Preserve parent and child
  streams, entry and part references, visible-only actions and bounded reconciliation work.
- Compare [cold and warm mounts](../e2e/tests/session-remount.spec.ts), reads, changed width,
  Home/End across estimates and exact boxes. Check pinned gaps, visible hydration, zero rows
  gaining content or chrome and [selection](../e2e/tests/transcript-selection.spec.ts), including
  the VS Code `transcript-selection` scenario.
- Exercise structural changes during slow wheel input, native movement before a
  [prepend settles](../e2e/tests/scroll-cold-prepend.spec.ts), PageDown, Space and Shift+Space
  during history or reflow, [upward detachment](../e2e/tests/scroll-arrow-up-growth.spec.ts)
  and downward input during append. Include [touch without events](../e2e/tests/scroll-touch.spec.ts),
  flings, reversals, [long thumb holds](../e2e/tests/scroll-scrollbar-activity.spec.ts) and resize
  after release. During downward drags across cold height corrections, check that `scrollHeight`
  stays fixed, the thumb tracks the pointer and painted content never reverses.
- Test [one-way narrowing and narrow/wide transactions](../e2e/tests/performance.spec.ts), fonts,
  bounded mounts, follow and detachment, offscreen invalidation, [pending rounding](../e2e/tests/scroll-detached-edit-anchor.spec.ts),
  [observer errors](../e2e/tests/scroll-resize-observer.spec.ts) and reduced motion. Open the real
  disclosure, move it offscreen, then [hide Thinking](../e2e/tests/settings.spec.ts) at a
  mid-transcript anchor clear of clamps.
- Verify preceding flow, [empty boundary prompts](../e2e/tests/sticky-cold-open.spec.ts), failed
  loads, same-session resets, [sticky reflow](../e2e/tests/scroll-sticky-reflow.spec.ts),
  [text, terminal and image jumps](../e2e/tests/layout.spec.ts), [answer jumps](../e2e/tests/answer-navigation.spec.ts),
  nested input, destination clicks and [partially hidden and latest prompt edits](../e2e/tests/message-edit-hover.spec.ts).

### Session and content changes

- Check the [initial cover and fill](../e2e/tests/scroll-session-return.spec.ts),
  [saved text](../e2e/tests/reading-position.spec.ts), [hidden completion](../e2e/tests/scroll-hidden-completion.spec.ts)
  and [activity](../e2e/tests/scroll-hidden-activity.spec.ts) with and without visibility events.
  Exercise [delayed, failed and discarded sync](../e2e/tests/scroll-missed-transcript.spec.ts),
  follow resumption and [held text](../e2e/tests/scroll-return-hold.spec.ts).
  Resize, hide and return to a [recorded tool burst](../e2e/tests/scroll-tool-burst.spec.ts) while it
  rests on reserved space, with and without a visibility event, then send more tools.
- Test [first sends](../e2e/tests/scroll-short-transcript.spec.ts), existing chats,
  [steering](../e2e/tests/steering-large-scroll.spec.ts), [composer collapse](../e2e/tests/composer-send-collapse.spec.ts)
  and [reserve consumption](../e2e/tests/scroll-composer-reserve.spec.ts). Cover both event orders for
  [unannounced resize](../e2e/tests/scroll-auto-scroll.spec.ts), barely overflowing and detached
  readers, 125% scale, horizontal wheel, forced layout and same-frame input.
- Check [remote consent](../e2e/tests/remote-images.spec.ts), [local images](../e2e/tests/local-images.spec.ts),
  geometry before and after load, remount and setting changes. During streaming track the order,
  identity, decode and height of [three acknowledged images](../e2e/tests/image-send-handoff.spec.ts).
- Test [diff toggles](../e2e/tests/scroll-diff-preview.spec.ts) with sticky prompts, resize and
  pagination. Release sibling previews separately after 400 ms. Require at most 1 px bottom gap and
  no reserve during followed replacement. Check both orders for [detached prose](../e2e/tests/scroll-diff-detached-hydration.spec.ts),
  [failed patches](../e2e/tests/scroll-streaming-patch-failure.spec.ts) and
  [new running and completed edits](../src/webview/components/DeferredContent.test.tsx).
- Exercise [tool opening, progress, return to bottom and pinned collapse](../e2e/tests/running-command-expand.spec.ts),
  [reserve transfer](../e2e/tests/scroll-expansion-reserve.spec.ts) and [reasoning](../e2e/tests/reasoning-follow.spec.ts)
  through nested scrolling, remount, completion and the next prompt. Toggle
  [follow-ups and long prompts](../e2e/tests/scroll-disclosure-close.spec.ts) while the list rests
  on reserved space and check every frame. Without a reserve, a short measurement cannot clamp.
  Close prompts taller than the viewport, and close Explored while scrolled up. Remove a tool while
  its details load, alone and after a follow-up.
  Then send more output to verify follow, including after a resize, with Explored
  also opened and with its group spanning mounted and unmounted messages.

### Activity and streaming

- Exercise [three tool completions in a busy turn](../e2e/tests/scroll-activity-collapse.spec.ts)
  at normal and amplified spacing on retained, staggered, clipped and virtualized trays. A single
  tool, idle collapse, mock persistence updates or settled frames alone miss sequential spacing
  losses. Keep real completion events and same-message frame samples. Track detached
  and pinned anchors through [grouping across messages](../e2e/tests/scroll-tool-grouping.spec.ts),
  tray mutation and resize, [exit](../e2e/tests/scroll-reasoning-exit.spec.ts) microtask and deadline fallback.
- Start with Explored, exit a read, then [add an inline edit](../e2e/tests/scroll-activity-handoff.spec.ts)
  during settling and retained hold. Check every frame for reversal through continuation in
  overflowing and barely fitting histories. Cover [both idle orders](../e2e/tests/activity-summary-settle.spec.ts),
  [edit entrances](../e2e/tests/scroll-activity-edit-entrance.spec.ts), [Thinking spacing](../e2e/tests/thinking-activity.spec.ts)
  and [early Editing](../e2e/tests/thinking-file-edit.spec.ts).
- Test [grouped edits](../e2e/tests/group-active-edits.spec.ts) off, on and toggled mid-turn for
  `edit`/`write`, `patch` and `apply_patch`. `VARRO_GROUP_EDITS_MATRIX=1` adds preview and Thinking combinations.
- Check [canonical/display separation](../src/webview/components/MessageList.presentation.test.ts)
  and [queue cancellation](../src/webview/components/message-list/streaming-presentation.test.ts).
  Use narrow and wide [bursts of 3, 32 and 128 tools](../e2e/tests/scroll-streaming-presentation.spec.ts)
  to verify admission spacing, slot limits, rotation, nested motion, pacing, full disclosures,
  immediate handoff, [continued easing](../e2e/tests/scroll-burst-follow.spec.ts) and no backward
  frames. [Burst diagnostics](../e2e/tests/diagnostics/streaming-bursts.spec.ts) track painted paragraphs.
- Test [whole, split and character-level Markdown](../e2e/tests/markdown-streaming-append.spec.ts).
  Track words relative to blocks, list and paragraph gaps, orphan markers, table remounts,
  [link counts and row heights](../e2e/tests/scroll-streaming-markdown.spec.ts) across core boundaries.
- Check [busy descendants](../src/webview/components/MessageList.rendering.test.ts),
  [retries](../e2e/tests/automatic-retry.spec.ts), [background handoffs](../e2e/tests/scroll-background-handoff.spec.ts),
  [cached suggestions on first reveal, dismissal and Worked relocation](../e2e/tests/followups.spec.ts)
  in short and measured histories.

### Native wheel raster contract

The mandatory `e2e/tests/scroll-viewport-coverage.spec.ts` uses a native -720 px wheel during
streaming. Check DOM coverage and the same anchor every frame, bounded mounts, continued output
and distance over 600 px from bottom. After streaming stops and four frames settle, require no
blank scanline run over 80 px. Save the screenshot and `coverage.json` in test output.

Run strict per-frame diagnostics separately:

```sh
npm run test:e2e:raster
npm run test:e2e:raster -- --repeat-each=5
```

`VARRO_E2E_MODE=raster` in `playwright.config.ts` runs strict capture on the application and
`e2e/tests/diagnostics/viewport-raster.spec.ts`, a static HTML control without Varro, streaming,
containment or virtualization. Standard mode excludes diagnostics and strict capture. Use one worker,
no retries and standard launch settings. Check **every captured frame** against the same 80 px
limit. Save `coverage.json` and `partial-viewport-*.png` failures under
`tmp/viewport-raster-diagnostic/`, attach failing images and exit nonzero on gaps.

Both fixtures have shown Chromium raster gaps despite correct DOM geometry. A trace without capture
also showed a missing tile. The mandatory check detects persistent blanks. It cannot certify every
paint, and CDP can miss displayed frames. Restore mandatory strict capture only after a demonstrated
browser or application fix passes repeated runs of both fixtures and visual verification in the
real editor. Preserve native input, scan region, limit, unfiltered frames and launch settings.
See [native paint regressions](native-paint-regressions.md) and [performance](performance.md).
