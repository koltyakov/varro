# Permissions in Varro

Varro uses OpenCode permissions to control what an agent can do in a session. Choose a mode from the shield menu below the composer. The selected mode applies to that session and its child sessions unless a child has its own selection.

Permission checks happen before an action runs. A tool shown as waiting or running may still be waiting for your response.

## Permission modes

| Mode | Behavior | Good fit |
| --- | --- | --- |
| `Default` | Uses your OpenCode global, project, and agent permission rules, with direct `todowrite` and `question` allowances. Varro shows other requests that OpenCode decides to ask about. | You manage permissions in OpenCode configuration. |
| `Auto approve` | Approves known safe actions with local rules and, on v2, shell, MCP, and custom-tool requests that the requesting agent's rules or your OpenCode config explicitly allow. On v2, tools and skills denied by your config stay unavailable. Varro can ask a model to review other requests and shows a prompt when it cannot make a safe decision. | You want routine work to continue with a manual fallback. |
| `Full access` | Allows every permission without prompting, including commands, unknown tools, and MCP tools. This mode overrides restrictive agent rules for the session. Deny rules that you added to the session still apply. | You trust the task, instructions, tools, and workspace. |

Changing modes affects pending requests as well as later actions. Switching to `Default` removes Varro's mode rules and returns permission evaluation to OpenCode configuration. Varro still answers `todowrite` and `question` asks once without installing session rules. Switching to `Full access` approves requests that are already waiting.

`Full access` removes the permission checkpoint. Review prompts and repository instructions before selecting it, especially when a session can run shell commands or use third-party MCP tools.

## Sessions started outside Varro

When a plugin or another client starts an independent session, Varro uses **Inherit** unless
you choose another mode in VS Code **User Settings** under `varro.permissions.externalMode`.

| Value | When another client or plugin creates a session |
| --- | --- |
| `inherit` | Copy the current chat's mode in the same workspace. With no current chat, use `varro.permissions.defaultMode`. **This can grant Full access.** |
| `default` | Follow OpenCode's global, project and agent permission rules. |
| `auto` | Apply **Auto approve** regardless of the current chat's mode. |
| `full` | Apply **Full access**, allowing commands and edits without asking. |

Varro needs an active chat view connected to the same server and workspace when the session starts.
It copies the mode once. Switching tabs or changing the setting later leaves that session alone.
Varro skips existing chats, sessions with their own rules or saved mode, and subagents. Subagents
continue to inherit from their parent. You can change the mode for one chat in the shield menu.

## Manual requests

When OpenCode asks for permission, Varro places the request beside the action that needs it. A standalone prompt appears if that action is not currently visible.

- `Allow once` approves only the current request.
- `Allow always` opens a scope menu. `For this session` adds a session rule and approves the request once.
  `For this project` saves an allow rule in the project OpenCode config. On v1, `Until server restart`
  sends OpenCode's always reply, which the server keeps in memory; `For this project` also sends that
  reply. On v2, `Global` saves the rule in the global OpenCode config, and each choice first opens a
  review of the patterns to save. V2 choices then approve the request once, without a separate server
  grant.
- `Reject` denies the request. The message button beside it opens `Reject with instructions`: type
  what the agent should do instead, then press Enter or `Reject & send`. The agent receives your
  instructions as the rejection reason. `Cancel` or Escape returns to the buttons without replying.

On Varro-managed servers, rejecting a request lets the agent continue without that action. The agent
is instructed not to retry or bypass the rejection, to continue permitted work, and to explain when
the denied action blocks completion. Use Stop to end the run. OpenCode may also reject other pending
requests in the same session. Skipping a question likewise lets the agent continue.

On v1, this uses OpenCode's `experimental.continue_loop_on_deny: true` runtime default. Project or inline
config can override it. If you manage the server yourself or supply `OPENCODE_CONFIG`, enable that
setting in your own OpenCode config. After updating Varro, restart its server once active work has
finished to load the new default.

