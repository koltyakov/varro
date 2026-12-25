# Windows startup: engineering and AI refactoring notes

Read this before changing startup, health probes, transport authorization, credential
restoration, or webview bootstrap. These notes complement [server ownership](server-ownership.md),
[permission lifecycle](permission-lifecycle.md), and [message-list virtualization](message-list-virtualization.md).

## Why Windows needs an explicit contract

Windows listener inspection uses the persistent native helper's
`GetExtendedTcpTable` listener-only tables for IPv4 and IPv6. Kernel table selection,
not a row's `dwState` or localized text, establishes that a row is a listener.
On Windows 11 build 26300.9818, an owned healthy listener repeatedly had zero
`dwState`, null CIM state, and missing or misleading `netstat` rows. Never treat
an established or merely bound socket as a listener to work around that behavior.
Native table errors, changing buffer sizes, invalid lengths, and ambiguous owners
retain fail-closed handling. Fresh `netstat.exe` and PowerShell/CIM observations
remain the fallback if native inspection fails; an empty or ambiguous successful
native snapshot is not replaced with a more convenient fallback.
Explicit Windows AI-test endpoint verification uses the same native helper and
still independently verifies the listener's database ownership with Restart Manager.
Synthetic test profiles also set an absolute `PSModuleAnalysisCachePath` inside
the profile. Windows can resolve the synthetic profile's known-folder cache root
to an empty string; PowerShell otherwise writes `Microsoft/Windows/PowerShell`
relative to the fixture and invalidates its clean baseline.
Starting PowerShell
can cost hundreds of milliseconds or multiple seconds under load. Serial ownership
and account verification can expire each other's independent one-second caches;
logical API operations can also authorize again for each underlying wire request.
Concurrent callers already share in-flight inspection. Do not assume every concurrent
request launches its own PowerShell, or that warm isolated timing represents VS Code.

The native Windows inspector now keeps one read-only PowerShell helper per extension
host, compiling its Windows API bridge once. Warm reads use process handles and token
SIDs, not CIM/WMI. Concurrent executable/account reads share only the in-flight result;
the next read obtains a new observation. Handles are closed on every path, the process
must remain alive through observation, and creation ticks retain CIM's microsecond
precision for existing leases. Missing token evidence is never same-user proof.
The helper has a five-second request bound, is retired after 60 idle seconds, and exits
on stdin EOF when the host disappears. Failed native inspection falls back to fresh,
bounded CIM inspection rather than reusing old evidence.

Managed-launch confirmation also uses that helper for native parent-process reads.
It holds ancestor handles through verification, rejects parents created after their
children, and requires the exact launch PID plus the host birth identity. Restricted
or exited ancestry falls back to fresh bounded CIM inspection. Ambiguous listener
sets never select an arbitrary process as launch ownership proof.

The native helper integration and isolated-process teardown tests run serially in
a Node-environment Vitest project after the parallel unit suite. This avoids making
PowerShell startup and `Add-Type` compete with jsdom workers on Windows CI without
relaxing the production timeout.
Its suite fixture shares one helper and waits up to thirty seconds for an explicit
readiness message after compilation, without restarting compilation at five seconds.
The first cold helper exceeded fifteen seconds in Windows CI while the next helper
prepared successfully. Preparation therefore has a separate thirty-second budget;
timeouts distinguish PowerShell launch from native bridge compilation and retain at
most 2,048 characters of stderr diagnostics. The startup marker grants no readiness or identity.
Preparation reads no process identity and readiness grants no account or ownership proof.
Production reads do not wait for preparation and retain their five-second total bound,
including cold startup. Fixture and assertion reads also retain that bound, never retry,
and always obtain fresh observations. Persistent startup failures still fail setup;
deterministic unit tests check both deadlines, rejection of all pending reads, and
restart without cached or partial evidence. The native suite does not prove cold
startup always fits five seconds.

The teardown suite prepares the shared process-inspection helper and checks a full
request/response against its own host before launching fixtures. It disposes the helper
after the suite. Its forty-second setup bound is separate from the unchanged
identity-read and per-test deadlines. Preparation failures reject setup; only extension
activation catches and logs them as best-effort background work. The host observation
grants no fixture identity evidence. Windows fixture capture and teardown use coherent
birth/executable snapshots rather than separate reads that can mix native and CIM
observations. Confirmed exits skip identity inspection, avoiding cold CIM fallback
after termination and on repeated cleanup. Live PIDs still require fresh matching
birth/executable evidence before any signal. Native fixture warnings remain in test logs.

