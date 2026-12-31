# Windows startup: engineering and AI refactoring notes

Read before changing startup, health probes, transport authorization, credential restoration or
webview bootstrap. Preserve [server ownership](server-ownership.md), [permission lifecycle](permission-lifecycle.md)
and [message-list positioning](message-list-virtualization.md).

Keep three decisions separate: whether Varro may connect, whether it may control the process,
and whether the webview can show restored history. A healthy endpoint alone establishes none
of these. Failed fresh admission must send **zero protected requests**.

| When changing | Read together |
| --- | --- |
| Native probes | [Listener and account evidence](#listener-process-and-account-evidence), [deadlines](#helper-deadlines) |
| Attach or reconnect | [Credentials](#registration-and-credentials), [admission](#admission-before-protected-http-or-sse), [reuse](#request-reuse-and-monitoring), [recovery](#recovery-and-security-invariants) |
| Loader or restored history | [Readiness](#webview-readiness), [catalog retries](#catalog-concurrency-and-retries), [bounded reads](#view-restoration-and-bounded-reads) |

Finish with the [regression checklist](#regression-checklist-for-agents).

## Why Windows needs an explicit contract

### Listener, process and account evidence

- Use `GetExtendedTcpTable` listener-only IPv4 and IPv6 tables. Table selection establishes
  listener state. On Windows 11 build 26300.9818 a healthy owned listener repeatedly had zero
  `dwState`, null CIM state and misleading or missing `netstat` rows. Never infer listening from
  localized text, a bound socket or an established connection.
- Fail closed on native errors, changing buffers, invalid lengths and ambiguous ownership.
  On native failure use fresh bounded `netstat.exe` and PowerShell/CIM fallback. Never replace a
  successful empty or ambiguous snapshot with more convenient evidence.
- Keep one read-only PowerShell helper per Windows extension host. Compile the API bridge once.
  Use live process handles and token SIDs for warm reads. Close handles on every path, require
  liveness throughout observation and retain CIM microsecond precision in creation ticks for
  existing leases. Missing tokens never establish same-user identity.
- For managed launches hold ancestor handles through verification. Reject parents younger than
  their children. Require the exact launch PID and host birth identity. Restricted or exited
  ancestry needs fresh bounded CIM inspection. Never select an arbitrary listener.
- Share concurrent executable/account inspection only in flight; the next observation must
  be fresh. PowerShell can take seconds. Serial checks can expire each other's one-second
  caches, and one adapter call can issue several wire requests. Measure actual inspections in
  VS Code before changing caching.
- Verify explicit Windows AI endpoints with the same listener helper and independent read-only
  Restart Manager database ownership evidence. Set absolute `PSModuleAnalysisCachePath` inside
  synthetic profiles. An empty known-folder root can otherwise cause PowerShell to write
  `Microsoft/Windows/PowerShell` inside the fixture.

### Helper deadlines

Activation starts optional Windows preparation without awaiting it. Log failures and leave
admission to normal inspection and fallback. Never start this helper elsewhere. Retire it
after 60 idle seconds or on stdin EOF.

| Operation | Bound and evidence |
| --- | --- |
| Preparation | 30 seconds to explicit readiness after compilation. Distinguish PowerShell launch from bridge compilation; retain at most 2,048 stderr characters. A startup marker grants no readiness. Preparation reads no PID and grants no identity or account proof. |
| Production reads | Five seconds total including cold launch, independent of preparation. Never wait for preparation or reuse old evidence on failure. |
| Native integration tests | Share one helper and await preparation without restarting compilation at five seconds. Fixture and assertion reads still get five seconds each, fresh, without retry. A warm pass cannot prove cold startup fits that deadline. |
| Teardown suite | Separate 40-second setup including preparation and a full self-observation before launching fixtures. This proves nothing about fixture identity. Preserve read and per-test bounds, warnings and helper disposal. |

Run native integration and isolated teardown serially in Node Vitest after parallel units to
avoid `Add-Type` contention with jsdom. Preparation failure fails suite setup. Test both deadlines,
rejection of all pending reads and restart without stale or partial evidence. Capture coherent
birth/executable snapshots for fixture launch and teardown. Skip inspection after confirmed exit,
including repeated cleanup. Before signaling any live PID require a fresh matching snapshot.

## Startup flow to preserve

### Registration and credentials

1. Verify the existing registration and private lease before discovery or launch. Prefer its
   credentials across windows. Never take credentials from an unverified lease or another launch
   owner. Validate owner, username and password and confine credentials to the endpoint.
2. Only a matching verified lease without a password needs SecretStorage. Allow five seconds
   with startup cancellation. Copy managed-launch credentials to the vault in the background
   under the same bound. The owner-bound copy cannot change runtime state. A slow or unavailable
   vault must never block valid lease credentials.
3. For a fresh V2 service set process-only `XDG_STATE_HOME` to `servers/opencode-service/`.
   Wait for verified private-service discovery within the health deadline. The listener can
   precede registration and V2 may use a persisted password over the launch environment.
   Ignore Desktop's global registration and cancelled or replaced launches.
4. Verify health, API family and supported version. Remember the successful endpoint per URL
   and reset on URL change. V2 normally uses `/api/info`; `/api/status` may be obsolete.
   Bound each probe to two seconds. Timeout, network or parsing failure may try the next
   endpoint. Stop on cancellation or explicit authentication rejection. Never bypass rejection
   with an unauthenticated fallback.
5. Health polling gets 30 seconds elapsed including probes, with cancellation through transport.
   Automatic retry after health timeout doubles the budget up to two minutes. Let ownership
   confirmation and cleanup settle independently before another mutating launch.

### Admission before protected HTTP or SSE

Ownership and account checks may run concurrently. Both must succeed under the applicable
admission rules before protected HTTP or SSE traffic. Only the verified exceptions below apply.
Pending or failed checks never authorize traffic. Keep private-file, PID, birth, executable and SID checks.

| Evidence | Admission and limits |
| --- | --- |
| Unknown account, fresh private Varro lease or surviving private marker | Require exact sole listener, executable and birth verification. Recheck discovered registration before consent when no lease loaded. Admit a verified match quietly but keep the account unknown and recheck strictly. |
| Unregistered unknown listener or confirmed different user | Require consent. Never treat missing evidence as same-user. Workspace trust in the exact fixed-port URL and the owner just inspected skips only the consent modal; timeouts, managed verification and lifecycle limits still apply. Never apply trust in an unknown owner to an identified account. |
| Changed PID or birth, exact saved port and private lease credentials | Read-only attach-only admission requires rejected anonymous and wrong-password probes, authenticated OpenCode health, then rechecking saved port and credentials. Share a three-second deadline and startup cancellation. Never rewrite old records or transfer lifecycle rights. |
| Authenticated fresh launch without confirmed ancestry | Health polling and early-exit recovery must allow attachment. Save credentials in a private `.credentials` companion without PID identity, detach the unowned handle and disable stop, restart and maintenance. |
| Discovery follows a replacement to another port | Require exact credentials matching a private Varro record and enforced authentication. Revalidate the selected port and credentials in place. Never briefly switch to the retired endpoint or grant lifecycle rights. |

Give credential-only startup attachment one background private-registration recheck, including
same-port recovery. Restore management only with fresh matching PID, executable, birth and
ordinary ownership checks. Otherwise stay attach-only and diagnose the specific mismatch.
Restart, adoption, maintenance and cleanup always require independent identity checks.

### Request reuse and monitoring

- Carry an internal ticket across one logical REST request's adapter calls only. Strict initial,
  foreign or unknown admission expires at the earlier original ownership/account expiry, within
  one second. Never restart the clock when both checks finish. Deduplicate in-flight checks.
- Complete confirmed same-user PID/birth/account evidence allows generation-bound process reuse
  and tickets of at most one second without subprocesses. Cancellation, failed admission and
  reconnect invalidate tickets. SSE always rechecks on reconnect.
- Monitor confirmed same-user ownership every 30 seconds in the background. Timeout, missing
  evidence or an empty listener snapshot with the registered PID still alive is inconclusive.
  Preserve prior confirmation and REST access without reporting a server failure. Startup and
  lifecycle checks still reject that empty observation.
- Require fresh admission after endpoint or registration changes, exit, changed PID/birth/account,
  reset or reconnect. Never trust a PID alone. Any new shared snapshot must include port, PID,
  creation identity, executable, listener SID, host SID and observation age. Invalidate on endpoint
  change, reset and reconnect. Preserve post-observation PID-reuse checks and confirmation
  reinspection so caches cannot mask replacement.

### Webview readiness

1. Start SSE before publishing running state. Initial SSE reconciliation waits for bootstrap
   instead of superseding snapshots.
2. Load essential session and routing catalogs, pending questions and permissions. Overlap status
   fetching and reuse its generation-bound result and original event/snapshot timestamp for
   hydration and restoration. Failed required loads leave initialization and routing sends gated.
3. Hydrate statuses, restore the view and history, then handle interrupted recovery. Preserve
   selection generation and visible anchors. Snapshot readiness needn't wait for permission
   automation. Keep known requests under bounded ownership and unknown ancestry visible during
   classification. Mutation guards and acknowledgements still govern resolution.
4. Hidden automatic requests also block interrupted recovery. V2 owns durable recovery: an empty
   process-local active list cannot disprove a durable claim. Never automatically resubmit a V2
   continuation. Preserve admission for explicit sends and V1 elected-owner continuation.
   See [restart continuity](restart-recovery.md).
5. Publish initialization, then refresh optional compatibility/provider-auth details, workspace
   overview statuses, MCP/LSP status and recycle bin. Log background failures without failing
   the connection or restoring the loader.

### Catalog concurrency and retries

Share applicable session, routing and question reads. A next-page request waits for current
session loads and drops on workspace change. Events such as `integration.updated` and
`models-dev.refreshed` can supersede agent/provider loads. Publish nothing from superseded
loads. Let waiters inherit the newest outcome without new requests. Propagate its errors.
Only a workspace change breaks that chain.

- Retry exact V2 `503 Location plugins did not finish activating` at 500 ms intervals within
  60 seconds total. Retain loaded agents and commands while waiting on providers. Show the wait
  in the loader. On expiry retain the original 503 and offer initialization retry. Other failures
  have two attempts. Bound each provider attempt to ten cancellable seconds. Workspace changes
  cancel prior owners. Never apply aborted or superseded results or leak waiting state.
- Only after that 503 may startup inspect current-location plugin and MCP failures. Allow one
  second on the host without gating readiness. Show bounded names and failure/timeout categories
  only. Never show raw stderr, arguments, remote URLs or credentials. Inventory reports status,
  not setup timing or which plugin is waiting. An MCP timeout cannot establish the cause.
- V2 can return no agents, then built-ins, then configured agents. Config additions alone could
  show Ask without Build. Retry an empty native list up to four times 200 ms apart, cancellable
  and within the two-second Ask check. Treat a new chat's selection as provisional if its default
  is missing. A later catalog can replace only provisional choices. Even selecting the currently
  shown agent counts as a user choice.
- Initialize provider history from `hadConnectedProviders()`, including prior windows. If providers
  were present, confirm an empty catalog with up to three reads total, 1,500 ms apart while current.
  Skip this wait without prior providers. Once an empty catalog applies, skip it in that window
  until providers return.

### View restoration and bounded reads

Persist sidebar session, list and new-session views indefinitely by normalized workspace-folder
path. Restore only sessions still in the fresh catalog, preferring the current directory.
Keep editor tabs' private unscoped serializer state. Let VS Code restore visibility and
maximization; never toggle or reset workbench layout at startup.

For a restored worktree's `404 Location not found` during activation, lookup or transcript load,
retain the catalog entry, explain folder recovery and open the picker. Never show empty history.
Distinguish a missing session from a missing directory. Other history load failures block
initialization and offer retry.

| Work | Bound and fallback |
| --- | --- |
| Startup MCP reconciliation | Start without awaiting (`waitForMcpSync: false`). Ordinary selection still waits. Reconcile before sends and interrupted continuation. |
| Optional default model | One cancellable second, no retry or late overwrite. |
| Native todos | One cancellable second; fall back to message-derived todos. Selection reset and native events invalidate older successes and failures. |
| Transcript reveal | Start V2 goal, unknown model quota and, for saved reading positions, question lookup alongside messages. Bound each extra wait after messages to one second in parallel. A waiting question takes precedence over saved position. Share goal work with its row. Recheck the loaded model, join matching provider polling and skip known quotas. Failures don't fail selection. Preserve required startup snapshots. |
| V2 generation timing | Two seconds including annotations, admission and durable log. Never gate projection on queued writes or apply expired reads. Caller cancellation still rejects history. |
| Provider quota refresh | Twelve seconds total including catalogs and credentials. Combine cancellation with Codex HTTP deadlines. On expiry abandon only this cached snapshot for retry; late results cannot overwrite fallback. |
| Commit-message preparation | Bound separately from generation. Run Git history and server preparation concurrently, reuse model selection on one-shot fallback to a helper session, and report preparation timeout as connection failure. |

## Recovery and security invariants

- Check connection generation before and after each await. Retry only transient unhealthy/network
  failures up to three webview attempts 500 ms apart. Never retry consent, identity, authentication
  or unsupported-version failures. Report connection, startup data or restoration phase. Retry
  initialization without restarting a healthy server. Clear only startup-prefixed errors on success.
- Preserve Windows drive-letter normalization and V2 workspace authorization. Project unscoped
  server session reads locally. Never replace local summaries with one request per session.
- Allow two seconds of read-only preparation per pre-send Ask-agent or stream-timeout repair,
  plus two seconds for stream-timeout reload verification. Check cancellation before mutations.
  Never race config writes, ownership acquisition, reload or restart against optional deadlines.
- Keep global busy and attention checks fail-closed, including inaccessible loaded Windows/UNC
  locations. V2 restart checks use loaded locations instead of statting historical paths. Global
  activity and observed attention still block historical paths. Path errors never prove resolution
  or a safe restart.
- Managed V2 defaults web search to `random` only absent explicit and saved preferences. Check
  `websearch:provider` in a two-second read-only SQLite worker. Never create or migrate the DB.
  Preserve OpenCode's selection flow on inspection failure. Before global config reload recheck
  the temporary fallback with stream-timeout maintenance's private lease, process identity,
  config owner and atomic write guards. Never edit attached or foreign config.
- Request `includeActiveAgentCount: false` for status-bar version and provider ownership.
  Directory-scoped V2 shell inventory can boot historical watchers, plugins and MCPs. Reserve
  full counts for explicit About/diagnostics. Keep restart safety checks independent.

## Regression checklist for agents

Run standard lint, format, typecheck and suggestion checks plus:

```sh
npm run test -- src/extension/open-code-process.test.ts src/extension/open-code-transport.test.ts src/extension/server.test.ts src/extension/server-connection-admission.test.ts src/extension/process-inspection.test.ts src/webview/hooks/connection-bootstrap.test.ts src/webview/hooks/session-selection.test.ts src/webview/hooks/session-send.test.ts
npm run test:e2e -- e2e/tests/server-status.spec.ts e2e/tests/mcp.spec.ts e2e/tests/reload-persistence.spec.ts e2e/tests/busy.spec.ts
```

- Cover a hung vault with valid private credentials, matching credentialless restoration,
  timeout fallback, endpoint memory and URL reset, authentication rejection, cancellation,
  bounded retries, stale generations, hung optional loads, essential gates, unrelated error
  preservation and MCP sync at send. Assert zero protected requests on fresh admission failure
  and continued service after inconclusive background inspection.
- Time registration, credentials, health, account admission, SSE, essential bootstrap, status,
  restored history and optional refresh separately. Record cold/warm results and Node/VS Code
  versions. Use read-only health or disposable microbenchmarks. A summary log cannot establish
  UI readiness. Measure before blaming antivirus.
- Retain redacted host `startup-phase` timings with attempt and generation IDs, platform,
  architecture and runtime version. Log renderer phases on their own clock.
  `varro.transcript.hydration-start`, `varro.transcript.ready` and `varro.transcript.hydration`
  observe the existing positioning hold. Don't shorten it or infer OS paint from these entries.
- Follow [AI verification](ai-test-workflow.md) with isolated editors and databases. Never restart
  production, mutate existing sessions or change security settings to benchmark. Require native
  visual checks; host-only timings cannot pass editor performance. On Windows Vitest fork startup
  failure, a bounded `--pool=threads --maxWorkers=1` retry is acceptable. Report recovery and
  remaining failures.