V2 does not use `experimental.continue_loop_on_deny`; that legacy setting is ignored. Rejection and
continuation follow the v2 server's behavior and the agent's instructions.

Read the command, path, URL, or tool details before responding. `Allow always` can cover later matching actions, so use `Allow once` when the scope is unclear. Child-session requests appear in the parent conversation, but the permission still belongs to the child.

## How automatic review works

In `Auto approve`, OpenCode runs file reads and searches, subagent launches, todo updates, and questions without asking.

On v2, tools and skills that your OpenCode config denies stay hidden and blocked, as in `Default`. Varro reads these rules when you select the mode and before each message, so a config change applies from your next message. If a later config rule makes an exception, such as `mymcp_read` after denying `mymcp_*`, that tool stays available and is reviewed.

This covers denials that hold for every agent. If one of your agents allows what the config denies, or only some agents have the `deny`, the tool can still be listed for the others. Varro then rejects the call when the agent that makes it is not allowed to. Reads, searches and subagent launches that one of your own agents denies are checked the same way. The limits of OpenCode's built-in agents and Varro's Ask agent on launching subagents are not.

Each subagent follows its own rules. A subagent can use a tool that its parent is denied if the subagent's own definition allows it. If its definition says `ask`, Varro reviews the request or asks you. It does not deny it.

Varro decides every other request in this order and stops at the first decision:

1. A request that OpenCode marks as requiring confirmation, such as one from a managed policy, asks you.
2. On v2, Varro checks the rules of the agent that made the request. It finds that agent from the request's message, including a subagent in a child session. OpenCode applies an agent's own rules after your global and project config, so they can make an exception to it in either direction. The last matching rule decides each requested resource:
   - A `deny` for any resource rejects the request, whatever the tool.
   - Shell commands, MCP tools, and custom tools from plugins are approved when every resource is allowed by a rule that names the tool, an MCP server prefix such as `tinyticket_*`, or a shell command pattern such as `git *`. The rule can be in your config or in the agent's own definition.
   - An `ask` that overrides an earlier `allow` in your config, or an agent `ask` for something your config allows, asks you.
   - Grants that cover everything still go to review: an action made only of wildcards, such as `*`, `*_*`, or v1's `"permission": "allow"`, and a shell rule that matches every command. Unmatched resources and ordinary ask-by-default rules also continue. So do allowances for other built-in actions, such as edits, file and directory access, web fetches, subagents, browser control, artifact publishing, machine port forwarding, and secret requests.
   - If Varro cannot read the rules within 2 seconds, or the agent is no longer listed, it asks you.
   - When Varro cannot tell which agent made the request, only your config decides. Varro then approves only if no agent restricts the request.
3. Local rules approve web searches, workspace edits in a Git repository that delete no files and leave Git metadata alone, and some read-only shell commands. Shell commands that may expose data outside the workspace ask you.
4. External-directory access is decided locally. It is approved only when scopes you previously approved with `Allow always` cover every requested path, and asks you otherwise. It is never sent to a reviewer.
5. A request without enough detail to judge asks you.

If none of these steps decides, a decision model reviews the request when `varro.permissions.decisionModel` selects one: TypeSafe's Jev (turned on with its toggle in the Models view, which sets `typesafe/jev-latest`) or an OpenCode-hosted decision model. There is no separate Jev setting. When no decision model is set, or it fails or times out, Varro creates a temporary hidden OpenCode session with the chat model judge. Every reviewer receives the action details and relevant prior permission decisions, including the instructions you gave when you rejected an earlier request. The chat judge cannot use tools other than structured output. The result has three possible effects:

- Approve this request once
- Reject a request that retries an action you rejected
- Ask you to decide

A rejection blocks retrying the same action, not a different approach. If you reject an action and ask for another way, that alternative is reviewed on its own merits: it is approved only if it would be approved anyway, and when it is unclear whether you want it you are asked instead of it being rejected. Your rejection instructions can show what you want, but they never approve an action by themselves, so destructive, external, credential, or publishing actions still ask you. Reviewers apply this rule whatever `varro.permissions.onReject` is set to.