Activation starts optional helper preparation without awaiting it, overlapping PowerShell/C# startup
with extension and webview setup. Preparation observes no PID and grants no admission evidence.
Production reads still have their independent five-second total bound and obtain fresh process/account
observations. Preparation failure is logged; normal inspection and fallback remain responsible for
admission. Non-Windows hosts do not start this helper.

Logical REST requests carry an internal admission ticket through their adapter wire
requests. For strict initial/foreign/unknown admission, its expiry is the **earlier
original** account/ownership verification expiry, not one second after both checks
finish. Complete same-user running connections reuse their generation-bound process
confirmation and issue tickets lasting at most one second without OS subprocesses.
Unrelated requests cannot reuse a ticket. Cancellation, failed admission, and stream
reconnect invalidate tickets. SSE always performs its own fresh reconnect check.

Routine ownership inspection of confirmed same-user connections now runs every thirty
seconds in the background. Missing or timed-out evidence does not revoke prior
confirmation, block REST, or become a server failure. Endpoint/registration changes,
observed process exit, PID/birth/account changes, reset, and reconnect require fresh
admission. This attachment confirmation never grants permission to stop a server;
restart, adoption, maintenance, and cleanup retain their independent identity checks.

An empty listener observation while the registered PID is alive is inconclusive,
not proof of process replacement. Background monitoring retains its confirmed
connection, while startup and lifecycle checks still reject that observation.
Credential-only startup attachment gets one background private-registration recheck.
Only fresh matching PID, executable, birth identity, and ordinary ownership checks
can restore the original managed connection. A changed or unverifiable process
remains attach-only. Diagnostics include the specific identity mismatch.

If credential discovery already followed a replacement to another port, background
preparation revalidates that selected endpoint and its saved credentials in place.
It must not temporarily select the retired record's port while SSE admission or
ordinary requests are in flight. Same-port preparation still rechecks process
identity so transient inspection failures can recover genuine ownership.

Commit-message preparation has a separate bounded deadline from model generation.
Git history and server preparation run concurrently, and model selection is reused
when one-shot generation falls back to a helper session. Preparation timeout reports
the connection phase instead of misreporting a model-generation timeout.

VS Code SecretStorage is another asynchronous editor-host round trip. An unavailable
or slow credential vault must not gate startup when a verified private ownership lease
already supplied credentials. The lease remains the cross-window credential source;
SecretStorage is only a fallback for a matching credentialless lease. Never take
credentials from an unverified lease or a different launch owner.

Credential fallback reads have a five-second deadline and honor startup cancellation.
The redundant SecretStorage copy after a managed launch runs in the background with
the same bounded wait. Its owner-bound payload cannot change runtime connection state.
Health polling has a thirty-second elapsed-time budget, including endpoint probe time;
its cancellation reaches the underlying transport. An automatic retry after a health
timeout doubles that budget, up to two minutes. Ownership confirmation and cleanup
still settle independently before another mutating launch is allowed.

The October 2026 investigation also found a false connection-failure path: a slow
obsolete health endpoint prevented fallback to a responsive `/api/info`, while the
webview stayed behind a full-screen loader after the server was already running.
The local-database session-summary optimization did not fix that readiness barrier.

## Startup flow to preserve

1. Verify/reuse the existing registration and its private lease credentials before
   considering discovery or a new process. Reuse must not imply permission to stop it.
2. Use SecretStorage only when the verified matching lease lacks a password. Keep
   owner/username/password validation and credential confinement to the endpoint.
3. Verify health, including API family and supported version. Remember the successful
   endpoint for this URL. OpenCode V2 normally uses `/api/info`; `/api/status` can be
   obsolete. Forget the preference when the URL changes.
   For a newly launched V2 service, first wait for verified private-service discovery to
   supply its actual credential. The listener can open before registration, and
   V2 can choose a persisted password instead of the launch environment password.
   Launches use `servers/opencode-service/` as their process-only `XDG_STATE_HOME`.
   Never accept Desktop's global registration as readiness for that private launch.
   This wait shares the startup health deadline and must discard cancelled or
   replaced-launch results. It does not retry explicit health authentication rejection.
