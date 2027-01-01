# Prompt delivery

Read this before changing how a prompt is sent, queued, steered, retried or stopped. A bug here
either loses what someone typed or runs it twice, and running it twice can repeat real edits and
commands. When the outcome of a send is unknown, look for the message before sending it again.

Related contracts:

| Topic | Guide |
| --- | --- |
| Which view and window may act on a chat | [Session ownership](session-ownership.md) |
| Rules that must be in place before a turn starts | [Permission lifecycle](permission-lifecycle.md#agent-rules-on-v1) |
| Who continues work after a restart | [Restart continuity](restart-recovery.md#who-continues-work) |
| **Resume steering** and silent streams | [Session stall recovery](session-stall-recovery.md#transcript-correction) |
| Where the sent message appears on screen | [Sends and appends](message-list-virtualization.md#sends-and-appends) |
| What users see | [Queued messages](usage.md#queued-messages) |

## Who sends what

| Send | Started by | First message ID | Extra check before it leaves |
| --- | --- | --- | --- |
| Direct send, slash command | Person | Normal | A Stop since the send began |
| Steer, including a queued prompt sent as a steer | Person | Normal | Selection matches the running turn |
| Queued prompt | Varro, once the chat is idle | Automatic | Current dispatch lease, no newer Stop |
| Automatic retry after a provider failure | Varro | Automatic | Claimed attempt in the shared file |
| Scheduled Continue at a quota reset | Varro | Automatic | Taken from the shared file by one host |
| Continuation after a restart, V1 only | Varro | Automatic | Idle, no pending request, no Stop |

Automatic IDs end in `VrAuto`. When another app sees that suffix in an event it cannot assume
a person continued the chat and clear a Stop. The sending host also tracks admission and the
request time directly. Use `toAutomaticMessageID` for automatic sends. `renewMessageID` keeps the marker.

An ID can outlive the original attempt. On V2 a queued prompt that began as a direct send keeps
its normal ID. A queued steer that began as an automatic dispatch keeps its automatic marker
even when V1 [renews the ID](#unconfirmed-sends).

## Queue or steer

While a turn runs, `varro.chat.busySendMode` decides what `Enter` and the send button do: `queue`
(default) or `steer`. `Ctrl+Enter` or `Cmd+Enter` does the other one.

- Both queue when an approval is pending, or when the selected agent, model or reasoning level
  differs from the running turn. V2 stores these on the session, so steering with another selection
  would change them under the running turn.
- Saving an edited queue entry with `Enter` queues it, also in `steer` mode.
- **Stop and Send** interrupts the turn without `hold` (see [Stop](#stop)), then sends directly. If the
  interrupt fails, nothing is sent.

Queue and steer are decisions of the webview. Its queue lives in Varro until the chat is idle, and a
steer is sent at once through the same `prompt_async` request as any other prompt. `client.ts`
removes `delivery` from the body. V1 picks the message up on its next step. The V2 adapter submits it
with `delivery: 'steer'`, like every prompt that names no delivery, and OpenCode holds it in its inbox
until a safe boundary.

Do not confuse Varro's queue with prompts queued in the V2 inbox by another client. Only the latter
block **Resume steering**.

## Host admission

For a webview prompt, the webview and `RestProxy` coordinate these steps. A step can take seconds,
so later steps check again what earlier ones established.

1. When the webview starts preparing a send, it posts `session/send-pending`. This fixes the send's
   place relative to a Stop, even if the request itself arrives after that Stop.
2. A queued prompt must hold a current lease. The host saves its message ID before going on.
3. The session must be authorized for the requested directory.
4. The generated-dependency guard can cancel the send.
5. `settleSessionRules` waits for permission rules. On V1 this can hold the prompt until another turn
   ends; see [held messages](#held-messages-on-v1).
6. `PromptAdmissions.admit` waits for a Stop in progress and rejects a send that began before an
   authorized Stop with `STOPPED_BEFORE_ADMISSION`. After this check, a held message with an ID
   returns to the sender for renewal, before the busy mark or any submission.
7. The chat is marked busy before the request. On a fast turn the finish can arrive before the
   server's own busy event.
8. Right before the request, leases, retry claims and cancellation are checked once more. On V2 the
   adapter repeats this after its own setup requests.
9. After a retry, queue dispatch (including a steer) or restart continuation is accepted, the host
   checks for a Stop from another app since the request started. If found, it interrupts the new turn.

Rejections before admission (`4xx`, `STOPPED_BEFORE_ADMISSION`, a stopping server) clear the busy
mark. For any other error the server may have the prompt, so the host asks for the session status.

## Queued prompts

The extension host owns the queue. `QueuedMessageStore` keeps it in workspace state, including
images, PDFs and other attachments. The browser copy leaves out entries with images or PDFs, because
synchronous storage would block on large data URLs.

- **Order.** Each chat dispatches from the top and skips paused entries. A failed entry, an open
  edit, a steer in progress, a pending question or permission, a failed chat in the tree, or a chat
  that is still loading blocks the entries behind it.
- **Idle means the whole tree.** A running subagent or a scheduled provider retry keeps the queue
  waiting. Idle events can be lost during a reconnect, so a dispatched prompt also gets status checks.
- **Lease.** The owning view asks with `queued-messages/claim`. The host grants one lease per chat,
   only for the entry that is next, or for the chosen entry when steering. A view that loses readiness
   or ownership releases unused leases. If its request has already started, the lease stays
  until that ends, so that no other view can send the entry too.
- **Once.** An accepted entry is removed before the result reaches the view. If saving that fails,
  a tombstone keeps the entry from returning after a restart. A stale snapshot from a view cannot
  bring back a finished entry, change its message ID or undo a Stop.
- **Snapshots.** An entry keeps the model, agent and context from when it was queued. Editing its
  text does not capture them again.

## Held messages on V1

V1 reads session rules when a turn starts. If the [agent's rules](permission-lifecycle.md#agent-rules-on-v1)
cannot safely take effect yet, the host waits outside the rule queue for up to 10 seconds.
By then another reply may have finished. On V1 before 1.18.15, a prompt whose ID is older
than the last reply can appear in the chat without ever receiving an answer.

The host therefore never forwards a held prompt under its old ID, and it does not change the ID
itself. It rejects the request with `HELD_BEFORE_ADMISSION`. Nothing has reached OpenCode at that
point. `sendRenewing` in the webview then:

1. creates a newer ID with `renewMessageID`,
2. for a queued send, saves it on the entry and claims a new lease,
3. replaces the optimistic message if shown,
4. moves any unconfirmed send record to the new ID,
5. sends again, and repeats this if the prompt is held again.

A Stop still finds the send by its first ID. Anything in the webview that sends a prompt or slash
command for a person, or from the queue, needs `sendRenewing`. Automatic retries do without it: their
claim is bound to the ID, so a held one counts as an attempt that could not be submitted. Senders in
the host, such as Ralph and scheduled Continue, call `settleSessionRules` themselves and renew the ID
when it returns true.

## Unconfirmed sends

A request can fail after OpenCode received the prompt. The message ID and a digest of the draft are
saved before the request leaves (`unconfirmed-send.ts`), and the draft returns to the composer.

- Sending the same draft again first looks for the old ID in the chat history. If it is there, the
  draft is cleared and nothing is sent.
- If history cannot be read, the send fails and the draft stays. Never treat an unreadable history as
  a missing message.
- V2 accepts each ID once, so a resend keeps its ID. On V1 a resend needs a newer one
  (`resendMessageId`).
- A changed draft is a new prompt. Clearing the draft, or a Stop, also ends the old send, so the same
  text then means a new run.
- Queued prompts that already have a message ID go through the same check, under their lease.

[Ordinary dispatch](../src/webview/components/chat-input/queue-dispatch.ts) and
[queued steers](../src/webview/components/chat-input/queued-steer.ts) renew a V1 ID only after
history confirms the old ID is absent. Save the new ID on the owned entry before claiming a
fresh dispatch lease. For a steer, register the new ID with `previousMessageID` before retiring
the old one. This preserves the order of the send and a Stop in another view during the lookup.

To test this, start a reply between attempts and check that exactly one new reply answers the
steer. A visible prompt alone does not prove that V1 answered it.

## Stop

The Stop button carries `hold: true`. Varro also interrupts turns itself, for example to switch the
model or for **Stop and Send**. Those interrupts carry no `hold`. They end only the current turn, unless
background work is all that is left to stop.

1. Reserve the Stop on receipt. Invalidate older sends only after workspace authorization.
   Always release the reservation, including when the request is cancelled.
2. Stop retries and scheduled Continue. With `hold`, stop Ralph and pause queued entries,
   revoking affected leases. Other hosts learn of the Stop through the [shared file](#automatic-continuation).
   Wait at most 250 ms for that write. A busy file must not delay the interrupt indefinitely.
3. Let in-flight submissions finish before interrupting. Never wait for a history refresh or a
   completed answer. A whole-chat Stop cannot join a weaker interrupt.
4. On V2, interrupt first. For a whole-chat Stop, or when waiting for background work, cancel
   non-service work including descendants and repeat the interrupt after each cancellation pass.
   Use `quiet=true` for job cancellation so the result won't wake the agent. Report surviving work.
5. After this V2 cleanup, guard against late results for 30 seconds, with at most five more
   interrupts. End the guard when a person continues the chat, here or in another app.

The Stop button covers the whole session tree. A host without an open view uses
[`varro.session.stop`](host-extensions.md#stop-a-chat-without-a-view). Queued prompts stay paused until
someone resumes them, even if the chat continues.

## Automatic continuation

All Varro apps of one OS user see the same failure on a shared server. `ContinuationPool` keeps
retries, scheduled Continues and Stops in `session-marks/continuations.json` under Varro's
[state directory](usage.md#local-state-files), so that they spend one budget and one app sends each
prompt.

- A chat gets three automatic retries, after 5, 10 and 20 seconds. The count starts over when a person
  sends a prompt, or 30 minutes after the last attempt, so a long run can survive several outages.
- A safeguard refusal is never retried, whatever its status code or retryable flag says, and it ends
  a retry that is already scheduled. `isSafeguardRefusal` recognizes it. The reply offers no **Retry**
  either, since that would send the same conversation to the same model.
- The host identifies a failure by the last message on the server, not by what a view has loaded.
- A reservation is shared by everyone. Only the claim allows sending. A claimed prompt that could not
  be submitted uses up its attempt.
- A scheduled Continue is removed from the file before it is sent. After a crash or an unclear
  response it is not sent again.
- If the file cannot be read, retries, scheduled Continues and restart continuations are not sent.
  Queued prompts still are, because a person wrote them.
- V2 recovers interrupted executions itself. The host skips Varro's continuation there.

The file has a version, and another host implements the same format. Change the version when an older
reader would misread the content. Varro never overwrites a file with an unknown version.

## Check before you finish

- Can a Stop land between any two `await`s and still win?
- Does a retry of your code path reuse the message ID, or look for the old one first?
- What happens if the reply is lost but the prompt arrived?
- Does it work when the view closes, or the chat moves to another view, in the middle of the send?
- Does a prompt that Varro sends by itself have an automatic ID?
- Does it still work for V1 with a held message, and for a chat that is not open?

## Code and tests

| Part | Source |
| --- | --- |
| Composer decision, drafts, Stop and Send | `src/webview/components/chat-input/composer-send.ts` |
| Prompt body, optimistic message, send and rollback | `src/webview/hooks/session/session-send.ts` |
| Stop marks, `sendRenewing` | `src/webview/lib/prompt-admission.ts` |
| Unconfirmed sends and history lookup | `src/webview/lib/unconfirmed-send.ts`, `src/webview/lib/admitted-prompt.ts` |
| Queue dispatch and queued steers | `src/webview/components/chat-input/queue-dispatch.ts`, `src/webview/components/chat-input/queued-steer.ts` |
| Queue storage and leases | `src/extension/queued-message-store.ts` |
| Host admission and Stop order | `src/extension/rest-proxy.ts`, `src/extension/prompt-admissions.ts` |
| Recovery checks and scheduled Continue | `src/extension/rest-proxy/handlers/prompts.ts`, `src/extension/quota-continuations.ts` |
| Shared retries, Continues and Stops | `src/extension/continuation-pool.ts` |
| V2 submission, Stop and late wake-ups | `src/extension/opencode/v2/adapter.ts` |

Run the tests for the part you changed:

```sh
# Composer, queue and send
npm run test -- src/webview/hooks/session-send.test.ts src/webview/hooks/session-send-factory.test.ts
npm run test -- src/webview/components/ChatInput.test.ts -t "queue"
npm run test -- src/webview/components/chat-input/draft-restart.test.ts src/webview/lib/admitted-prompt.test.ts

# Host admission, leases and Stop
npm run test -- src/extension/rest-proxy.test.ts src/extension/rest-proxy/handlers/prompts.test.ts
npm run test -- src/extension/queued-message-store.test.ts src/extension/sidebar-provider.stop.test.ts

# Retries and scheduled Continue
npm run test -- src/extension/continuation-pool.test.ts src/extension/quota-continuations.test.ts
npm run test -- src/webview/hooks/session-event-handlers.test.ts

# Held messages on V1, and V2 background work after a Stop
npm run test -- src/extension/sidebar-provider.permissions.test.ts -t "held message"
npm run test -- src/webview/hooks/session-actions.test.ts -t "held slash command"
npm run test -- src/extension/opencode/v2/background-jobs.test.ts
npm run test:e2e -- e2e/tests/session-rule-replacement.spec.ts
```

`session-rule-replacement.spec.ts` runs the production host against a simulated V1 server that can
delay or lose replies. Use its fixture for new cases about lost responses.
