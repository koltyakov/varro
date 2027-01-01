# OpenCode v1 and v2 support

Varro supports v1 from 1.17.0 and v2 from 2.0.6 through automatic extension-host adapters.

V2 is recommended for new installations; v1 remains supported. See the [usage guide](usage.md#choose-and-update-opencode) for installation, version selection, updates, and configuration compatibility. Current packages both install `opencode`. Varro also recognizes older or custom `opencode2` installations and prefers that name during automatic discovery.

For an upgrade, follow [version bumps](opencode-version-bumps.md). Keep current behavior here.
Consult the [release reviews and original investigations](opencode-compatibility-history.md)
when tracing a regression to a particular build.

## Adapter boundaries

- Detect the CLI family to prepare a launch. Select the adapter per connection from the running
  server's verified identity and responses. A configured binary can differ from a reused listener.
  Check each family's support floor independently. Keep the `/api/status` fallback so versions
  predating `/api/info` can be identified without taking control of them.
- Keep credentials in the extension host, bound to the selected listener for probes, REST and SSE.
  When the port changes, verify that endpoint and its private record directly. Temporarily restoring
  the old port during background checks can break concurrent SSE startup. Preserve the overlap
  regression and the distinction between [connecting and controlling a server](server-ownership.md).
- Normalize records and events before session state, batching or rendering. Use explicit capabilities
  for missing features. Unknown durable step events, including `session.step.first-token`, must
  advance sequence tracking even when they produce no UI activity. Dropping the sequence triggers
  false missed-event recovery.
- History can show text before the corresponding stream event arrives. Track the stream's position
  within each displayed part. Skip only the overlap so that later intentional repetitions still append.
- For changed requests check [prompt admission and cancellation](prompt-delivery.md),
  [permission acknowledgement](permission-lifecycle.md) and [native forms](native-forms.md).
  Verify reconnect and reopened history as well as live events.

## Implementation and verification

- `src/extension/opencode-connection.ts` detects protocol families and removes startup credentials before logging, including credentials split across process-output chunks.
- `open-code-process.ts` retains credentials in the private ownership lease for window handoff and reads registered local service credentials. CLI update lookup and recovery commands select the matching package family.
- `open-code-transport.ts` authenticates health, REST, and SSE requests and selects the adapter from validated server responses.
- `opencode/v2/adapter.ts`, `opencode/v2/projection.ts`, and `opencode/v2/events.ts` translate requests, transcript records, catalogs, permissions, forms, and events into the existing Varro contracts.
- `opencode/v2/session-state.ts` persists Varro-owned metadata and legacy timestamp overrides under `~/Library/Application Support/Varro/opencode-v2/` on macOS, `%LOCALAPPDATA%\Varro\opencode-v2\` on Windows, and `$XDG_STATE_HOME/varro/opencode-v2/` (default `~/.local/state`) on Linux. When a legacy `$XDG_STATE_HOME/varro/opencode-v2/` directory exists at a different path, Varro links the new path to it and keeps using the existing files. Native metadata updates are available from 2.0.15, but Varro still uses local metadata annotations. Archive changes use the native API when the server advertises its archive field; older servers retain local archive annotations.
- Native v2 agent and permission configuration keys are preserved when Varro edits a file already using them. V1-format files retain their format.

Session-info statistics try the local SQLite database before fetching API histories.
For native v2 sessions, pause metadata comes from the same read-only snapshot and
Varro's local annotations, without a mandatory session-header API request. The
session catalog still comes from the API. `Varro: Show Output` reports each summary's
source and database fallback reasons, including missing paths, unsupported schemas,
worker errors/timeouts, and fork/revert histories that require API resolution.

Claude Code often edits files with shell commands, which no edit tool reports. File counts add the
transcript's step files for those commands: files that changed during a step and that one of its
commands names. Other files that changed during the step can belong to another chat, so they do not
count. Line counts compare the snapshots before the first such step and after the last one. Files
without a net change are left out, and without readable snapshots only the paths count.

Annotation updates and deletions share a per-session queue within each store instance. A failed
update does not block later deletion. Cancelled updates check their signal before reading, after
reading, and before replacing the annotation file, so cancellation while queued or preparing a write
does not commit that update.

When the server schema supports archiving, map a timestamp or `null` restore to `archived: true`
or `false` on the native session patch. Refresh the header on archive events without triggering
transcript activity. Native state wins even when a restored session has no archive timestamp.
Keep old annotations for older servers. Reading history never migrates archives or patches sessions.
Native `archived=true` lists only archived chats. Do not use it for a request that includes both
active and archived sessions.

`npm run test:compatibility:adapters` installs published binaries into isolated directories and tests the production adapters. The current tested versions are v1 `1.19.6` and v2 `2.7.0`, alongside the v1 `1.17.0` and v2 `2.0.6` support floors. The checks cover managed startup, credential recovery in a second window, restart, multi-window recovery after process exit, bootstrap, workspace path encoding, v2 configuration precedence and global reload, session updates, deterministic streamed model responses, actual fixture-only tool execution, message pagination, tail editing, helper generation, fork/revert, deletion, and native v2 permissions/forms. The generated report is `artifacts/opencode-adapters/verified.json`.

In published-server fixtures, wait up to five seconds for the effective agent rules before a raw
permission check, or the exact model in the base configuration catalog before stateless generation.
Visible configuration alone does not prove plugin readiness. Submit once. Preserve the explicit
model-unavailable fallback in [helper generation](helper-generation.md).

Fresh VS Code sandbox windows passed `v2-first-run` and the existing `healthy-first-run` scenario. These editor checks verify activation, ownership, health, and event-stream connection. `test:compatibility:ui` additionally exercises the actual composer, successful replies, pre-turn failures, HTTP 401 handling, recovery through a working provider, and reopening history. Full visual streaming performance remains a separate verification task.

V2 control records such as agent/model selection are excluded from the transcript while their selection context is preserved. A failed execution that never created an assistant turn gets a stable error row derived from the native failure record. Live errors retain the server's diagnostic message; reopened history without that live detail still shows the recorded failure. This prevents a provider authorization error from appearing as a silently unanswered prompt.

Run the v2 editor check after building:

```sh
VARRO_SANDBOX_V2_COMMAND=/absolute/path/to/opencode2 node scripts/vscode-sandbox/run.mjs v2-first-run
```

The editor profile is disposable, and its OpenCode database is isolated under `artifacts/ai-test-data/`.

The released v2 API has no session-sharing route or arbitrary single-message deletion. OpenCode has discontinued sharing across both families; Varro offers only local cleanup of existing v1 links. Varro implements inline-edit tail deletion through file-preserving staged revert and commit. V2 also has no LSP service. Metadata annotations are local to Varro; they are not synchronized to other OpenCode clients. Switching CLI families does not perform a data migration.

### Stopping background processes

On OpenCode 2.4.0 and later, **Stop process** checks shell ownership, finds the running
job with the same session and shell IDs, and calls `POST /api/experimental/job/{id}/cancel`.
This works for services too. It leaves other jobs and the session itself running.
OpenCode 2.5.1 can wake the agent with a `cancelled` shell result. Varro's session
instructions tell the agent to leave the process stopped unless the user asks otherwise.

Older servers, missing job routes (404), and shells without a running job use
`DELETE /api/shell/{id}`. This can produce a `Shell.NotFoundError` notice, which the
instructions also cover. Other job lookup or cancellation errors surface in the dialog.

For [whole-chat Stop](prompt-delivery.md#stop), interrupt first, cancel non-service work
including descendant jobs, then interrupt again after each cancellation pass.

### Background-job reconciliation

On v2.2.6+, status snapshots use `/api/experimental/job` for shell, subagent,
image and, where supported, Code Mode jobs. The server-wide list includes descendant-owned jobs; Varro loads
their native ancestry once per snapshot and scopes each owner and ancestor to
the requested workspace. Running jobs and completed/error results still awaiting
consumption keep idle sessions waiting. Cancelled jobs and shells marked as
services do not. Active model execution remains busy, not background-waiting.

Older or unidentified servers retain shell-based tracking. A missing job route
also falls back until reconnection or a version change; other errors surface
without clearing pending work. Snapshot ordering, live shell events, interruption,
reset, and the existing completion-handoff window remain guarded. This changes
status tracking only. Preserve the Code Mode notification handoff cases in
[background job tests](../src/extension/opencode/v2/background-jobs.test.ts).

### Code Mode and the Ask agent

On v2.7.0, Ask needs `execute` for URL reads via `fetch()` and the read-only `opencode_models`
catalog tool so the model sees Code Mode as available. Test a successful read alongside blocked
shell, file writes and OpenCode API calls in the same script. Auto approve treats `opencode_api`
and `opencode_session_*` as built-in actions. A broad `opencode_*` grant cannot bypass review.

### Configuration discovery and provider connection lifecycle

Project configuration reads now follow v2's documented discovery order through the filesystem
root, followed by `.opencode` files from farthest to nearest. When an inherited `.opencode`
config would override a direct local edit, Varro writes the override inside the workspace's
`.opencode` directory. New model-routing overrides retain the inherited native `agents` format.
V1 retains its existing Git-root discovery boundary. Released v2.0.5 and v2.0.10 fixtures verify
the ancestor and `.opencode` precedence described in the [v2 configuration guide](https://opencode.ai/v2/docs/config).

Startup Ask-agent detection now accepts both `agent` and native `agents` keys in the configuration
documents it reads. Provider dialogs also cancel pending authentication on unmount, reject duplicate
submissions, and prevent a cancelled request from re-enabling controls for a newer request.

Provider forms preserve visible scalar defaults and text placeholders. Boolean fields use Yes/No
choices; the adapter converts their answers and numeric answers from the dialog's strings into native
v2 values before evaluating hidden-field conditions. Both OAuth and API-key connections submit hidden
defaults. Invalid boolean, non-finite numeric, and fractional integer inputs fail before authentication
starts. Regression tests cover both connection paths, false and zero values, and default initialization
in the dialog.

OAuth authorization responses retain their attempt IDs through the dialog and completion request.
Pending attempts are checked against their provider and workspace, so overlapping connections in
separate chat views cannot complete or remove each other's attempts. Legacy callbacks without an
attempt ID are accepted only when there is one matching pending attempt.

OpenCode v2 saves every sign-in beside the earlier ones. When a provider has a recorded
authentication failure, the dialog sends `reauthenticate: true` and the adapter notes the active
credential before starting. After the new sign-in completes and becomes active, the adapter removes
that one credential through OpenCode, which also revokes it remotely where the provider supports it.
Cancelled or failed attempts, other saved accounts, environment connections, and shared identities
are left alone. A failed removal is logged and does not fail the sign-in. Without a recorded failure,
connecting again still adds an account.

Claude Agent signs in outside OpenCode with `claude auth login`. Saving that sign-in only makes
OpenCode start a check, so the adapter answers `authorize` with `pendingCheck: true` and the dialog
stays open on the `callback` request. The adapter polls until the active connection reports
`needs_auth`, whose message the dialog shows, or the provider lists a model again. It gives up after
65 seconds, which covers both 30-second phases of the server's check. Each retry saves a new sign-in,
because that is what starts another check, and replaces the one the dialog saved before. Servers
before 2.7.0 keep listing the models during the check, so there the dialog can still close before a
problem is reported.

Provider and MCP auth responses preserve the optional native `paste: true`
capability without changing automatic attempts into code-only attempts. Older servers omit the field
and keep their existing behavior. A pasted redirect URL travels unchanged through
the callback's `code` field; the server still validates it and attempt status still
acknowledges completion. With this capability, the provider dialog exposes a browser redirect-URL
input alongside automatic completion. Its submission-only callback acknowledges the paste without
polling or cancelling the native attempt, including after a rejected or aborted submission. The
original callback still owns completion and cancellation. MCP opens its fallback field with
redirect-URL wording; older responses retain the authorization-code wording.

Hidden provider fields retain their defaults and conditions in the dialog's form definition without
rendering controls. Visible fields can depend on those defaults, including conditional hidden fields.
Removing model-routing overrides from mixed-format files targets the original `small_model`, `agent`,
or `agents` property instead of inferring its location from unrelated native settings.

### Workspace path compatibility

Directory headers now use URI encoding, matching the published v1 SDK and the server's
header decoding. Raw Unicode and embedded newlines previously caused Fetch to reject the
request before it reached OpenCode. Encoding also preserves literal percent escapes in headers.

V1 additionally URI-decodes legacy directory queries after URL parsing. Varro protects literal
percent signs at the v1 transport boundary so a folder named `literal%2Fdirectory` does not
resolve to `literal/directory`. V2 location queries retain their normal URL encoding.
The released-server adapter tests cover exact workspace resolution for Japanese text, emoji,
and literal percent escapes. Unit tests also cover header construction with embedded newlines
and preservation of Windows separators and casing.

### Catalog, generation and account limits

Use the server's chat model catalog when authoritative. Do not restore excluded or non-chat
entries from configuration. Preserve custom providers and explicit exclusions on older servers.
Prefer `/api/experimental/generate/text` when advertised. Select the legacy route during
discovery only. Retrying a failed generation through an alias risks a second provider charge.

For Console and Go, request `/api/experimental/usage/limits` with the workspace directory and a
1 MiB limit before reading local credentials, including in attach-only mode. Only the generic
missing-route `404 Not found` permits a legacy fallback, subject to attach-only restrictions.
A missing location, signed-out workspace, malformed response or other failure must never switch
accounts. Keep Go allowances separate from Console budgets. Use the selected model's own spend,
zero if omitted, for per-model budgets. See the [limits service](../src/extension/provider-limits/service.ts).

### Auxiliary usage reporting

Usage reports and CSV exports now include native `session.usage.recorded.1`
records from the selected V2 session snapshot. `generate` covers side questions
and any cache warming from earlier Varro releases that remains in history; title
and compaction records are included separately. The event
timestamp controls date windows independently of the unchanged session update time.
Only the owning session's events contribute, without counting step events twice.

Default published V2 servers do not persist event rows. Reports also reconcile
native cumulative counters against messages and retained events. The remainder
is undated and has unknown source, model, and request count; it can include side
questions, warming, and other usage no longer represented in history. It appears
separately from dated windows and contributes to All time. CSV uses an unknown
day and `unrecorded` source. Cleanup preserves these reconciled counters too.

The backend records no provider/model identity for these events. Markdown labels
them Unattributed, and CSV keeps those identities unknown with separate source and
request-count columns. Prompt and assistant-duration totals do not increase.
Explicit cleanup archives auxiliary scalars separately from assistant records.
Ordinary reports and CSV reads never migrate live history or old archives.
API-only V2 reports read bounded finite logs, bypass timestamp-only usage caching,
and warn if auxiliary coverage cannot be read completely.
Malformed usage must block [archival and deletion](session-cleanup.md) if it would lose statistics.

### V2 minimum raised to 2.0.6

Global provider configuration refresh calls `POST /api/location/reload`, first
available in v2.0.6. V2.0.5 could not reload that configuration on an attached
server. The v1 minimum and both SDK/client versions are unchanged.

## Importing v1 conversations into v2

After switching from v1 to v2, the session list can still show conversations loaded from v1. Opening one of them loads it from v2. If v2 reports that the session was not found, Varro imports a copy automatically. The conversation must belong to an open workspace folder. Varro reads a consistent, read-only snapshot and imports a separate conversation titled `<original title> (v1 copy)`.

The copy receives new session and message IDs. Same-workspace child sessions and their references are copied together. Text, reasoning, completed tool results, model identities, and embedded image attachments are converted to v2 history. Original message records and session metadata are retained in import metadata, including v1-only parts. External attachment references remain references. Unfinished historical tools become interrupted results rather than active operations. Import does not execute recorded tools or start a model request; the user can send a new message after the copy opens. New copies use the destination server's permission defaults.

The source v1 sessions, timestamps, and messages remain unchanged. The importer uses `OPENCODE_DB` when configured, otherwise the standard local OpenCode database. Reads are bounded to 32 MiB, 100 sessions, 10,000 messages per session, and 100,000 parts per session. A failed multi-session import removes its successfully created copies and reports any cleanup failure.

Real VS Code verification on OpenCode 2.0.6 now covers creating and reopening conversations, full window reload, recycle/restore/permanent deletion, stale-catalog 404 recovery, importing a v1 parent and child, continuing the imported conversation, and reopening/reloading that copy. The fixture verifies that importing causes no provider requests and that original v1 rows remain identical. Run with:

```sh
VARRO_OPENCODE_TEST_BINARY=/absolute/path/to/opencode2 npm run test:compatibility:ui
```

V2 omits the legacy session `version` property; Varro supplies the protocol-family marker for its recycle-bin snapshots. Without that normalization, valid v2 sessions failed the snapshot validator and deletion misleadingly reported `404 Session not found`.