4. Admit the listener/account before requests or SSE. Ownership and account checks
   may run concurrently, but **both must settle successfully before any protected HTTP traffic**.
    If account inspection remains unknown, a fresh private Varro lease or surviving
    private Varro marker and exact sole
    listener/executable/birth verification admit that registered process quietly.
    Recheck discovered registration before consent when no lease was loaded, so
    editor handoff and marker-only recovery do not reach the external-server warning.
   The account stays unknown, strict rechecks remain mandatory, and lifecycle rights
    still require their independent ownership checks. Unregistered unknown listeners
    and positively identified different-user listeners retain consent.
    If the PID or birth identity changed, the exact saved port and private lease
    credentials can instead establish read-only, attach-only admission. Verify that
    anonymous and wrong-password probes are rejected before accepting authenticated
    OpenCode health, then recheck the saved port and credentials. These probes share
    a three-second deadline and startup cancellation. Do not rewrite the old records
    or transfer stop/restart/maintenance authority through this fallback.
    Fresh launch health polling and early-exit recovery must also admit an
    authenticated launch when ancestry inspection cannot confirm lifecycle ownership.
    Retain credentials in a private `.credentials` companion without PID identity,
    detach the unowned process handle, and disable stop/restart/maintenance operations.
    Automatic service discovery may follow a changed port only when its exact
    credentials match a private Varro record and authentication is enforced. Never
    substitute an older registered endpoint for the discovered endpoint or grant
    lifecycle rights from this attachment proof.
    Preserve fresh reconnect checks, in-flight deduplication, and one-second strict
    admission/ticket limits. Running same-user connection reuse requires complete
    PID/birth/account evidence and independent background monitoring, not PID-only trust.
5. Begin SSE before publishing running state, so initial snapshots cannot get ahead
   of event subscription. Running transport state is not yet webview readiness.
6. Bootstrap essential data: session catalog, routing catalogs, pending questions,
   pending permissions, status hydration, restored view/history, and interrupted
   recovery. Keep session-selection, visible-anchor, and generation ownership intact.
7. Publish connection initialization, then refresh optional compatibility/provider-auth
   details, workspace overview statuses, MCP/LSP status, and recycle-bin contents in
   the background. Background failures are logged, not connection failures, and must
   not put a restored chat back behind the loader.

Startup session selection starts MCP reconciliation but does not wait for it to
finish before exposing restored history (`waitForMcpSync: false`). Ordinary selection
keeps its existing wait. Send and interrupted-continue paths still reconcile MCPs
before dispatch, so faster display must not send with stale MCP configuration.

The main chat remembers its last view per normalized workspace-folder path in
VS Code's persisted sidebar webview state. Saved session, sessions-list, and
new-session views do not expire. Restore a session only if it still exists in the
fresh catalog, and prefer its current directory over the saved directory. Editor
tabs retain their private, unscoped serializer state. VS Code owns sidebar visibility
and maximization restoration; do not toggle or reset the workbench layout at startup.

If a restored worktree returns `404 Location not found` during activation, session lookup,
or transcript loading, keep its catalog entry, show the folder recovery message, and open
the session picker. The missing directory is not an empty transcript. Other history load
failures still block initialization and offer retry.

Essential snapshot readiness is separate from permission automation completion.
V2 interrupted execution is owned by OpenCode's native recovery, not a Varro
resubmission. An empty process-local active snapshot is not proof that no durable
claim exists. The host skips automatic V2 restart-continuation prompts; explicit
sends and V1's elected-owner continuation retain their existing admission checks.
See [restart continuity](restart-recovery.md).

Known automatic requests retain their bounded owner; unknown ancestry is visible
while classification continues. Pending automatic requests also block interrupted
recovery even when their prompt is hidden. Snapshot mutation guards and reply
acknowledgement still decide when a request is resolved.

