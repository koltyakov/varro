# Changelog

## 1.7.0 - December 2026

- Choose **Always connect in this workspace** to stop Varro from asking about the same OpenCode server on every reload. This helps with Docker on Linux, where the port belongs to root. Varro asks again if the server's owner changes, and `Varro: Forget Trusted Servers` clears your choices. See [connection approval](docs/docker-server.md#connection-approval).
- Polish dictated text when you finish recording. A helper model removes filler words and fixes misheard ones, and undo brings back your own words. [Dictation](docs/usage.md#dictation-with-handy-or-hex) also works in side questions.
- On OpenCode v2, background commands and commands that run for more than 3 seconds show a short description while they are active. A helper model writes it. Turn off `varro.shellTitles.enabled` to always see the command.
- Commit messages, dictation cleanup, command descriptions and fallback chat titles use the newest small model of your chat's provider: Claude Haiku for Claude subscriptions and GitHub Copilot, GPT Luna for OpenAI. See the [model order](docs/usage.md#generate-commit-messages).
- The conversation is now 880px wide by default. Set `varro.chat.maxWidth` to `wide` for the previous layout, or use `varro.chat.inputMaxWidth` to make only the input narrower.
- Right-click a status badge in the header to list the chats that are running, finished or waiting for you, then open one. `Option`/`Alt`-click opens it in an editor tab.
- Saving a paused prompt marks the chat as ToDo. Deleting the last paused prompt clears the mark.
- Connection warnings and other notices share one style. You can dismiss them and copy the details of a slow request.
- On Windows, servers started by Varro keep running when VS Code reloads its extensions.
- On OpenCode v2, **Auto approve** keeps tools and skills that your OpenCode config denies hidden and blocked, as in **Default**. A subagent can use a tool that its parent is denied if its own rules allow it. Auto approve is stricter now if you relied on it to get past a config `deny`. See [automatic review](docs/permissions.md#how-automatic-review-works).
- On OpenCode v1, switching agents after you select **Default** no longer carries over the previous agent's permissions. The Ask agent could run commands and edit files after Build, and Build or its subagents could lose their tools after Ask.
- Forcing an OpenCode restart asks for confirmation and shows how many sessions are running.
- A subagent that was running while VS Code reloaded no longer sends finished, plan or error notifications as if it were your chat. Subagents still notify you when they need a permission or an answer.

## 1.6.x - December 2026

- Dictate with Wispr Flow on macOS, and start or finish dictation with Ctrl+Alt+M (Ctrl+Option+M on macOS).
- The session list marks chats that are open in editor tabs and highlights the active one.

## 1.5.0 - December 2026

- On OpenCode v2, preview queued messages from other chats above the composer. Click the workspace name to open the source chat, or expand a long message to full width after delivery.
- Expand long prompts in place with **Show more**, or copy the full text while the prompt is collapsed.
- Folder and worktree headers show chat statuses even when the group is collapsed. Hover over an indicator to see what it means.
- In **Worktree** scope, each group shows up to five chats by default. **Show more** flags hidden chats that need input or have failed.
- Varro restores your prompt in the composer if you close or reload the window before OpenCode receives it.

## 1.4.x - December 2026

- On OpenCode v2, [side questions](docs/usage.md#side-questions) now open beside the main chat when there's room. Minimize the panel while you wait for an answer, or undo an accidental close within five seconds.
- Use **Find File** in **Worktree Files** to search another worktree. Files with uncommitted changes appear first.

## 1.3.x - December 2026

- Browse another worktree in VS Code's Explorer and open its changes in Source Control without switching windows.
- **Worktree** scope now includes worktrees with no chats. Start a chat from the worktree's group header.
- Open a terminal directly in a chat's working folder.
- Right-click a [follow-up suggestion](docs/usage.md#follow-up-suggestions) and choose **Add to prompt** to include your own instructions. Expand a sent follow-up to read or copy its full prompt.
- Open definitions for MCP servers and local skills, hide entries without disabling them, or delete them after confirmation.
- The recycle bin, pins, and ToDo marks stay in sync across windows and projects.
- **Stop** is available as soon as you send a prompt, even while Varro is creating the chat.
- Fixed a loading screen that could stay visible when you returned to a chat.

## 1.2.x - December 2026

- Group chats by Git worktree, search subfolders, and archive chats in bulk.
- Set up OpenCode in Varro and start chats with suggestions based on your project.
- **New Chat** remembers the last model you chose for each agent.
- Set `varro.chat.draftScope` to `perSession` to keep separate drafts and attachments for each chat.
- File mentions and slash commands now support fuzzy matching and show the closest matches first.
- Varro restores your reading position when you return to a chat.
- Reading a reply in one VS Code window clears its unread indicator in other windows.
- Inspect context usage and optionally [let agents look up VS Code diagnostics and references](docs/usage.md#models-agents-reasoning-and-mcps).
- Jump to either end of an answer with Ctrl+scroll (Cmd+scroll on macOS).
- On OpenCode v2, **Auto approve** now checks both project and agent permission rules.
- Fixed stale worktree labels in the session list.

## 1.0.0 - December 2026

Varro has reached 1.0! Thank you to everyone who has used Varro, reported issues, and helped shape how OpenCode works in VS Code.

This release makes it easier to get started, keep your place in long conversations, and pick up where you left off after a reconnect. You can keep using your existing OpenCode v1 or v2 setup.

## 0.39.x - December 2026

- Use **Continue after reset** to resume a chat once your provider quota resets. Manage OpenCode v2 schedules and check the results of past runs.
- Choose whether Enter queues the next prompt or steers the current task.
- Find and open files from a chat without scrolling through the conversation. Review edits made by shell commands alongside other file changes.
- Set up MCP servers and skills with step-by-step help in chat.

## 0.38.x - November to December 2026

- Find settings by task, pin frequently used agents, and choose whether Varro restarts OpenCode after a crash.
- Projects can tighten your permission defaults but can no longer relax them or choose which OpenCode executable runs.

**Upgrading from 0.37.x or earlier?** Review [renamed and removed settings](docs/usage.md#renamed-settings). Most renamed settings need to be set again. Move `varro.server.command` to user or remote settings. If you enabled cache warming for all sessions, remove `warming` from your global OpenCode config to stop it.

## Earlier releases

### November 2026

- **0.37.x**: Walk through uncommitted changes in a suggested reading order, rewind a conversation, or reject an action with instructions for a different approach.
- **0.36.x**: Navigate back and forward between chats, track nested agents, and see usage per session. OpenCode v2 now requires 2.0.6 or newer.
- **0.35.x**: Track a session goal and pause or resume it from the chat.
- **0.34.x**: Choose which MCP servers start for each project and track provider quotas in the status bar.

### October 2026

- **0.33.x**: Clean up old sessions without losing usage totals, export daily usage to CSV, and dictate prompts with Handy or Hex.
- **0.32.x**: Get desktop alerts when work finishes or needs approval. Send images to a vision agent while keeping your text model.
- **0.31.x**: Start a chat without opening a project and keep drafts and attachments through provider outages.

### September 2026

- **0.30.x**: Pause a session and its queue without counting idle time in usage reports.
- **0.29.x**: Switch to OpenCode v2 while keeping [access to v1 conversations](docs/usage.md#version-differences-and-history) and combined usage totals.
- **0.28.x**: Attach VS Code Problems to a prompt and see which subagent needs approval.

### August 2026

- **0.27.x**: Work across folders in one workspace and use the read-only Ask agent to explore code.
- **0.26.x**: Open chats side by side in editor tabs with synchronized queues and permissions.
- **0.25.x**: Draft commit messages from unstaged changes and retry interrupted sessions automatically.
- **0.24.x**: Attach PDFs, view Mermaid diagrams, and connect providers without leaving VS Code.

### July 2026

- **0.23.x**: Search archived sessions, keep unsent drafts, and generate commit messages from staged changes.
- **0.22.x**: Review edits inline or open the full diff for each changed file.
- **0.21.x**: Remove individual messages and use automatic permission handling by default.
- **0.20.x**: Pin important chats and reorder queued prompts as priorities change.

### June 2026

- **0.19.x**: Fork a conversation to try another approach and follow work delegated to subagents.
- **0.18.x**: See all changed files in one place and jump to the relevant lines.
- **0.17.x**: Reuse earlier prompts and choose which actions require approval.

### May 2026

- **0.16.x**: Mention files directly in prompts and save reasoning preferences by model.
- **0.15.x**: Answer questions and approve actions beside the tool that requested them.
- **0.14.x**: Resume interrupted Ralph runs and check provider quotas.
- **0.12.x**: Run a plan over multiple iterations with Ralph and track progress across reloads.

### April 2026

- **0.11.x**: Browse long conversations more smoothly while replies stream.
- **0.10.x**: Edit OpenCode settings in VS Code and compact long conversations automatically.
- **0.9.x**: Find pending approvals in the status bar and restore deleted sessions.
- **0.8.x**: Manage MCP servers directly in Varro.
- **0.7.x**: Retry failed replies and choose whether to show model reasoning.
- **0.6.x**: Find nested sessions more reliably in the session list.
- **0.5.x**: Varro checks that the selected session is still available before sending a prompt.
- **0.4.x**: See when a provider limit caused a request to fail.
- **0.3.x**: Review a proposed plan and choose which project files to include.
- **0.2.x**: Check provider quotas and paste images into chat.
- **0.1.x**: Run parallel OpenCode chats in VS Code with editor selections, files, and terminal output as context.
