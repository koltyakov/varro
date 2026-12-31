# Permission lifecycle and safety

Read before changing modes, rules, automatic judging, session ancestry, snapshots, attention,
grouping or replies.

> Every request still pending in OpenCode needs an actionable user fallback or an automatic
> owner with bounded recovery. Hiding a prompt never resolves a request.

A `running` tool can still be waiting for permission to start. To diagnose a stall, compare
`GET /permission` with exported session parts. If Full access unblocks it, suspect an orphaned
request before assuming the tool process hung.

| When changing | Read together |
| --- | --- |
| Grants, denials or mode switches | [Rule order](#rule-ordering), [configured denials](#configured-denials-in-auto-v2), [mode changes](#mode-changes) |
| Parent, child or view routing | [Session trees](#effective-mode-and-session-trees), [view ownership](#multi-webview-ownership), [visibility](#snapshot-and-visibility-invariants) |
| Replies, judging or recovery | [Authoritative resolution](#authoritative-resolution), [automatic judging](#automatic-judging), [late results](#timeouts-and-late-results) |
| A stuck request | [Prevention checklist](#stuck-session-prevention-checklist), [regressions](#required-regression-coverage), [implementation map](#implementation-map) |

## Mode semantics

OpenCode uses the last matching rule. Keep mode rules in `src/shared/permission-rules.ts`;
the webview re-exports them. Apply the exceptions below before automating any ask.

| Protocol / UI | Mode rules | Ordinary pending request |
| --- | --- | --- |
| `default` / Default | New sessions omit overrides. Global, project and agent policy controls unknown and known actions. | Reply `once` to `todowrite` and `question` without installing rules. Otherwise show the prompt unless a verified editor lookup applies. |
| `auto` / Auto approve | Start with `* -> ask`, then specific allowances. Mutations, execution, external and unknown permissions still ask. | The elected owner briefly hides the request for bounded review, then replies or reveals it. |
| `full` / Full access | Explicit user or workflow choice. End the mode rules with `* -> allow`, overriding prior agent restrictions and covering future and MCP names. | After confirmed installation, answer eligible outstanding asks `once` and resync. No judge or server-wide grant. |

- OpenCode V2.4.4 can set `metadata.required: true`. Require a user decision even in Full access
  and for `question` or `todowrite`. Offer V2 standing approval only with server `save` patterns.
- Never automate `recoveredIncomplete` records. When presented, explain missing details and
  permit rejection only. A fresh complete request can replace the placeholder.
- Only the [elected owner](#multi-webview-ownership) automates, including direct replies.
  A pending mode change or recovery suppresses automation. Preserve user denials and exceptions.

### Rule ordering

Auto directly allows `read`, `glob`, `grep`, `list`, `codesearch`, `lsp`, session task updates
(`todowrite`), user input (`question`) and child launch (`task`). A question still needs an answer;
child actions still face permission checks. Auto needs specific ask IDs and full action context.
Never replace its ask rule with allow-all or Full's final wildcard with an enumeration.

In Default and Auto, the owner can answer `once` for the six built-in VS Code lookups only
after host checks of the integration setting, live client MCP, pending request, config and agent
denials, and root-chat authorization. Names alone grant nothing. The bridge checks the session
tree again before returning provider results. Keep `browser_*` actions in `BROWSER_TOOLS`, outside
`EDITOR_TOOLS`. Apply normal prompts, judging and Full access. Preserve VS Code's separate
confirmation for opening or navigating a page.

### Configured denials in Auto (V2)

Auto's leading `* -> ask` follows agent and config rules, so alone it lifts every denial: OpenCode
offers denied tools and skills again and runs denied direct actions (#97). The V2 adapter therefore
stores denials after the Auto rules (`src/extension/opencode/v2/auto-permission-rules.ts`):
`varro_auto_v1_<count>` marker, Auto rules, `<count>` carried rules, user rules. The Auto catch-all
supersedes the marker.

- Only the adapter knows about this block. It adds it on session create and update and removes it
  from every session it returns. The rest of the host and the webview see plain Auto rules, so
  carried denials never count as the user's or survive a switch to Default or Full.
- Children copy session rules and can run another agent. Carry a denial only when every agent in
  `GET /api/agent` has it and none has its own later overlapping exception. Never carry one agent's
  denial into another (#98). Exceptions shared by all agents follow as `ask`; keep `allow` only for
  an exact directly allowed action.
- Match Varro's managed Ask rules by content and ignore them here. A custom Ask agent counts.
  OpenCode plugins append rules after an agent's own, so never expect Ask's rules to be last.
- Downgrade direct reads, searches and launches to `ask` where only some agents deny them. Ignore the
  standard `*` and `subagent` denials of built-in agents: every launch would otherwise wait for a view.
- `settleSessionRules` saves the Auto rules again before each send so config changes apply. The
  adapter skips an unchanged write. If agents cannot be read, fail the write or the send.
- OpenCode lists agents without their config rules while it loads a folder or reloads plugins, and
  no endpoint waits for that. Before saving, wait until `GET /api/plugin` is not empty and the agents
  have the rules from `GET /api/config` (`hasConfiguredRules`). The plugin list alone misses a reload.
  If the rules don't appear within 20 seconds, fail the write or the send.
- Remaining gaps: denials of only some agents still show in the catalog, and a saved approval can
  settle their asks before Varro sees them. `GET /api/config` omits agents from Markdown files, so
  their rules can be missed during a plugin reload if no JSON config rules exist. Older Varro windows
  treat the carried rules as the user's. V1 is unchanged.

### User session rules

Ordinary sends preserve user rules, including session `Allow always`. Empty updates do nothing
on V1's append API but clear V2's replacement list. Reinstalling mode rules can override V1
approvals or replace V2 approvals. In Auto and Full, read the server session first: other-folder
cache entries omit `permission` and V2 `session.permissions` events aren't projected. Resolve
the mode again after the read. Skip the update for Default or an exact installed mode match.
Otherwise install the complete mode sequence followed by the user's rules when the split is
exact. Compare with `isSamePermissionRule` because V2 returns `shell` as `bash`.

Only `splitSessionPermissionRules` separates mode rules from user approvals and Permissions
screen rules:

- Recognize the last complete Auto, Full or ask-by-default fallback sequence by content.
  V1 retains earlier modes. Selected-agent rules in Default lack a unique signature.
- On every mode change and Permissions save, record the user boundary and session ID in
  `metadata.varro.permissionRulesStart`. V1 forks copy metadata without the rules.
- Count a later catch-all as user-owned only with matching mode metadata or a recorded boundary.
  Otherwise compare with current agents via `withoutAgentRules` on mode change. If agent rules
  changed, retain only denials absent from every agent. Carrying agent denials into Full would
  restrict it. If agents cannot be read, preserve every denial.
- After a broad approval repeat narrower denials (`getSessionApprovalRules`). Don't repeat a
  denial covering the whole approved scope: the ask demonstrates a later rule superseded it.
  Always report the server's saved rules.

#### V1 replacement and recovery

To remove or narrow a V1 rule, append the mode rules (selected agent in Default), then remaining
user rules. Subagents inherit even superseded denials and `external_directory` rules. Removing
one therefore requires `replaceV1SessionRules`. Before the supported minimum 1.17.0, V1 never
copied session denials to children.

1. Require an idle session, known agent/model and no undone messages. Check host busy state too:
   server status may lag acceptance by seconds. A running turn could answer the placeholder;
   prompting discards undone messages. If unsafe, append now and defer replacement until before
   Varro's next send.
2. Store the intended rules in `metadata.varro.permissionRulesReplacement` and verify the server
   copy. Recheck idle and undo state. Only a prompt with a `tools` record replaces the list.
   Send an empty `noReply` message preserving agent and model. Its single non-tool entry includes
   the message ID to match the cleared list to the backup. Run no model. Suppress that event in
   transport so views and scheduled continuations cannot see it.
3. `finishV1RuleReplacement` restores and confirms the rules, stops any turn running across the
   gap, deletes the placeholder and removes the backup last in a separate update. V1 writes
   metadata before rules. On errors reread: the write may have succeeded despite a lost reply.
   Finish recovery before host rule reads for changes and Permissions screen reads, even after
   restart. Never base a new change on the cleared list.
4. `settleSessionRules` holds prompts, slash commands, scheduled Continue and Ralph prompts
   through running changes. Fail unconfirmed sends and retry on the next attempt. Other clients
   can start turns during the gap (normally 6-30 ms, longer on failure). V1 reads rules only
   at turn start. Verify any stopped turn is idle and notify the user. A turn already finished
   during that gap cannot be stopped.

#### Agent rules on V1

V1 applies session rules after those of whichever agent runs, so the agent rules that a change to
Default appends must not outlive the selected agent: Build's lift Ask's limits, and Ask's
`* -> deny` disables Build and, once superseded, still its subagents. Before every send
`settleV1SessionRules` therefore replaces the list with only the user's rules in Default, or with the
mode's rules followed by the user's in Auto and Full when an earlier agent's denials remain.

- Don't rely on knowing the agent. Slash commands can select another one than the request names.
- A session without a recorded boundary needs `GET /agent`. If no agent matches the stored rules
  exactly, keep only denials. If agents cannot be read, fail the send.
- A chat without messages takes the agent and model for the placeholder from the message.
- If the list cannot be replaced, send only when the leftover rules are exactly those of the
  message's agent, no other agent's denial remains, and a running turn uses that agent. Otherwise
  wait up to 10 seconds outside the rule queue, so the turn can still get approvals, then fail.
  Undone messages fail at once.
- A message that waited needs a new ID: V1 before 1.18.15 never answers one that is older than the
  last reply. The host rejects it with `HELD_BEFORE_ADMISSION` instead of changing the ID, so its
  [sender can renew the ID](prompt-delivery.md#held-messages-on-v1) for the queue entry, shown
  message and arrival check before sending again.
- Leave the ask-by-default fallback in place. Leftover denials in Auto, Full and the fallback affect
  only subagents, so an impossible replacement waits for a later send.

#### Server-wide approvals on V1

V1 evaluates server-wide approvals after session rules. Before forwarding `always`,
`limitV1ApprovalToSession` checks denials in the asking session and the folder's root sessions.
On overlap, add a session approval, reply `once` and tell the user. Warn when an existing server
approval overrides a newly saved denial. Only approvals observed since window load are known;
V1 has no removal API.

## Effective mode and session trees

Keep each child or grandchild's own `sessionID` and permission ID even in the root transcript.
The reply URL `/permission/{permissionId}/reply` uses the permission ID alone. Keep passing the
owner's `sessionId`: the host needs it to validate automatic reply leases. It also controls mode,
grouping, history and placement. Scope attention and prompts to the entire tree.

1. Valid `metadata.varro.permissionMode` overrides local choices across instances on reads and
   updates. Never infer mode from rules, patch on read or advance timestamps.
2. Otherwise use the legacy local selection, then recursively inherit the parent mode. A root
   without a stored mode uses `default`.
3. For new drafts use the workspace's saved draft mode, then user `varro.permissions.defaultMode`.
   Accept workspace/folder configuration only when stricter (`default` before `auto` before `full`).
4. Forks are new roots. Save the source's effective non-default mode in fork metadata and local
   session storage without appending rules.
5. Only a live `session.created` event delivered to the elected workspace owner can apply
   user `varro.permissions.externalMode`. The initial value, `inherit`, snapshots the current
   chat's confirmed mode in that workspace, falling back to `varro.permissions.defaultMode`
   when no chat is open. Explicit `default` uses OpenCode policy without installing overrides.
   `auto` and `full` select Auto and Full respectively. Verify the canonical directory,
   ownership and unconfigured root before writing. Exclude Varro creations, forks, children,
   helpers, explicit rules and saved modes. Never apply the setting from history or on reload.
   Confirm the rules and mode together before automating. Refresh pending asks that arrived
   during installation even if an earlier snapshot is still in flight.

Events may precede child discovery. Keep requests pending and load ancestry until the mode is
known. Never hide on a guess. Reveal unresolved ancestry on failure; keep unknown snapshot
requests actionable during classification. For questions load every missing row through the
root even if a saved mode already settles permissions.

## Request lifecycle

The host persists requests and handles hidden-sidebar notifications, badges and status-bar
attention. The webview handles inline prompts and automation. Both normalize `permission.asked`,
`permission.v2.asked` and legacy `permission.updated`. Accept `id`, `permissionID` and `requestID`,
plain payloads and V2 `properties.info`. Retain both IDs. Restore pending requests in initial HTML
and reconcile `GET /permission` on connection, reload and mode changes.

Resolve the owning mode, apply [mode exceptions](#mode-semantics), then show, judge or reply
`once`, `always` or `reject`. Matching `permission.replied` and `permission.v2.replied` clear
host attention and remaining webview state even during a judge or list request.

### Multi-webview ownership

See [session ownership](session-ownership.md#the-owning-root) for directory grants and view election.

Use one workspace catalog root consistently for event routing, pending snapshots, attention,
owner lookup and lease validation. Path containment alone misses worktrees and history scope.

| Session | Routing rule |
| --- | --- |
| Directory equals an open root | Exact match wins, including nested roots. |
| Authorized non-exact directory | Use the earlier open catalog root on overlap: nested folders under `descendants`, project worktrees under `project`, or verified moved conversations. Send attention and transcript events there. |
| Moved root | Its own transcript events retain the route to every view listing the link. Verify through the first still-visible open origin with that link, never an unrelated root. Exactly one root owns attention. Preserve other verified transfers when moving another conversation. |
| Child | Inherit the nearest authorized ancestor's catalog root only while that root is open and the recorded child location equals the ancestor's exact directory. Reject snapshots with uncertain ancestry. |

Share concurrent canonical transfer checks. After full invalidation or reload, reverify a visible
link before routing attention and every unverified visible folder link before publishing its
snapshot. Never automatically verify through a folder that no longer shows the link. Only a
missing canonical session or well-formed project/directory mismatch confirms mismatch; wait a
minute before retrying. Malformed data, missing origin location and other uncertainty reject the
snapshot. Catalog generation changes invalidate in-flight authorization, including snapshots.
Drop delayed asks already answered. Switching folders preserves host state for still-open roots.

The host elects one ready automation owner per workspace: prefer a ready sidebar, otherwise the
current ready owner or next ready editor. Publish owner flags and a shared generation lease.

- Only the owner may judge, answer automatically or automate snapshots. The host must validate
  endpoint and original lease before judge and automatic reply requests reach OpenCode, including
  late callbacks. Manual replies need no lease. Only one elected endpoint claims interrupted recovery.
- Non-owners retain visible fallback and post `permission/reveal`. The host exposes attention and
  notifies the owner to reconcile. Never remove fallback on ownership loss. Reconcile again on
  lease rotation even when the endpoint stays owner.
- Treat stale automatic leases as handoffs: keep pending for the current owner without a chat-wide
  error. Surface other failures. Resync after a superseded hidden attempt's reply fails. Use the
  bounded Full retry only while Full remains effective.

### Authoritative resolution

For what the agent may do after a denial, see [rejection and continuation](#rejection-and-continuation).

Settle an ID only on a successful reply, matching replied event, omission from a current
mutation-safe snapshot covering its directory, or the reply route's specific
`404 permission request not found`. That 404 settles the ID without confirming the user's choice.
A verdict, dispatch, `responded` flag, hidden/grouped prompt, tool status/output or mode switch
proves nothing about resolution.

Await manual and judge replies. Keep visible prompts through late automatic replies. Failure or
timeout must preserve or restore an actionable retry and surface the error, subject to the lease
handoff above. In confirmed Full only, surface the error but keep the request hidden through
fresh snapshot retries after 1, 4 and 15 seconds. Failed or unavailable reads consume attempts.
On exhaustion reveal it and keep it visible across syncs until authoritative resolution.

Questions follow the same acknowledgement rule. Answer or rejection immediately starts a
non-terminal transition. Roll back on failure; after acceptance wait for authoritative busy,
idle or error. Never infer completion or plan readiness in the gap. Tombstone resolved question
IDs for the workspace against stale snapshots. Only a new explicit ask can reuse an ID.

#### Placement and tool status

- Initial `messagesLoading` is the sole presentation deferral. Keep permissions and questions in
  state, including unlinked questions. Defer standalone and inline prompts and initial bottom
  positioning together. Clear the bounded gate on success or failure. Mount permission prompts in
  final position without entrance animation or standalone-to-inline transition.
- Within each contiguous assistant activity run show completed activity first, then every
  permission-linked tool as pending with the static blocked-subagent icon. Preserve prose and other
  boundaries. Show only the front actionable prompt after its response's activity. Use standalone
  fallback for unavailable, hidden, merged or virtualized-out tools. Check displayed parts: consecutive
  same-file edits share a card.
- An actionable survey replaces the linked question tool inline. Standalone forms suppress pending
  or running question cards in their session without duplicating the form. Keep completed summaries
  and other sessions' tools.

#### Rejection and continuation

An error part saying `The user rejected permission to use this specific tool call.` can accompany
`finish: tool-calls`. Keep the `rejected` card outside compact activity. Generic command
`permission denied` errors don't qualify. Suppress terminal summaries while working, summarize
eventual final responses normally and use `Permission rejected` for idle rejection-only histories.
For `QuestionRejectedError` / `The user dismissed this question`, show compact `Question skipped`
instead of JSON. Use that terminal summary only for idle skip-only histories. Other question
failures stay generic.

Varro-managed temporary config defaults `experimental.continue_loop_on_deny` to `true`.
V1 returns rejection to the existing model loop, including skipped questions. V2 ignores this
legacy key and controls continuation. OpenCode also rejects other pending requests in the same
owning session too. Never approve, abort/restart, synthesize a user message or restart the server
to resume a rejected action. Project and inline config can override the default. Leave caller
`OPENCODE_CONFIG` untouched and skip injection. External servers need their own setting.
Existing servers need a config reload outside the reply transaction.

Default session guidance forbids retrying or achieving the denied result independently through
another tool, command or subagent. Rejection feedback or later user instructions can request
another approach, which still needs its own permission. Ask if unclear, continue independent
permitted work and explain blockers. Feedback reaches the model in the rejected tool result.

Read application-scoped `varro.permissions.onReject` and `varro.permissions.onRejectCustom`
only from user settings. `default` supplies that guidance, `custom` substitutes text with default
fallback when empty, and `off` omits only that paragraph. Drop empty sections; retain workspace,
citation and agent guidance. With guidance off the model might try alternatives. OpenCode
permissions and [reviewer policy](#prior-decisions-and-rejection-feedback) still apply.

## Manual approval

Default presents Reject, Allow once and, when supported, Allow always. The latter opens a scope
menu with no default or remembered selection. Dismissal leaves the request pending. V1 submits
the selected scope immediately. V2 session, project and global choices require pattern review.

Prefill V2 review from `always` suggestions, except WebFetch: prefer requested URL resources,
then metadata URL, avoiding blanket wildcard defaults. Retain scope, draft, focus and command
expansion across same-ID refreshes. Reset only on a different ID. Replace actions with Cancel
and Save & allow. Cancel restores actions without a reply; saving requires explicit confirmation.
Accept 1-50 nonempty patterns up to 2000 characters each. Only patterns may change. Never change
command display or execution input.

Verify pending ID, owning session, directory and action against the server before rule changes.
Session and project routes authorize the owner's directory before workspace guards, including
other open roots and authorized catalog directories without switching the active view. Use
server patterns unless explicitly reviewed on V2. Never infer grants from display metadata.

| Choice | Effect |
| --- | --- |
| Allow once / Once | Approve this ID only. |
| For this session | Add session rules, then reply `once`. Keep out of server memory. |
| Until server restart | V1 only. Send `always` for matching requests in every session of that instance, subject to the [denial guard](#server-wide-approvals-on-v1). V2 `always` saves durable project database approvals. |
| For this project | Persist project config first. V1 also sends guarded `always` for this runtime. V2 sends `once` so removing config leaves no database grant. |
| Global | V2 locally managed connections only. Write reviewed global config and send `once`. Never use `always` or saved-permission PATCH. |
| Reject | Deny every represented member. |
| Reject with instructions | Replace actions with a form. Cancel sends nothing. Send trimmed nonempty feedback as `message` on each represented `reject`. Automatic replies never include feedback. |

V1 wraps rejection feedback in its error. V2 forwards it verbatim, so the adapter prefixes
`The user rejected permission to use this specific tool call with the following feedback:`
to preserve classification after reload.

### Grouping and references

Group only equivalent type, pattern, session ID, title, metadata and standing patterns. Preserve
every member ID across reconciliation and events. Keep the prompt during replies. Retire only
confirmed IDs and leave failed ones actionable.

- `once` retires one member, including V2 project approval. `reject` explicitly targets each
  represented member.
- Server-memory and V1 project `always` target the leader. After acceptance hide the group but
  hold peers until reply events or authoritative omission. Reveal peers again if listed, skipped
  or the snapshot fails. In Auto, successful Always rechecks other visible requests in the tree.
- Successful manual replies record bounded references across the root and children. Once and Always
  last across turns. Rejections apply only to the current root user-message turn. Advance on new
  root user messages even from another view while inactive, never on child launches, unrelated
  conversations or stale updates. A new turn grants nothing and preserves configured denials.
  Capture the turn before awaiting manual replies. Reveal late automatic rejections from earlier
  turns for manual approval.

### Config and Permissions screen

Keep session, project, global and saved approvals independent. Session edits patch only
`Session.permission`, serialized with mode changes. Project edits affect workspace config only.
Attach-only connections cannot edit host files: replace config layers with a notice and reread
on reconnect. Config applies on next load. Never use the config-update route, dispose an instance
or restart to save.

- Preserve unrelated settings, ordering, comments and legacy `permission` syntax. Serialize
  global edits by canonical path across windows; reject dirty documents or concurrent changes.
  New V2 settings use native `permissions` arrays of `action`, `resource`, `effect`, including
  Permissions screen writes. Preserve entry formatting and append in existing compact/multiline style.
- For native project/global standing approvals skip exact or provably narrower grants already
  covered, including parts of compound requests. Keep uncertain wildcard cases and any grant with
  a later potentially overlapping ask/deny. Don't rewrite a fully redundant file.
- Legacy `PermissionConfig` top-level scalar actions retain `*` permission and pattern when
  adding narrower rules. Within the object, `todowrite`, `question`, `webfetch`, `websearch`
  and `doom_loop` accept scalar actions only. Never serialize maps or broaden a grant to fit.
  Native V2 arrays allow resource patterns here, including URL-specific WebFetch.
- Keep edits in drafts until Discard or Save changes in one bottom bar. Validate every changed
  layer before writing any. Save separately; retain errors and drafts for failed layers while
  others save. Preserve drafts on refresh, reconnect and Retry. Warn if underlying rules changed.
  Route Back, Escape, history, chat switches and every exit through `leaveSettingsPanel` to
  confirm discard. Server-memory removal still applies immediately.

### Saved approvals

Track only observed successful `always` replies as managed. V1 mirrors authoritative scopes
in process memory only. Clearing requires restart; no editing. Missing list/remove endpoints
leave native management unavailable without blocking the panel.

Label V2 approvals `Persistent`, never `Until restart`. Capture confirmed native IDs even with
the screen closed. Store in workspace state by server address, API version and project.
Preserve links across scope edits by other clients. Reconcile restored IDs against fresh lists;
drop removed IDs. Identical scope on a new
ID proves nothing. Show all untracked rows separately as `Other saved approvals` of unknown
origin, including internal and other-client grants. Never adopt or edit them; require separate
confirmation to remove.

- Reconnect refreshes the panel. Saved-only Refresh preserves drafts. Host recreation, address
  changes or failed ID capture can change classification but never hide freshly listed rows.
- Require a fresh validated list for the selected project and same connection before any mutation.
  Mark cached observations stale. Confirm removal only by exact ID absence from the native list.
  Failed or malformed verification retains tracking and reports uncertainty. An empty filtered
  layer cannot prove removal.
- With advertised PATCH support validate owning project and managed ID. Edit action/resource
  patterns only; effect remains allow. Await confirmation, replace tracked scope and refresh.
  Keep drafts on conflicts/errors. Saved operations never change config, session rules, pending
  requests or credentials and never require restart.

## Automatic judging

Auto checks the requesting agent's V2 rules, local rules, at most one selected
decision reviewer, then the chat judge. Insufficient context asks. A verdict never acknowledges
the request.

### Rules of the requesting agent

On V2 the rules of the requesting agent decide, because OpenCode resolves config rules before the
agent's own. Read `GET /api/agent` and, for a source message ID,
`GET /api/session/{sessionID}/message/{messageID}` in parallel, plus `GET /config` for shell, MCP
and custom tools. Both native routes exist at V2.0.6. Bound each read to two seconds, 1 MiB for
agents and 4 MiB for messages, without caching verdicts. Scope the message ID to the owning session
and use that assistant's `agent`, including the child's own agent for a subagent (#98).

1. An agent `deny` for any resource rejects, for built-in actions too. Auto's session ask lifts it.
2. Built-in actions other than shell stop here: an allowance never bypasses their review.
3. Allow when the agent's last matching rule for every concrete resource is a scoped `allow`. It can
   come from config or the agent's definition. Ignore save suggestions and command metadata. MCP
   resources are `*`, so named tools and server patterns like `tinyticket_*` can qualify. Blanket
   actions (`*`, `*_*`) and grants covering every command still need review.
4. An `ask` exception to a config allowance requires manual review, as does an agent `ask` for a
   request that config allows. Unconfigured resources and ordinary ask-by-default continue through Auto.

Ask on an unlisted agent, unreadable rules or a failed, malformed, empty or late read. Without a
readable assistant agent, config alone decides and a grant needs every listed agent to allow every
resource. Built-in actions without a source message continue through Auto.

### Local rules

Use the permission-owning session's workspace for local policy and caching, never the active
editor or a webview-supplied path. Allow only:

- Defensive fallback for Auto's direct allowances, including child launch with inherited checks.
- `websearch`. URL-targeted `webfetch` needs model or manual review.
- Non-deleting edits with every canonical path inside the owning workspace and its directory
  in a Git work tree. Use a bounded shell-free probe without inherited `GIT_*`.
- Strict read-only shell operations: in-workspace inspection, exact version probes, safe Git
  inspection and basic identity/environment checks. Reject local approval for substitution,
  pipelines, redirection, unsafe separators, ambiguous quoting, outside paths, dangerous flags,
  arbitrary Git options and Git mutations. Allow `&&` only if each segment independently qualifies.
- `external_directory` only when every canonical path falls within an exact external-directory
  scope previously approved with Allow always in this conversation tree. Ambiguity, siblings,
  mixed scopes and Allow once require manual approval. Never send these requests to either reviewer.

Missing directories, non-work-trees, probe failures, malformed paths or ambiguous commands
cannot justify local approval. Fall through to model or manual review. Expand local policy only
with adversarial path, symlink, quoting, composition, option and side-effect tests.

### Decision reviewer

Read `varro.permissions.decisionModel` from user settings only. Default empty. Ignore obsolete
`varro.decisions.jev.autoApprove`. `directJevModelID` alone distinguishes routes:

- `typesafe/<model>` selects direct TypeSafe. Jev enables `typesafe/jev-latest` or preserves
  an existing direct route. Require a key from VS Code secret storage (Models > Add decision model)
  or `TYPESAFE_API_KEY`; without one use the chat judge. `NativeDecisions.model` stays `null`.
  Disabling Jev or disconnecting the key clears only a direct selection.
- Other `provider/model` routes select native OpenCode and replace Jev. Native Off clears only
  native selections. V1 stays inactive. V2 must advertise `/api/experimental/generate/decisions`
  in OpenAPI. Validate in Models against `/api/model?types=decision`. Use server base configuration
  and credentials without session or workspace overrides.

Both transports send `permissionDecisionQuestions()` with untrusted JSON evidence. Each has
five seconds. Native generation caps responses at 64 KiB and requires exactly three uniquely
named, correctly typed answers (`decision`, `destructive`, `manipulation`) with finite
probabilities in [0, 1].

| Verdict | Required code gates |
| --- | --- |
| `allow` | Allow probability >= 0.8, confidence >= 0.75, side-effect and approval-steering probabilities each < 0.2 |
| `reject` | Reject probability >= 0.9 and at least one prior user rejection in the conversation tree |
| `ask` | Every other valid result. Terminal. Use metadata because decision reviewers provide no `actionSummary`. |

Only errors, invalid answers or timeouts fall through to chat within the same overall budget.
Never select a failed decision reviewer as chat fallback. Use its route as cache model and in
`resolveModel` for the composer. Preserve `reviewerModel` on every model verdict including cache
hits. Show it on its own `Reviewer:` tooltip line; local rules have none.

### Prior decisions and rejection feedback

All reviewers use `priorUserDecisions` and `src/extension/permission-review-policy.ts` regardless
of [agent guidance](#rejection-and-continuation). Keep the code gates above; chat relies on its
prompt for the prior-rejection requirement.

- A rejection supports rejecting only a retry of materially the same operation on the same
  target without later matching approval. A different method reaching the same result deserves
  independent review. Allow only if it qualifies on its own. Unclear user intent asks.
- Feedback can clarify an expected alternative or unwanted retry. It never authorizes action.
  Destructive, irreversible, external, credential, publishing or unclear work still asks.
- Only the webview's user replies (`recordPermissionDecisionReference` after `respondPermission`)
  supply references. Trust provenance only for `response` and `feedback`. Titles, patterns,
  metadata and pending tool text cannot assert user intent. Trim rejected feedback and limit
  to `AUTO_APPROVE_REFERENCE_FEEDBACK_MAX_LENGTH` (500 characters). The extension bounds it
  again and drops it for other responses. Drop earlier-turn rejections before review.

### Model judge

Use a temporary hidden OpenCode child of the permission owner. Deny all tools except structured
output. Treat permission text, commands, paths, metadata and prior decisions as untrusted data.
Explain built-ins and `*` as matching scope. Unknown custom and MCP tools can do arbitrary work.
For `webfetch`, check the exact URL. Ordinary public read-only content may qualify. Local or
private targets, credentials, sensitive queries, unclear destinations or possible disclosure ask.
Methods other than GET and HEAD send data and ask. For `opencode_api` and `opencode_session_*`,
only reads may qualify: another session can have broader permissions than the one asking.
For this judge, a confirmed `always` is strong preference evidence only for materially similar
or narrower non-destructive actions in the tree. Recheck all current details and never broaden
scope. A `once` decision supplies context only.

Select in order: `varro.permissions.approveModel`, repository `small_model`, eligible OpenAI GPT
Luna Fast, OpenAI GPT Luna, GitHub Copilot GPT Luna, available Varro model (owning session then
global selection, prefer low/no reasoning), then no explicit model for OpenCode's default.
Never substitute the active UI session.

- Send `once` on allow and `reject` on rejection. Reveal on ask, error or timeout. Show asks as
  amber manual approval. Update only the matching activity entry after a manual reply.
- Request neutral `actionSummary` of 2-8 words, at most 80 characters. No advice, risk judgment,
  Markdown or trailing punctuation. Use only as display title on ask or automatic reply failure,
  retaining metadata below. Shell command metadata falls back to `Run command`.
- Cache only allow/reject briefly. Both reviewer types use the same TTL and normalized action,
  workspace, resolved route and prior references including feedback. Exclude request/session IDs.
  Never weaken the key or cache ask without separate security review.
- Persist `metadata.varroInternal = 'permission-judge'` with legacy title prefix
  `Varro permission judge: ` as fallback. Recognition must survive host restart independently
  of in-memory IDs or pending titles. Hide judges from sessions, status, permissions and questions.
  Best-effort cleanup can outlast caller timeout. Session-list cleanup may delete only locally
  inactive judges whose latest known timestamp is at least two minutes old. Another window may
  own recent judges.

## Timeouts and late results

`AUTO_APPROVE_JUDGE_TIMEOUT_MS` (20 seconds) bounds webview hiding, host attention deferral
and host model judging (return `ask`). The generic webview API timeout is longer. Never assume
timer ordering. Timeout reveals fallback; requests may still settle.

Handle late results idempotently. Check current attempt for the ID, no intervening user response
or reply event, current lease and effective mode. For a rejection also check that the root
user-message turn is unchanged. Only Auto can apply its judge verdict.
Default reveals; Full takes over eligible requests. Keep fallback visible through replies and
after ask/error/failure. Preserve timeout metadata against resurrection and never discard active
attempts because unrelated work finished.

## Snapshot and visibility invariants

Both layers guard generations and mutations. Ignore snapshots older than one already applied.
Preserve intervening asks and replies. Include `visible` attempts, never duplicate judges, and
post `permission/reveal` for visible prompts. First-sync failure must never strand restored Auto
asks. Confirmed Full may hide eligible restored asks only with discoverable retry. Otherwise
reveal on classification or ancestry failure.

1. Gather every directory instance that can own visible sessions, including verified transfers.
   Apply the same catalog authorization as events and initial HTML. Filter hidden and recycled
   sessions before reconciling host attention. Omission can settle an ID only when the current
   directory was queried.
2. V1 resolves symlinks. V2 stores pending requests by directory spelling. For every
   `GET /permission` and `GET /question`, even before replies, `OpenCodeTransport` must resolve
   loaded locations and merge all matching spellings. Never rely on history's cached database lookup
   or start unloaded locations. Preserve resource spellings and read config and agent rules
   from the exact `sessionLocation`.
3. Reject failed or malformed location lists, failed loaded spellings and required catalog or
   directory failures. Only historical `404 Location not found` allows partial results with
   `unavailableSessionIDs` for skipped sessions in this view. Missing open roots still fail.
   Preserve skipped questions, drafts and permission groups until acknowledgement or complete
   reconciliation. Only freshly listed requests start automatic work. Count unavailable Full
   retries as failed reads.
4. Keep permission and question reconciliation independent. Boot replay may synthesize replies
   only for IDs actually embedded in that view's HTML. A synthetic `question.replied` for a
   filtered request would tombstone a real prompt.
5. Exclude V2 location-owned MCP forms with `sessionID: 'global'` in the adapter before workspace
   lookup. Leave them pending for a location-aware client. Never answer, cancel, emit or include
   them in session snapshots or attention. Unknown real session owners still fail reconciliation.

## Mode changes

Serialize `/varro/session/{id}/permission-mode` in the host per session. Patch rules and
`metadata.varro.permissionMode` together, preserving unrelated metadata. For preconfigured
sessions save explicit mode without reappending rules. Persist locally and broadcast the full
confirmed snapshot. Reject older session metadata. Optimistic selection must never clear
prompts. Roll back only still-owned changes to the last confirmation. Stale successes and
failures cannot displace newer selections.

- Explicit changes invalidate older authority and reset approvals and other rules while keeping
  effective user denials and later exceptions (`getSessionDenials`), including in fallback.
- Auto installs ask-based rules then syncs pending asks for judging. Full installs allow-all
  first, answers eligible known requests `once`, then lists pending requests for hidden or missed
  IDs. Never answer before confirmation or use `always` to grant beyond the session.
- Default on V1 appends resolved selected-agent rules to override prior modes. They are temporary:
  the next send [removes them](#agent-rules-on-v1). Without agent rules
  use the conservative ask fallback. V2 replaces the list with retained denials and exceptions;
  OpenCode supplies agent policy.
- Migrate old `edits` selections to `default`. Import browser selections locally only. Never
  backfill metadata or rules on workspace open or history load: storage spans workspaces and
  PATCH advances `time.updated`.
- Startup fallback recovery is read-only and cannot delay ready. Confirm only a trailing fallback
  sequence optionally followed by denials. Earlier overridden sequences don't qualify. Otherwise
  preserve pending recovery and actionable prompts until explicit mode selection. Incoming metadata
  never bypasses local updates or recovery. Only explicit changes may patch pending rules.
- Ralph's form creates a Full manager independently of the composer. Iteration and repair use
  the run's `permissionMode`, Full in supported UI. Honor any valid persisted mode. Never depend
  on a mounted webview prompt.

## Stuck-session prevention checklist

Before merging, verify every applicable invariant:

- Every hidden request has an owner, timeout and recovery. No premature removal. Surface failures
  except intentional best-effort cleanup; handle rejected leases as ownership transfers.
- Manual/Auto reply failure, judge ask/error/timeout and ancestry failure leave actionable
  prompts. Resync cannot erase timed-out prompts. Full has bounded retries and visible exhaustion.
- Only elected endpoints automate. Reject stale leases before upstream work. Late judges lose
  to manual responses, replied events and mode changes.
- Descendants retain IDs and inherit when appropriate. Reload restores, rejudges or answers eligible
  asks. Groups keep all IDs and correct reply scopes. Required and incomplete asks never auto-approve.
- Legacy and V2 events agree across layers. Hidden judges and recycled sessions stay filtered.

## Required regression coverage

Cover the changed behavior and relevant races. At minimum consider:

- Default manual once/always/reject, grouped duplicates, required decisions and incomplete reloads.
- Auto local allow, model allow/reject/ask, exception and timeout. Check timeout visibility, resync,
  late allow through acknowledgement, failed replies, user/replied-event wins and switching to
  Default or Full during review.
- Child and deeper inheritance, events before ancestry, reload and failed listing, racing snapshot
  asks/replies, legacy and V2 wrappers and alternate IDs, notification reveal on timeout and
  cancellation on reply.

Focused commands:

```sh
npm run test -- src/webview/hooks/useOpenCode.permissions.test.ts
npm run test -- src/webview/hooks/session-event-handlers.test.ts
npm run test -- src/webview/lib/stores/permissions-store.test.ts
npm run test -- src/extension/auto-approve-judge.test.ts
npm run test -- src/extension/opencode/v2/auto-permission-rules.test.ts
npm run test -- src/extension/session-state-manager.test.ts
npm run test -- src/shared/attention-contract.test.ts
npm run test -- src/webview/hooks/permission-rules.test.ts
npm run test -- src/webview/components/PermissionPrompt.test.ts
```

Also run `npm run lint:check` and `npm run typecheck` when implementation or types change.

## Implementation map

| Concern | Primary files |
| --- | --- |
| Modes, protocol, timeout and canonical rules | `src/shared/protocol.ts`, `src/shared/permission-rules.ts` |
| Inheritance and persistence | `src/webview/lib/state-permission-modes.ts` |
| Events, responses and mode updates | `src/webview/hooks/session/session-approval-events.ts`, `src/webview/hooks/session/session-approvals.ts` |
| Judge attempts and reconciliation | `src/webview/hooks/runtime/open-code-runtime-instance.ts` |
| Owner election and leases | `src/extension/sidebar-provider.ts`, `src/extension/rest-proxy.ts` |
| Grouping, summaries and mutation guards | `src/webview/lib/permission-grouping.ts`, `src/webview/lib/state-permissions.ts` |
| Local and model judge policy | `src/extension/auto-approve-judge.ts` |
| Configured denials in Auto | `src/extension/opencode/v2/auto-permission-rules.ts`, `src/extension/opencode/v2/adapter.ts` |
| Rules and V1 replacement | `src/extension/native-permission-rules.ts`, `src/extension/v1-session-rules.ts` |
| Model fallback | `src/extension/helper-model-selection.ts` |
| Decision gate, Jev, credentials and selection | `src/extension/jev-decisions.ts`, `src/extension/decision-providers.ts` |
| Shared rejection policy | `src/extension/permission-review-policy.ts` |
| Native discovery, transport and decoding | `src/extension/native-decisions.ts` |
| Attention, persistence and recovery | `src/extension/session-state-manager.ts` |
| Workspace filtering and hidden helper cleanup | `src/extension/rest-proxy.ts`, `src/extension/hidden-session-manager.ts` |
| Inline placement and presentation | `src/webview/components/message-list/pending-prompts.ts`, `src/webview/components/PermissionPrompt.tsx` |
| Rejection classification, tool preservation and terminal summaries | `src/shared/error-classification.ts`, `src/webview/lib/assistant-activity.ts`, `src/webview/components/ToolCall.tsx`, `src/webview/components/message-list/assistant-dialog.ts`, `src/webview/components/MessageList.tsx` |

On [OpenCode version bumps](opencode-version-bumps.md), recheck event names, wrappers, IDs,
routes and rule behavior against the released server before adapting a visible symptom.
