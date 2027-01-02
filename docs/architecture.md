# Architecture Guide

This document maps the current Varro codebase to the runtime behavior of the extension. For setup,
tests and debugging, see the [development guide](development.md).

Varro has three layers: the VS Code extension host in `src/extension/`, shared protocol and context
helpers in `src/shared/`, and the Solid webview in `src/webview/`. Some areas have rules that the code
alone does not show. Read their guides before changing them:

| Area | Guide |
| --- | --- |
| Sending, queueing, steering, retries, Stop | [Prompt delivery](prompt-delivery.md) |
| Which window and view may act on a session | [Session ownership](session-ownership.md) |
| Permissions, questions, automatic approval | [Permission lifecycle](permission-lifecycle.md) |
| Transcript rendering and scrolling | [Message list virtualization](message-list-virtualization.md) |
| Starting, sharing and stopping the server | [Server ownership](server-ownership.md), [Windows startup](windows-startup.md) |
| Reconnects and restarts | [Restart continuity](restart-recovery.md) |
| Differences between OpenCode v1 and v2 | [OpenCode v1 and v2 support](opencode-v2-support.md) |
| Running the webview in another host | [Host extensions](host-extensions.md) |

## High-Level Flow

1. VS Code activates the extension from `src/extension/extension.ts`.
2. Activation constructs `OpenCodeServer`, `ContextProvider`, and the `SidebarProvider` composition root, then registers commands. It does not start OpenCode yet.
3. When a visible chat view resolves, the host starts connecting to OpenCode in parallel with view setup. `WebviewSession` shows a static loading document, restores host recovery state, and asks `SidebarProviderBridge` to render the final HTML with inline initial state and separate CSS/JS asset URIs.
4. `src/webview/index.tsx` mounts `AppRoot`; the runtime installs bridge listeners and sends `ready` to the extension host.
5. The host replays current context, config, status, recovery, and Ralph state. It ensures startup is underway.
6. Once the server is running, the webview loads sessions, agents, providers, MCP status, questions, and session statuses through the request bridge.
7. `RestProxy` handles allowed OpenCode and local `/varro/*` requests, while `ServerEventBridge` forwards workspace-scoped SSE events.
8. The webview stores transport data and derives higher-level running, attention-needed, failed, completed, and plan-ready UI states.
9. Interrupted sessions can resume after reload, while Ralph loops continue independently in the extension host.

`SidebarProviderRuntime.ensureServerStarted()` attaches to a running server or starts `opencode serve`.
Requests and commands that need the server can also trigger startup, even without a visible view.

## Dependency rules

Run `npm run check:architecture` when moving modules or adding imports. CI runs the same check.
`src/extension` and `src/webview` can each import `src/shared`, but cannot import each other.
Node and VS Code APIs belong in the host, and Solid belongs in the webview. Production modules
cannot import test code. Within the webview, `lib` cannot depend on `components`. For example,
`src/webview/lib/user-message-content.ts` parses messages for both rendering and search.

The check rejects static runtime cycles and reports cycles that require type-only imports
separately. Lazy imports still have to respect the runtime boundaries.

## Main Runtime Pieces

### Extension Host

#### `src/extension/extension.ts`