Session, routing, and question loads share applicable in-flight reads. Required-load
failure does not mean readiness and does not release the routing send gate.
Loading the next session page waits for session loads in progress, so it cannot supersede
the one startup needs. A workspace change drops a waiting page before it is requested.
A freshly launched server emits catalog events such as `integration.updated` and
`models-dev.refreshed` while its first workspace requests run, and each event starts
a newer agent/provider load. A superseded load still applies nothing, but its waiters
inherit the newest load's outcome. Event bursts therefore cannot fail startup in the
window that warmed up the server. A real error from the newest load still fails, and
only a workspace change ends the chain. This adds no requests. Initial
SSE reconciliation waits for active bootstrap rather than superseding its snapshots.
Status fetching overlaps essential snapshots, and its generation-bound result is
reused for hydration/restoration with the original event-versus-snapshot timestamp.
The optional default-model lookup has a one-second cancellable budget and no retry;
a late response cannot overwrite the selected model. Startup errors offer initialization
retry without restarting a healthy server or clearing unrelated errors.

Startup routing catalogs retry the exact V2 `503 Location plugins did not finish
activating` response within a sixty-second total catalog budget, with 500 ms gaps.
Successful agent/command catalogs are retained while providers wait. Other failures
keep the existing two-attempt bound. The loader displays the plugin-activation wait;
expiry retains the original 503 in the startup error and offers initialization retry,
not a server restart. Provider reads have cancellable ten-second attempt deadlines.
Workspace invalidation cancels the old catalog owner, and aborted or superseded reads
cannot apply late provider results or update the next workspace's waiting state.

OpenCode V2's agent list does not wait for plugin activation. A folder it has not loaded yet first
returns no agents, then only the built-in ones, then the configured ones. The adapter also adds
agents from config, so an empty native list would offer Varro's Ask agent without Build. It
rereads an empty list up to four times, 200 ms apart, and honors cancellation. Keep that wait below
the two-second Ask-agent check, which reads the same catalog. When the default agent is not listed
yet, a new chat marks its agent as provisional. A later catalog may replace a provisional agent, but
never one the user picked, including a pick of the agent already shown.

Only after an activation-pending 503, startup may read the current location's plugin
and MCP failure inventories with a one-second host deadline. This optional read
never gates readiness and adds no requests to normal startup. Display only bounded
addon names and failure/timeout categories, never raw stderr, command arguments,
remote URLs, or credentials. V2's plugin inventory reports active/failed, not setup
timings or the currently waiting plugin. A named MCP timeout is a reported addon
failure, not proof that it caused the catalog gate. Keep that uncertainty explicit.

Native todo hydration has a one-second cancellable read budget, with message-derived
todos as its fallback. Selection resets and native events invalidate older native reads;
a late success or failure cannot overwrite newer todo state or prolong transcript hydration.

Session opening also starts the V2 goal read and, when the selected model's quota is unknown,
a provider quota read alongside the transcript load. Each adds at most one second of wait after
messages arrive before the transcript is revealed, so the goal row and low-quota warning appear
with it instead of shifting it afterwards. The goal read is shared with the goal row, and the quota
read joins provider polling for the same model. Neither failure fails the selection, and a known
quota adds no request or wait.

Optional V2 generation timing has a two-second budget covering annotation reads,
request admission, and durable-log retrieval. Queued annotation writes do not gate
history projection. Caller cancellation still rejects the history request, and an
expired timing read cannot apply a late durable-log result.

Provider quota refresh has a twelve-second whole-operation budget, including provider
catalogs and credential discovery. Expired reads abandon only their own cached snapshot
so a later refresh can retry; late adapter results cannot replace the returned fallback.
Codex HTTP calls combine that cancellation with their existing request deadlines.

Ask-agent and stream-timeout maintenance can run before sends. Their read-only
preparation has a two-second budget per repair, with cancellation checks before any
subsequent mutation. Stream-timeout reload verification has its own two-second read
budget. Do not race an owned config write, ownership acquisition, reload, or restart
against these optional deadlines. Keep global busy/attention checks fail-closed,
including inaccessible loaded Windows/UNC locations; a path error is not proof that
a pending request is resolved or that restarting is safe. V2 restart preflight uses
the server's loaded-location list rather than statting historical session paths.
Global active status and observed attention remain blockers for historical paths.

## Recovery and security invariants

- Each health probe is bounded. A probe timeout/network/parsing failure may try the
  next health endpoint, but an explicit authentication rejection must not be bypassed
  by trying an unauthenticated fallback. Caller cancellation stops the sequence.
