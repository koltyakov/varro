![Varro](https://github.com/koltyakov/varro/blob/main/assets/banner.jpg?raw=true)

# Varro: OpenCode Workbench

[![Visual Studio Marketplace](https://badgen.net/vs-marketplace/v/koltyakov.varro?color=0078d4)](https://marketplace.visualstudio.com/items?itemName=koltyakov.varro)
[![Open VSX Version](https://badgen.net/open-vsx/version/koltyakov/varro?color=a66f00&label=Open%20VSX)](https://open-vsx.org/extension/koltyakov/varro)
[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](https://github.com/koltyakov/varro/blob/main/LICENSE)

Varro runs [OpenCode](https://opencode.ai) inside VS Code. It adds project-aware chat, parallel sessions, plan and change review, model and permission controls, commit-message generation, and usage reports.

**Supports OpenCode v2 and v1.** Varro automatically detects the connected API and uses the same workbench for either version. OpenCode v2 is recommended for new installations.

OpenCode remains responsible for agents, providers, models, commands, skills, MCP servers, and their configuration. Varro reads that configuration and provides a VS Code interface for it.

![The Varro OpenCode workbench in VS Code](https://github.com/koltyakov/varro/blob/main/assets/demo.gif?raw=true)

## Quick start

1. [Install Varro](https://marketplace.visualstudio.com/items?itemName=koltyakov.varro).
2. Open a folder and select `Varro` in the Secondary Side Bar, or run `Varro: Focus Chat` from the Command Palette.
3. If Varro can't find [OpenCode](https://opencode.ai/v2/docs/), choose **Set up OpenCode** for installation instructions or **I already have OpenCode** to locate it.
4. Start with a free model if one is available, or connect your own account. You can use `/connect` later to add a provider.

Install OpenCode where Varro runs: the Windows CLI for native Windows, or inside WSL for a WSL window. Add it to `PATH` or set `varro.server.command` to its executable path.

Already using v1? Keep it, or see [choosing and updating OpenCode](https://github.com/koltyakov/varro/blob/main/docs/usage.md#choose-and-update-opencode) to switch versions. After switching, let active work finish and run `Varro: Restart Server`. Check the status bar for the connected version; see [recovery steps](https://github.com/koltyakov/varro/blob/main/docs/usage.md#if-restart-does-not-switch-to-v2) if it still shows v1.

VS Code and VSCodium are supported. [Other forks have limited support](https://github.com/koltyakov/varro/blob/main/docs/vscode-forks.md).

## Why Varro

Varro puts a simple, straightforward UI first, with continuous attention to usability. It integrates deeply with VS Code and supported forks through editor tabs, commands, themes, diagnostics, and Source Control.

![Varro feature map](https://github.com/koltyakov/varro/blob/main/assets/mindmap.svg?raw=true)

- Keep your OpenCode setup: the same models, agents, skills, and MCP servers in VS Code and the TUI.
- Run sessions side by side. Queue the next task or steer one already running.
- Send editor context without copy-paste: selections, diagnostics, terminal output, and references to other sessions.
- See failures and approvals without expanding routine tool chatter. Child-session requests appear in the parent chat.
- Choose permissions per session, review plans and diffs, and draft commit messages without auto-committing.
- Track tokens, provider quotas, and cross-project usage with `/stats`.
- Get desktop notifications for permissions, questions, completed replies, and plans ready for review.

**Varro App** lets you continue a VS Code chat, answer questions, and approve tool requests from your phone. This experimental mobile companion is available on request.

## OpenCode feature coverage

Varro provides UI for sessions, chat, tools, queues, permissions, models, MCP connections, plans, and todos. Agents, commands, skills, compaction, and tool execution use OpenCode configuration. You can also continue sessions in the OpenCode TUI.

OpenCode has discontinued session sharing. Existing v1 share links can be cleared from the session menu. The v2 API has no OpenCode LSP service. VS Code Problems can still be attached as context, and Varro stores v2 session annotations locally. See [version differences and history import](https://github.com/koltyakov/varro/blob/main/docs/usage.md#version-differences-and-history).

## Sessions

Browse workspace sessions in `Recent`, `Archive`, and `Recycle Bin`. Search history, filter by status, and open sessions in the sidebar, editor tabs, or OpenCode TUI. Rows show activity, changes, token use, and duration; child sessions stay linked to their parent.

Chat indicators and the status bar link to running sessions, requests needing attention, and completed work. When Varro is hidden, VS Code notifications report plans, failures, permissions, and questions. See the [sessions guide](https://github.com/koltyakov/varro/blob/main/docs/usage.md#sessions).

![Workspace sessions with status, token, and change summaries](https://github.com/koltyakov/varro/blob/main/assets/sessions.png?raw=true)

### Desktop notifications

Enable banners with `varro.notifications.native` and sounds with `varro.notifications.sound`. Both are off by default. Click a banner to open the chat that requested attention in its originating VS Code window. If that window has closed, [project reopening depends on where VS Code delivers the click](https://github.com/koltyakov/varro/blob/main/docs/usage.md#desktop-notification-clicks). Alerts use the originating window's focus on every platform, including macOS.

Requires a local desktop host, not SSH, WSL, or containers. On macOS 11+, allow the bundled [Varro helper](https://github.com/koltyakov/varro/blob/main/native/macos-notifications/README.md) in System Settings > Notifications. Linux needs `notify-send` for banners and `paplay`, `aplay`, or `canberra-gtk-play` for sound. OS notification settings apply.

### Experimental macOS menu-bar app

The optional [companion app](https://github.com/koltyakov/varro/blob/main/native/macos-tray/README.md) shows active sessions, pending requests, and unread completions across local VS Code windows. Clicking a row opens its project window. Requires macOS 13+; run `make build` and `make install` in `native/macos-tray/`.

## Chat and context

The composer includes the active file and selection by default; use its context chip to disable this for the project. Add context with `Varro: Add to Context`, `Cmd+Shift+K` / `Ctrl+Shift+K`, drag-and-drop, or pasted images. Type `@` for files and agents, or `&` for recent root sessions. Unsent drafts and explicit file or folder attachments survive reloads.

PDF attachments require advertised PDF input support and are limited to 20 MiB in total. Varro does not silently substitute file references or convert pages. Provider delivery is not universally verified; see [PDF compatibility and tested versions](https://github.com/koltyakov/varro/blob/main/docs/pdf-compatibility.md).

Remote images default to `ask`, with **Load image** and **Load all** controls. Load all applies to the current response. Set `varro.chat.remoteImages` to `on` in user settings to load nearby images automatically, or `off` to show only alt text. Downloads accept bounded public HTTPS raster images and send no cookies or authorization headers, but disclose the requested URL and extension host's IP to the image server. Workspace settings cannot enable automatic loading.

Queue follow-ups, steer a run, or stop it and send a replacement. Queued prompts can be reordered, paused, edited, retried, or removed. The transcript keeps failures, questions, approvals, edits, and final responses visible while grouping routine work into expandable summaries.

![Chat output, attached context, file changes, and inline questions](https://github.com/koltyakov/varro/blob/main/assets/chat.png?raw=true)

Use slash commands for reviews, compaction, exports, stats, skills, diagnostics, forks, and Ralph loops. Ralph uses `Full access`.

On v2, `/pause` interrupts the run and pauses its queue in the current view. Resume from the transcript divider or send a message. It preserves the conversation, not an in-flight operation for exact resumption. Paused time does not count toward work duration or usage statistics.

### Dictation with Handy or Hex

Install and configure [Handy](https://github.com/cjpais/Handy) or [Hex](https://github.com/anomalyco/hex) to enable the microphone button. Start the app yourself, then click the mic to start or finish dictation; right-click to cancel. The app inserts the text into the focused composer. Varro never launches either app or changes its settings.

Varro automatically uses the running app, preferring Hex when both are running. Both apps are detected in standard installation locations and on `PATH`. Handy needs CLI remote-control support; Hex needs `hex status --json` and `hex dictation start|stop|cancel --json`. Disable Handy's Auto Submit to review text before sending. Both integrations require a local desktop extension host, not SSH, WSL, or containers.

## Permissions

Answer requests with `Reject`, `Once`, or `Always`. Choose a permission mode per session:

- `Default` follows OpenCode and agent permission rules.
- `Auto` uses local rules and an optional model, leaving undecided requests for manual approval.
- `Full access` allows the session to act without confirmation.

Varro starts in `Auto` unless overridden by `varro.permissions.defaultMode` or a saved selection. Child sessions inherit the nearest selected mode; their manual requests appear in the parent chat. See the [permissions guide](https://github.com/koltyakov/varro/blob/main/docs/permissions.md) for rules and automatic review.

![Per-session permission modes in Varro](https://github.com/koltyakov/varro/blob/main/assets/permissions.png?raw=true)

## Models, providers, and MCP

Connect or reauthenticate supported API-key and OAuth providers in the Models view. The picker shows known model capabilities and lets you pin, hide, or rename models locally. MCP servers come from OpenCode configuration and can be toggled per session.

For web search on Varro-launched OpenCode V2 servers, Varro defaults to automatic provider selection (`"random"`) when no preference exists, avoiding the first-search setup prompt. Configured providers and saved choices, including disabled search, are preserved. Search queries go to external providers. See [web search settings and opt-out](https://github.com/koltyakov/varro/blob/main/docs/usage.md#web-search) and [OpenCode's web search guide](https://opencode.ai/docs/websearch).

Select **Manage** at the top of the MCP picker to open MCP settings. Use the **Global** and **This project** tabs to choose which servers connect automatically; unchecked servers stay available on demand. These settings update OpenCode configuration, including the startup connection setting. A project setting takes priority over Global, and **Use global** removes it. Choosing the global value writes no project entry, and a project entry with its own connection settings is kept until you edit it in the config file. Project-only servers must be added to global OpenCode configuration before their global setting can be changed. Defaults are editable when sessions are idle and file-based configuration is available; attached servers must be configured on their host.

Use **Manage Skills** in the view's `...` menu to see the skills OpenCode discovered and turn them on or off with the same **Global** and **This project** tabs. Turning a skill off adds a `skill` deny rule to OpenCode permission configuration, and **Use global** removes the project rule. **Open** shows a local skill's `SKILL.md`.

The MCP picker keeps its own session selection without changing defaults. On-demand servers stay visible and connect when selected. Connections are shared, so a server needed by a running session or child task remains connected until that work finishes. Selection is not per-session tool isolation.

Follow-ups are enabled by default using the session's model and reasoning. Override with **Use for follow-ups** in a model's context menu or `varro.followups.model`; opt out with `varro.followups.enabled: false`. Requires OpenCode V2; sends the current request and answer for extra inference that may consume tokens or subscription quota. Hover to preview prompts; click to send, preserving your agent, permissions, draft, and attachments. When two or more suggestions are compatible, an **All** button (also **Send all follow-ups** in an action's context menu) sends them as one combined request. No history backfill or helper chats.

For proxy accounting, opt in to `varro.promptTracing.enabled` in user settings to add purpose and source attribution to auxiliary inference prompts. A compatible proxy hook must extract and strip the marker. See [prompt tracing and gateway integration](https://github.com/koltyakov/varro/blob/main/docs/prompt-tracing.md) for covered routes, metadata, and limitations.

Inline prompt completion is off by default and requires v2 with a supported direct API-key connection. Right-click an eligible model and choose **Use for prompt completion**, or set `varro.promptCompletion.model`. After a typing pause, Varro sends the draft, up to ten recent user prompts, and the latest agent reply from that chat directly to the model. Credentials stay in the extension host. Tab accepts a suggestion; Escape dismisses it; Enter sends only typed or accepted text. Choose **Don't use for prompt completion** to disable it. **Test prompt completion** makes a sample API call that may consume usage but sends no conversation history.

For image analysis with a text-only model, configure an image-capable `vision` agent and mention `@vision`. For read-only investigation, configure an `ask` agent with read and search permissions. See [vision setup](https://github.com/koltyakov/varro/blob/main/docs/usage.md#add-vision-to-a-text-only-model) and [primary agents](https://github.com/koltyakov/varro/blob/main/docs/usage.md#configure-primary-agents).

![Provider and model selection in Varro](https://github.com/koltyakov/varro/blob/main/assets/providers.png?raw=true)

## Usage and limits

The composer shows context-window fill; its popup breaks down tokens and reported cost. Run `/stats` or `Varro: Usage Stats` for cross-project token and duration reports covering today, yesterday, 7 days, and 30 days. Use `/stats all` for retained and archived usage history.

The context popup estimates when an idle session's prompt cache expires, and a warning above the chat input says when a large context will be re-sent uncached. See [prompt cache lifetimes](https://github.com/koltyakov/varro/blob/main/docs/usage.md#prompt-cache-lifetimes).

Run `Varro: Export All-Time Usage to CSV` to save daily usage by provider, model, and recorded reasoning setting, with separate input, output, reasoning, and cache token columns. It includes the usage archive without double counting live copies. Dates are UTC; unavailable reasoning settings are marked `unknown`.

Run `Varro: Delete Old OpenCode Sessions` from the Command Palette to choose how many months to keep across all projects and whether to preserve trimmed, non-resumable transcripts in a separate database. It uses last activity, always archives usage before deleting, and cleans session-owned temporary files without deleting original attachments or source files. Active sessions and parents with newer children stay. See [session cleanup](https://github.com/koltyakov/varro/blob/main/docs/session-cleanup.md) for recovery and archive details.

![Context window and session token breakdown](https://github.com/koltyakov/varro/blob/main/assets/context.png?raw=true)

Supported providers expose quota windows and reset times. After a limit error, the banner shows when the limit resets; stop retries or switch models. On v2, the `opencode-claude` plugin also supplies Claude Code limits through an authenticated local endpoint without Varro reading Claude credentials; this is unavailable in attach-only mode.

![Provider quota limits and reset windows](https://github.com/koltyakov/varro/blob/main/assets/limits.png?raw=true)

## Commit messages

Select the Source Control wand or run `Varro: Generate Commit Message`. Varro drafts from staged changes, or unstaged changes if nothing is staged, and fills the commit input for review. It never stages or commits files and asks before replacing a draft. On native Windows, untracked files contribute paths only, not contents.

Run `Varro: Walk Through Changes` from the Command Palette to get an AI-guided reading order through your uncommitted changes as a Markdown report. Nothing runs automatically. See [walkthroughs](https://github.com/koltyakov/varro/blob/main/docs/usage.md#walk-through-changes).

## Server and updates

Varro remembers a local port while `varro.server.port` is empty and reuses verified servers across reloads and updates. New managed servers require credentials. Set a fixed port to use a specific endpoint; explicit ports never silently fall back. For manual management, also disable `varro.server.autoStart` and run `opencode serve --port 4096` with the matching port.

Unknown server ownership or a different OS user requires confirmation before loading sessions. This prevents accidental attachment, not unauthorized access to an unauthenticated server. See [server ownership](https://github.com/koltyakov/varro/blob/main/docs/server-ownership.md).

The status bar shows the connected version and updates. `varro.server.autoUpdate` updates within the installed CLI family; it does not migrate v1 to v2. Native Windows v1 prompts for updates. Stop separately managed servers before a prompted Windows update.

Global configuration reloads when OpenCode is idle. Project changes may need `Varro: Restart Server`, which waits for active work and only restarts Varro-managed servers. Restart manually launched servers in their terminal.

## Requirements

- [VS Code](https://code.visualstudio.com/) or [VSCodium](https://vscodium.com/) 1.107 or newer
- [Node.js](https://nodejs.org/) 22.22.2+ on Node 22, or Node 24.15.0+
- [OpenCode v2 CLI](https://opencode.ai/docs/) 2.0.6+ recommended, or [v1 CLI](https://opencode.ai/v1/docs/) 1.16.0+, on `PATH` or configured through `varro.server.command`. Tested with v2 2.6.3 and v1 1.19.6
- A trusted, non-virtual workspace. Remote workspaces run Varro and OpenCode on the remote extension host

## Documentation

- [Usage guide](https://github.com/koltyakov/varro/blob/main/docs/usage.md)
- [Docker Sandboxes with Remote SSH](https://github.com/koltyakov/varro/blob/main/docs/docker-sandboxes.md): suggested step-by-step setup for running Varro and OpenCode inside a sandbox
- [Docker and remote servers](https://github.com/koltyakov/varro/blob/main/docs/docker-server.md): advanced setup with reduced functionality, not recommended for general use
- [Permissions guide](https://github.com/koltyakov/varro/blob/main/docs/permissions.md)
- [Configure primary agents](https://github.com/koltyakov/varro/blob/main/docs/usage.md#configure-primary-agents)
- [VS Code fork compatibility](https://github.com/koltyakov/varro/blob/main/docs/vscode-forks.md)
- [Development guide](https://github.com/koltyakov/varro/blob/main/docs/development.md)
- [Architecture overview](https://github.com/koltyakov/varro/blob/main/docs/architecture.md)
- [Issues and feature requests](https://github.com/koltyakov/varro/issues)

## License

[MIT](https://github.com/koltyakov/varro/blob/main/LICENSE)