- Reads extension configuration from `varro.*`
- Instantiates `OpenCodeServer`, `ContextProvider`, and `SidebarProvider`
- Registers the webview view provider and VS Code commands
- Sets the `varro:activated` context key
- Does not start the OpenCode server; see [the startup flow](#high-level-flow)
- Moves released user-level values of renamed settings to their current keys through `migrateRenamedSettings()` in `renamed-settings.ts` before any setting is read; remote windows skip the move, and workspace values are read through fallbacks
- Registers a webview panel serializer for the `varro.editor` view type so editor-tab chats are restored after reload

#### `src/extension/commands.ts`

Registers the VS Code command surface that surrounds the chat UI.

- `varro.chat.focusInput` focuses the composer after revealing its saved location; VS Code owns the generated `varro.chat.focus` view command
- `SidebarProvider` mirrors webview focus into the `varro:chatFocused` and `varro:focusedChatSurface` context keys for keybindings
- `varro.chat.statusBarClick`
- `varro.chat.newSession`, `varro.chat.newEditor`, `varro.chat.newWindow`, and `varro.chat.newTerminalEditor`
- `varro.chat.searchSessions`
- `varro.chat.toggleDictation` posts `command/toggle-dictation` to the focused chat, or reveals the last focused one first
- `varro.chat.abort`, and `varro.session.stop` for hosts that stop a chat without an open view. The latter is not contributed to VS Code; see [Host extensions](host-extensions.md#stop-a-chat-without-a-view)
- `varro.chat.previousSession`
- `varro.chat.nextSession`
- `varro.chat.navigateBack` and `varro.chat.navigateForward` step through the sidebar's browser-style history of opened sessions
- `varro.chat.openSettings`, `varro.chat.openSkillSettings`, `varro.chat.openMcpSettings`, and `varro.chat.openOpenCodeConfig`
- `varro.chat.showFileDiffs` and `varro.chat.hideFileDiffs`
- `varro.chat.openStats` and `varro.chat.exportUsageCsv`
- `varro.chat.deleteOldSessions` and `varro.database.compact`
- `varro.server.restart` and `varro.server.forgetTrustedServers`
- `varro.about` and `varro.openGitHub`
- `varro.showOutput`
- `varro.openSourceControl`
- `varro.generateCommitMessage`, `varro.cancelCommitMessage`, and `varro.walkThroughChanges`
- `varro.agents.openGlobal`
- `varro.agents.initializeProject`
- `varro.chat.addToContext`
- `varro.chat.addSelectionToContext`
- `varro.chat.addTerminalSelectionToContext`
- `varro.chat.addProblemsToContext`, also offered as a quick fix when problems context is enabled
- `varro.chat.copyLinkText`, `varro.chat.copyLink`, and `varro.chat.copyPath` for webview context menus
- `varro.chat.explainSelection`, `varro.chat.reviewSelection`, and `varro.chat.improveSelection`, which are registered for programmatic use but not contributed to the Command Palette or menus

Chat and context commands route through `SidebarProvider` and `ContextProvider`; server, output, Source Control, About, and `AGENTS.md` actions use their corresponding extension-host services. `extension.ts` also registers `varro.test.openPath`, only for the `file-link-open` sandbox scenario.

#### `src/extension/server.ts`

- Orchestrates OpenCode startup, compatibility policy, restart safety, and workspace selection
- Checks for a running server through v2 `/api/info` or `/api/status`, or v1 `/global/health`, before it starts one
- Starts `opencode serve --service --port <port>` for v2, or `opencode serve --port <port>` for v1, only when auto-start is enabled
- Connects to the OpenCode event stream at v2 `/api/event` or v1 `/global/event` and routes detailed events to directory owners while projecting safe session catalog events across open workspace roots
- Emits `status` and `event` to the rest of the extension

`OpenCodeServer` holds the launch claim through registration, admission and startup cleanup.
The following modules in `src/extension` share that lifecycle:

- `open-code-process.ts` verifies registrations, credentials and ownership leases, and manages the CLI, ports and child processes. Connecting to a listener does not confer permission to stop it.
- `server-lifecycle.ts` tracks generations and cancellation for starts, restarts and disposal.
- `server-launch.ts` handles one prepared launch, including bounded health polling, ownership confirmation and cleanup. `server-output.ts` bounds logs and retains crash diagnostics per child.
- `server-recovery.ts` shares a restart result across waiting callers. It owns retry budgets, deferred exits during restart and background recovery. An uncertain stop blocks a new launch until verified.
- `server-compatibility.ts` checks the version floor and builds update guidance. `open-code-transport.ts` owns REST and SSE.

See [server ownership](server-ownership.md) and [Windows startup](windows-startup.md) before changing these paths.

For v2 servers, the transport delegates to `OpenCodeV2Adapter` in `opencode/v2/adapter.ts`, which maps Varro's existing request paths onto v2 routes. `opencode/v2/events.ts` translates v2 events into Varro's event vocabulary, `opencode/v2/projection.ts` maps v2 sessions, permissions, agents, models, and messages into shared contracts, `opencode/v2/session-state.ts` keeps Varro metadata and fallback state for servers without native archive support, and `opencode/v2/background-work.ts` tracks background tools and jobs. `opencode-api-capabilities.ts` reads the server's OpenAPI document for optional features such as session archiving and saved-permission editing. See [OpenCode v1 and v2 support](opencode-v2-support.md).

Important behavior:

- Workspace-sensitive requests carry an authoritative directory through both the request bridge and OpenCode transport. `RestProxy` resolves the persisted session-history preference, aggregates lists and statuses using exact-directory, project, or cross-project catalogs, and filters cross-project catalogs to the selected directory for Nested scope. This includes sessions from nested Git projects without exposing sibling directories. It filters hidden and recycled sessions before global sorting and pagination, then authorizes direct session operations from the validated catalog. Permissions, questions, messages, tools, and diffs remain directory-owned. See [Session ownership](session-ownership.md).
- V2 requests are authenticated and use location-scoped APIs. On v1, workspace-sensitive requests carry both a `directory` query parameter and an `x-opencode-directory` header. Global v1 paths omit the query parameter; health and `/global/event` are unscoped, while other global REST calls can still carry the header. Session status and most session-child routes are deliberately unscoped, and Windows leaves additional session reads unscoped to avoid path casing and separator problems. Varro filters aggregate session lists, statuses, permissions, and questions to the active workspace itself. Direct session-child routes are addressed by ID, normally one from filtered session state.
- On macOS and Linux, `OpenCodeTransport` sends managed servers the physical (symlink-resolved) workspace directory, matching a terminal-launched OpenCode TUI, and restores the editor's symlinked spelling in single-line path values from responses and events. The rest of Varro keeps comparing VS Code paths. OpenCode matches directories by exact text, and older Varro versions and `/cd` saved some sessions under the symlinked spelling. `savedDirectories` finds those spellings in the local database, and the transport also asks for each one when it lists a folder's sessions. Pending requests use the server's loaded locations instead; see [Permission lifecycle](permission-lifecycle.md). Windows and attach-only servers receive exact editor paths.
- Automatic retries, scheduled Continues and Stops are shared by all Varro apps of the user through one file (`continuation-pool.ts`). See [Prompt delivery](prompt-delivery.md#automatic-continuation) for the retry budget, what a Stop ends, and the checks around each send.
- If the SSE stream drops while the server is running, Varro retries with exponential backoff.
- If the event stream drops but REST still works, Varro marks the event stream as degraded so the UI can show a reconnecting banner.
- If the child process exits after startup, Varro attempts a limited restart sequence.
- If an automatically selected port is already in use by another process during Varro-managed startup, the server layer retries a bounded number of times on another random port in the dynamic range (49152-65535). An explicit `varro.server.port` never changes after a collision.
- A maintenance loop compares installed CLI and server versions, suggests `opencode upgrade` when a newer CLI exists, and can restart a Varro-managed idle server onto the newer version.

#### `src/extension/context-provider.ts`

- Watches editor focus, selection changes, diagnostics, and workspace folder changes, and debounces editor and diagnostics updates
- Maintains the current `EditorContext`: workspace folder, active file and language, text selection, and up to 20 diagnostics of the active editor
- Captures terminal selection by temporarily invoking the VS Code terminal copy command
- Reads and opens files requested by the webview

Clipboard-sensitive terminal capture is implemented here: Varro reads the terminal selection, then restores the previous clipboard contents when possible.

#### `src/extension/sidebar-provider.ts`

This is the main extension-side coordinator.

- Composes `WebviewSession`, `SidebarProviderBridge`, `MessageRouter`, `RestProxy`, `ServerEventBridge`, and `RalphHost`
- Connects focused services for context files, dropped files, search, provider limits, provider-file observation and revalidation, exports, usage reports, commit messages, diff and tool-output documents, queued messages, title fallback, pins, hidden sessions, and the recycle bin
- Uses `SessionStateManager` to drive plan/failure/permission/question notifications and the status bar
- Keeps routing and lifecycle ownership in the focused components rather than implementing those concerns directly

Supporting host components define the main boundaries:

- `src/extension/webview-session.ts`: webview resolution, recovery snapshots, initial state, ready/visibility handling, and queued commands
- `src/extension/sidebar-provider-bridge.ts` and `webview-html.ts`: resource URIs, CSP, HTML, and extension/webview posting
- `src/extension/webview-host/message-decoder.ts`: validates inbound messages against the message inventory. Sibling modules handle API and external URL policy, body limits, queued messages and Ralph input.
- `src/extension/message-router.ts` and `sidebar-provider-actions.ts`: validated webview command dispatch
- `src/extension/rest-proxy.ts`: ordered dispatch, authorization, cancellation, queue leases and cleanup. `src/extension/rest-proxy/request-context.ts` carries request scope into `handlers/`. `session-catalog.ts` selects authorized sessions and `session-details.ts` loads scoped details.
- `src/extension/provider-limits/`: provider adapters, quota polling, shared coordination and status bar integration
- `src/extension/thumbnails/`: thumbnail requests, shared service, worker and their protocol
- `src/extension/hidden-session-manager.ts`: internal helper-session identification, user-visible
  filtering, and stale permission-judge cleanup
- `src/extension/server-event-bridge.ts`: server status and event normalization; `SidebarProvider` keeps detailed events directory-scoped and broadcasts sequence-free lifecycle/status summaries across open roots
- `src/extension/ralph-host.ts`: persisted Ralph execution independent of webview lifetime
- `src/extension/commit-message-service.ts` and `usage-report-service.ts`: repository-aware commit generation and retained-history usage reports
- `src/extension/queued-message-store.ts`: authoritative workspace-state persistence for queued prompts and attachment data
- `src/extension/provider-file-refresh-controller.ts`: OpenCode config and auth file observation, provider invalidation, server revalidation, and acknowledgement of completed embedded authentication changes, which restarts a managed server after sustained idle
- `src/extension/session-diff-document-provider.ts` and `tool-output-document-provider.ts`: read-only editor documents opened from the webview
- `src/extension/session-transfer-catalog.ts`: persisted links to sessions that moved to another directory, so the origin workspace keeps listing them until the link is hidden
- Permission review: `auto-approve-judge.ts` evaluates eligible automatic decisions behind `/varro/permission/judge`, using the chat-model judge, direct TypeSafe Jev (`jev-decisions.ts`), or an OpenCode-hosted v2 decision model (`native-decisions.ts`). `decision-providers.ts` owns the TypeSafe credential and the `varro.permissions.decisionModel` selection, `permission-review-policy.ts` holds the prior-decision wording every reviewer shares, `native-permission-rules.ts` evaluates native permission rules and appends non-redundant allow rules, and `server-memory-permission-store.ts` persists server-memory permission rules per server. See [Permission Lifecycle And Safety](permission-lifecycle.md).
- Helper generation: `one-shot-generation.ts` provides v2 stateless generation for title fallback, commit messages, dictation polishing (`dictation-polish-service.ts`), titles of running shell commands (`shell-title-service.ts`, requested by `active-command-title.ts` in the webview), follow-up suggestions (`followup-service.ts`), change walkthroughs (`walkthrough-service.ts`), and background-process classification. Title fallback, commit messages, and dictation polishing fall back to helper sessions when it is unavailable; walkthroughs and shell titles require it. `prompt-completion-service.ts` serves inline prompt suggestions without an agent run or utility session. See [Stateless helper generation](helper-generation.md).

It also serves the local [`/varro/*` API namespace](#varro-api-namespace).

Commit-message generation is invoked by a VS Code command. Usage reports, opening a session in the OpenCode TUI, and read-only tool-output documents use dedicated webview messages rather than `/varro/*` routes.

Drag and drop has two paths here.

- Path-based drops are normalized and attached directly.
- Drops without a local path, as from Finder or a browser, arrive as file bytes. The host writes them into a temporary `varro-drops` directory before attaching them.

Besides the sidebar view, `SidebarProvider` hosts chats in editor tabs (`varro.chat.newEditor`) and in compact auxiliary windows (`varro.chat.newWindow`, which moves a new editor chat into its own window). Each editor panel gets its own `WebviewSession` endpoint.

Host extension context providers, the syntax highlighting worker, and the thumbnail runtime are covered in [Host extensions](host-extensions.md), [Syntax highlighting worker](highlight-worker.md), and [Thumbnail runtime and distribution](thumbnail-distribution.md).

#### `src/extension/session-state-manager.ts`

Tracks extension-side session attention and completion state independently from the webview.

- Records pending permissions and questions
- Tracks completed background sessions
- Persists state that needs to survive webview reloads
- Drives the status bar item and notification behavior

### Shared Layer

#### `src/shared/protocol.ts`

Defines:

- `EditorContext`
- `DroppedFile`
- `ServerStatus`
- extension-to-webview messages
- webview-to-extension messages

The protocol is intentionally transport-oriented. Shared OpenCode domain and event types such as `Session`, `Message`, and `Part` live in `src/shared/opencode-types.ts`. `src/webview/types/index.ts` re-exports those contracts for webview consumers.

Next to the `/varro/*` namespace, the architectural choice is explicit: Varro treats the extension host as the authorization and routing boundary. It forwards raw detailed events only to the endpoint that owns their execution directory, projects safe session lifecycle/status summaries across open roots, and serves local `/varro/*` requests. The webview derives UI facts like pending attention and recycle-bin views from those transport primitives plus targeted REST reloads.

#### `src/shared/context-files.ts`

Handles attachment semantics.

- Represents explicit context files as `DroppedFile` entries with optional line ranges; directories never carry ranges
- Normalizes, merges and compacts overlapping line ranges
- Avoids duplicate context entries for the same path
- Formats selection references such as `[Selection from path lines 12-20]`
- Lets the composer subtract already-attached ranges from the live editor selection

### Webview

#### Boot

`WebviewSession` builds `InitialWebviewState`, and `SidebarProviderBridge` passes it to `webview-html.ts` for safe inline serialization. The document installs a minimal pre-bundle failure fallback before loading `dist/webview/webview.mjs` and `webview.css` as separate webview resources.

That initial state includes:

- theme
- server status
- editor context
- terminal selection
- dropped files
- config such as desktop session pane side
- whether the extension host is remote
- interrupted session IDs
- pending permission and question snapshots
- recycle-bin entries, pinned session IDs, and queued-message snapshots

`src/webview/index.tsx` mounts `AppRoot` and preserves a generic reload fallback for bootstrap failures. `src/webview/App.tsx` then shows:

- `WorkspaceLoading` while a running connection restores its initial data
- `RestartBlocked` when active work prevents a server restart
- `Chat` when the server is running and providers are available
- `ServerStatus` otherwise

#### State

`src/webview/lib/app-state.ts` owns the central Solid state. `src/webview/lib/state.ts` is its compatibility barrel, and focused facades under `src/webview/lib/stores/` group app, session, composer, routing, permissions, UI, and Ralph operations for the runtime.

It stores:

- sessions and session status
- messages and streaming state
- todos, permissions, questions, and diffs
- selected agent/model/variant
- selected MCPs per session
- hidden providers and models
- pinned models and local model display names
- provider authentication methods and reconnect state
- permission modes
- current-document context toggles
- explicit files, pasted images, native PDFs, terminal selections, and attached diagnostics
- failed-session and usage-limit state
- skipped plan-session markers
- queued follow-up messages
- the unsent composer text draft
- prompts on their way to OpenCode, until it confirms them (VS Code webviews only)

Browser preferences, composer text, and explicit file or folder draft attachments are persisted through `BrowserPersistence`, which reads VS Code webview state first and mirrors values to `localStorage`. Model visibility, additions, pins, display names, and remembered variants are UI preferences that do not modify OpenCode model IDs; the extension host persists and broadcasts their shared snapshot so sidebar and editor webviews stay consistent. The extension host stores the authoritative queued-message snapshot in workspace state, including image, PDF, terminal, diagnostic, and file attachment data, so that it survives webview and window reloads.

Ralph loop state is owned by the extension host (`src/extension/ralph-host.ts`, persisted in the workspace Memento). `src/webview/lib/stores/ralph-store.ts` is a render mirror fed by `ralph/state` broadcasts, with optimistic local updates for immediate dashboard feedback.

#### OpenCode integration

`src/webview/hooks/useOpenCode.ts` is the stable public export surface. Runtime composition lives in `src/webview/hooks/runtime/open-code-runtime-instance.ts`, with focused operations and effects under `src/webview/hooks/session/`.

Responsibilities:

- react to extension messages such as `server/status` and `context/update`
- subscribe to OpenCode events forwarded from the extension host
- fetch initial data from OpenCode REST endpoints
- send prompts, undo, abort, compact, fork, plan handoff, and permission/question responses
- derive todo state from message tool parts, with `todo.updated` acting only as a resync trigger
- synchronize per-session MCP selections with OpenCode
- recover interrupted sessions after reload when the previous run still looks incomplete

The runtime keeps a workspace-wide session catalog separate from the active execution directory, atomically activates a session's recorded directory before loading it, and handles stale loading recovery and model/provider limit refreshes. A session-history scope change invalidates extension-host catalogs and asks every webview runtime to reload session and recycle-bin state.

#### UI composition

Key components:

- `src/webview/App.tsx`: runtime installation and top-level loading, restart-blocked, server-status, and chat selection
- `src/webview/components/Chat.tsx`: session filtering, navigation, responsive layout state, and transport banners
- `src/webview/components/chat/ChatWorkspace.tsx`: session pane, active-chat shell, composer placement, and Ralph dashboard selection
- `src/webview/components/chat/ChatHeader.tsx` and `SessionListView.tsx`: headers, status filters, search, and session trees
- `src/webview/components/ChatInput.tsx`: owns composer DOM and wires up `chat-input/` modules for input, history, completions, attachments, model selection, editing, queueing and send modes
- `src/webview/components/MessageList.tsx`: owns transcript scrolling and coordinates measurement, navigation and user input. Under `message-list/`, `transcript-segments.ts` projects history and the live tail, `row-metrics.ts` maintains the height cache, and `virtual-range.ts` selects mounted rows. `anchor-capture.ts` reads geometry and `history-loading.ts` coordinates each prepend with the active scroll owner.
- `src/webview/components/message-list/MessageRows.tsx` and `VirtualizedContent.tsx`: row rendering and virtualization
- `src/webview/components/message-list/MessageListChrome.tsx`: sticky prompt chrome and conversation-turn navigation
- `src/webview/components/Message.tsx` and `MessagePart.tsx`: assistant/user message and tool-part rendering
- `src/webview/components/MarkdownRenderer.tsx`: sanitized Markdown, file and session links, syntax highlighting, and Mermaid rendering
- `src/webview/components/PermissionPrompt.tsx`: inline approval UI
- `src/webview/components/ToolCall.tsx`, `src/webview/lib/assistant-activity.ts`, and
  `src/webview/components/message-list/assistant-dialog.ts`: tool-state presentation, activity
  compaction, and turn summaries, including explicit permission-rejection evidence
- `src/webview/components/QuestionPrompt.tsx`: inline question UI
- `src/webview/components/TodoList.tsx`: task progress surface
- `src/webview/components/DiffView.tsx`: file change summaries
- `src/webview/components/ModelsPanel.tsx`: model visibility, model routing, and provider connection management
- `src/webview/components/ProviderConnectionDialog.tsx` and `ProviderDisconnectionDialog.tsx`: OpenCode-backed API-key/OAuth connection, credential removal, and terminal fallbacks
- `src/webview/components/ralph/RalphForm.tsx`: Ralph loop setup form for plan path, iteration cap, model selection, and prompt-template overrides
- `src/webview/components/ralph/RalphDashboard.tsx` and `RalphIterationCard.tsx`: manager-session dashboard, controls, stop reasons, and per-iteration summaries

`MessageList` has coupled identity, height, pagination, visible-anchor, and scroll-ownership
requirements. Read [Message List Virtualization](message-list-virtualization.md) before changing that
area.

## Ralph Loop Flow

Ralph is a plan-driven orchestration layer that runs on the extension host, so in-flight loops keep executing while the sidebar is hidden and resume after a window reload without waiting for the webview.

- `src/shared/ralph.ts` defines Ralph run, iteration, model-selection, token-summary, and stop-reason types.
- `src/shared/ralph-runner-core.ts` contains the host-agnostic loop; all environment access (OpenCode requests, idle events, plan reads, run store) goes through injected ports so the same loop runs on the extension host, in the e2e harness, and against fakes in unit tests.
- `src/extension/ralph-host.ts` instantiates the loop over `OpenCodeServer`, persists runs in the workspace Memento, reattaches persisted running loops on activation, and broadcasts `ralph/state` snapshots to the webview.
- `/ralph` opens `RalphForm`, which creates a manager session, sends an anchor message with the loop config, and starts the runner. `src/webview/components/ralph/ralph-runner.ts` is a thin proxy that forwards start/stop/pause/resume to the host via `ralph/*` messages and applies optimistic mirror updates.
- The loop creates one child session per iteration under the manager session, builds the iteration prompt from the plan document plus the previous iteration summary, and waits for the child to go idle.
- Verification is intentionally split into a second turn. After the main work settles, the manager sends a dedicated verification prompt and parses `<name>: PASS|FAIL|SKIPPED` lines back out of the final assistant report.
- If verification fails, the runner can spawn up to two repair child sessions for that iteration. Repair sessions stay under the same manager session so their history does not pollute the original iteration session.
- Stop conditions come from plan content and runner state: an explicit `DONE` marker with no failure in the latest completed verification, a manual stop, an iteration error, or the iteration limit. Passing iterations do not stop the loop without `DONE`. Reaching the limit while the plan still has unchecked items or failed verification marks the run as `incomplete` (not `done`, and not the harder `failed` reserved for true iteration errors).
- `Chat.tsx` and `ChatWorkspace.tsx` treat Ralph manager sessions specially: manager sessions render the Ralph dashboard, Ralph roots are tagged in the session list, and navigating back from an iteration child session returns to the owning Ralph dashboard.

## Request And Event Flow

The lists below show representative traffic rather than every protocol variant. The `ExtensionMessage` and `WebviewMessage` unions in `src/shared/protocol.ts` are the canonical inventory.

In the webview, `src/webview/lib/bridge.ts` wraps `postMessage` and matches API responses to their requests. `src/webview/lib/client.ts` has typed helpers for OpenCode and `/varro/*` endpoints.

### Webview to extension

The webview sends:

- `api/request` for OpenCode REST calls
- `workspace/select`, `commands/state`, and `queued-messages/*` for workspace, command, and queue synchronization; `queued-messages/claim` asks for a [dispatch lease](prompt-delivery.md#queued-prompts)
- `session/send-pending` when a send starts, so that a Stop can overtake it
- `files/search`, `files/pick`, `files/drop`, `files/drop-content`, `files/remove`, and `files/clear` for context management
- `vscode/open`, `vscode/open-text`, `vscode/open-external`, and `vscode/open-settings` for editor integration
- `session/export` and `session/open-in-opencode` to export or hand a session to the OpenCode TUI
- `usage/report` to open recent or retained all-time usage accounting in a Markdown document
- `terminal/run` to launch setup commands such as `opencode auth login`
- `providers/watch`, `providers/refresh`, `providers/auth-changed`, `config/update`, and `webview/focus` for provider, preference, and focus synchronization
- `ralph/*` for host-owned Ralph lifecycle and state synchronization

### Extension to webview

The extension sends:

- `server/status`
- `server/restart-blocked`
- `server/event`
- `providers/refresh` and `providers/status` for provider invalidation and pending-refresh state
- `context/update`
- `terminal-selection/update`
- `files/dropped` and `files/removed`
- `config/update` and `api/response`
- `theme/update`
- `command/*` messages for session navigation and actions
- `ralph/state`

### Prompt construction

When the user sends a message, the send operations in `src/webview/hooks/session/session-send.ts` build prompt parts from current UI state.

Typical part sequence:

1. user text
2. skill references named in the text
3. host-extension contexts; see [Host extensions](host-extensions.md)
4. database context, unsaved editor text, or the active file or active selection marker, if current-document context is enabled for the session and no host-extension context replaces the document
5. automatic editor problems, when problems context is enabled
6. terminal selection block
7. explicitly attached diagnostics and inline problem references, when problems context is enabled
8. explicit context files and folders, pasted images, and native PDFs in attachment order; images require vision support, while unsupported or unknown PDF input blocks sending without a path-reference fallback. V2 also checks the native model catalog before PDF admission. See [PDF compatibility](pdf-compatibility.md).

This is where Varro turns live VS Code context into OpenCode-compatible prompt parts. [Prompt delivery](prompt-delivery.md) covers what happens to the prompt after that.

### Varro API namespace

`/varro/*` is an extension-host namespace on top of the shared webview `api/request` transport. The host resolves these paths locally instead of forwarding them to OpenCode. `VARRO_API_ENDPOINTS` and `VarroSessionEndpointAction` in `src/shared/protocol.ts` are the canonical inventory. Representative routes:

| Route | Purpose |
| --- | --- |
| `GET /varro/provider-limit` | Best-effort provider quota metadata for the current provider and model |
| `POST /varro/plan/open` | Normalizes a plan response, saves it in the local OpenCode plans directory and opens it in VS Code |
| `GET /varro/opencode-config`, `POST /varro/opencode-config/model-routing` | Read and update Varro-managed OpenCode model routing |
| `GET /varro/workspace-file`, `GET /varro/workspace-file/pick`, `GET /varro/workspace-path/resolve` | Workspace-scoped file selection and path resolution |
| `POST /varro/permission/judge`, `GET /varro/permission/judge/model` | Evaluate eligible automatic permission decisions, and report the model resolved for that judge |
| `GET /varro/session/:sessionID/diff-summary`, `GET .../step-files` | Changed files of a session and its steps |
| `POST /varro/session/:sessionID/pin`, `.../rename-if-untitled`, `.../activate` | Pin, conditionally rename or activate a session |
| `DELETE /varro/session/:sessionID/delete` | Delete a session permanently |
| `GET /varro/session-trash`, `DELETE /varro/session-trash` | List or empty the recycle bin |
| `POST /varro/session-trash/:rootID/restore`, `DELETE /varro/session-trash/:rootID/delete` | Restore or permanently delete one recycled session |

Other endpoint groups cover local and remote images, prompt completion, model pricing, startup diagnostics, OpenCode config permissions, global permissions, and provider disabling, MCP defaults and config, skill deletion, permission allow scopes and server-memory rules, decision providers, citation paths and symbols, copied-selection matching, workspace problems, session-history scope, and hiding transferred sessions. Session actions also include location, reference, retry reservations, follow-up usage, permission mode, pin reordering, and todos.

### Provider limits

The service behind `/varro/provider-limit` first checks [V2 Console and Go limits](opencode-v2-support.md#catalog-generation-and-account-limits)
on the server for those providers. Attach-only V1 has no quota checks. Attach-only V2 also supports
OpenAI with active Codex OAuth and the other providers in `ATTACHED_QUOTA_INTEGRATIONS`, using only
the active credentials returned by the server's `/api/credential`. Adapters with local fallbacks
must honor `serverCredentialsOnly`. Never fall back to another account when the server returns an error.

Where provider adapters are allowed, `src/extension/provider-limits/` tries these sources in order:

1. Enabled provider-limit adapters, including direct provider or local metadata probes for supported providers
2. Provider or model metadata already returned by OpenCode
3. `/experimental/console` metadata from OpenCode

The host caches results briefly before the composer toolbar shows them.

Adapters may read OpenCode and provider-specific local credentials, inspect local provider metadata, and make authenticated quota requests. The Anthropic adapter can refresh and atomically update `~/.claude/.credentials.json` when credentials from that file are rejected. Commit-message generation, dictation cleanup, command descriptions, chat title fallback and the auto-approve judge can also make a one-off OpenAI quota lookup for GPT Luna Fast eligibility when neither their VS Code model setting nor a valid `small_model` is configured and an OpenAI GPT Luna Fast model is available. [Provider-Limit Polling And Credentials](usage.md#provider-limit-polling-and-credentials) is the user-facing disclosure; update it when this behavior changes.

### Provider connections

The webview submits provider credentials through the existing `api/request` bridge to OpenCode's `/provider`, `/provider/auth`, provider OAuth, and `/auth/:providerID` endpoints. The extension host never receives API keys or authorization codes as dedicated protocol messages. `ProviderConnectionDialog` supports the API-key and OAuth methods that OpenCode advertises, and `ProviderDisconnectionDialog` removes saved credentials. Terminal login and logout remain as fallbacks.

After an embedded authentication change, the webview sends `providers/auth-changed`. `ProviderFileRefreshController` coalesces it with the auth-file event and restarts a managed server after sustained idle, because providers such as Amazon Bedrock copy saved credentials into process environment state. Configuration-only changes use deferred instance invalidation instead.

Authentication failures are projected into provider reconnect state. The failed assistant response and the Models view can open a reauthentication dialog locked to that provider.

### MCP and plan flows

- The webview loads MCP status on startup, and the MCP picker stores the wanted servers per session. `useOpenCode.ts` connects newly selected servers, disconnects removed ones and refreshes the status.
- **Open plan** normalizes the Markdown and writes it to the OpenCode plans directory before opening it in VS Code.
- **Implement the plan** switches to the build flow and continues from the plan instead of asking the plan agent to revise it.

## Session And Attention Model

Varro distinguishes several session states in the UI:

- running
- attention needed
- failed
- completed
- plan ready

The extension host derives attention from server events such as:

- `permission.asked`
- `question.asked`
- `session.idle`

That information drives both:

- sidebar notifications
- the status bar item shown when the sidebar is hidden

The webview independently derives its attention and recycle-bin UI from transport data.

- `attention needed` is computed from raw `permission.*` and `question.*` events plus the initial pending snapshots embedded into the HTML payload.
- recycle-bin state is loaded through `/varro/session-trash` instead of being mirrored through a second extension push channel.

The webview adds more derived states on top of that data.

- `failed` also includes usage-limit failures surfaced from message or status data.
- `plan ready` is derived from sessions whose selected agent is `plan` and have not been explicitly skipped.
- `completed` uses unread state so old completed sessions do not keep looking new forever.
- A reply that arrives in the open chat is marked read only while the view is attended: its window is focused and in use, and it shows the chat. The host reports this through `view-attention/update`. Otherwise the reply stays unread until the user returns. The same applies to a chat reopened automatically at startup.
- A finished v2 run is identified by the server time on its idle status, not by the last step the webview synced. Reading an earlier step of a long run must not hide its finish, so an idle status published after re-checking background work carries the time its turn ended.
- Parent sessions can surface sub-agent counts so the session list can branch into child work.

## Notable implementation details

- The webview JavaScript and CSS are bundled as separate local webview resources; only initial state and the small host bridge bootstrap are inline under a CSP nonce.
- File search uses `vscode.workspace.findFiles()` with a short-lived cache and ranking heuristic. In Git workspaces it filters the results to paths reported by `git ls-files --cached --others --exclude-standard`, so ignored files stay out of search.
- Session lists aggregate exact open workspace roots. Unrelated OpenCode history is rejected, and an optional webview filter narrows the catalog without changing execution scope.
- While a turn runs, a message is queued or steers the turn, depending on `varro.chat.busySendMode`. Queued prompts are dispatched once their session is connected and idle, including background sessions. See [Prompt delivery](prompt-delivery.md#queue-or-steer).
- Message loads are windowed: opening a session fetches the newest 200 messages, reaching the top automatically prepends the next 200-message page while preserving the visible anchor, and the boundary banner becomes a `Retry` action only after a page request fails. During a turn, a new model step and a status poll on a healthy event stream load only the newest 10 messages. If the first of them isn't loaded yet, the whole window follows, so a gap can't stay open.
- The event stream can be degraded while REST remains healthy, so the UI treats live updates and request availability separately.
- Provider limits are best-effort metadata; they are not guaranteed for every provider or model.
- Ralph runs persist in the extension host's workspace Memento and reattach on activation, independent of webview lifetime; runs persisted by older builds in webview localStorage are migrated to the host through `ralph/sync`.
- On larger layouts, the session list can stay pinned beside the main chat pane.
- Server startup is lazy and workspace-scoped, which keeps activation lightweight and helps multi-project use against a shared OpenCode instance.