An error or timeout of the chat judge falls back to a manual prompt. Automatic approval never creates an `Allow always` rule.

You can choose the chat reviewer model with `varro.permissions.approveModel` or from the Models view. If you do not choose one, Varro follows its model fallback order, starting with the project's OpenCode `small_model` when configured and then compatible helper or session models.

Commands, paths, URLs, tool metadata, and prior decisions, including rejection instructions, may be sent to the selected reviewer model or to TypeSafe. Choose a provider that is appropriate for your code and data.

## Default mode and OpenCode rules

`Default` means OpenCode decides. It does not mean every action asks for approval. V2's base policy allows most actions and asks for external-directory access and `.env` reads, with an allowance for `.env.example`. V1 asks about `doom_loop` and `external_directory` and denies `.env` reads except `.env.example`. V2 has no `doom_loop` or `lsp` permission action. Agent and user rules can override these defaults.

The Permissions screen keeps rule sources separate and orders them from highest to lowest
precedence. Project rules write only to the workspace `opencode.json` or `opencode.jsonc`.
Current-session rules write only to the selected OpenCode session. The screen hides generated mode
rules and shows only the latest session override for each permission and pattern. Changing permission
mode keeps the session's deny rules and clears its other rules. A session approval never overrides a
narrower session deny rule; remove the deny rule to allow those actions. On v1, an approval for the whole
server would override deny rules. If one overlaps a deny rule in any session of the folder, Varro allows
it only in the asking session and tells you. If you add a deny rule that an earlier server approval
overrides, Varro warns you: restart OpenCode to apply the rule. A deny rule also applies to new subagents.
On v1 this needs OpenCode 1.17.0, the oldest version Varro supports. Server memory lists allowances
saved by the running OpenCode server and can retract them without changing project or session rules. On v2, a `Global config rules`
section edits the global OpenCode config. Parent-project and global `opencode.json`, `opencode.jsonc`,
and legacy `config.json` sources are also shown as read-only cards of their current rules. Older
OpenCode servers that do not expose saved permissions show that layer as unavailable.

Rule edits take effect when you select `Save changes` in the bar at the bottom of the screen. `Discard`
restores the saved rules. If you leave the screen with unsaved edits, Varro asks what to do with them.

OpenCode supports `allow`, `ask`, and `deny` rules at global, project, and agent scopes. Rules can match tools, shell commands, paths, subagents, URLs, and external directories. OpenCode uses the last matching rule.

See [v2 permissions](https://opencode.ai/v2/docs/permissions/) for the recommended ordered `permissions` format with `action`, `resource`, and `effect`. Supported [v1 permissions](https://opencode.ai/docs/permissions/) remain accepted by v2, so shared configuration can keep the v1 `permission` format. Native v2 uses `shell` and `subagent` where v1 uses `bash` and `task`.

## Session behavior

- New chats use the saved workspace selection, then `varro.permissions.defaultMode`. A workspace setting can select a stricter default than your user setting, never a more permissive one.
- Existing sessions keep their selected mode.
- Child sessions inherit the nearest selected mode in their session tree.
- Forked sessions copy the source session's non-default mode.
- Ralph runs use `Full access` independently of the composer selection.

## If a session is waiting

Look for a permission prompt in the transcript or a `Needs attention` session in the session list. Varro also reports waiting sessions in the VS Code status bar and can show a notification when the view is hidden.

If no prompt is visible:

1. Open the affected root session and check its child-session activity.
2. Confirm the permission mode shown below the composer.
3. Wait for an automatic review to finish. A failed or timed-out review should return to a manual prompt.
4. Run `Varro: Restart Server` only after active work has stopped if the OpenCode connection or configuration is stale.

Do not switch to `Full access` only to clear a stuck request unless you accept unrestricted execution for that session. If changing to `Full access` immediately unblocks it, report the missing prompt as a Varro issue with the session export and OpenCode version when possible.