- Webview health recovery has at most three attempts with 500 ms gaps. Only transient
  unhealthy/network failures retry; consent, identity, authentication, and unsupported
  version errors do not. Check the connection generation before/after every await.
  Never restart a healthy shared server merely to recover webview initialization.
- Report the failing phase: connection, startup data, or view restoration. On success,
  clear startup-prefixed errors only; do not erase an unrelated send/tool error.
- Preserve PID birth-identity checks, executable comparisons, account/SID checks,
  unknown/different-user consent, listener ambiguity handling, and private-file checks.
  A missing observation is not same-user or ownership proof. PID-only caching is unsafe.
- If replacing inspections with a shared coherent snapshot later, include port, PID,
  process creation identity, executable, listener SID, host SID, and observation age.
  Invalidate on endpoint/reset/reconnect and retain post-observation PID-reuse checks.
  A new cache must not mask a listener replacement or skip confirmation reinspection.
- Keep drive-letter normalization and workspace authorization on the V2 path. Windows
  can use unscoped server session reads followed by local workspace projection; do not
  remove that projection or replace local summaries with N per-session API reads.

## Regression checklist for agents

Managed V2 launch config defaults web search to `random` only when no explicit or
saved preference exists. Inspect the saved `websearch:provider` key in a read-only
SQLite worker with a two-second deadline; never create or migrate the database.
Inspection failures preserve OpenCode's selection flow rather than enabling search.
Before global config reload, recheck the fallback in the temporary runtime config
under the same private-lease, process-identity, config-owner, and atomic-write checks
as stream-timeout maintenance. Never rewrite an attached or foreign server's config.

Run the standard lint, format, typecheck, and suggestion checks plus these unit files:

```sh
npm run test -- src/extension/open-code-process.test.ts src/extension/open-code-transport.test.ts src/extension/server.test.ts src/extension/server-connection-admission.test.ts src/extension/process-inspection.test.ts src/webview/hooks/connection-bootstrap.test.ts src/webview/hooks/session-selection.test.ts src/webview/hooks/session-send.test.ts
npm run test:e2e -- e2e/tests/server-status.spec.ts e2e/tests/mcp.spec.ts e2e/tests/reload-persistence.spec.ts e2e/tests/busy.spec.ts
```

Keep coverage for a never-resolving vault with valid private credentials, matching
credentialless vault restoration, health fallback after timeout, remembered health
endpoint/URL reset, authentication rejection, cancellation, bounded retries, stale
generation suppression, optional loaders that never settle, essential snapshot gating,
startup error cleanup without losing unrelated errors, and MCP reconciliation at send.
Fresh ownership/account admission failure must result in **zero protected HTTP
requests**. Inconclusive background inspection of a previously confirmed connection
must not block its requests or be reported as an actual server failure.

For performance validation, separately time registration, credential lookup, health,
account admission, SSE attachment, essential bootstrap, status hydration, restored
history, and optional refresh. Report cold/warm runs and Node/VS Code versions. Use
read-only health or disposable fixtures for microbenchmarks. Do not equate the first
summary log with UI readiness or blame antivirus without measuring it.

Host diagnostic exports retain redacted `startup-phase` durations with attempt and
generation IDs, platform, architecture, and runtime version. Webview startup phases
are logged separately using the renderer's clock. Renderer performance entries
`varro.transcript.hydration-start`, `varro.transcript.ready`, and
`varro.transcript.hydration` observe the existing transcript-positioning hold. They
do not shorten that hold or prove OS-displayed paint; retain native visual checks.

Status-bar version and provider ownership checks request server info with
`includeActiveAgentCount: false`. Full diagnostics enumerate recent session directories
to count active agents; V2's directory-scoped shell lookup can boot an idle historical
location, including its watchers, plugins, and MCP connections. The November 2026
investigation found eight unrelated locations booting during a slow editor reload.
Keep that inventory out of startup metadata reads. Explicit About/diagnostic commands
still request the full count, and restart safety checks remain independent.

For real-editor/AI verification follow [AI test workflow](ai-test-workflow.md) and use
isolated editor/database fixtures. Never restart the user's production server, mutate
existing sessions, or change security settings to benchmark startup. Host-only unit
or fixture timings are not a visual/performance pass. If Vitest fork workers fail to
start on Windows, a bounded recovery with `--pool=threads --maxWorkers=1` is acceptable;
report that recovery and remaining failures rather than hiding them.
