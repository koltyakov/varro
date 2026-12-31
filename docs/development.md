# Development Guide

This document covers source setup, packaging, and debugging for the Varro VS Code extension.

## Prerequisites

- [Node.js](https://nodejs.org/) 22.22.2+ on Node 22, or Node 24.15.0+
- [VS Code](https://code.visualstudio.com/) 1.107 or newer
- [OpenCode v2 CLI](https://opencode.ai/v2/docs/) 2.0.6+ recommended, or v1 1.17.0+

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
```

This npm command is for macOS, Linux, or WSL. On native Windows, use the standalone CLI from the v2 install page. For v1 development, use `npm install -g --allow-scripts=opencode-ai opencode-ai`. Both current packages install `opencode`; use separate installation directories and `varro.server.command` paths when testing both. See [choosing and updating OpenCode](usage.md#choose-and-update-opencode).

## OpenCode source checkout

OpenCode sources are expected at `../opencode`, alongside the Varro repository.
Paths and commands below are relative to the Varro root.

If the sibling checkout is missing, clone it:

```sh
git clone https://github.com/anomalyco/opencode.git ../opencode
```

Use this checkout for upstream source inspection, [version-bump reviews](opencode-version-bumps.md),
native-form validation, and AI edit scenarios. AI edit scenarios must follow the
[fixture safety contract](ai-fuzzy-verification.md#repository-fixture-safety) and leave the checkout clean.

## Install Dependencies

Volta and CI use the Node and npm versions pinned in `package.json`. npm 12 blocks Git dependencies
and dependency install scripts by default. `.npmrc` allows direct Git dependencies for the lint
plugin, and `allowScripts` in `package.json` approves the locked build-tool scripts. After dependency
updates, use `npm install-scripts ls` to review blocked scripts before approving their new versions.

```sh
npm install
```

If you plan to run e2e tests locally for the first time, install the Playwright browser bundle once:

```sh
npx playwright install
```

## Validate The Project

For a quick contributor sanity check:

```sh
npm run lint:check
npm run typecheck
npm run test
```

`npm run typecheck` runs `tsc -p tsconfig.json`, which checks every TypeScript source, test, E2E harness, and root tooling configuration file, then `tsc -p tsconfig.scripts.json`, which checks the `scripts/**/*.mjs` tooling scripts.

While iterating, run the narrowest relevant command for the area you changed. Useful targeted commands include:

- `npm run test -- src/webview/components/ChatInput.test.ts`
- `npm run test -- src/shared/ralph-runner-core.test.ts`
- `npm run test -- src/webview/components/ChatInput.test.ts -t "runs a typed slash command with args on Enter"`
- `npm run test:e2e -- e2e/tests/layout.spec.ts`

Vitest runs most extension and shared tests in Node without loading jsdom. Webview tests, About-page
and command DOM tests, the v2 adapter/UI integration test, the host/webview attention contract, and
two legacy filesystem-mock fixtures retain jsdom and the browser setup. Native Windows process
inspection runs after the other projects so PowerShell startup does not compete with unit workers.
Both CI jobs keep all tests, and Linux keeps the full-project coverage thresholds.

### Test runs

Unit, script, coverage, and E2E commands execute tests on every invocation; successful test results
are not cached. `npm test` runs unit and Node script tests, `npm run test:scripts:browser` runs browser
script tests, and `npm run test:coverage` runs the full unit suite with coverage thresholds.
`npm test` and `npm run test:scripts` share a four-file concurrency limit for Node script tests,
whose fixtures spawn additional processes. This leaves startup headroom without relaxing test
timeouts. On a busy machine, lower it with `npm run test:scripts -- --test-concurrency=2`.
Linux jobs in the main CI workflow are pinned to `ubuntu-24.04` to avoid automatic `ubuntu-latest` image migrations; the OpenCode compatibility workflow still uses `ubuntu-latest`.
CI runs these suites fresh and caches only npm dependency downloads. E2E duration history is saved
as an artifact, not as cached test results. Its pinned Playwright container
already includes Chromium, so CI skips the browser install hook and runs E2E across four shards.

The Playwright suite is browser-level webview E2E coverage. It runs the real Solid webview in Chromium through `e2e/harness/index.html`, while the harness mocks the VS Code message bridge and the OpenCode/Varro request and event boundary. It does not launch VS Code, an extension host, or a real OpenCode CLI/server.

Specs that import `test` from `e2e/host/fixture.ts` run the production extension host instead of that mock. It is bundled for each worker, replaces only the VS Code API, and talks over HTTP to a simulated OpenCode V1 server that can drop, delay, or lose the reply to a request. Use it when the behavior under test is in the host, as in `session-rule-replacement.spec.ts`.

Local E2E runs use half the available CPU cores, capped at four workers to leave room for frame-sensitive browser checks. Override this with `npm run test:e2e -- --workers=2` on a busy machine. Playback and diagnostics default to one worker. CI splits the suite across four jobs with two workers each.

Each spec file belongs to exactly one shard, including all of its parameterized cases and projects.
Shards balance estimated total duration using the latest successful CI run on the current
branch, falling back to the default branch. All four jobs use the same timing artifact. The planner
sums each file's test durations and assigns the longest files first to the shard with the lowest
estimated duration; new tests use the average known duration. Without valid history, file weights
use test counts. A large spec file can limit how evenly the four jobs balance.
Timings include retry attempts and identify tests by project, file and full title, not line number.
Every test still runs fresh. Actual job times can differ because of retries, hooks and runner load.
Locally, `npm run test:e2e -- --shard=1/4` uses the same planner; optional history belongs at
`tmp/e2e-sharding/history/timings.json`. Every shard prints its owned files and test counts. CI uploads
its assignment JSON and exact test list alongside its timing report; merging reports rejects files
that appear in multiple shards. These files stay in `tmp/e2e-sharding/`, outside Playwright's cleaned
output directory.

For shorter feedback loops, select a spec as above, filter test names with `npm run test:e2e -- --grep "composer"`, or rerun failures with `npm run test:e2e -- --last-failed`. Standard and raster E2E runs use port 4174 when available and automatically select a free port when it is occupied. Runs on a port other than 4174 write artifacts to `tmp/playwright-<port>/` so concurrent runs do not delete each other's traces. To require a specific port, set `VARRO_E2E_PORT`, for example `VARRO_E2E_PORT=4184 npm run test:e2e` in macOS/Linux shells. Playback keeps its existing-server behavior.

The normal E2E suite excludes `e2e/tests/diagnostics/`. Run those investigations explicitly with
`npm run test:e2e:diagnostics`; their evidence stays in `tmp/playwright-diagnostics/`. For the local
captured-transcript replay, use `npm run test:e2e:diagnostics -- scroll-reported.spec.ts`. It reads
`tmp/scroll-reported-messages.json` and skips when that capture is absent. The strict application
raster check remains separately available through `npm run test:e2e:raster`.

Repeated streaming bottom-follow assertions use shorter polling intervals without changing their
timeouts, pixel tolerances, frame waits, or chunk counts. Long-history traversal and repeated
tool-exit regressions still run in full in the normal suite.

For first-run and recovery checks in a disposable real Extension Host, run `npm run test:vscode-sandbox`. See [Onboarding Verification](onboarding-verification.md) for the scenario matrix and manual non-happy-path checks.

For message-list scrolling, pagination, sticky prompts, row measurement, attachments, or inline
editing, read [Message List Virtualization](message-list-virtualization.md) before making changes.
That guide defines the required invariants and exact-data debugging workflow for this coupled area.

For performance work, read [Performance Principles](performance.md). It covers measurement, baseline
comparisons, animation and reactivity costs, webview transport, CSS build targets, and bundle checks.

Before packaging or publishing, a fuller verification sweep is:

```sh
npm run fmt
npm run lint
npm run typecheck
npm run test
npm run test:e2e
```

Use `npm run vscode:install` when you specifically want to package and install the VSIX into your local VS Code. The helper removes old Varro VSIX files, packages the current version, and passes its exact filename to the VS Code CLI on macOS, Linux, and Windows. Run `npm run vscode:install -- --dry-run` to inspect those operations without changing files or invoking the build or VS Code.

The default target is `code` only. `VARRO_VSCODE_CLI` can select another CLI or an executable path.
To install into multiple editors explicitly, use `npm run vscode:install -- --target code --target codium`.
Repeat `--target` for each editor; quote executable paths containing spaces. Explicit targets override
`VARRO_VSCODE_CLI`. The helper packages once, attempts every requested target, and reports failures
with a nonzero exit status. It never discovers or installs into other editors automatically.
Every target receives `--force`, including the default `code` target. Passing `--force` to this helper
explicitly is also accepted, but is not required.

## Build

```sh
npm run build
```

This produces:

- `dist/extension/extension.js` for the extension host bundle
- `dist/webview/webview.mjs`, `dist/webview/webview.css`, and lazy chunks for the sidebar UI

The webview build groups Mermaid helpers into one shared chunk and loads each diagram
renderer on demand. A build regression test checks the VSCE JavaScript file budget and
verifies that diagram helpers and Mermaid stay out of the initial import graph. VSIX packaging
uses the `package.json` file allowlist; do not add a `.vscodeignore` alongside it.

## Load The Extension

There are two common ways to run the extension locally.

### Option A: Install A VSIX

Package the extension:

```sh
npm run package
```

This produces `varro-*.vsix` in the project root. Publish this VSIX with `vsce publish --packagePath`
and the exact filename. GitHub displays `assets/mindmap.svg` directly. The Marketplace
restricts embedded SVGs, so the packaging script links a PNG preview to the animation in the
staged README. Refresh `assets/mindmap.png` with reduced motion enabled after editing
the SVG. Both files must be on `main` before publishing because the Marketplace loads them from GitHub.

To install manually, pass the exact generated VSIX path to `code --install-extension`. Do not use a wildcard, because Windows command shells do not expand it consistently.

You can also install it from the VS Code UI through **Extensions** -> `...` -> **Install from VSIX...**.

There is also a convenience script for this flow:

```sh
npm run vscode:install
```

The script requires the `code` CLI on `PATH`. Set `VARRO_VSCODE_CLI` to another executable or command shim, such as `code-insiders`, when needed.

After installation, reload the window:

- Command Palette -> **Developer: Reload Window**

### Option B: Run In An Extension Development Host

1. Open this repository in VS Code.
2. Press `F5`.
3. If prompted, select **VS Code Extension Development**.
4. A new Extension Development Host window opens with the extension loaded.

To rebuild while developing and open the webview preview:

```sh
npm run dev
```

This uses `npx concurrently` to start the extension watcher, the webview bundle watcher, and `preview.html` in Vite so you can inspect style changes immediately in the browser. If you prefer not to use `npx concurrently`, start `npm run watch:extension`, `npm run watch:webview`, and `npm run preview:webview` in separate terminals.

Reload the Extension Development Host window after extension changes.

If you only want the standalone browser preview:

```sh
npm run preview:webview
```

This serves the existing `preview.html`, which proxies to your local OpenCode server and hot-reloads the webview source via Vite.

## Runtime Overview

Varro has three layers:

1. VS Code extension host code in `src/extension/`
2. Shared protocol and context helpers in `src/shared/`
3. Solid-based webview UI in `src/webview/`

At activation time, `src/extension/extension.ts`:

- Reads `varro.*` configuration
- Creates `OpenCodeServer`
- Creates `ContextProvider`
- Creates and registers `SidebarProvider`
- Registers commands

The OpenCode server itself is not started at activation. `WebviewSession` and request handlers call `SidebarProviderRuntime.ensureServerStarted()` only when the UI needs it, which either attaches to an already running server or spawns `opencode serve`.

See [architecture.md](architecture.md) for a deeper component-by-component breakdown.

## Extension Host Responsibilities

### `OpenCodeServer`

`src/extension/server.ts` orchestrates the bridge to the local OpenCode HTTP server. Process, update, and port behavior lives in `open-code-process.ts`; REST and SSE transport lives in `open-code-transport.ts`; and `server-lifecycle.ts` coordinates lifecycle state.

- Detects the API through v2 `/api/info` or `/api/status`, or v1 `/global/health`, before spawning anything
- Starts `opencode serve --service --port <port>` for v2, or `opencode serve --port <port>` for v1, only when Varro first needs the server and auto-start is enabled
- Scopes workspace-sensitive requests and filters deliberately unscoped responses
- Opens an SSE connection to v2 `/api/event` or v1 `/global/event` and normalizes events for workspace-scoped endpoints
- Reconnects the event stream with backoff
- Restarts the child process a limited number of times if it exits unexpectedly

Important behavior:

- The extension-host adapters normalize v1 and v2 into Varro's shared contracts. V2 uses authenticated requests and location-scoped APIs; the directory query/header behavior below describes the v1 transport. See [OpenCode v1 and v2 support](opencode-v2-support.md).

- Workspace-sensitive non-global requests carry both a `directory` query param and `x-opencode-directory` header. Global paths omit the `directory` query param; health and `/global/event` are explicitly unscoped, while generic global REST calls can still carry the directory header. Session status and most session-child routes are deliberately unscoped; Windows leaves additional session reads unscoped to avoid path casing and separator regressions. Aggregate session lists, statuses, permissions, and questions are filtered locally to the active workspace. Direct session-child routes remain ID-addressed and are normally reached through IDs from filtered session state.
- If the spawned server reports that an automatically selected port is already in use, Varro retries a bounded number of times on another random port in the dynamic range (49152-65535). An explicit `varro.server.port` never changes after a collision.
- If the SSE stream drops while REST is still available, Varro keeps the chat usable and reports the event stream as degraded.
- A background maintenance loop checks the installed OpenCode CLI version, can suggest `opencode upgrade`, and can restart a Varro-managed server when the CLI is newer and no sessions are active.

### `ContextProvider`

`src/extension/context-provider.ts` tracks live VS Code context.

- Current workspace folder
- Active file path and language
- Active text selection
- Up to 20 diagnostics from the active editor
- Terminal selection captured via the terminal copy command

Terminal selection capture preserves the clipboard by restoring the previous clipboard contents after reading the terminal selection.

It debounces editor and diagnostics updates before posting them to the webview.

### `SidebarProvider`

`src/extension/sidebar-provider.ts` owns the webview lifecycle and message bridge.

- Composes the webview session, bridge, message router, REST proxy, server-event bridge, Ralph host, and focused file/session/provider services
- Owns host services for commit messages, usage reports, queued-message persistence, provider-file observation and revalidation, session diffs, long tool output, and fallback session titles
- Delegates loading and lifecycle recovery to `WebviewSession`
- Routes validated webview messages through `MessageRouter` and `sidebar-provider-actions.ts`
- Proxies OpenCode and local `/varro/*` calls through `RestProxy`
- Forwards workspace-scoped server events through `ServerEventBridge`
- Tracks session attention through `SessionStateManager` for notifications and the status bar

It also exposes the Varro extension-host API namespace, `/varro/*`. `VARRO_API_ENDPOINTS` and `VarroSessionEndpointAction` in `src/shared/protocol.ts` are the canonical inventory; representative routes include:

- `GET /varro/provider-limit`
- `POST /varro/plan/open`
- `GET /varro/opencode-config`
- `POST /varro/opencode-config/model-routing`
- `GET /varro/workspace-file`
- `GET /varro/workspace-file/pick`
- `GET /varro/workspace-path/resolve`
- `POST /varro/permission/judge`
- `GET /varro/permission/judge/model`
- `GET /varro/session/:sessionID/diff-summary`
- `GET /varro/session/:sessionID/step-files`
- `POST /varro/session/:sessionID/pin`
- `POST /varro/session/:sessionID/rename-if-untitled`
- `POST /varro/session/:sessionID/activate`
- `DELETE /varro/session/:sessionID/delete`
- `GET /varro/session-trash`
- `POST /varro/session-trash/:rootID/restore`
- `DELETE /varro/session-trash/:rootID/delete`
- `DELETE /varro/session-trash`

Other endpoint groups cover images, prompt completion, model pricing, startup diagnostics, OpenCode config permissions and provider disabling, MCP config, skill deletion, permission allow scopes, decision providers, citations, workspace problems, and session transfers. See [architecture.md](architecture.md#srcextensionsidebar-providerts) for the full grouping.

Those paths share the same `api/request` bridge as OpenCode REST calls, but the extension host resolves them locally instead of forwarding them to OpenCode.

Commit-message generation is invoked by a VS Code command. Usage reports, opening a session in the OpenCode TUI, and read-only tool-output documents use dedicated bridge messages rather than `/varro/*` routes.

This is also the architecture boundary: the extension host acts as transport plus local `/varro/*` services, while the webview computes higher-level UI state from raw `server/event` traffic and follow-up `/varro/*` reads when needed.

Drag and drop also has a fallback path for environments that do not expose local file paths. In that case, the webview sends file bytes and the extension writes them to a temporary `varro-drops` directory before attaching them as context.

### `commands.ts`

`src/extension/commands.ts` registers the VS Code command surface.

- Focus the Varro view and composer
- Handle status-bar navigation to sessions that need attention
- Start a new session, a chat editor, a compact chat window, or a terminal editor
- Search, move to the previous session, or move to the next session, and step back or forward through session history
- Abort the active session
- Restart the OpenCode server
- Open Varro settings, skill and MCP settings, or the global OpenCode config, and show or hide file diffs
- Open usage stats or export all-time usage to CSV
- Delete old OpenCode sessions or compact the OpenCode database
- Open About details, GitHub, output, Source Control, or global/project `AGENTS.md`
- Generate or cancel a commit message from staged changes, or walk through changes
- Add Explorer files, editor selections, terminal selections, or problems to context
- Copy link text, links, or file paths from webview context menus

The selection-oriented `varro.chat.explainSelection`, `varro.chat.reviewSelection`, and `varro.chat.improveSelection` handlers are registered for programmatic use but are not contributed to the Command Palette or editor menus.

## Webview Responsibilities

### State And Connection

`src/webview/lib/app-state.ts` owns client-side app state. `src/webview/lib/state.ts` is its compatibility barrel, and focused facades under `src/webview/lib/stores/` group operations for runtime consumers. The central state includes:

- Sessions and active session
- Messages, tool parts, todos, diffs, permissions, and questions
- Selected model, agent, reasoning variant, and MCP set
- Dropped files, pasted images, native PDFs, terminal selection, and attached diagnostics
- Workspace-scoped permission mode preferences plus global model visibility, pin, ordering, variant, and local display-name preferences
- Current-document context toggles and skipped plan-session markers
- Pending attention session IDs and interrupted session IDs from the extension host
- Queued messages and the unsent composer text draft

Browser preferences, composer text, and explicit file or folder draft attachments use `BrowserPersistence`, which reads VS Code webview state first and mirrors values to `localStorage`. Queued-message snapshots are stored separately in extension-host workspace state so file, image, PDF, terminal, and diagnostic attachment data survives webview and window reloads.

`src/webview/hooks/useOpenCode.ts` is the stable public API. Runtime composition lives in `src/webview/hooks/runtime/open-code-runtime-instance.ts`, with focused operations and effects under `src/webview/hooks/session/`.

Permission handling is governed by the lifecycle, inheritance, timeout, and visibility invariants in [Permission Lifecycle And Safety](permission-lifecycle.md). Read that contract before changing permission rules, automatic judging, pending snapshots, or child-session approvals.

- Initializes the UI once the server reports `running`
- Loads sessions, agents, providers, provider authentication methods, MCP status, and questions
- Subscribes to extension messages and OpenCode server events
- Builds prompt parts before sending messages
- Keeps session state in sync during streaming, compaction, follow-up actions, usage-limit retries, and permission mode changes
- Recovers interrupted sessions after a server restart or extension reload when they are safe to continue
- Synchronizes per-session MCP selection with OpenCode connect and disconnect calls
- Opens saved plan documents and supports plan-to-build handoff flows

### Message Transport

- `src/shared/protocol.ts` defines extension-to-webview and webview-to-extension messages.
- `src/webview/lib/bridge.ts` wraps `postMessage` and API request/response correlation.
- `src/webview/lib/client.ts` exposes typed helpers for OpenCode endpoints such as `/session`, `/agent`, `/config/providers`, `/provider`, `/provider/auth`, provider OAuth, `/auth/:providerID`, `/question`, `/mcp`, and Varro pseudo-endpoints.

Provider credentials are submitted from the webview directly through the existing `api/request` proxy to OpenCode. `ProviderConnectionDialog` supports API-key and OAuth methods advertised by OpenCode, while `ProviderDisconnectionDialog` removes saved credentials. Terminal login and logout remain fallback paths. On a successful embedded authentication change, the webview sends `providers/auth-changed` so `ProviderFileRefreshController` can coalesce the auth-file event and restart a managed server after sustained idle. The process restart is required for providers such as Amazon Bedrock that copy saved credentials into process environment state. Configuration-only changes continue to use deferred instance invalidation.

## Context Semantics

Explicit context files are represented by `DroppedFile` in `src/shared/protocol.ts`.

- Files can optionally include line ranges.
- Directories never carry line ranges.
- Repeated attachments are merged by `src/shared/context-files.ts`.
- Overlapping line ranges are normalized and compacted.

When sending a prompt, the webview builds message parts in roughly this order:

1. User text
2. Skill references named in the text
3. Host-extension contexts
4. Database context, unsaved editor text, or the active file or active selection reference, when current-document context is enabled for the session and no host-extension context replaces the document
5. Automatic editor problems, when problems context is enabled
6. Terminal selection block
7. Explicitly attached diagnostics and inline problem references, when problems context is enabled
8. Explicit files and folders, clipboard images, and native PDFs in their attachment order, subject to model capabilities. Unsupported or unknown PDF input blocks sending without a file-reference fallback; V2 verifies the native model catalog before admission. See [PDF compatibility](pdf-compatibility.md).

## Session Behavior

The webview filters sessions to the current workspace path. This matters when the same OpenCode instance serves multiple projects.

While a session is running:

- follow-ups are queued instead of being sent immediately, including any files, images, or terminal selection attached to the queued message
- `Ctrl+Enter` or `Cmd+Enter` sends a steering message with `noReply`
- queued prompts are dispatched automatically once their session becomes idle, including background sessions
- queued prompts can be reordered, paused, edited, removed, retried, or sent immediately as steering messages
- queue snapshots are persisted through the extension host in workspace state; synchronous browser storage excludes image-bearing entries to avoid blocking on large data URLs

The session UI also distinguishes running, attention-needed, failed, completed, and plan-ready states. On larger layouts, the session list can stay pinned beside the main chat pane.

Session message history is paged in 200-message windows. Opening a session loads the newest page; reaching the top prepends the next page while preserving the visible scroll anchor. During a turn, a new model step and a status poll on a healthy event stream load only the newest 10 messages. If the first of them isn't loaded yet, the whole window follows, so a gap can't stay open. See [Message List Virtualization](message-list-virtualization.md) for the identity and scroll invariants around this flow.

## Provider Limits

Varro exposes `/varro/provider-limit` under the `/varro/*` extension-host API namespace.

The service and adapters in `src/extension/provider-limits/` try these sources in order:

1. Enabled provider-limit adapters, including direct provider or local metadata probes for supported providers
2. Provider or model metadata already returned by OpenCode
3. `/experimental/console` metadata from OpenCode

Results are cached briefly in the extension host before being shown in the composer toolbar.

Adapters may read OpenCode and provider-specific local credentials, inspect local provider metadata, and make authenticated quota requests. The Anthropic adapter can refresh and atomically update `~/.claude/.credentials.json` when credentials from that file are rejected. Commit-message generation, dictation cleanup, command descriptions, chat title fallback and the auto-approve judge can also make a one-off OpenAI quota lookup for GPT Luna Fast eligibility when neither their VS Code model setting nor a valid `small_model` is configured and an OpenAI GPT Luna Fast model is available. See [Provider-Limit Polling And Credentials](usage.md#provider-limit-polling-and-credentials) for the user-facing disclosure.

## MCP And Plan Flows

Varro can manage MCP connectivity per session.

- The webview loads MCP status from OpenCode on startup.
- The MCP picker stores the desired MCP set per session.
- `useOpenCode.ts` connects newly selected MCPs and disconnects removed ones, then refreshes status.

Plan responses have two extra flows in the UI.

- `Open plan` normalizes the markdown and writes it to the OpenCode plans directory before opening it in VS Code.
- `Implement the plan` switches into the build-oriented flow and continues from the plan instead of asking the plan agent to revise it.

## Debugging

### Extension Host

- Set breakpoints in `src/extension/*.ts`
- Extension-side logs are written to the parent VS Code window's Debug Console
- You can also use **Attach to Node Process** from the Command Palette if needed

### Webview

The chat UI runs inside a VS Code webview.

1. In the Extension Development Host window, open the Command Palette.
2. Run **Developer: Open Webview Developer Tools**.
3. Use DevTools to inspect the UI, view console logs, and debug the webview code.

The browser preview serves source through Vite, but the built webview has `sourcemap: false` and does not emit `dist/webview/webview.mjs.map`. Extension-host watch builds emit a source map; non-watch extension builds do not.

## Connect To An Existing OpenCode Server

By default, Varro selects and remembers an automatic loopback port. You can connect to an already running server instead.

Start OpenCode manually:

```sh
opencode serve --port 4096
```

Then configure these VS Code settings as needed:

- `varro.server.port` (set an integer from 1 through 65535 for a manually managed endpoint; leave it empty to select a port automatically)
- `varro.server.autoStart`
- `varro.server.command`

Varro checks v2 `/api/info` or `/api/status`, or v1 `/global/health`, at `http://127.0.0.1:<port>` to verify the server.

Automatic launches use random ports in the dynamic range with bounded collision retries. An explicit port never changes after a collision. The existing default lease remains the coordination key for automatic mode so legacy windows and rollback can discover its recorded actual port. See [server ownership](server-ownership.md) for migration and admission checks.

## Project Structure

```text
src/
  extension/          VS Code extension host code
    extension.ts      Activation entry point
    server.ts         OpenCode server orchestration and policy
    open-code-process.ts   CLI, process, port, and update behavior
    open-code-transport.ts REST and SSE transport
    server-lifecycle.ts    Lifecycle state coordination
    sidebar-provider.ts
    context-provider.ts
    commands.ts
    file-search-service.ts
    session-state-manager.ts
    logger.ts
    util/
  webview/            Sidebar chat UI
    components/       Solid UI components
    hooks/            OpenCode integration hook
    lib/              State, bridge, formatting, helpers
  shared/             Shared protocol types
docs/
  usage.md            End-user workflow guide
  development.md      Build, debug, and contributor guide
  architecture.md     Runtime architecture reference
```

## Scripts

| Command | Description |
| --- | --- |
| `npm run build` | Build extension and webview |
| `npm run build:extension` | Build the extension host bundle |
| `npm run build:webview` | Build the webview bundle |
| `npm run preview:webview` | Serve `preview.html` for standalone webview preview |
| `npm run watch:extension` | Watch and rebuild the extension host |
| `npm run watch:webview` | Watch and rebuild the webview |
| `npm run dev` | Run both watch tasks and open `preview.html` |
| `npm run lint` | Run oxlint with `--fix` across the repository |
| `npm run lint:check` | Run oxlint without fixing across the repository |
| `npm run fmt` | Format `src/` with oxfmt |
| `npm run fmt:check` | Check `src/` formatting with oxfmt without writing |
| `npm run test` | Run the Vitest suite and Node script tests through `scripts/run-tests.mjs` |
| `npm run test:scripts` | Run only the Node script tests under `scripts/` |
| `npm run test:scripts:browser` | Run the browser script tests in `scripts/browser/` |
| `npm run test:e2e` | Run the Playwright webview E2E suite |
| `npm run test:e2e:diagnostics` | Run opt-in browser diagnostics and save their evidence |
| `npm run test:e2e:raster` | Run strict application and static native wheel raster checks |
| `npm run test:vscode-sandbox` | Run onboarding scenarios in disposable VS Code Extension Hosts |
| `npm run test:coverage` | Run tests with coverage output |
| `npm run test:compatibility` | Test the declared OpenCode compatibility range with Docker |
| `npm run test:compatibility:adapters` | Install the declared v1 and v2 floor and tested CLI versions and run the adapter integration tests against them |
| `npm run test:compatibility:ui` | Build, then run the real-editor v2 chat check against `VARRO_OPENCODE_TEST_BINARY` |
| `npm run compatibility:discover` | Probe selected published OpenCode versions with Docker |
| `npm run typecheck` | Check all TypeScript source, test, E2E, tooling, and `scripts/**/*.mjs` code |
| `npm run typecheck:suggestions` | Fail on TypeScript editor suggestion diagnostics that `tsc` does not report |
| `npm run artifacts:prune` | Report or remove old regenerable run output under `artifacts/` |
| `npm run build:notifications:macos` | Rebuild the macOS notification helper archive and manifest on macOS |
| `npm run test:notifications:macos` | Run the macOS notification helper native tests; they skip on other platforms |
| `npm run package:vsix` | Create a VSIX from existing build output |
| `npm run package` | Build and create a VSIX package |
| `npm run vscode:install` | Package and install the VSIX into local VS Code |

The OpenCode compatibility commands require a running Docker daemon. See the [compatibility harness guide](../scripts/opencode-compatibility/README.md) for floor checks, release discovery, and report behavior.

AI-driven verification runners, such as the AI/fuzzy, streaming, playback, and native paint controllers, have no npm aliases. Their guides ([AI test workflow](ai-test-workflow.md), [AI/fuzzy verification](ai-fuzzy-verification.md), [streaming verification](ai-streaming-verification.md), and [native paint regressions](native-paint-regressions.md)) invoke the `node scripts/...` commands directly.
