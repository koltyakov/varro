# Usage Guide

This guide covers the current Varro workflow inside VS Code.

## Open Varro

- Select `Varro` in its sidebar, or run `Varro: Focus Chat` from the Command Palette.
- In VS Code and VSCodium, Varro defaults to the `Secondary Side Bar` so you can keep the editor visible while chatting.
- In Cursor, Windsurf, Devin, Trae, and Trae CN, new installations attempt a one-time move to the `Primary Side Bar` instead. Navigation preserves a working saved location and recovers inaccessible views in the Primary Side Bar.

VS Code forks have limited support. See [VS Code Fork Compatibility](vscode-forks.md) for details.

### Chat without opening a project

Varro also works in an empty VS Code window. It uses a persistent `scratch/` folder
under its [per-user state root](#local-state-files) for commands and relative paths.
No-project chats have their own directory-scoped history. Files in scratch survive
window reloads and are shared by empty windows for the same OS user on the same host.

The agent receives an explicit system instruction that no project is open and that
scratch is not a project root. Other repositories are not automatically in scope.
Normal tool permissions still apply; this mode is not a filesystem sandbox.
Opening a project restores the usual workspace scope. Project AGENTS.md initialization
requires an open project.

## First Run And Connection

Open Varro. If it can't find OpenCode, choose **Set up OpenCode** to see the install steps for this window. On Windows, download and unzip the standalone CLI, then choose `opencode.exe`. On macOS, Linux, or WSL, Varro shows the official install script if npm is unavailable. With npm, the [OpenCode v2 CLI](https://opencode.ai/v2/docs/) command is:

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
```

The `--allow-scripts` flag lets OpenCode install its platform binary. npm 12 skips this step by default.

After you run the command, Varro checks that OpenCode can report its version for up to two minutes while the setup screen is visible. Use **Check again** after that, or choose the executable to save its location in `varro.server.command`. In a WSL, SSH, or container window, Varro uses the chosen file in that window only and offers to open Remote Settings, where you can save it for that host.

If OpenCode offers a free model, you can start without signing in. Otherwise, choose a service and follow its sign-in steps. You can also connect from the Models view or log in from a terminal:

```sh
opencode auth login
```

From inside Varro, `/connect` opens the provider connection dialog. Use `opencode auth login` when a provider does not expose a supported embedded method. If you selected a custom executable such as `opencode2`, use that executable in terminal commands too.

Varro selects and remembers a loopback port by default, while `varro.server.port` is empty. It does not start OpenCode at extension activation time. Instead, it starts or attaches to the server the first time the chat view needs it. An update reuses verified running servers and their credentials without a migration restart. Fresh installations do not probe the old default port 4096. See [ownership and migration](server-ownership.md).

For normal use, leave `varro.server.autoStart` enabled and let Varro manage OpenCode alongside the VS Code extension host. Docker and separately managed remote servers are not recommended for general use: they disable local integrations and require you to manage networking, authentication, workspace paths, and server maintenance yourself.

New Varro-managed v2 servers use a separate service registration so opening OpenCode
Desktop with a different CLI version does not restart them. Configuration, provider
credentials, and session history remain shared. Existing running servers are not
moved automatically; after active work finishes, `Varro: Restart Server` launches
a managed replacement with the separate registration. Ordinary terminal CLIs use
OpenCode's global service, while CLIs invoked by Varro tools inherit Varro's service.
Do not run the same session concurrently in independent servers.

With a managed v2 server, Varro also shows work that other local OpenCode processes do in
your workspace, such as `opencode run --session <id>` in a terminal. New sessions appear in
the list, and an open chat updates within about two seconds of each finished step. Text does
not stream word by word, and Varro cannot stop that run or answer its permission requests.

Only use manual server management if you have a specific requirement and understand the [unsupported and limited features](docker-server.md#feature-availability-in-attach-only-mode). Set `varro.server.port` to your exact port, disable `varro.server.autoStart`, and start OpenCode yourself:

```sh
opencode serve --port 4096
```

For Docker or a separately managed remote server, read the [advanced setup guide](docker-server.md), including its limitations, before configuring the connection.

If the CLI is installed somewhere that is not on `PATH`, set `varro.server.command` to the executable path.

When `varro.server.command` is empty, Varro searches `PATH` and common install locations for `opencode2` first, then falls back to `opencode`. Current v1 and v2 packages both install `opencode`. Check the selected executable with `--version`; its name does not determine its API version.

On native Windows, download the standalone v2 CLI from the [install page](https://opencode.ai/v2/docs/), which does not currently support Windows package managers. Add the executable to `PATH` or set `varro.server.command` to its path. Run authentication commands in a Windows terminal. Varro runs on the local Windows extension host and looks for the Windows CLI. Native OpenCode data is under `%USERPROFILE%\.local\share\opencode`.

For WSL, open the project in a VS Code WSL window, then install and authenticate OpenCode inside that distribution. A WSL window runs Varro and OpenCode on the Linux extension host, where data is under `~/.local/share/opencode`. A CLI installed only on Windows is not available to that host, and a CLI installed only in WSL is not available to a native VS Code window.

### Choose and update OpenCode

| Version | Minimum supported | Tested with this release | npm package |
| --- | --- | --- | --- |
| v2, recommended | 2.0.6 | 2.7.0 | `@opencode/cli` |
| v1, still supported | 1.17.0 | 1.19.6 | `opencode-ai` |

OpenCode v2.0.5 lacks the API Varro uses to reload global configuration. If you're still using it, let active sessions finish and update OpenCode before reconnecting.

To keep using v1, retain your installation or run `npm install -g --allow-scripts=opencode-ai opencode-ai`. Set `varro.server.command` to its executable path. Setting it to `opencode` selects v1 only if that command resolves to a v1 installation. Varro detects the API automatically.

Both package families now provide the same `opencode` command. When switching from a package-managed v1 installation to v2, remove the v1 package with its package manager first, then install `@opencode/cli`. For npm, use `npm uninstall -g opencode-ai`, then `npm install -g --allow-scripts=@opencode/cli @opencode/cli`. This removes the package, not your history or configuration. If you keep both versions, use separate installation locations and explicit executable paths.

If you previously used v1, installing v2 may leave Varro connected to the running v1 server. Check that `varro.server.command` points to the v2 executable if you set it explicitly. Let active work finish, then run `Varro: Restart Server` from the Command Palette. This is also needed after changing `varro.server.command`. The command only restarts a Varro-managed server; restart a manually managed server in its own terminal using the v2 executable. Confirm that Varro's status bar shows OpenCode v2 after reconnecting.

Updates stay within the installed CLI family. For an npm installation, use `npm install -g --allow-scripts=@opencode/cli @opencode/cli@latest` for v2 or `npm install -g --allow-scripts=opencode-ai opencode-ai@latest` for v1. Use the original installer for other installation methods. `varro.server.autoUpdate` does not switch v1 users to v2. Native Windows v2 supports background updates using the resolved CLI's `update <latest-version>` command; Windows v1 still uses a prompt. Standalone installations should use the current download from their version's install page if the CLI cannot determine its installation method.

Supported v1 configuration remains accepted by v2. Native v2 configuration uses fields such as `agents`, `permissions`, and `mcp.servers`; v1 cannot read those native-v2-only shapes. Keep compatible configuration if switching between versions. Plugins require a v2 port. See the [upstream migration guide](https://opencode.ai/v2/docs/migrate-v1/).

### Outdated OpenCode servers

Varro runs its own OpenCode server. Terminal and desktop clients such as `opencode` start a separate background service that uses the same database. Updating the CLI replaces the executable on disk, but that service keeps running the old version until a newer client replaces it. Two server versions on one database can conflict.

After its server starts, Varro checks the shared service registration in the background. It checks again every 30 minutes and whenever the registration changes. When the registered service is older than the installed OpenCode CLI, Varro shows one notification for that process across all windows:

- **Stop Server** requests a graceful stop of the displayed server. Varro checks that it is still the same process and refuses while it has active sessions. The next `opencode` launch starts the installed version.
- **Show Details** opens `Varro: About`.
- **Don't Show Again** turns off `varro.server.warnAboutOutdatedServices`.

`Varro: About` always lists that service under **Other servers** in the database card. While it is outdated, About shows a notice with a **Stop server** action. Varro checks only the shared registration. It skips the check when it uses a custom database (`OPENCODE_DB`) or is attached to an external server. It never adopts or restarts that service.

### If restart does not switch to v2

`Varro: Restart Server` may not be enough. An old OpenCode process can keep the port occupied, and Varro will not terminate a process it cannot identify as its own. This can also affect a leftover server from an earlier Varro run. On Windows, you may need to end the old `opencode.exe` process explicitly.

1. Let active work finish in all clients using that server. Stop a manually launched server with `Ctrl+C` in its terminal. If another app or service keeps relaunching it, stop it there too.
2. Identify the process listening on Varro's actual endpoint, shown in `Varro: About`. Replace `4096` in the examples below with that port. Run these steps on the host where Varro runs, such as the WSL distribution or SSH host for a remote workspace.
3. Stop that old OpenCode process using the platform steps below, then run `Varro: Restart Server` again. For a manually managed server, start it with the v2 executable instead.
4. Confirm that Varro's status bar shows OpenCode v2. If it still shows v1, check the executable rather than repeating the restart. Run your selected executable with `--version` and set `varro.server.command` to the full v2 executable path. An old `opencode2` takes precedence over `opencode` when this setting is empty. If you changed `PATH`, fully close and reopen VS Code so it picks up the new environment.

On native Windows, find the listening process in PowerShell:

```powershell
Get-NetTCPConnection -LocalPort 4096 -State Listen | Select-Object LocalAddress, LocalPort, OwningProcess
```

Match `OwningProcess` to the PID in Task Manager's **Details** tab and confirm its executable path or command line belongs to the old OpenCode server. Use **End process tree** on that process. Alternatively, run the following command, replacing `12345` with the confirmed PID:

```powershell
taskkill /PID 12345 /T /F
```

Target the confirmed server PID rather than ending every OpenCode process. If Windows reports access denied, use an elevated Task Manager or PowerShell. Stopping the process also releases Windows' lock on `opencode.exe` if it prevented replacing the old executable; complete the v2 installation before restarting.

On macOS or Linux, use `lsof -nP -iTCP:4096 -sTCP:LISTEN` to find the listener. After confirming it is the old OpenCode server, run `kill <PID>`. If it does not exit, use `kill -9 <PID>`, replacing `<PID>` with that process ID.

### Version differences and history

- OpenCode has discontinued session sharing. Varro no longer offers new share links; existing v1 links can be cleared with **Unshare session**. V2 does not expose an OpenCode LSP service. VS Code Problems remain available as explicit context.
- V2 cannot patch arbitrary session metadata. Varro keeps session annotations in `opencode-v2/` under its per-user state directory, described below. These annotations are local to Varro and are not synchronized to other OpenCode clients.
- Changing CLI versions does not synchronize history. After switching to v2, opening a v1 conversation that is still in the session list imports a copy of it and its child sessions when v2 cannot load the original. The copy has new IDs and a title ending in `(v1 copy)`. You can continue it without changing the original v1 history. Imports do not execute recorded tools or send a model request.

See [OpenCode v1 and v2 support](opencode-v2-support.md) for adapter details and verification coverage.

## Local state files

Varro uses one per-user state root for files shared across editor windows and distributions:

- macOS: `~/Library/Application Support/Varro/`
- Windows: `%LOCALAPPDATA%\Varro\`, defaulting to `~/AppData/Local/Varro/`
- Linux: `$XDG_STATE_HOME/varro/`, defaulting to `~/.local/state/varro/`

Relative or empty `LOCALAPPDATA` and `XDG_STATE_HOME` values are ignored for new paths.
The root contains `scratch/` for no-project files, `servers/` for server ownership records, `opencode-v2/` for
`<sessionID>.json` annotations and session locks, `followups/` for follow-up suggestions and admission records,
`session-marks/` for the recycle bin, pins, ToDo marks and continuation state,
and `provider-quota-v2/` for shared quota snapshots and polling locks. Annotation JSON includes `generationTiming`,
the text/reasoning boundaries used with OpenCode's token counts to estimate tok/s.
Quota disk sharing remains disabled on Windows until private ACL handling is supported.

Follow-ups use `followups/cache.json` with atomic replacement and a cross-process lock on all platforms.
Existing workspace caches are merged before the old workspace key is removed. Dismissals win over
older suggestions. Closing a card, accepting its action, or accepting a new prompt clears its text
while retaining admission records so it cannot be generated again. At most 512 turns retain suggestion
text; older turns retain only admission and dismissal metadata. Tests redirect this directory through
`VARRO_TEST_STATE_ROOT`, with no fallback to the normal state root.

The recycle bin, pins and ToDo marks use `session-marks/trash.json`, `pins.json` and `todos.json`, so
every editor window and Varro host of the same OS user shows the same marks. Each file has its own
cross-process lock, atomic replacement and a watcher for live updates. Removed marks keep the time of
removal, so a workspace that migrates later cannot bring them back. Varro keeps the newest 10,000
removals of each kind. Once older ones are dropped, a workspace that has not migrated yet loses its
old pins, and any bin entries and ToDo marks older than the dropped removals. Each workspace's old
marks are merged once and then removed from VS Code storage; migrated recycle bin entries get a new 24-hour
period because other hosts may still have been using those chats. Older Varro versions do not read
these files. Varro never replaces a file it cannot read or whose version it does not support.

`session-marks/continuations.json` shares automatic retries, scheduled **Continue after reset**
requests and Stops across Varro hosts. This lets one host send a scheduled prompt even when
several windows have the chat open. See [automatic continuation](prompt-delivery.md#automatic-continuation).

Varro deletes a chat permanently only while holding the recycle bin's lock and after rereading the
entry, so a chat restored in another window is kept, even if it was moved to the recycle bin again
since. Before deleting a chat or its children, Varro checks that the connected OpenCode server
has the matching chat. If it cannot verify the chat, the entry and its pin stay in place.
Automatic cleanup skips a busy bin or an unverified chat and retries later. Permanent deletion
clears the pin. Moving a chat to the bin and restoring it keeps the pin.

Saved, still-current suggestion results survive reloads and can be restored without another model call.
Once generation is admitted, closing the originating chat editor does not cancel its bounded attempt
while the extension host remains alive. This differs from shutting down the whole host: unfinished
generation is not guaranteed to recover after the extension host exits, even if OpenCode keeps running.
Other windows wait only a bounded time for a saved result and may receive no suggestions.

Varro retains the admission record and does not automatically retry the same turn, even after the
pending-wait grace period expires. The original request may already have consumed tokens or subscription
quota; retrying could charge for the same turn again. A pending admission is not a recoverable job.

Existing annotation directories at `$XDG_STATE_HOME/varro/opencode-v2/` and quota
directories at `~/.varro-provider-quota-v2/` remain intact. When needed, Varro creates
a symbolic link at the native path, or a directory junction on Windows, pointing
to the existing directory. Older and newer writers then share the same files and
locks, including atomic file replacements. This exposes a consistent native path
without moving live data. Read-only usage reports can read the old path without
creating a link. Separate existing directories at both locations are a conflict;
Varro does not automatically merge or overwrite them.

Update all editor installations before using a fresh state root. Older builds do
not know the new paths and can create separate legacy directories if launched
later. To relocate existing data physically, close all editor processes first and
preserve a compatibility link at the old path if older builds still need access.
Do not move or delete live server ownership records; existing legacy temporary
records remain in place until the corresponding server is retired.

These paths belong to the machine running the workspace extension host, including
SSH, WSL, and container hosts. OpenCode's database, service registration, provider
credentials, temporary attachments, and VS Code-managed workspace/profile storage
retain their owners' existing locations. Isolated test hosts use
`VARRO_TEST_STATE_ROOT` for all three state subdirectories and never use legacy
production paths.

## Workspace And Remote Environments

Varro requires a trusted, non-virtual workspace because it starts a process with access to workspace files. VS Code does not enable the extension in Restricted Mode or virtual workspaces such as repositories opened without a local or remote filesystem checkout.

Varro is a workspace extension. In Remote SSH, Dev Containers, and similar setups where VS Code runs workspace extensions remotely, Varro and the OpenCode server run on that remote extension host. In those environments:

- `127.0.0.1`, port `4096`, and a manually started OpenCode server refer to the remote host or container, not your desktop.
- The OpenCode CLI, `varro.server.command`, provider credentials, and OpenCode configuration must be available on that host.
- Files dragged from the desktop can use Varro's bounded content-upload fallback when their local paths are unavailable to the remote extension host.

VS Code WSL follows the same rule. Check the lower-left remote indicator before troubleshooting `PATH`, configuration, credentials, or session history. A window with a `WSL` indicator uses the distribution's Linux CLI and files; a normal local window uses the native Windows CLI and files.

These remote workspace environments support the recommended Varro-managed setup. Keep OpenCode alongside the extension host with `varro.server.autoStart` enabled. Connecting to a separately managed server uses [attach-only mode with reduced functionality](docker-server.md#feature-availability-in-attach-only-mode).

## Starting a chat

Choose a suggestion to put an editable draft in the composer. Nothing is sent until you send it. **Undo** clears the suggestion until you edit it. Clear the composer to see suggestions again.

Suggestions follow the selected workspace folder. A new folder gets setup ideas, while a window without a folder gets general coding prompts. Select the whole workspace to explore how its folders fit together. With live document context enabled, selected lines take priority over the open file.

Varro picks suggestions locally, without a model request. It uses the editor context, top-level project file names and Git status. For example, a test file gets prompts about coverage, a merge conflict gets resolution steps, and a feature branch gets a comparison with the default branch when Git identifies it.

**Hide suggestions** remembers your preference. Select **Suggestions** to bring them back. **Shortcuts** lists composer shortcuts in either view.

## What Varro Sends As Context

Varro can include more than the text in the composer.

- Working directory and, in multi-root workspaces, the open workspace-folder map
- Active file, when live current-document context is enabled
- Current selection, including unsaved selected text, or a bounded window of a dirty editor buffer when there is no selection, when live current-document context is enabled
- Selected terminal text
- Diagnostics from the active file when you explicitly attach current Problems with `/diagnostics`, or workspace problems chosen with `/problems`; both require `varro.chat.autoAttachProblems`, which defaults to `false`
- Explicitly attached files or folders
- Explicit line ranges attached from the editor selection command
- Pasted image attachments when the selected model supports vision, or path-backed images delegated through a configured `@vision` subagent
- Native PDF attachments when the selected model advertises PDF input support

The current document appears as a chip above the composer. Click it to disable or re-enable live current-document context. Varro saves this preference per project/workspace and keeps it across file changes and chat sessions until you toggle it again.

In a multi-root workspace, session history and search cover every open root. The session-list folder picker filters that workspace-wide catalog without changing where new work runs. A new empty chat follows the active editor's root; use the working-directory picker in the composer toolbar to choose another root. Existing and restored sessions always run in their recorded directory and cannot be moved between roots.

OpenCode still has one working directory per session. Varro tells the agent about sibling workspace roots and can attach or search files from them, but access outside the session's working directory remains subject to OpenCode's `external_directory` permission.

When the active file is also attached explicitly, Varro avoids duplicating overlapping line ranges.

## Open a chat from another VS Code extension

Call `varro.chat.openSession` with an OpenCode session ID in the VS Code window that has the chat's workspace folder open:

```ts
await vscode.commands.executeCommand<void>('varro.chat.openSession', { sessionId });
```

Varro looks up the session's recorded working directory. You can also pass `{ sessionId, directory }`, where `directory` is the absolute path of that folder on the extension host. In a multi-root window it can be any open root, even if another root is selected. The command rejects if it cannot resolve the session, the folder is not open in this window, or the supplied path does not match the session.

If the conversation already has a Varro editor tab, the command reveals it and navigates to the requested chat, including a child session. Otherwise it opens the chat in the Varro sidebar. The command cannot find another VS Code window or open a closed project.

## Add Context Manually

Use any of these flows to add more context.

- Right-click a file or folder in Explorer and choose `Varro: Add to Context`, or run `Varro: Add to Context` from the Command Palette to add the active file.
- With an editor selection, use the editor context menu entry that also appears as `Varro: Add to Context`, or press `Cmd+Shift+K` / `Ctrl+Shift+K`.
- Select terminal text and choose `Varro: Add to Context` from the terminal context menu, or press `Cmd+Shift+K` / `Ctrl+Shift+K`.
- Drag files or folders into the composer.

  For reliable drag and drop in VS Code, hold `Shift` before moving the drag into the VS Code window and keep it held until you drop. Drops without Shift can work when they enter Varro directly, but VS Code can intercept them before Varro receives any drag events. Waiting or hovering longer does not reliably release that interception. The attachment button avoids this routing issue.
- Use the attachment button beside the composer.
- Paste an image or PDF into the composer.
- Type `@path/to/file` to search files across all open roots. Multi-root results include their folder label.
- Type `@agent-name` to mention an available agent.
- Type `&` to search recent root sessions and insert a stable `session:<id>` reference. Session references in the composer and rendered responses open the referenced session.

Varro keeps at most five pasted images, with a maximum size of 5 MiB per image. In environments where other dropped items do not expose local paths, content-only drops are limited to 20 files, 10 MiB per file, and 50 MiB in total.

External folder drops without local paths attach a temporary copy, preserving nested files and empty folders. Each copied folder is limited to 20 files and 200 total entries, with the same size limits as content-only file drops. Folders that exceed these limits are rejected rather than partially attached. Use the attachment picker to reference larger folders available to the extension host.

### PDF attachments

Native PDFs can be picked, dropped, or pasted and are limited to 20 MiB in total, with filenames of at most 512 characters. Varro checks the PDF header, base64 encoding, and declared size, not whether the document is readable, encrypted, or structurally valid.

Select a model whose catalog advertises PDF input. Unsupported or unknown capability blocks sending and leaves the draft and attachment intact. There is no automatic file-reference fallback, OCR, text extraction, rasterization, or resend after a provider rejection. Remove the PDF or explicitly convert it yourself if your model cannot read it.

Send PDFs as regular prompts. V2 one-shot generation and configured-command PDF routing are not supported by this verification.

Advertised capability does not prove provider support. Native conversion was verified only with OpenCode 2.0.31, client 2.0.32, and a local OpenAI-compatible fixture receiver on October 16, 2026. No external provider/model combination is certified by that test. V1, older V2 releases, and separately hosted remote profiles remain unverified. See [PDF compatibility](pdf-compatibility.md) for the evidence and the upstream documentation disagreement.

### Add vision to a text-only model

Varro can delegate pasted images from a tool-capable text-only model, such as GLM, to an OpenCode subagent named `vision`. In Models, right-click an image-capable model and choose `Use for vision agent` to configure it globally for every workspace.

Existing project definitions remain overrides. Remove or move a project-local vision definition if you want that project to use the shared global assignment.

You can also add the following V2 agent to `~/.config/opencode/opencode.json`. Replace the example model with an image-capable model available from one of your configured providers:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "vision": {
      "description": "Inspects images for text-only parent agents",
      "mode": "subagent",
      "model": "openai/gpt-6-luna",
      "system": "Analyze every supplied image carefully. Return a concise textual description, including visible text, UI state, diagrams, errors, and details relevant to the parent agent's request.",
      "permissions": [
        { "action": "read", "resource": "*", "effect": "allow" },
        { "action": "edit", "resource": "*", "effect": "deny" },
        { "action": "shell", "resource": "*", "effect": "deny" }
      ]
    }
  }
}
```

The `vision` agent must be visible, have subagent or all mode, and have an explicit model that OpenCode reports as supporting image input. If the saved agent does not appear, follow the server restart guidance under [Models, Agents, Reasoning, And MCPs](#models-agents-reasoning-and-mcps). With a tool-capable non-vision parent model, pasted images are enabled automatically when this agent is configured. No `@vision` mention is required. Varro materializes the images as private temporary files and instructs the parent model to call the vision subagent with those files before responding. The parent model must be allowed to invoke the `vision` subagent. Vision-capable parent models receive images directly instead.

## Composer Behavior

- `Enter` sends the message.
- `Shift+Enter` inserts a newline.
- While a session is running, `Enter` and the send button queue a follow-up by default. `Ctrl+Enter` steers the current turn. On macOS, the menu shows `⌃Enter`, and `Cmd+Enter` also works. Set `varro.chat.busySendMode` to `steer` to reverse these actions.
- Both shortcuts queue when an approval is pending or your selected agent, model, or reasoning level differs from the running turn.
- The send menu offers `Queue`, `Steer`, and `Stop and Send` while a turn is running.
- `ArrowUp` and `ArrowDown` can step through previous user prompts when the composer is empty.
- `Cmd+Z` / `Ctrl+Z` undoes the last composer edit, including pasted text and file, image, or PDF attachment changes. `Cmd+Shift+Z`, `Ctrl+Shift+Z`, or `Ctrl+Y` redoes it.
- `Escape` closes any open composer popup or cancels message editing; otherwise, it returns to the session list without stopping a running session.
- `Tab` accepts the highlighted slash-command, mention, or session completion.
- Slash commands are available directly in the composer.

By default, unsent text and attachments follow you when you switch chats in the same view. Set `varro.chat.draftScope` to `perSession` to keep a separate draft for each chat. New Chat and the session list share a draft for starting a conversation. Switching the setting brings back the drafts you left in that mode.

Varro restores unsent text, explicit file and folder attachments, and pasted images after a reload. A prompt that OpenCode had not received yet returns to the composer too, but without its images. Queue a message to keep PDFs, terminal selections, and attached diagnostics through a window restart.

### Dictation with Handy or Hex

Open [Hex](https://github.com/anomalyco/hex) (recommended), finish the app's setup, then click the mic in the composer. If Hex is open but the mic is disabled, hover over it for setup instructions. [Handy](https://github.com/cjpais/Handy) also works, but adds the text only after you finish.

With a supported local Hex model, pause for a moment and the recognized text appears in your draft. Varro sends each phrase to Hex after about 600 ms of quiet and inserts the text at the caret as soon as Hex returns it. The mic stays on, so you can check the text and keep speaking.

Click **Done** to add the last phrase and stop. Click **Cancel** to discard the current recording and restore the original draft. While you record, the mic is hidden and the recording row takes the place of your attachments. They return when you finish. Typing, switching chats or hiding the view stops recording and keeps the text already inserted. Varro never sends the draft for you.

Continuous dictation uses Hex's desktop microphone and a temporary local Hex helper. Varro keeps audio in memory. The helper can load a second copy of the installed model, so the first phrase may take longer and memory use may rise while recording. Recordings stop after 10 minutes. Varro does not download models or change Hex settings.

With Handy, remote Hex models or Hex versions without desktop audio streaming, click **Done** to have the app insert the recording into the focused composer. Click **Cancel** to discard it. Disable Handy's Auto Submit to review text before sending.

To clean up what you said, click the icon to the left of **Cancel** in the recording row instead of **Done**. Varro finishes the recording, then asks a helper model to remove filler words, repetitions and false starts and to fix grammar and misheard words. Only the text from this recording changes. Undo brings back your own words. **Cancel**, or any edit while Varro is polishing, keeps the text as dictated.

Handy, Wispr Flow and some Hex setups insert the whole recording only after you stop. The button then waits for that text, however much of the draft was there before, and polishes it when it arrives. While it waits, a long recording stays in the prompt as text instead of becoming an attachment. Text you typed or dictated earlier is kept, and Varro adds a missing space where the two meet.

Polishing sends the dictated text and up to 2,000 characters of the draft on each side to the model. Varro picks the model like [commit messages](#generate-commit-messages) do, but without a setting of its own, so an explicit choice comes from OpenCode's `small_model`. It does not add anything to your chats.

Press `Ctrl+Alt+M` (`Ctrl+Option+M` on macOS) while a Varro chat has focus to start dictating, and again to finish. It does the same as clicking the mic and then **Done**, also when a narrow composer hides the mic. To change the key, open **Preferences: Open Keyboard Shortcuts**, search for `Varro: Toggle Dictation` and edit its keybinding. You can also add it to `keybindings.json`:

```json
{
  "key": "ctrl+shift+space",
  "command": "varro.chat.toggleDictation",
  "when": "varro:chatFocused"
}
```

Include `Ctrl` or `Cmd`, or use a function key. Other keys can also type a character into your draft. Without the `when` clause, the key works anywhere in VS Code and opens the chat you used last.

[Side questions](#side-questions) take dictation too, with the same mic and shortcut. The recording stays on one line: X discards it and the check mark finishes it. There is no AI polishing, and the mic shows only while the dictation app is ready. Beside the chat, the shortcut starts dictation in the input that has focus, and pressing it again finishes the recording from either one. Only one input can record at a time. Minimizing or closing the side question stops its recording.

Varro prefers Hex when both apps are running. It checks standard installation locations and `PATH`. Handy needs CLI remote-control support. Hex needs `hex status --json` and `hex dictation start|stop|cancel --json`. Both integrations require a local desktop extension host. They are unavailable over SSH, in WSL and in containers.

### Side questions

With an OpenCode V2 conversation open, type `/btw Why did that test fail?`
or choose **Ask side-question** from the conversation's title menu. `/btw`
without a question opens an empty form.

Under 960px, the side question opens as a dialog over the chat, below the chat header.
Back, the title menu, the running badge, and New chat keep working while it is open.
From 960px, it opens in a column to the right of the chat instead, and you can keep
reading and sending messages next to it. The session list stays where it is on either
side. **Expand** gives the side question the whole chat area, and **Collapse** puts it
back beside the chat. Resizing the window keeps the draft, scroll position, and
running request.

**Minimize** turns the side question into a row above the input and keeps its request
running. The row shows **Running**, **Answer ready**, or **Failed**; select it to
return to the same answers, draft, and scroll position.

X or Escape closes the side question. The row then offers **Undo** for 5 seconds,
paused while the pointer or keyboard focus is on it. A running request is canceled only
when that time ends. An empty side question closes at once.

When the input's panels are grouped into tabs, the row is in the **Side** tab, which
also shows its status or the seconds left to undo. Minimizing or closing selects the tab.

Asking again with `/btw` while a side question is open or minimized continues it, with
the context captured for the new question. If a request is running, the question waits in
the side question's input. If it does not fit there, or the side question is full, it stays
in the main input with a warning. After closing one, `/btw` starts another.

Before the first question is sent, the dialog shows the independently centered
Varro logo with the same hover effects as new chat and one dim caption below it.
The welcome disappears when you submit, but its height remains the dialog's minimum,
subject to the available viewport height.

During active work, the send-options menu also offers **Side question** above
**Stop and Send**. This asks the current draft without needing `/btw`, queueing it,
or interrupting the main task. Existing attachments stay in the main composer.

The side question uses the chat's message bubbles and rich prompt composer,
without repeated Question/Answer labels. Question bubbles show at most two lines,
with longer text scrolling inside the bubble. Main-chat bubbles are unchanged.
Enter sends; Shift+Enter adds a line, and
the usual undo/redo shortcuts work. Follow-ups include
the earlier side questions and answers as context without adding them to the main
conversation. The **Copy** button below each answer copies the whole answer as
Markdown. It appears on hover or keyboard focus. To copy part of an answer,
select it and right-click. Choose **Copy** for plain text or **Copy markdown**
to keep formatting.
Send/Stop is vertically centered beside the input.

The side input stays at one-line height and keeps the caret's line vertically
centered while typing or moving between lines. Neighboring lines can peek into
the padding above and below rather than expanding the composer. These edges fade
smoothly, and the scrollbar is hidden without disabling scrolling. Each response's divider
shows elapsed request time, measured from sending the question to receiving the
completed answer. Varro does not show token counts for side answers.

Side questions accept text only. Pasting an image shows a warning and does not
attach it. If the clipboard also contains plain text, that text is still pasted.

Text contexts, captured editor/terminal selections, diagnostics, pasted text, and
file/line references use the main chat's attachment formatting and chips. Context
is captured when you open or continue the side question and retained in its local
history. Unchanged context is not sent again. File and line
references do not automatically read files; contents are available only when captured
text or the existing conversation provides them.

Images, PDFs, inline subagent/skill directives, commands, and other-conversation
directives disable side-question sending instead of silently dropping prompt content.
The typed question is limited to 8,000 characters. Captured context does not count
toward that limit: the question, its context, and earlier side questions and answers
share a 128,000-character budget. Unsaved text from the current file is captured
automatically and counts toward the budget. If a question does not fit, Varro keeps the
main draft and attachments and names the largest item with a way to remove it, such as
saving the file, clicking its chip to exclude it, or removing the attachment. Context is
captured when you ask with `/btw` or the menu, so ask that way again after changing
attachments.

While the first answer is pending, the side question shows just the question and animated
Thinking indicator, without an input or Stop button. Close with X to cancel, or minimize
it to keep waiting.
After the first answer, the follow-up composer stays available, with request-local
Stop while a follow-up is pending. Native V2 transient generation returns a completed answer,
not token deltas, so side answers do not stream. Stopping the request does not
guarantee that the provider stopped generation or billing.

Side questions use the conversation's current native model and context. They cannot
run tools or edit files. Each question is a normal model request and may incur usage.
Threads are bounded to 12 answers and the 128,000-character budget, which is separate
from the main conversation's context window;
when full, start another side conversation instead of silently losing earlier context.

The menu preserves your composer draft and attachments. The slash action consumes
only its command text, leaving existing attachments in the composer. Closing a side
question cancels only its request where supported, never the main task. Errors stay
in the side question with a Retry action. If you already started another question, Retry
repeats the failed one with its original context and leaves the new draft in the composer.

Opening another conversation hides the side question without closing it. A pending
answer keeps generating, and returning to the conversation shows it again with its
answers and unsent draft. Each conversation keeps one side question, in memory only.
Open and minimized side questions keep their history and draft while Varro
reconnects. Stopping the server, switching servers, deleting or moving the
conversation, or reloading the window discards the side question.

Side questions work while the main task is running or waiting for input. `/btw`
shows only Send, never Queue, Steer, or Stop and Send. It uses a read-only snapshot
of the current context without pausing the task or resolving its pending requests.
Side questions require native V2 transient generation support. Unsupported servers report
an error rather than sending a normal message or creating a helper conversation.

### Queued Messages

Queued messages belong to the session where they were created and dispatch from top to bottom when that session is connected and idle, even while another chat is active. A pending permission, question, edit, failed dispatch, or steering request prevents automatic dispatch for that session until it is resolved.

- Drag the handle, or focus it and press `ArrowUp` or `ArrowDown`, to reorder messages within the same session.
- Pause or resume an individual message. `Option`/`Alt`-click applies the same action to every queued message for that session.
- Press `Cmd+S` / `Ctrl+S` in the composer to save a paused message without losing your place in the chat. Saving also marks the session as ToDo, so you can find it in the session list. Sending any prompt in that session, or deleting its last paused message, clears the mark. Switching chats while editing it saves your changes and keeps the message paused in the same queue position. Choose **Edit** to continue or **Cancel** to discard the current edit.
- Send a queued message immediately as a steering message, retry a failed send, edit it when the composer is clear, or remove it.
- Text, selected agent, files, diagnostics, terminal selections, pasted images, and native PDFs are persisted in VS Code workspace state across window and webview reloads. Binary attachment data stays in extension-host persistence instead of synchronous webview storage.
- Successfully dispatched and explicitly removed messages leave the queue. Failed messages remain available for retry.

Pending steering messages stay visible above the composer tabs until OpenCode applies them to the current turn. The **Queue** count includes only queued follow-ups.

On OpenCode v2.6.5 and later, **Resume steering** would also run prompts queued
on the server. If Varro finds both kinds of prompt in the server inbox, it
leaves them pending. Review and clear the queued prompts in OpenCode before
retrying. Follow-ups still in Varro's local queue do not block steering.

Commands offered in slash-command completion include:

- `/skills` browses skill commands loaded from OpenCode
- `/problems` attaches all workspace problems or lets you choose individual problems, when `varro.chat.autoAttachProblems` is enabled
- `/mcp` or `/mcps` selects MCP servers or signs in
- `/connect` opens the provider connection dialog
- `/settings` opens VS Code Settings filtered to Varro
- `/export` opens a JSON export of the current session in the editor
- `/stats` opens a Markdown token and assistant-duration report across all OpenCode projects, with sections for Today, Yesterday (local calendar day), and the last 7 and 30 rolling days; `/stats all` also includes retained all-time usage
- Usage reports include local V1 and V2 sessions. For migrated sessions, including Varro imports, only the session with the latest update time contributes usage. Equal update times prefer V2.
- `/compact` or `/summarize` compacts conversation context
- `/btw` asks a side question without interrupting the task, on v2 with a session open
- `/pause` interrupts the current run and pauses queued messages, on v2 with a session open
- `/init` analyzes the workspace and creates or improves `AGENTS.md`
- `/review` asks the agent to review current workspace changes
- `/ralph` starts a Ralph loop from a plan or spec document

Custom OpenCode commands loaded from your local config also appear in the same completion list. Skill-sourced commands are browsed through `/skills` instead of being mixed into the main slash-command list.

`/stats` scans the last 30 days of retained OpenCode history across projects and opens an untitled Markdown report. It reads and aggregates the local OpenCode SQLite database in a worker so large transcripts do not block the extension host. It groups token use and total completed assistant duration by provider and model. Use `/stats all` when you need the slower all-time scan, including preserved usage archives. All-time reports have no message-count cap and deduplicate prompt identities in temporary SQLite storage rather than retaining them in JavaScript sets. They can run for up to 10 minutes while rows advance and stop after 60 seconds without row progress. Recent reports keep their 30-second limit, 250,000 qualifying-message aggregation cap, and 1,000,000-message scan cap. Both modes stop above 4,096 provider/model routes. History deleted without a usage archive cannot be recovered.

Both report modes abbreviate token counts with up to one decimal place, such as `1.3K`,
`35.1M`, or `1B`. Prompt counts remain exact. Cache rate is
`cache read / (input + cache read + cache write) × 100`; each model and the total row
use summed token counts rather than averaged percentages. A dash means no input-side
tokens were recorded. These columns use the existing usage aggregates without extra
history or timing reads. Generation speed, TTFT, and request logs are not included.
CSV exports retain exact token counts.

Set `varro.usageReports.statusBar` to `tokens` to keep today's total in the status bar, such as `421M` or `1.2B`. Hover for the exact total and provider totals, or click to open the full report. Set it to `tokensAndDuration` to add today's duration, such as `1.2B · 56h`, and a duration for each provider on hover. The duration uses minutes below one hour, one decimal below 10 hours, and whole hours after that. Work done in parallel adds up, so it can exceed 24 hours.

The total is read in a worker with the same counting rules as the report's Today section, including compactions, imported sessions, forks, and preserved archives. It can still differ from the report:

- It refreshes after a response finishes, at most every 30 seconds, and resets at local midnight. Responses still running are not counted. Work done outside this window's OpenCode server appears at the next refresh.
- It reads only sessions updated since yesterday began. A response that finishes today in a session last updated before that is missing until the session is updated.
- Usage without a recorded provider, such as session titles, is grouped as `Unattributed`.
- It is hidden in attach-only mode, including when `varro.server.autoStart` is off and Varro did not start the server, and while no server is connected.

**Duration** in `/stats` and session reports adds up how long each completed assistant
step took, from its request until its last tool call finished. How waiting affects that
total depends on what the step was waiting for:

- **Questions:** Time spent only waiting for your answer to a question is subtracted,
  including in past sessions. If another tool ran while the question was open, that
  time still counts. On v2, so does time when the model was still responding.
- **Permissions:** Time spent waiting for you to approve or reject a permission
  request is included. OpenCode does not record when a request was shown or answered,
  so the wait cannot be told apart from the tool's own run time.
- **Paused sessions:** Time after you pause a session with `/pause` is not counted.

Sessions deleted by an earlier Varro version keep question waits in their duration,
because their archived statistics do not include tool call times.

V2 reports include side questions, cache warming, session titles, and compaction.
These affect token counts and cache rates without adding prompts or assistant
duration. Side questions and warming share the **Session generation** row.

Varro credits completed compactions to the provider and model recorded on the
summary. It first matches the token counts to a retained compaction event in the
same session. Otherwise, it uses the summary's creation date and takes the tokens
from the session's remaining counters only if every count fits. Usage without a
recorded model stays **Unattributed**.

Default V2 servers do not retain event history. Varro also reconciles cumulative
native session counters against message and retained-event usage. The remainder
appears under **Undated session usage**, not in Today or the rolling windows. It
is included in **All time**. This remainder can include side questions, warming,
titles, compaction, or usage whose history is missing; its date, model, and request
count cannot be recovered. `/stats` reconciles the sessions selected for its recent
scan; use `/stats all` for older sessions too. Old assistant-only archives cannot
recover counters they did not preserve.

API-only V2 reports read finite, byte-bounded session logs as well as message
histories. Missing, oversized, or malformed logs produce an auxiliary-usage warning
instead of a silently complete total. These reports inspect retained sessions
without a last-update date filter, still capped at 250 sessions; run reports on
the server host for larger histories. They do not read an unrelated local database.

Some commands only appear when they apply. `/ralph` appears before a session exists, `/export` appears after one exists, and `/init` appears when the workspace can be initialized.

Typing `/thinking` or `/reasoning` directly toggles thinking blocks. Both names are hidden from suggestions.

`/diagnostics`, `/fork`, `/abort`, `/stop`, `/undo`, `/revert`, and `/redo` can be submitted directly when applicable but are intentionally hidden from slash-command completion. `/undo` or `/revert` undoes the last turn, meaning your prompt and all of its responses. Run it again to step back one more turn. `/redo` brings back everything that was undone. These session-level actions are separate from composer undo and redo. `/diagnostics` requires `varro.chat.autoAttachProblems`; when it is off, Varro reports that Problems context is disabled.

OpenCode only stages a rewind until the next message, whether `/undo` ran in Varro, the OpenCode TUI, or another client. Varro hides the rewound messages and shows a **Rewound** row above the composer. **Restore** brings the messages back, along with any file changes the rewind rolled back. On v2, **Apply** removes them immediately; otherwise, your next message removes them.

Use `Varro: Open Global AGENTS.md` to edit OpenCode's global instructions. `Varro: Initialize Project AGENTS.md` creates the project file when needed, opens it, and starts a new chat with `/init` ready to send using the current model.

### Export all-time usage as CSV

Run **Varro: Export All-Time Usage to CSV** from the Command Palette and choose a `.csv` destination. Cancelling the save dialog does not query history or write a file. The command reads the local OpenCode database and `opencode-stats.db` without starting the server or fetching full transcripts through the API. It refuses attach-only connections rather than exporting an unrelated local database. Run it on the OpenCode server host.

Each row groups recorded usage by **UTC day, provider, model, reasoning setting, and usage source**. Imported V1/V2 copies and live/archive duplicates use the same newest-complete-snapshot selection as `/stats`. Assistant days use recorded completion time, with pause and original migration-time corrections; unfinished records fall back to creation time. Auxiliary days use the usage event's timestamp or, for compactions recovered from counters, the summary's creation time. The export reads large assistant envelopes without the interactive report's message-body-size filter.

Columns:

```text
day_utc,provider,model,reasoning_setting,messages,input_tokens,output_tokens,reasoning_tokens,cache_read_tokens,cache_write_tokens,total_tokens,reported_cost_usd,costed_messages,usage_source,auxiliary_requests,costed_auxiliary_requests
```

- `reasoning_setting` is the model variant recorded on the assistant message or completed compaction. Missing values, including older archives that did not retain this field, are `unknown`. New cleanup archives preserve the recorded variant. `reasoning_tokens` is a separate token count.
- `messages` counts contributing assistant message records, not user prompts or conversation turns. It is zero for auxiliary usage rows.
- `usage_source` is `assistant`, `generate`, `title`, `compaction`, or `unrecorded`. `generate` includes side questions and cache warming when events were retained; the backend does not distinguish them. `unrecorded` is the reconciled remainder of native session counters and uses `unknown` as its day. Compaction rows retain the recorded model when available. Other auxiliary rows use `unknown` for provider, model, and reasoning setting.
- `auxiliary_requests` counts contributing native usage events and completed compaction records recovered from counters. One compaction record can summarize several model calls. `costed_auxiliary_requests` counts records with nonnegative costs. Both are zero for assistant rows and blank for `unrecorded` rows, where request counts are unknown.
- `total_tokens` uses the reported total when present, otherwise the sum of the exported token components. Missing component counts follow `/stats` and contribute zero. Provider-specific accounting can differ from invoice totals.
- `reported_cost_usd` sums only recorded nonnegative costs and is blank when none are known. `costed_messages` shows assistant-message coverage; `costed_auxiliary_requests` shows auxiliary coverage. Zero reported cost is distinct from an unknown cost. Prices are not recomputed from today's model catalog. Provider-side activity outside retained history is not included.

For `unrecorded` rows, the cost is the remaining native session cost after known
message and event costs. Request-coverage columns stay blank because the backend
did not retain a request count. Floating-point subtraction noise is ignored.

Output is UTF-8 with a BOM and CRLF line endings for spreadsheet compatibility. Commas, quotes, and line breaks in identifiers are quoted correctly. Formula-like identifiers are prefixed with an apostrophe so spreadsheets treat them as text. No prompts, responses, tool output, or attachment data are exported. Database and archive files, symlinks, and hard-linked aliases of database files are refused as save destinations.

Aggregation runs in a cancellable database worker. Large CSV exports can run for up to ten minutes, but stop after 60 seconds without an increasing scanned-row count. Repeated phase messages do not extend that timeout. Progress reports every 10,000 records and periodically during slower scans; Cancel terminates the worker before a CSV is written. Existing destination files remain untouched on query failure or cancellation. Interactive usage reports and cleanup retain their separate 30-second deadlines.

The CSV query extracts one compact scalar tuple per usage record and avoids unused prompt-parent lookups and full-body length scans. It does not load transcript bodies into the extension host. The export still stops with an error above one million scanned usage records, 100,000 daily rows, or 64 MB of CSV output. The live database and archives are read-only throughout export.

## Sessions

**Varro: Delete Old OpenCode Sessions** removes history across all projects, oldest activity first, after preserving usage statistics. On V2 it includes dormant V1 records in the matching database, not just sessions visible through the API. The confirmation shows legacy counts and warns that V1 maintenance stops and restarts OpenCode, requires idle work, and needs other clients closed. Original timings needed by retained V2 usage are preserved first. Optional trimmed transcripts retain parent prompts and responses but omit subagent sessions. Progress uses stable stages; **Show details** opens diagnostics. See [session cleanup](session-cleanup.md) for retention, recovery, and attachment protection.

About's **History age** uses the oldest remaining stored session, including retained V1 history, rather than the database file creation date. **Reusable space** shows freed SQLite pages that have not been returned to disk. Use **Varro: Compact OpenCode Database** or About's **Compact database...** button for separately confirmed offline compaction. It requires a local managed server, stops and restarts OpenCode, and checks available disk space before maintenance. Back up first and close other clients.

Sessions from every open workspace root appear in one catalog. Use the folder filter above search to narrow the list; it defaults to `All folders`. Folder labels appear only when multiple roots are open. The default list is split into `Recent`, `Archive`, and `Recycle Bin`. `Archive` is a UI grouping for older ordinary sessions; opening it does not alter those sessions in OpenCode. Pinned and active-state sessions remain surfaced, while other sessions are ordered approximately by activity age.

If a workspace folder was deleted or renamed, the session list reports an incomplete load rather than
interpreting that folder as empty history. Available roots still load; cached history and queues for
unavailable folders remain. Opening an affected conversation explains how to restore the folder or
reopen its new location. Varro does not recreate folders, relocate conversations, or submit prompts
automatically. Incomplete status and pending-decision snapshots are rejected so existing state is not
cleared by a failed read.

- Start a fresh session with `Varro: New Session` or the new chat button. Right-click the button to choose `New Chat`, `New Chat Editor`, or `New Chat Window`. Crafted composer text is kept for the new session, while file, image, terminal, and message-edit context is cleared.
- Open the session list from the back button in the header.
- Search uses OpenCode's native root-session search across loaded and older history and returns up to 30 results. Matching fields depend on the installed OpenCode version. Run `Varro: Search Sessions` to open and focus search directly.
- Filter or jump to `Running`, `Needs attention`, `Failed`, `Plan ready`, and `Completed` sessions from the header badges. Right-click any badge to list the sessions behind all of them, most recently updated first, and choose one to open it. `Option`/`Alt`-click a session there or in the session list to open it in an editor tab.
- Set `varro.chat.defaultOpenMode` to `editor` to open chats in editor tabs by default. This applies to the session list, the status badges and the new chat button. `Option`/`Alt`-click a chat to open it in the sidebar instead. If the chat is open in an editor tab, this closes the tab.
- Open sub-agent sessions from the parent session row when they exist.
- Top-level sessions can be renamed, pinned, or moved to the recycle bin. Drag a pinned session's handle, or focus it and press `ArrowUp` or `ArrowDown`, to reorder pinned sessions. Pins, ToDo marks, and the recycle bin stay in sync across windows. Any session can open in the sidebar, an editor tab, or the OpenCode TUI, and its ID can be copied. Opening an editor session in the sidebar closes its matching editor tab. OpenCode has discontinued sharing. Existing v1 share links retain an **Unshare session** action to clear the local link.
- Deleted session roots move into a recycle bin section where you can restore them or delete them permanently for 24 hours before they expire.
- Stop the active run with `Varro: Abort Session`.
- Use `/export` to open the current session as JSON in the editor.
- Changed-file rows open the selected session's before/after snapshot in VS Code's native diff editor when OpenCode provides both sides, with the working-tree Git diff as a fallback.
- Use the conversation-turn rail beside the transcript to jump between user prompts. If the target turn is outside the loaded message window, Varro loads older history before navigating to it.

The indicators at the top of the chat summarize activity in other sessions. Select one to open the matching session directly or show all matching sessions. Their colors follow the active VS Code theme, but normally appear as follows:

| Indicator | Meaning |
| --- | --- |
| Number inside a spinner | Sessions that are running. The number is the session count. |
| Blue dot | Sessions waiting for an answer or permission. |
| Red dot | Failed sessions you have not opened since the failure. |
| Yellow dot | Completed plans you have not opened since the latest plan update. |
| Green dot | Sessions with completed work you have not opened yet. |

The session list uses the same status colors. Folder and worktree group headers show each distinct status among their sessions once. Hover over any indicator to see its meaning.

Opening a session fetches the newest 200 messages. Scrolling to the top automatically prepends the next 200-message page while preserving the visible position. If an earlier page fails to load, the history boundary changes into a `Retry` action.

If you were reading earlier messages when you left a conversation, opening it again returns to the same place. When replies arrived in the meantime, the jump button above the composer reads **New replies**. A conversation you left at its end opens at the latest message, as does one opened from a notification or with a permission or question waiting. Reading positions stay in memory for up to 8 hours, for the 20 most recently left conversations, and a window reload clears them.

With the sidebar chat focused, press `Ctrl+E` or `Cmd+E` on macOS to open the current session in an editor tab. Press the same shortcut in that tab to move the chat back to the sidebar and close the tab. The tab and sidebar keep separate drafts. If the tab has an unsent draft or attachments, Varro asks before discarding them.

With Varro focused in the wide layout, press `Ctrl+L` or `Cmd+L` on macOS to cycle the sessions list through **Right → Left → Hidden → Right**. Varro saves your choice in `varro.chat.sessionsPaneSide`. When the pane is hidden, use **Back to sessions** to browse the list without changing your preference.

If the sidebar is hidden, Varro can show VS Code notifications when a plan is ready, a top-level session fails, or the agent is blocked on a permission or question. The Varro view icon shows a badge with the number of permissions and questions waiting outside the visible chat. It also exposes a status bar item that summarizes waiting or completed top-level sessions, including ordinary completed sessions that do not produce a notification, and alerts in sibling workspaces. Clicking that item opens pending-attention sessions first, otherwise it focuses Varro.

If VS Code reloads while a session was running, Varro reconnects and restores canonical history and pending inputs. OpenCode V2 owns automatic execution recovery; Varro does not send a second restart-continuation prompt. Older V2 versions or standalone services may require an explicit follow-up. V1 retains Varro's existing elected-owner continuation. Recovery can repeat external effects, and active shells are not preserved as durable processes. See [restart continuity](restart-recovery.md).

## Plans, Reviews, And Ralph

- `/review` sends a review prompt for the current workspace changes. From a blank chat, it creates the review session before sending.
- `/ralph` opens a form where you pick a plan or spec document, set an iteration cap (default `10`), optionally choose a model and reasoning variant, and can override the loop prompt template.
- Ralph manager, iteration, and repair sessions run in `Full access`, independently of the permission mode selected in the composer. Review the plan and prompt before starting the loop.
- A Ralph run creates a manager session with a dedicated dashboard plus one child session per iteration.
- After each iteration settles, the Ralph manager sends a separate verification turn and expects lines like `<name>: PASS`, `<name>: FAIL - <cause>`, or `<name>: SKIPPED - <reason>`.
- Each iteration takes the first actionable incomplete plan item and must update plan progress or report a blocker. Verification runs checks relevant to that iteration and avoids repeating a reported check unless matching files changed.
- If verification fails, Ralph can spawn up to two repair sub-agents for that iteration before the loop moves on.
- Ralph can pause, resume, or stop from the dashboard. It stops early when the plan starts with `DONE` and the latest completed iteration has no failed verification; otherwise it runs to the iteration cap. If the cap is reached with unchecked plan items or failed verification, the run is marked `incomplete` and can be continued with a higher limit. Manual stops and iteration errors terminate the run separately.
- Sessions that finished with the `plan` agent surface as `Plan ready` in the session list.
- The latest plan response can be opened as a saved markdown plan document.
- The latest plan response can also be handed off to the build flow so Varro continues with implementation instead of revising the plan.

## Models, Agents, Reasoning, And MCPs

Varro loads agents, models, and MCP tools from your local OpenCode configuration.

Varro watches OpenCode's global configuration and authentication files and refreshes provider and model state when OpenCode is idle. A refresh waits while agents are running or questions or permission requests are pending. Changes made through Varro's Models view follow the same safe refresh flow.

External edits to project-level OpenCode configuration may not be detected. If agents, models, commands, skills, MCP servers, or other settings do not reflect the saved config, open the Command Palette and run `Varro: Restart Server`. Varro checks for active work before restarting a server it manages. If active work blocks the restart, finish or abort that work and run the command again. If you started `opencode serve` yourself, restart that process from its terminal.

- Pick the agent from the composer toolbar.
- Pick the provider/model from the model picker.
- Choose a reasoning variant when the selected model exposes variants.
- Open the MCP picker to connect or disconnect session MCPs.
- Turn on `varro.vscodeMcp.enableIntegration` under **Varro > Utilities** to give chats and their subagents read-only access to VS Code diagnostics, symbols, definitions, references, and hover information. This requires a trusted local folder and Varro-managed OpenCode 2.5.1 or newer. The integration is off by default. This setting controls it for all chats, so it has no entry in the MCP picker or **Manage MCPs**.
- Turn on `varro.vscodeMcp.enableBrowser` in the same section to let chats and their subagents use VS Code's integrated browser. They can open, list, read, click, type in, navigate, and screenshot `http` and `https` pages. It's off by default, works with or without the read-only tools, and has the same requirements. Varro offers only the actions your VS Code version supports, and none if `workbench.browser.enableChatTools` is off or `chat.disableAIFeatures` is on.
  - Browser actions follow the chat's permission mode like any other MCP tool. VS Code also asks you to confirm each new page and each navigation to a URL, even in **Full access**.
  - A chat and its subagents can use the pages they opened. To let a chat use one of your own tabs, select **Share with Agent** in that tab's toolbar. The first chat to use a shared tab keeps it until you close the tab or stop sharing it. Links that open a new tab don't share it, so share that tab if the chat needs it.
  - This separation applies between Varro chats. VS Code's own agents can also use pages that are shared with agents, including those Varro opens.
  - If a page shows a dialog or file picker, handle it yourself in the browser before the chat continues.
- MCP servers that require OAuth open an authorization flow with code entry and saved-credential recovery. Servers that require a pre-registered OAuth client show configuration guidance instead of starting an unsupported flow.
- Open the model picker footer to hide or show providers and individual models.
- Pin frequently used models to a dedicated group in the picker, or assign a local display name from the Models view. These preferences do not change the OpenCode provider/model ID.
- Use the add and disconnect actions in the Models view to connect or disconnect provider credentials. Option/Alt-click either action to use OpenCode's terminal manager instead.
- In the Models view, right-click a model and choose **Use as small model** on OpenCode v1 (`small_model`) or **Use for session titles** on v2 (`agents.title.model`). V2 shows one `title` badge even when it reads a v1-format `small_model` setting. The same menu offers assignments for available subagents, commit messages, and auto-approval. Small-model, title, and ordinary agent assignments update the project OpenCode configuration after checking for unsaved or concurrent changes. The vision-agent assignment writes to global OpenCode configuration and is available across workspaces; its menu entry is available even before the agent is configured. Only image-capable models can be assigned to vision. Commit-message and auto-approve assignments update their VS Code user settings instead. Model tags include inherited global assignments, with project overrides taking precedence. Open Models views refresh their tags when shared configuration changes.

The Models view also shows whether a model exposes tools, variants, vision support, and a known context-window size. A lightning marker identifies GPT model names containing `Fast`; its tooltip notes that fast models can be more expensive.

### MCP and skill defaults

Select **Manage** at the top of the MCP picker, or run `Varro: Manage MCPs`, to open MCP settings. Use the **Global** and **This project** tabs to choose which servers connect automatically. Unchecked servers stay available on demand. These settings update OpenCode configuration, including the startup connection setting.

- A project setting takes priority over Global, and **Use global** removes it.
- Choosing the global value writes no project entry.
- A project entry with its own connection settings is kept until you edit it in the config file.
- Project-only servers must be added to global OpenCode configuration before their global setting can be changed.
- Defaults are editable when sessions are idle and file-based configuration is available. Attached servers must be configured on their host.

Select **Add** in MCP settings to add a server to the selected tab's scope. **Describe** starts a setup chat: describe the server or paste a link to its docs or repository, and **Start setup chat** opens a new Build chat with the selected model that guides you through installing it. **Paste JSON** adds one or more server entries directly; existing entries stay unchanged.

Right-click a server, or select its **More actions** (`...`) button, for more actions:

- **Show definition** opens the OpenCode config file at that server's entry.
- **Hide from list** removes the server from this list, the MCP picker, and the composer's MCP count. It does not disconnect the server or change its startup setting. Use **Show hidden** in MCP settings to bring it back.
- **Delete MCP server** removes the entry from the selected tab's config file, or from the file that defines it when the selected tab has no entry. Varro names the affected files and asks for confirmation first. Deleting a global server also removes this project's on/off override for it.

The MCP picker keeps its own session selection without changing defaults. On-demand servers stay visible and connect when selected. Connections are shared, so a server needed by a running session or child task remains connected until that work finishes. Selection is not per-session tool isolation.

Use **Manage Skills** in the Varro view's `...` menu, or run `Varro: Manage Skills`, to see the skills OpenCode discovered and turn them on or off with the same **Global** and **This project** tabs. Turning a skill off adds a `skill` deny rule to OpenCode permission configuration, and **Use global** removes the project rule. A skill from an MCP server has an **MCP** badge, which names the server if it differs from the skill. Hover the skill to see the full `<server>:<skill>` ID that rules and the composer use. When Varro is only attached to the server, the list is read-only: edit those rules on the server host. Right-click a skill, or select its **More actions** (`...`) button, for more actions. **Show definition** opens a local skill's `SKILL.md`, and you can also hide the skill from the list or delete it. Hiding also removes the skill from the composer's `/skills` list and suggestions, but does not turn it off: agents can still use it, and typing its full name still runs it. Use **Show hidden** in Skill settings to bring it back. Deleting asks for confirmation and moves the skill's folder to the Trash; built-in, downloaded, and plugin or MCP skills cannot be deleted here. Select **Add** to install a skill the same way: describe what it should do or paste a link to an existing skill, then **Start setup chat**.

### Follow-up suggestions

Follow-ups suggest optional next actions after a completed Build response. They require OpenCode V2 and are enabled by default, using the session's model and reasoning. Override the model with **Use for follow-ups** in a model's context menu or `varro.followups.model`. Opt out with `varro.followups.enabled: false`.

Generating suggestions sends the current request and answer for extra inference that may consume tokens or subscription quota. Varro does not backfill history or create helper chats.

Hover a suggestion to preview its prompt. Click to send it, preserving your agent, permissions, draft, and attachments. When two or more suggestions are compatible, an **All** button (also **Send all follow-ups** in an action's context menu) sends them as one combined request.

Right-click a suggestion and choose **Add to prompt** to combine it with your own instructions. If you are typing in the composer, the follow-up becomes a chip at the cursor. Otherwise, or when the draft is empty, it is attached above the input. Hover the chip to see the full prompt.

### Inline prompt completion

Inline prompt completion is off by default and requires v2 with a supported direct API-key connection. Right-click an eligible model in the Models view and choose **Use for prompt completion**, or set `varro.promptCompletion.model`. Choose **Don't use for prompt completion** to disable it.

After a typing pause, Varro sends the draft, up to ten recent user prompts, and the latest agent reply from that chat directly to the model. Credentials stay in the extension host. `Tab` accepts a suggestion, `Escape` dismisses it, and `Enter` sends only typed or accepted text.

**Test prompt completion** makes a sample API call that may consume usage but sends no conversation history.

### Web search

Web search lets the agent look up current information beyond its training data and cite sources. OpenCode supplies the search tool and providers; Varro displays their results and any requests for input.

When Varro launches an OpenCode V2 server and no search preference exists, it supplies this temporary runtime default:

```jsonc
{
  "websearch": {
    "provider": "random",
  },
}
```

This avoids interrupting the first search with a provider-selection prompt and does not prefer a particular provider. In `random` mode, OpenCode selects an available provider and keeps it for that session. After an HTTP 429 rate-limit response, it retries with another available provider. If every provider is cooling down, the search fails.

Varro preserves explicit search configuration and choices previously saved through OpenCode's selection prompt, including disabled search. The fallback does not edit your config files or saved preferences, change tool permissions, or make searches by itself. V1 and externally managed servers keep their existing behavior. Caller-provided `OPENCODE_CONFIG` also disables Varro's runtime injection.

Search queries are sent to external search providers. Available providers, credentials, rate limits, and possible charges depend on your OpenCode setup. Selecting `random` does not provision accounts or guarantee free searches. See [OpenCode's web search documentation](https://opencode.ai/docs/websearch) for provider details.

To choose a provider explicitly, add this to your global `~/.config/opencode/opencode.jsonc` or project `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "websearch": {
    "provider": "tavily",
  },
}
```

To disable the built-in web search tool instead:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "websearch": false,
}
```

Global config refresh rechecks the fallback before reloading OpenCode. For external project config edits that do not take effect, use `Varro: Restart Server` after active work finishes. Attached servers must be configured on their host.

### Configure Primary Agents

Define primary agents in OpenCode configuration. Varro lists them in the agent picker and uses the selected agent for the main conversation.

New chats start with the last agent you picked, or Build if there is none. Ask and Plan apply only to the chat where you pick them and are never remembered for new chats. Resending an edited message changes the agent for new chats only if you picked a different agent while editing.

Varro automatically adds its read-only `Ask` primary agent to the managed OpenCode runtime. This does not modify `opencode.json`; if inherited, global, or project OpenCode configuration already defines an agent named `ask` (case-insensitive), Varro uses that definition instead.

Runtime injection requires Varro to launch the server itself. If an OpenCode upgrade replaces a Varro-managed service without its runtime config, Varro detects the missing Ask agent and safely relaunches the owned server with that config. Startup restores it before publishing the agent catalog when the server is idle. Active sessions, pending questions, and pending approvals defer recovery until work finishes. User-defined Ask agents and caller-provided configuration are preserved; global and project config files are not modified.

When Varro attaches to an unmanaged OpenCode v2 shared service or an external server, it cannot inject Ask. OpenCode's shared-service API does not support runtime agent registration. Agents already configured on the server remain available.

Choose the config scope based on where you want the agent to appear:

- Global: `~/.config/opencode/opencode.json`. The agent is available in every workspace that uses this OpenCode installation.
- Project: `<project>/opencode.json`. The agent is available only when OpenCode runs in that project. Commit this file if the team should share the agent.

OpenCode merges global and project configuration. A project agent with the same name overrides the matching global agent fields. Keep provider credentials and other secrets in the global config, not in a committed project file.

This example uses supported v1-format configuration for both CLI families. It adds `ask`, a primary agent that can inspect local code and search documentation but cannot edit files, run commands, delegate to subagents, or call unlisted custom and MCP tools. The `lsp` allowance only has an effect on v1:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "agent": {
    "ask": {
      "description": "Answers questions and investigates the codebase without modifying anything",
      "mode": "primary",
      "prompt": "Answer questions about the codebase using read-only investigation. Explain findings directly and cite relevant files and lines. Do not modify files, run shell commands, delegate work, or perform external side effects. If the user asks you to edit or implement something, do not make changes. Suggest switching to the Build agent.",
      "permission": {
        "*": "deny",
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "list": "allow",
        "lsp": "allow",
        "skill": "allow",
        "webfetch": "allow",
        "websearch": "allow",
        "execute": "allow",
        "question": "allow"
      }
    }
  }
}
```

The `"*": "deny"` rule is the read-only boundary. The prompt describes expected behavior, but it does not prevent tool calls by itself. Put the catch-all rule before the specific read-oriented allowances because OpenCode uses the last matching permission rule.

OpenCode 2.7.0 removed the `webfetch` tool. Agents now open URLs with `fetch()` in Code Mode, which needs both `execute` and `webfetch`. If you defined your own `ask` agent or another agent with `"*": "deny"`, add `"execute": "allow"` to keep web access. Each file, command, or API call in a script still needs its own permission, so allowing `execute` does not allow edits or commands.

Omit `model` to use the configured global model, or add a provider-qualified model such as `"model": "openai/gpt-5.6-sol"` inside the agent. Add `"default_agent": "ask"` at the top level if new sessions should select it by default.

### Agent icons

Custom agents use the Iconoir `cube` icon in the agent picker and compact toolbar. Choose another icon by its kebab-case name from [Iconoir](https://iconoir.com), such as `binocular` or `code-brackets`. Solid variants use the `-solid` suffix. Icons come from the Iconoir version bundled with Varro; an unknown name falls back to `cube`.

Set `icon` directly on the agent in `opencode.json` or `opencode.jsonc`. This v1-compatible format works with both OpenCode v1 and v2:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agent": {
    "reviewer": {
      "description": "Reviews code",
      "mode": "primary",
      "icon": "binocular",
      "prompt": "Review the code for correctness and regressions."
    }
  }
}
```

Keep the singular `agent` key and v1-format fields such as `prompt` and `permission` for these definitions, including when running v2. Native v2 `agents` entries do not preserve arbitrary top-level fields such as `icon`.

On v1 and v2, Varro shows Markdown agents by filename when no `name` is set and reads the top-level `icon` from frontmatter. Save this example as `.opencode/agents/reviewer.md` to create an agent named `reviewer`:

```yaml
---
description: Reviews code
mode: primary
icon: binocular
---

Review the code for correctness and regressions.
```

Starting with v2.4.3, `name` in frontmatter overrides the filename. For example, replacing the frontmatter above with the following makes the same file appear as `code-reviewer` and sets its icon using the native v2 `request.body.icon` field:

```yaml
---
name: code-reviewer
description: Reviews code
mode: primary
request:
  body:
    icon: binocular
---
```

With this native frontmatter on v2.0.6, the catalog still lists the agent as `reviewer` and supplies no icon. Use the first Markdown example for a custom icon on that release. In tests on v2.0.5 and v2.0.18, the catalog Varro reads omitted Markdown-defined agents. Use the JSON definition above for those two releases.

### Agent picker

The agent picker lists visible agents with `mode` set to `primary` or `all`. Hidden agents and subagents are not listed and do not count toward the layout below.

With 5 or more listed agents, the picker adds:

- A search field that matches agent names, descriptions, folders, and configured providers and models. Use the arrow keys and Enter to choose a result.
- Pin buttons. Pinned agents stay at the top of the list and sync across VS Code windows.
- Folder groups for agents loaded from nested folders, such as `.opencode/agents/review/security.md` (named `review/security`).

With fewer agents, the picker shows a plain list.

An agent with a configured `model` shows its provider icon. Hover the agent to see the provider, model, and reasoning level, along with the full description when the list truncates it.

Build, Ask, and Plan retain their default icons unless an icon is configured. After changing a definition, reload the agent configuration using the server restart guidance above.

### Session selections across editor instances

On v1, Varro saves explicit model, reasoning variant, and agent selections in OpenCode session metadata.
Opening the same session in another extension instance, including VS Code Insiders, restores those
selections ahead of local preferences and historical messages. Session updates also refresh them in
open views. Restoring a session does not write metadata or change its last-updated timestamp.

The stored fields are `metadata.varro.model`, containing `provider`, `model`, and an optional
`variant`, and `metadata.varro.agent`, containing the agent name. A model selection without a variant
clears the previous reasoning selection. Existing sessions without these fields retain the previous
local and history-based fallback behavior until an explicit selection is saved.

On v2, the adapter stores these annotations locally in Varro's state directory rather than writing them to OpenCode session metadata. Other OpenCode clients do not receive them.

Varro merges its fields under `metadata.varro`, preserving workspace scope and unrelated metadata:

```json
{
  "metadata": {
    "varro": {
      "schemaVersion": 1,
      "workspaceScope": "folder",
      "permissionMode": "auto",
      "model": {
        "provider": "openai",
        "model": "your-model-id",
        "variant": "high"
      },
      "agent": "build"
    }
  }
}
```

### Provider Connections

The Models view reads OpenCode's provider catalog and authentication methods. Depending on the provider plugin, the connection dialog can accept an API key, collect provider-specific fields, or open an OAuth authorization page in your browser. Some OAuth flows finish automatically; others ask you to paste an authorization code back into Varro. OpenCode stores the resulting credential.

Claude Agent uses your Claude Code login. Run `claude auth login`, finish signing in, then select **I've signed in**. The dialog stays open while OpenCode checks the login, which can take up to a minute. If the check fails, the dialog shows the reason and you can select **Check again**.

Disconnect removes the selected saved credential from OpenCode. Providers without a usable embedded method, providers missing from the dialog, and connection problems can use the terminal fallback instead.

When an assistant response fails because a provider credential expired, was revoked, or is otherwise unauthorized, the response offers `Re-authenticate`. The Models view also marks that provider with `Reconnect`. Successful embedded reauthentication refreshes provider data without requiring a server restart when only authentication changed; send a new prompt to continue the failed turn.

If the provider's safeguards refuse a request, Varro never sends it again on its own, and the response has no **Retry**. This also applies when the refusal looks like a false positive, because the same conversation would most likely be refused again. A warning above the composer recommends a new chat with a reworded prompt. If a request refused as cyber activity has nothing to do with it, say so explicitly in the new prompt.

The composer can show model and session metadata:

- Provider limit status, when Varro can read quota information from OpenCode metadata or a supported provider endpoint.
- Available OpenAI/Codex and Z.ai usage-limit resets and their expiration times. Varro displays these resets and links to the provider's usage page, but does not redeem them.
- Context usage, based on token totals from assistant messages and the selected model's context window.
- Reported session cost in the context popup, when OpenCode supplies cost data.
- A **Report** button in the context popup, once the session has used tokens. It opens a Markdown report of the session and its nested sessions, with token use and duration by model and by session.
- A prompt-cache estimate in the context popup, when the latest completed response read or wrote the provider's prompt cache. It counts down that model's cache lifetime from when the response's request was sent, since providers count from the request, not from the end of a long response, and then shows **Likely expired**. It is an estimate, not a provider timer. See [Prompt cache lifetimes](#prompt-cache-lifetimes). In sessions whose context reaches `varro.chat.cacheWarningTokens` (300,000 by default; `0` turns it off), a closable warning above the composer also appears once the estimate runs out while the session is idle, showing how many tokens the next message will re-send uncached. Closing it hides it until a later response uses the cache again. Varro does not send keep-alive requests to keep a cache warm.

When an applicable provider quota has 25% or less remaining, a warning above the composer shows the percentage left in each low window and its reset time. The warning becomes critical at 10% remaining. A low weekly or monthly allowance appears even when the 5-hour allowance is healthy. **View usage** opens the provider's usage page in your browser and is hidden when its URL is unknown.

Closing a yellow warning hides each displayed quota until it becomes critical at 10% remaining or resets. Closing a red warning hides critical quotas until they reset. Each window is tracked independently, including when yellow and red quotas appear together. Dismissals persist across session switches and reloads, with a one-hour fallback when the reset time is unknown. A newly low window can still warn independently.

While Varro is connected to an OpenCode v1 server, the same row also recommends updating to v2 and links to the [migration guide](https://opencode.ai/docs/migrate-v1/). Closing the recommendation hides it until the next major or minor Varro release; patch releases do not bring it back.

For UI debugging, set `varro.debug.showQuotaWarning` to `true` to show available quotas regardless of remaining allowance or saved dismissals. The setting updates live. Closing the debug preview does not save a dismissal; toggle the setting off and on to show it again.

If a quota stops a turn, the reset time appears below the last reply. If the time is unknown, the reply shows **Retry** instead.

- **Switch provider** lists models from other providers. **Try again** sends `Continue` immediately.
- While OpenCode retries automatically, the composer shows the next attempt and **Stop retrying**. Choosing another provider stops the retry and continues the turn with that provider.
- **Continue after reset** sends `Continue` once, at the time reported by the provider or its exhausted quota window. A retry delay alone doesn't establish a reset time.
- **Cancel** removes the scheduled send. You can switch chats or reopen the workspace and still cancel. If the host was offline at the reset time, Varro checks the turn when it reconnects.
- Varro skips the scheduled send if the conversation has moved on, the model or agent changed, or the session is busy or waiting for your input. It never redeems a reset credit. A reset time is an estimate: if the provider rejects the scheduled attempt, Varro does not schedule another one. Once the turn starts, use the normal **Stop** control.
- Throttling and provider overload use the warning color; an exhausted quota uses the error color. Varro never switches models on its own.

### Prompt cache lifetimes

The estimate follows each provider's documented behavior for the model that last used the cache. A request that reads the cache renews it, and the lifetime counts from when that request was sent. The model's effective `cache.ttl` setting (model settings over provider settings) applies where the provider accepts it.

- Claude on any host (Anthropic, Bedrock, Vertex, OpenRouter, OpenCode Zen): 5 minutes, or 1 hour with `cache.ttl: "1h"`. Older Bedrock releases that only cache for 5 minutes stay at 5.
- Claude Agent (Claude Code): 1 hour on a Claude subscription and 5 minutes on API billing, told apart by whether Claude Agent prices the model. Claude Code ignores `cache.ttl` and drops to 5 minutes while a subscription runs on extra usage. The lifetime counts from the end of each response, because one OpenCode step runs Claude Code's own request loop.
- OpenAI GPT-5.6 and later (OpenAI, Azure, Bedrock, OpenRouter, OpenCode Zen): at least 30 minutes, or 12 hours with `cache.ttl: "12h"` (Bedrock accepts only 30 minutes). Entries often last longer, so after 30 minutes the popup shows **May be warm**, and it only reports **Likely expired** and shows the warning after about 3 hours.
- OpenAI GPT-5.5 and earlier models with 24-hour retention, such as GPT-5.1 and GPT-4.1: about 30 minutes. Organizations with Zero Data Retention keep the in-memory default of about 5 to 10 minutes on the earlier models.
- Other OpenAI models: 5 minutes, maybe warm up to 10 (in-memory retention).

For providers that cache automatically without promising a lifetime, the countdown follows the shortest lifetime they can count on, and the popup shows **May be warm** until the lifetime the provider describes or independent measurements found:

| Provider | Counted on for | Likely expired after |
| --- | --- | --- |
| Gemini (Google, Vertex, OpenRouter `google/`) | 5 min | 15 min (no fixed lifetime; at most 24 h) |
| DeepSeek | 1 h | 6 h (a disk cache, cleared hours to days after its last use) |
| xAI Grok (also OpenRouter `x-ai/`) | 5 min | 30 min (no published lifetime) |
| Z.ai GLM, including coding plans | 5 min | 1 h (no published lifetime; measured to outlive 1 h) |
| Kimi (Moonshot, Kimi coding plans) | 5 min, or 1 h with `cache.ttl: "1h"` | the same |
| Qwen on Alibaba Model Studio | 5 min, or 1 h with `cache.ttl: "1h"` on Qwen4 | the same |
| Groq | 5 min | 2 h (expires 2 h after its last use) |
| Fireworks | 5 min | 1 h (several minutes to several hours) |
| Meta Muse | 5 min | 15 min, or 1 h with `cache.ttl: "24h"` (only a hint) |
| Amazon Nova on Bedrock | 5 min | 5 min |
| Mistral | 3 min | 5 min (no published lifetime; reportedly a few minutes) |
| Anything else, such as GitHub Copilot or MiniMax | the configured `cache.ttl`, or 5 min | 15 min |

Open-weight models on OpenRouter use the last row, since any host there can serve them with its own cache.

Accounts differ by plan, data retention, and extra usage, so Varro also learns how long your caches actually last. Every request after 5 or more idle minutes on the same model shows whether the cache survived that gap. Varro collects these from live turns and from the history of sessions you open, per model and per provider, and keeps them in VS Code's global state. Once a model has enough evidence:

- The likely lifetime becomes the longest idle gap that still found the cache at least half the time, before the gaps where most requests missed.
- Gaps the cache survived with no misses beyond them only lengthen the estimate.
- Misses can also shorten the lifetime the countdown counts on. Survived gaps never lengthen it, so the countdown never promises a cache that has already expired.
- Recent evidence outweighs old, so a plan change is picked up.
- Gaps after a compaction or a model switch are skipped.
- Learning pauses while OpenCode's own `warming` setting is on, because its keep-alives leave no messages Varro could see.

The popup tooltip says when an estimate comes from your sessions.

Provider and configuration changes are revalidated without interrupting running agents. When applying a refresh must wait, the Models view shows a queued configuration update and applies it after active work finishes. Embedded reauthentication can refresh an authentication-only change immediately.

### Provider-Limit Polling And Credentials

Provider-limit polling is enabled. Varro polls every `120` seconds while visible and idle, and every `30` seconds while any known session uses the selected provider. Active-provider polling continues with the sidebar hidden. A follow-up refresh runs `31` seconds after work finishes so the provider has time to report final usage. Claude Agent is the exception: Varro asks Anthropic about every `5` minutes, even during active work, because more frequent requests get rate-limited for hours. It asks sooner when a limit resets.

On macOS and Linux, OpenAI/Codex subscriptions, Anthropic OAuth, Claude Code IPC, and OpenRouter share quota snapshots and retry cooldowns between extension hosts using the same OS user and local filesystem. Matching credentials and endpoints share polling across models. Other windows receive shared snapshot updates within about two seconds without extra provider requests. Different accounts or endpoint identities remain separate. Anthropic local statusline/proxy results remain local, and native Windows uses process-local caching.

Successful snapshots are cached for `30` seconds (`5` minutes for Claude Agent); provider errors and rate limits apply separate retry cooldowns. When a refresh fails, the limits tooltip includes the last successful snapshot's age and a stale-data note. Last-good fallback data expires after `15` minutes. Provider-side reporting delays can still make quota changes appear later than streamed usage.

Claude Agent keeps its last known limits for up to `24` hours, marked with a warning icon before **Limits**, and drops each one once it resets. They belong to the Claude account, so they survive Claude Code renewing its login token and, on macOS and Linux, VS Code restarts. Varro reads the account ID from `~/.claude.json` and stores only a hash of it. Signing out or switching accounts hides them. On Windows they are kept in memory until the window reloads.

Z.ai keeps its last known quotas for up to `24` hours, marked with a warning icon before **Limits**, and drops each window once it resets. They apply to the whole account, so they stay visible across model switches, workspaces, and OpenCode restarts while the same credential is in use. Reloading the VS Code window clears them. Retries after rejected credentials or rate limits start at one minute and are never more than five minutes apart, so a restart is not needed to recover.

Adapter coverage currently includes Antigravity, Anthropic, OpenAI/Codex, OpenCode Go, GitHub Copilot, Gemini, OpenRouter, Z.AI, MiniMax, Kimi, Ollama Cloud, and xAI SuperGrok, plus metadata-header probes for compatible OpenAI, GitHub Copilot, and xAI API-key configurations. Availability depends on the provider and credential type; unsupported providers simply do not show quota details.

On OpenCode 2.2.0+, Console-routed providers use the server's workspace-scoped usage endpoint,
including in attach-only mode. Varro shows applicable Console dollar budgets and Go's separate
5-hour, weekly, and monthly allowances. Per-model budgets use the selected model's spend; shared
budgets keep their shared totals. This path never reads local credentials. Only a missing endpoint
permits the older managed-server adapter; signed-out responses and errors do not switch accounts.

In attach-only mode on OpenCode v2, other supported providers use only the active login or key stored
on the connected server. Varro never reads the local credentials listed below in this mode. See
[which providers work](docker-server.md#feature-availability-in-attach-only-mode).

To retrieve quota metadata, the extension host can:

- Read the active credentials of an attached OpenCode v2 server through its API.
- Read the OpenCode authentication store and provider/model metadata. The default is `${XDG_DATA_HOME:-~/.local/share}/opencode/auth.json` on macOS, Linux, and WSL, and `%USERPROFILE%\.local\share\opencode\auth.json` on native Windows.
- Read the signed-in Claude account ID from `~/.claude.json`.
- Read provider-specific local credentials when available: `~/.claude/.credentials.json`, `${CODEX_HOME:-~/.codex}/auth.json` or `CODEX_TOKEN`, `${GEMINI_HOME:-~/.gemini}/oauth_creds.json` or `GEMINI_ACCESS_TOKEN`, and GitHub CLI `hosts.yml` under its configured or default config directory.
- Contact provider quota or metadata endpoints with those credentials, or inspect supported local metadata and proxy endpoints such as Antigravity and Anthropic status data.
- Refresh an expired Anthropic OAuth token sourced from `~/.claude/.credentials.json` after an authentication failure and atomically write the refreshed credentials back to that file. OpenCode-sourced Anthropic credentials are not rewritten.

When neither the corresponding VS Code model setting nor a valid `small_model` is configured and an OpenAI GPT Luna Fast model is available, commit-message generation, dictation cleanup, command descriptions, chat title fallback and the auto-approve judge can also make a one-off OpenAI quota lookup to determine whether that model is eligible.

### Recommended OpenCode Configuration

Varro loads agents, providers, models, and MCP tools from your local OpenCode configuration. The most reliable setup is to treat model selection as an agent-level concern in OpenCode.

Recommended approach:

- Use one strong default primary agent for normal build work.
- Create focused subagents for distinct task types such as exploration, planning, review, or documentation.
- Pin each subagent to the provider/model that best fits that task.
- Let the main agent decide which subagent to invoke for a task instead of manually switching models for every step.
- Keep the visible model list in Varro small and practical so the picker stays useful.

This allows a flow where the main agent orchestrates work across different models:

- the primary agent handles the main conversation
- it invokes a fast read-only subagent for search or codebase exploration
- it invokes a stronger analysis model for review or planning
- it invokes a cheaper documentation-oriented model for docs or summaries

You don't need a dedicated subagent for every model. On OpenCode v2 you can name the model and reasoning in the prompt, such as "Ask Opus on High to review the change", and the main agent can launch a built-in subagent such as `general` or `explore` with that model. The subagent's activity in the parent chat shows the model and reasoning it ran with.

In OpenCode, a fixed routing is configured by assigning `model` per agent or subagent. If a subagent does not define its own model, it inherits the model of the primary agent that invoked it.

The following example uses the supported v1 format for compatibility with both versions. For native v2 configuration, use `agents` instead of `agent`, `agents.title.model` instead of `small_model`, and `request.body.temperature` instead of `temperature`. See the [v2 migration reference](https://opencode.ai/v2/docs/migrate-v1/#agents-and-modes).

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "openai/gpt-5.6-sol",
  "small_model": "openai/gpt-5.6-luna",
  "agent": {
    "build": {
      "mode": "primary",
      "model": "openai/gpt-5.6-sol"
    },
    "plan": {
      "mode": "primary",
      "model": "openai/gpt-5.6-terra",
      "temperature": 0.1
    },
    "explore": {
      "mode": "subagent",
      "description": "Fast read-only codebase exploration",
      "model": "openai/gpt-5.6-luna"
    },
    "review": {
      "mode": "subagent",
      "description": "Read-only code review",
      "model": "openai/gpt-5.6-terra",
      "temperature": 0.1
    },
    "general": {
      "mode": "subagent",
      "description": "General multi-step execution",
      "model": "openai/gpt-5.6-terra"
    },
    "vision": {
      "mode": "subagent",
      "description": "Image inspection for text-only parent models",
      "model": "openai/gpt-5.6-luna"
    }
  }
}
```

A practical default setup is:

- `build` and the global default: Sol for primary implementation work
- `general`, `plan`, and `review`: Terra for general-purpose subagent work and analysis
- `vision`, `explore`, `small_model`, and other lightweight helpers: Luna for fast, inexpensive focused tasks

Additional recommendations:

- Set one strong global default `model`.
- Set `small_model` for cheap background or lightweight tasks.
- Explicitly pin important subagents to their own models.
- Use project `opencode.json` or `.opencode/agents/` if you want team-shared routing.
- Keep provider credentials and secrets in your user-level OpenCode config instead of project config.
- Use rules with `action: "subagent"` in native v2 `permissions`, or `permission.task` in v1-format configuration, to control which subagents a primary agent may invoke.

## Permissions And Questions

OpenCode approval flows stay inside the chat UI.

- Permission requests appear inline and can be answered with `Reject`, `Allow once`, or `Allow always`.
- Follow-up questions appear inline with selectable options and optional custom input.
- Each session can run in `Default`, `Auto`, or `Full access` permission mode.
- Use the permission control in the composer toolbar to switch the active session between those modes.

Permissions from child and deeper sub-agent sessions inherit the nearest explicitly selected mode in
their parent session tree. When manual approval is needed, Varro surfaces the child request in the
parent conversation while keeping the request owned by the child session.

`Default` leaves permission decisions to OpenCode. Rules from your OpenCode configuration and selected
agent determine which actions are allowed, denied, or sent to Varro for manual approval. Varro does
not add session-level permission rules in this mode.

OpenCode defaults depend on the version and agent. V2's base policy allows most actions and asks for
external-directory access and `.env` reads, with an allowance for `.env.example`. V1 asks for
`doom_loop` and external-directory access and denies `.env` reads except `.env.example`.
V2 has no `doom_loop` or `lsp` permission action. Agent rules can further restrict these defaults.

See [v2 permissions](https://opencode.ai/v2/docs/permissions/) or
[v1 permissions](https://opencode.ai/docs/permissions/) for the full list of permission keys
and configuration examples for global and per-agent `allow`, `ask`, and `deny` rules. Rules can match
tools, commands, paths, subagents, skills, URLs, and external directories. When multiple patterns
match, the last matching rule wins.

`Auto` is the first-run mode. Its deterministic rules allow known read-only permissions,
subagent launches, web searches, non-deleting edits whose canonical paths stay inside the
permission-owning session's Git-backed workspace, and strictly parsed inspection commands. Web fetches
and other requests not decided locally fall through to model or manual review. Actions inside a
subagent remain subject to the inherited permission mode. Ambiguous or out-of-workspace paths and
command composition or options that may mutate state also require further review.

Requests not decided by local rules may be sent, with their command, path, metadata, and recent user
permission decisions, including the instructions you gave with a rejection, to the configured model
in a temporary hidden judge session. The judge may allow the exact request once, reject it when it
retries the same action you rejected, or show the normal manual prompt. A different approach that
reaches the same result is reviewed on its own merits: it is allowed only if it would be allowed
anyway, and when it is unclear whether you want it you are asked, never silently rejected. Your
rejection instructions can show what you want instead, but they never approve anything by
themselves. Every reviewer applies this rule whatever `varro.permissions.onReject` is set
to. Allow and reject verdicts are cached briefly for identical permission context and decisions.
Switching away from `Auto` prevents an unfinished judge request from granting permission.

When automatic review falls back to manual approval, the prompt shows a concise action summary when
available, the full request metadata with copy actions, and the judge's reason under `AI check`.

The chat judge uses `varro.permissions.approveModel` first, then OpenCode's `small_model`, OpenAI GPT Luna, GitHub Copilot GPT Luna, and the selected Varro session model. Right-click a model in the Models view to set the VS Code user setting.

`varro.permissions.decisionModel` selects one decision reviewer that runs before the chat judge.
Turn on TypeSafe's Jev with its toggle in the Models view after **Add decision model**, or set the
value to `typesafe/jev-latest`; Varro then sends unresolved Auto-mode permission details to
TypeSafe with your API key. There is no separate Jev setting, and the old
`varro.decisions.jev.autoApprove` value is not read. Any other value selects an OpenCode-hosted
decision model through the server's native decisions API (OpenCode 2.2.0+), which uses the
server's base configuration and credentials, not arbitrary workspace configuration. The
**OpenCode decision model** selector in the Models view is hidden unless
`varro.debug.showDecisionModels` is on. Selecting a native model replaces Jev, and turning
Jev on replaces a native model. Allow requires probability at least 0.8, confidence at least 0.75,
and destructive-action and approval-steering probabilities below 0.2. Reject requires probability
at least 0.9 and a prior user rejection. Other valid answers show the manual prompt. Errors and
timeouts fall back to the chat judge. External-directory requests remain local-only. Turning Jev
off, disconnecting it, or selecting **Off** in the native selector clears only its own selection.

`Full access` updates the session permission rules and auto-approves pending permission prompts for that session. Select it only when the session can operate without confirmation.

In the Permissions screen, **Server memory** lists saved allowances from approvals
Varro observed. On V2.1+ servers with editing support, use the pencil button to
change an allowance's permission name or resource pattern, then save or cancel.
This does not change project or session rules. Older servers keep their existing
removal controls; legacy allowances marked **Restart to clear** cannot be edited.

## Generate Commit Messages

Varro integrates commit-message generation directly into VS Code Source Control.

1. Stage the exact changes you intend to commit.
2. Use the quick wand icon in the Source Control toolbar, or run `Varro: Generate Commit Message` from the Command Palette.
3. Review or edit the generated text in Git's commit input, then commit normally.

Varro uses staged changes when the index is non-empty. If nothing is staged, it uses tracked unstaged changes and untracked files instead. It never mixes the two scopes. Varro rejects unresolved merge changes and reports when neither scope has usable changes.

The wand changes to a Stop action while that repository's generation is active. Select it to cancel,
or run `Varro: Cancel Commit Message Generation`.
The Source Control action cancels that repository; the Command Palette action cancels all active commit-message generations.
Cancellation also covers preparation and final validation. Generate again to retry after cancellation or failure;
Varro does not automatically resend model requests, and a cancelled attempt cannot apply a late result.

Set `varro.commitMessage.rules` for custom style and format instructions, such as `Use Conventional Commits with a scope.`
User settings provide a default. Workspace or folder settings override it for the selected Git repository,
including in multi-root workspaces. These instructions take precedence over inferred commit style, but not
grounding in the diff, output validation, or the prohibition on tools and automatic commits.

See [Custom commit-message prompts](commit-message-prompts.md) for short examples and settings instructions.

The model is selected in this order:

1. The `varro.commitMessage.model` VS Code user setting
2. OpenCode's repository-scoped `small_model`, when configured
3. The newest small model of the active chat's provider: Claude Haiku for a Claude subscription (`claude-agent`) or GitHub Copilot, GPT Luna for OpenAI
4. The newest GPT Luna when OpenAI is connected, then the newest Claude Haiku when a Claude subscription is connected
5. The active Varro chat model

Steps 3 and 4 skip specialised variants, such as GPT Luna Healthcare. To use one, set it explicitly. Varro uses Luna Fast instead of the same Luna version when the connected account is confirmed as a Pro plan. It keeps the reasoning set as `#variant` in steps 1 and 2, and otherwise picks low reasoning where the model offers it. A model set explicitly is never replaced, even when it is unavailable, because another model could send your changes to a different provider.

Dictation cleanup, command descriptions and the text fallback for chat titles use the same order, starting at step 2. Descriptions and titles prefer no reasoning. All three follow the model of the chat they belong to, also in editor tabs. Commit messages follow the sidebar chat. A command keeps its first description, so chats that run the same command share it.

When no explicit route is available, the helper request omits its model and OpenCode uses its default. Right-click a model in the Models view to update the VS Code user setting.

All paths, up to 60,000 characters of the selected patch (larger patches are sampled across files), and a style profile inferred from the last 50 commits with up to eight example subjects are treated as untrusted input in a temporary tool-disabled session. Untracked file content has separate per-file and total size limits. On native Windows, Varro includes each untracked path with a `content unavailable` marker but omits its contents because Windows does not provide the atomic no-follow file read used to prevent path replacement during generation. Tracked unstaged diffs are unaffected. Split larger changes into smaller commits for the most accurate result. Varro never logs the patch, stages files, or executes the commit. It also rechecks the selected changes and commit input before applying a result, so a slow generation cannot silently overwrite newer work.

## Walk Through Changes

A walkthrough explains a diff briefly and in reading order. It covers only what matters, such as changed behavior, contracts, and risky logic, in a few stops that each build on the last, with one or two sentences per stop. Trivial edits like formatting, imports, renames, and comments stay out of the stops and get one compact summary at the end. Stops the change rests on are marked **Key change**; supporting ones are marked **Context**. A few stops carry a factual note, such as a design decision, a new dependency, or an untested promise. Walkthroughs never review or judge the code.

Nothing runs automatically. To start a walkthrough, run `Varro: Walk Through Changes` from the Command Palette. It explains staged or unstaged changes, or asks which when both exist, including all uncommitted changes.

The result opens as a Markdown report in the preview, like `/stats`. Each stop shows the exact diff hunks under one header per file, with the file and each hunk's start line linked so they open in the editor (in VS Code and VS Code Insiders; other forks show plain paths). **Also changed** holds the summary of trivial edits and one line listing the files no stop explains, including generated files such as lockfiles, which are never sent to the model, and binary or omitted content. The explanations are AI-written; regenerate after the code changes.

Walkthroughs require OpenCode v2. They need a capable model, so they never use OpenCode's `small_model` or the commit-message model chain:

1. The review model from `varro.walkthrough.model`, set with **Use for reviews** in a model's context menu in the Models view, where it shows a **review** tag. Add `#variant` to the setting, such as `openai/gpt-6-sol#high`, to pick its reasoning.
2. Otherwise the active chat's selected model and reasoning.

The diff is treated as untrusted input. How much diff a walkthrough sends depends on the model: up to half its context window, at most about 200k tokens, or about 50k when OpenCode does not report the window. The progress notification shows the estimated size. A larger diff first leaves out tests, then docs; the report header says so and lists those files under **Also changed**. If the rest still does not fit, Varro refuses rather than truncating and suggests staging a subset or picking a model with a larger context window.

## Output In The Chat

Varro renders OpenCode output as structured UI instead of plain text only.

- Streaming assistant messages
- Tool call cards with live status
- Expanded shell tool cards stream command output while running, show failed or aborted output inline, and provide a command copy action
- Long tool input or output can open in a read-only editor tab
- Inline permission and question prompts
- Permission-rejected tool calls remain visible with a `rejected` label; when rejection stops the
  turn, its summary says `Permission rejected`
- Todo tracking from `todowrite` or related todo events
- Complete inline file-edit previews when `varro.chat.showFileDiffs` is enabled; filenames in the previews open the corresponding file
- Session summaries with changed-file counts and line additions/deletions
- Context compaction markers when OpenCode summarizes a session
- Mermaid diagrams from completed `mermaid` code fences, with source fallback, copy, and expanded-preview controls
- Navigable `session:<id>` references in assistant output
- Usage-limit banners when a run is retrying against provider limits
- A notice when the OpenCode event stream is reconnecting and live updates may lag temporarily
- A notice when an OpenCode request has been waiting for more than 15 seconds. It says what is late and for
  how long; hover over it for the exact requests. A chat tab also shows it while its saved messages load.
  These two notices float over the view and never move its content. While the sidebar shows chat or sessions,
  it shows them for every view, so chats open in editor tabs do not repeat them. Closing a notice closes it
  in every view until new trouble starts
- App errors and warnings, which join those notices in one card. Copy takes the full message. When some of it
  does not fit, **Show details** opens the rest, which you can select and scroll. Errors stay until you close
  them or a later action clears them
- A jump-to-latest button when you scroll away from the bottom of the chat; clicking it returns to the newest message and re-enables auto-follow
- Completed turn summaries expose `Copy final response` and `Fork chat from here` actions. Copying uses the final assistant text from that turn.

OpenCode controls automatic compaction through its own configuration and defaults. Varro does not override it. Use the compact action or `/compact` to request compaction on demand.

Hold `Option`/`Alt` to show turn numbers and message timestamps. While the chat has focus on Windows, bare `Alt` does not activate the native menu bar.

Hold `Alt` or `Option` while viewing a sufficiently long final answer to reveal its read-mode action. Read mode opens the rendered answer in a focused dialog; close it with `Escape`, the close button, or a click outside the content.

Editable user messages expose an edit action. Sending the replacement removes that user message and the later conversation history before resending, but it does not restore files changed in the workspace. Use session `/undo` or `/revert` when you need OpenCode's revert workflow instead.

### Remote images

Remote images in responses default to `ask`, with **Load image** and **Load all** controls. Load all applies to the current response. Set `varro.chat.remoteImages` to `on` in user settings to load nearby images automatically, or `off` to show only alt text. Workspace settings cannot enable automatic loading.

Downloads accept bounded public HTTPS PNG, JPEG, WebP, GIF, AVIF and SVG images and send no cookies or authorization headers, but disclose the requested URL and extension host's IP to the image server. SVG files can be up to 256 KB. They display as images, so scripts and linked resources inside them never run or load.

### Shell Edits In Claude Agent Chats

Claude Code (the `claude-agent` provider) often edits files with shell commands, such as Python scripts or `sed`, rather than edit tools. For these OpenCode v2 steps, Varro shows the files OpenCode recorded as changed during the step below its command, in the same rows as edit-tool changes:

- **Edited rows** list the files a command names, by absolute path or relative to its working folder, including after a simple `cd`. Their line counts and diffs come from OpenCode's snapshots before and after the step, and follow `Varro: Show File Diffs` like other edits.
- **N other files changed during this step** groups the remaining recorded files in a closed, muted row. OpenCode records every change in the checkout while a step runs, whoever made it, so these can come from another chat, a background process, or you. A script that builds its paths, rather than naming them, also lands here.

Naming a file is not proof that the command changed it: a command that only reads a file that another chat edited at the same time still lists it as edited. Completed steps fold these rows into `Explored`, which counts named files as edits and leaves the other files out unless they are all the group contains.

The snapshots must be on this machine. With a remote or attach-only server, the rows show file names without line counts or diffs. Steps from other providers, OpenCode v1 chats, and steps without a shell command are unchanged.

### Changed-Files Panel

Turn on `varro.chat.showChangedFiles` to list the files a chat changed above the chat input. Each file appears once, however many steps or subagents changed it. The panel chooses its source per chat:

- **Chats without subagents or shell commands** count only the files changed by the chat's own file-edit tools, with line counts. An edit counts once it is applied, so failed, rejected, and waiting edits are left out. OpenCode does not report what a `write` replaced in an existing file, so that file has no line counts and the panel hides its line total.
- **Chats with subagents, or that ran a shell command,** use the files OpenCode recorded as changed during each step of the chat and its subagents. This covers edits made by scripts and by subagents. Varro compares OpenCode's first and last workspace snapshots for those files, so the list shows the net change: added, modified, or deleted, with line counts. Files that were restored, or created and then deleted, are left out, as are scratch files in the system's temporary folder. Edit-tool changes in other folders outside the checkout still count.

If OpenCode recorded no snapshots, for example outside a Git repository or with snapshots turned off, the panel counts only the chat's own file-edit tools.

Click a file to open its current Git diff, or the current file if it has no Git change. The row's counts describe the chat history, so they can differ from the diff you open.

Recorded steps have limits:

- **They can include unrelated changes.** OpenCode compares the workspace before and after each step, not who made each change. Files that you, another chat, or a background process change while a step runs are counted too. Long steps and parallel subagents make this more likely. Line counts also include your own edits to a listed file between steps. Review the Git diff before treating the list as the chat's own work.
- **They can differ from Git's current status.** The comparison starts when the chat started, not at the last commit. Files stay listed after you commit them, and changes made before the chat are not counted. Changes made after the last recorded step do not appear.
- **They skip some files.** OpenCode leaves out files ignored by Git and new files over 2 MB. Subagent and shell changes appear after their step ends.
- **Applying a rewind can hide the totals.** OpenCode can keep a subagent after **Apply** removes the prompt that started it. If the remaining history does not identify that subagent's parent step, the panel leaves its files out and shows **Details omitted**.
- **Status and line counts need local OpenCode v2 snapshots.** With OpenCode v1 or a remote server, files known only from step records show no status or line counts. That includes a file that the chat's own edit tools changed if a subagent, a shell command, or another tool could have changed it too. The panel then hides its line total, and files that were later restored usually stay listed. Remote v2 chats leave a restored file out only when the first and last snapshots that cover it are identical, because that needs no access to the server's files.

## VS Code Commands And Keybindings

- `Varro: Focus Chat`
- `Varro: New Session`
- `Varro: New Chat Editor`
- `Varro: New Chat Window`
- `Varro: New Terminal Editor`
- `Varro: Search Sessions`
- `Varro: Toggle Dictation` starts or finishes [dictation](#dictation-with-handy-or-hex), or `Ctrl+Alt+M` while a Varro chat has focus
- `Varro: Open Settings`
- `Varro: Show File Diffs` or `Varro: Hide File Diffs`
- `Varro: Usage Stats`
- `Varro: Manage Skills`
- `Varro: Manage MCPs`
- `Varro: Open Global OpenCode Config`
- `Varro: Export All-Time Usage to CSV`
- `Varro: Delete Old OpenCode Sessions`
- `Varro: Compact OpenCode Database`
- `Varro: Abort Session`
- `Varro: Previous Session`
- `Varro: Next Session`
- `Varro: Go Back in Session History` or `Varro: Go Forward in Session History`, or `Alt+Left` / `Alt+Right` (`Ctrl+-` / `Ctrl+Shift+-` on macOS) while the sidebar chat has focus
- `Varro: Restart Server`
- `Varro: Forget Trusted Servers` clears every server you chose to [always connect to](docker-server.md#connection-approval) in this workspace. The command appears only when there are saved choices to clear
- `Varro: Show OpenCode Schedules` opens the **OpenCode Schedules** tab listing OpenCode v2 automations (timers, cron schedules, and MCP event watches) with their next and last runs and last output. You can pause or resume a schedule, run an active timer schedule now (OpenCode 2.4.5 or newer), and delete a paused or completed schedule after confirming. Pause an active schedule before deleting it. **Current project** limits the list to the chat's folder; turn it off to see schedules from every folder on the server. The composer shows a calendar count when the selected folder has active schedules, leaving out paused and completed ones; select it to open the tab with **Current project** on. The command is hidden with OpenCode v1 or a server without automations
- `Varro: About`
- `Varro: Open GitHub`
- `Varro: Show Output`
- `Varro: Open Source Control`
- `Varro: Generate Commit Message` generates from staged changes, or from the unstaged working tree when the index is empty, using the first available model in the [commit-message order](#generate-commit-messages). It fills the selected Git repository's commit input without committing
- `Varro: Cancel Commit Message Generation` stops a running commit-message generation
- `Varro: Walk Through Changes` explains staged, unstaged, or all uncommitted changes of the selected Git repository in reading order and opens the result as a Markdown report
- `Varro: Open Global AGENTS.md`
- `Varro: Initialize Project AGENTS.md`
- `Varro: Add to Context` from Explorer, from the Command Palette (adds the active file), or `Cmd+Shift+K` / `Ctrl+Shift+K` when focus is outside the editor and terminal
- `Varro: Add to Context` from the editor selection context menu, or `Cmd+Shift+K` / `Ctrl+Shift+K` with an editor selection. Without a selection the key keeps its VS Code default (`Delete Line`)
- `Varro: Add to Context` from the terminal context menu, or `Cmd+Shift+K` / `Ctrl+Shift+K` while the terminal is focused and has selected text

VS Code's `focusedView` and `auxiliaryBarFocus` keys do not change while focus is inside a webview, so Varro sets its own context keys for keybinding `when` clauses:

- `varro:chatFocused` - `true` while any Varro chat, in the sidebar or a chat editor, has focus
- `varro:focusedChatSurface` - `sidebar` or `editor` for the focused chat; unset otherwise

For example, one key can focus the chat on the first press and maximize the secondary sidebar on the second:

```json
[
  {
    "key": "ctrl+alt+v",
    "command": "varro.chat.focusInput",
    "when": "varro:focusedChatSurface != 'sidebar'"
  },
  {
    "key": "ctrl+alt+v",
    "command": "workbench.action.toggleMaximizedAuxiliaryBar",
    "when": "varro:focusedChatSurface == 'sidebar'"
  }
]
```

## Settings

The Settings editor groups Varro's settings into these categories, in this order. Settings that send data for extra inference, spend tokens, or choose an executable are read from user settings only, so a repository's workspace settings cannot change them. The exception is `varro.chat.fallbackTitle`, which workspace settings can also enable.

Chat:

- `varro.chat.autoAttachActiveFile` - attach the active file or editor selection to chat automatically; defaults to `true`
- `varro.chat.autoAttachProblems` - include VS Code Problems context in chat; defaults to `false`
- `varro.chat.draftScope` - keep unsent text and attachments `shared` across chats (default) or separate `perSession`
- `varro.chat.showFileDiffs` - show line-by-line edits in file-change tool cards; defaults to `false`
- `varro.chat.expandThinking` - keep each thought in its own row and expand it after two seconds of active reasoning. Expanded thoughts stay open when they finish unless you close them. Like file edits, thoughts stay in place through later prompts and move to `Explored` when you reopen the chat. Defaults to `false`
- `varro.chat.groupActiveEdits` - treat file edits in the running turn like other tool calls: a running edit or patch shows in the active tool row, then joins `Explored` when it finishes, instead of keeping its own row until you reopen the chat. Several edits from one step, whether parallel calls or one patch that changes many files, share one active tool row, the same height as any other, that says how many files are being edited and, once edits finish, the lines added and removed. Turning it on mid-turn groups finished edits immediately. Defaults to `false`
- `varro.chat.remoteImages` - `off`, `ask`, or `on` for HTTPS Markdown image previews; user settings only; defaults to `ask`
- `varro.chat.showChangedFiles` - show the [changed-files panel](#changed-files-panel) above the chat input; defaults to `false`
- `varro.chat.sessionsPaneSide` - on large screens, use `left`, `right` (default), or `hidden` (**Hide**)
- `varro.chat.defaultOpenMode` - open chats and new chats in the `sidebar` (default) or an `editor` tab. `Option`/`Alt`-click a chat to open it in the other place
- `varro.chat.maxWidth` - maximum width of the conversation and input. Choose Narrow (`narrow`), Standard (`standard`, the default), Wide (`wide`) or Extra Wide (`extraWide`). Wide matches the previous layout.
- `varro.chat.inputMaxWidth` - choose Match Chat (`matchChat`, the default), Compact (`compact`), Narrow (`narrow`), Standard (`standard`) or Wide (`wide`). The input, panels above it and status row stay centered and never exceed the chat width.
- `varro.chat.fontSize` - chat text size from `6` through `100`; defaults to `null`, which uses VS Code's `chat.fontSize`. Tool and diff editor content follows `chat.editor.fontSize`
- `varro.chat.autoHideScrollbar` - set to `true` to hide scrollbars in chat and session views narrower than 960 px, including the sessions sidebar. Move the pointer within 60 px of the right edge to show the scrollbar. Defaults to `false`. Touch scrolling is unchanged.

The chat input shows elapsed time during active turns. When three or more panels are visible above the input, Varro groups them into tabs.

Use the scope picker in the session search field to choose which sessions appear. **Folder** shows sessions in the current folder and keeps links to sessions you moved elsewhere until you hide them. **Nested** also includes sessions in subfolders. **Worktree** groups sessions across the Git project by working directory. Groups start collapsed, including the current folder. Varro remembers which groups you expand when you switch scopes or reopen the list. Pinned sessions appear above the groups.

Varro offers **Nested** when a subfolder has sessions and **Worktree** when another Git worktree has sessions. On attached servers, Varro checks up to 1,000 recent top-level sessions first. If older history could contain another scope, choose **Check older sessions** in the picker to continue. When Varro confirms that **Folder** is the only choice and it is already selected, the picker stays hidden. Varro remembers the scope per Git project and per folder outside Git.

To browse another worktree without opening a second window, right-click its group, or the worktree icon beside a chat title, and choose **Worktree files**. The Explorer lists its files under **Worktree Files**. Choose **Find File** in its title bar to search the worktree's files, with uncommitted changes listed first. Ignored files are left out. While `explorer.autoReveal` is `true`, the tree follows the active editor and skips paths in `explorer.autoRevealExclude`.

Choose **Worktree changes** in the same menu to open that worktree in VS Code's Source Control view. It stays listed there until you close the repository. If the view shows one repository at a time and Varro cannot switch it safely, choose **Show Repositories** and select the worktree.

Type `*` by itself in the search field to show only subfolder sessions in **Nested**, or only sessions in other Git worktrees in **Worktree**. Choose **Load more** after 30 results or **Search older sessions** if Varro paused before filling the page. Each additional check or search reads up to 10 pages of 250 sessions, five seconds or 16 MiB, whichever comes first. Clear the search to bring back the current folder's sessions.

Permissions:

- `varro.permissions.defaultMode` - initial permission mode when no saved project or global selection exists; defaults to `auto`. Workspace settings can select a stricter mode than your user setting, never a more permissive one
- `varro.permissions.externalMode` - user setting for [new sessions started outside Varro](permissions.md#sessions-started-outside-varro). Starts at `inherit`, which copies the current chat's mode or falls back to `varro.permissions.defaultMode`. This can grant Full access. Choose `default` for OpenCode rules, `auto` for Auto approve, or `full` for Full access.
- `varro.permissions.approveModel` - chat model that reviews Auto-mode permission requests, as `provider/model`. When a decision model is set, it reviews only the requests the decision model fails to answer. Empty selects a suitable model automatically. User settings only; selected from Varro's Models view
- `varro.permissions.decisionModel` - decision model that reviews Auto-mode permission requests before the chat model. `typesafe/jev-latest` uses TypeSafe's Jev directly once it is connected with **Add decision model** or `TYPESAFE_API_KEY`; the Jev toggle in the Models view writes this value. Any other `provider/model` selects an OpenCode-hosted decision model (OpenCode 2.2.0 decision generation). There is no separate Jev setting. User settings only; empty by default
- `varro.permissions.onReject` - rejected-permission guidance added to the session system prompt: `default`, `custom` (uses `varro.permissions.onRejectCustom`), or `off`. User settings only; defaults to `default`. See [authoritative resolution](permission-lifecycle.md#authoritative-resolution). The auto-approve reviewers always apply the same rule whatever this is set to: a rejection blocks retrying the denied action, while a different approach gets its own review
- `varro.permissions.onRejectCustom` - custom guidance used when `varro.permissions.onReject` is `custom`; user settings only
- `varro.permissions.showAutoApproveDots` - show permission activity dots beside **Auto approve**. Hover over a dot for the request and its status. Defaults to `false`.

Utilities:

- `varro.followups.enabled` - suggest optional next actions after completed Build responses on OpenCode V2; user settings only; defaults to `true`
- `varro.followups.model` - optional provider/model override for follow-ups; empty uses the session's model and reasoning; user settings only
- `varro.commitMessage.model` - provider/model used to generate commit messages; stored in VS Code user settings and selected from Varro's Models view
- `varro.commitMessage.rules` - style and format instructions, resolved from user, workspace, and folder settings for the selected Git repository
- `varro.walkthrough.model` - provider/model, optionally `#variant`, used for changes walkthroughs; empty uses the active chat's selected model and reasoning. Stored in VS Code user settings and selected with **Use for reviews** in Varro's Models view
- `varro.shellTitles.enabled` - while a shell command runs in the background or for more than 3 seconds, describe it in a few words, for example `Running the parser tests`, instead of showing the command. Requires OpenCode V2 and uses an extra model request for each command. Varro asks only for commands you can see: the chat is open and the row is on screen. The command goes to a helper model with recognized credentials removed; Varro cannot recognize every secret. Hover over the row to see the command, or expand it. Finished commands show their own text again. User settings only; defaults to `true`
- `varro.promptTracing.enabled` - add a `VARRO_TRACE_V1` attribution line to auxiliary inference prompts for compatible proxy hooks; user settings only; defaults to `false`. See [prompt tracing](prompt-tracing.md)

### Desktop notification clicks

- `varro.notifications.native` - show operating-system notifications for completed replies, plans, permission requests, questions, and background processes that may be stuck when the originating window is not focused; defaults to `false`
- `varro.notifications.sound` - choose which of those events play a sound; all off by default

Clicking a native notification reveals its chat in the window that sent it. Varro uses the conversation's existing editor tab if it has one, including for a child chat; otherwise it opens the sidebar. In a multi-root workspace the chat keeps its own working directory even if you have since selected a different folder.

If you move a chat and open its new folder in a second window, that window handles banners and sounds while it has the folder selected. Returning to it dismisses its banners. A visible link in the original project can still notify you when the destination window is closed. Hiding the link silences it in that project.

On macOS the notification helper contacts the sending window directly. This avoids a [VS Code routing issue](https://github.com/microsoft/vscode/blob/fd90a6deb021003d28f232fd2199a70348aa3d28/src/vs/platform/url/common/urlIpc.ts#L52-L85) where a link for window 1 can go to window 14. If the sender does not respond, the helper passes the link to VS Code. On all platforms, if a different Varro window receives the link, it leaves its current chat alone and asks the sender to take the click.

**If the sender cannot claim the click**, for example after closing or reloading, Varro offers to open the original folder or saved `.code-workspace` in a new window. This reopens the project, not the chat. Unsaved multi-root workspaces can reopen only the recorded folder. Scratch windows have no project to reopen. If VS Code never delivers the callback or Varro is unavailable in the receiving window, there is no automatic recovery.

If VS Code cannot create a window callback when the banner is sent, Varro uses its project-only link for folder and saved-workspace windows. Older project-only notifications still work. Native notifications are unavailable in remote windows; on Linux the `gdbus` fallback displays a banner without a click action.

Usage and Limits:

- `varro.providerLimits.statusBar` - show pinned provider limits one at a time (`rotating`) or all at once (`all`); defaults to `rotating`
- `varro.chat.cacheWarningTokens` - warn above the chat input when an idle session's prompt cache has likely expired and its context holds at least this many tokens; `0` turns the warning off; defaults to `300000`. See [prompt cache lifetimes](#prompt-cache-lifetimes)
- `varro.usageReports.showCacheWrite` - show cache write tokens in a separate usage report column; defaults to `false`
- `varro.usageReports.statusBar` - show today's usage in the status bar: `off`, `tokens`, or `tokensAndDuration`; hidden in attach-only mode; defaults to `off`

OpenCode CLI and Server:

- `varro.server.command` - optional path to the OpenCode CLI executable. Empty prefers `opencode2`, then `opencode`; use your v1 executable's path to keep v1 selected. Read from user or remote settings only; workspace and folder values are ignored
- `varro.server.autoUpdate` - automatically install updates within the installed CLI family in the background: v2 on Windows, macOS, and Linux; v1 on macOS and Linux. V1 stays on v1; v2 stays on v2. Native Windows v2 runs `update <latest-version>` through the resolved CLI and verifies the installed version without stopping the server first. Server restarts still wait for active work and require Varro ownership. Native Windows v1 uses an upgrade prompt instead because a running server can lock `opencode.exe`. Before opening a prompted Windows update command, Varro waits for active work and stops its managed server; stop a manually launched server yourself. Failed automatic updates show tailored recovery guidance. Defaults to `true`
- `varro.server.autoStart` - auto-start `opencode serve` when Varro first needs it; defaults to `true`
- `varro.server.autoRestart` - restart OpenCode if it stops unexpectedly; defaults to `true`. All open windows share up to three quick restarts. If OpenCode still does not stay up, Varro shows the exit code and its last error output, and keeps trying in the background at longer intervals. When off, Varro shows that message right away and waits for **Restart Server**; a window still reconnects if another window restarts the server. The choice applies to running windows, so a newly opened window can start the server again. Varro never launches a server while `varro.server.autoStart` is off
- `varro.server.warnAboutOutdatedServices` - notify when an OpenCode service started by a terminal or desktop client is older than the installed CLI and shares Varro's database; defaults to `true`. `Varro: About` shows that service either way. See [Outdated OpenCode servers](#outdated-opencode-servers)
- `varro.server.port` - leave empty to select and remember a local port automatically, or set an integer from 1 through 65535 for a fixed endpoint without fallback. An existing `"auto"` value still selects automatically. Reload the VS Code window after changing it

### Advanced and debug settings

These settings are tagged as advanced, so the Settings editor hides them unless you search for the exact setting ID or turn on **Advanced** in the Settings filter:

- `varro.promptCompletion.model` (Utilities) - optional provider/model for inline prompt suggestions; empty turns them off. Choose an eligible model with **Use for prompt completion** in Varro's Models view
- `varro.chat.fallbackTitle` (Utilities) - enabled by default. If a chat goes idle and still has a placeholder title, Varro asks a [small model](#generate-commit-messages) to name it. If the opening prompt includes images, the chat model uses the images and caption together. For new chats created without a title, Varro also checks generic titles like `Empty message` and `Check this` once. Renaming the chat in Varro cancels that check. Set this to `false` to rely on OpenCode alone.
- `varro.debug.simulateMissingCli`, `varro.debug.simulateNoProviders`, `varro.debug.simulateUpgradeFailure`, `varro.debug.showQuotaWarning`, `varro.debug.resetWarningDays`, and `varro.debug.showDecisionModels` (Debug) - development and recovery testing only

### Renamed settings

When a local VS Code window starts, Varro moves a value saved under this old key in your user settings to the new key and removes the old one; if both are set, the new key wins and the old value is removed. In remote windows Varro does not move anything and keeps reading the old key while the new key is unset. VS Code marks the old key as deprecated. If Settings Sync shares your settings with an older Varro version on another machine, that version no longer sees a moved value.

| Old key | New key |
| --- | --- |
| `varro.chat.autoApproveModel` | `varro.permissions.approveModel` |

Other settings were renamed or removed without backward compatibility. Varro no longer reads these keys, so set the new key again if you used one:

- Renamed: `varro.chat.autoRenameUntitledSessions` (now `varro.chat.fallbackTitle`), `varro.chat.desktopSessionPaneSide` (now `varro.chat.sessionsPaneSide`), `varro.chat.promptCacheWarningTokens` (now `varro.chat.cacheWarningTokens`), `varro.chat.defaultPermissionMode` (now `varro.permissions.defaultMode`), `varro.chat.permissionGuidance` and `varro.chat.permissionGuidanceText` (now `varro.permissions.onReject` and `varro.permissions.onRejectCustom`), `varro.chat.autoApproveDecisionModel` (now `varro.permissions.decisionModel`), `varro.chat.followupsEnabled` and `varro.chat.followupModel` (now `varro.followups.enabled` and `varro.followups.model`), `varro.chat.promptCompletionModel` (now `varro.promptCompletion.model`), `varro.chat.promptTrace` (now `varro.promptTracing.enabled`), `varro.providerLimits.statusBarDisplay` (now `varro.providerLimits.statusBar`), `varro.review.model` (now `varro.walkthrough.model`), and `varro.debug.showNativeDecisionModels` (now `varro.debug.showDecisionModels`).
- Removed: `varro.chat.tabbedPanels` (formerly `varro.chat.groupComposerBlocks`), `varro.chat.showTurnTimer`, and `varro.chat.showEmptyStateHistogram`.
- Also removed: `varro.decisions.jev.autoApprove` (turn Jev on again with the Models view toggle or by setting `varro.permissions.decisionModel` to `typesafe/jev-latest`), `varro.chat.promptCacheWarming`, and `varro.chat.promptCacheWarmingMinutes`. Varro no longer keeps prompt caches warm.

## Troubleshooting

- OpenCode CLI missing: follow [First Run And Connection](#first-run-and-connection) for v2 or [Choose And Update OpenCode](#choose-and-update-opencode) for v1.
- OpenCode CLI incompatible: Varro supports the v1 API from `1.17.0` and the v2 API from `2.0.6`. This release was tested with v1 `1.19.6` and v2 `2.7.0`. Varro selects the API automatically, including when `varro.server.command` points to a custom binary such as `opencode2`. Updates use the installed CLI's package family.
- OpenCode v2 authentication: Varro captures managed-server credentials automatically and redacts them from output. Existing local services use their registered credentials. An externally managed server can also use `OPENCODE_SERVER_PASSWORD` and `OPENCODE_SERVER_USERNAME` from the extension host's environment.
- OpenCode v2 session settings: Varro stores mutable session annotations locally because the released v2 API cannot update session metadata. Session sharing is unavailable through this API, so its menu action is disabled. Existing v1-format configuration remains supported.
- CLI not on `PATH`: set `varro.server.command` to the executable path.
- Windows host mismatch: install OpenCode in Windows for a native VS Code window, or inside the distribution for a VS Code WSL window. Run `Varro: About` and check `Platform` if the active extension host is unclear.
- Windows update reports a locked file: finish active sessions and close the OpenCode update terminal before retrying. Stop any OpenCode server not managed by Varro yourself.
- OpenCode stopped working, is not starting, or is not responding: these messages describe the OpenCode process, not the extension. They include the exit code or signal and the last error OpenCode printed. Varro reconnects by itself when OpenCode works again. If it recovered before you saw a message, find the reason with **Show Output**.
- Waiting for another Varro window to start OpenCode: windows share one server, and only one window starts it. The others connect when it is ready. If the wait does not end, close or reload the window that is starting it.
- OpenCode already running on another port: update `varro.server.port` and optionally disable `varro.server.autoStart`.
- No models available: connect a provider from the Models view, run `/connect`, or run `opencode auth login`, then reload providers or reopen Varro.
- Provider authentication failed: use `Re-authenticate` on the failed response or provider row, complete the API-key or OAuth flow, then send a new prompt. Use terminal setup if the embedded method is unavailable.
- Provider badge missing: quota metadata is only shown when OpenCode or the provider exposes usable limit information.
- Images do not send: select a model with vision support.
- OpenCode configuration changes are not taking effect: wait for any queued refresh to finish. For externally edited project configuration, run `Varro: Restart Server` if Varro manages the server. If you started `opencode serve` yourself, restart it from its terminal.
- Live updates are reconnecting: REST requests still work, but session status can lag until the event stream recovers.
- Session export fails: ensure the OpenCode CLI is installed and `varro.server.command` points to it if the executable is outside `PATH`.
- Server needs a clean reconnect: run `Varro: Restart Server` for a Varro-managed server, or restart a manually managed server from its terminal.
