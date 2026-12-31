# Session ownership

Read this before changing how sessions are listed, authorized or routed, or which view acts for a
chat. One OpenCode server can hold sessions of many projects, and one VS Code window can show several
views. Two questions must have one answer each: may this window touch the session, and which view
acts for it?

If the first answer is wrong, a project sees another project's chat. If the second is wrong, a
permission prompt disappears, or two views answer it.

Related contracts:

| Topic | Guide |
| --- | --- |
| Routing of permissions and questions, child approvals | [Permission lifecycle](permission-lifecycle.md#multi-webview-ownership) |
| Chats that moved to another folder, and what the user sees | [Session transfers](session-transfers.md) |
| Leases for queued prompts, retries and Stop | [Prompt delivery](prompt-delivery.md) |
| Restart claims | [Restart continuity](restart-recovery.md) |
| Who may stop or restart the server process | [Server ownership](server-ownership.md) |

## Terms

- **Open root:** a workspace folder of this window, or its dedicated workspace directory.
- **Catalog:** the sessions that an open root may list under its history scope: `directory` (that
  folder only), `descendants` (nested folders too) or `project` (all folders and worktrees of the Git
  project).
- **Grant:** a session ID, its exact directory, and the open root that authorized it, called the
  **catalog root**.
- **Owning root:** the one open root that acts for a session.
- **Execution directory:** where OpenCode runs the session. A worktree, nested folder or moved
  chat can have an execution directory different from its owning root. Keep the exact directory
  on session requests. See [transport path handling](architecture.md#extension-host).
- **View:** the sidebar or one editor tab. Each has its own `WebviewSession`, `RestProxy` and catalog.

## How a session gets access

`SessionCatalog` in `src/extension/rest-proxy/session-catalog.ts` is the authority. A request from the
webview is only a claim. Neither a path in it nor an open chat grants anything.

| Session | Access comes from |
| --- | --- |
| In an open root | The folder is open. |
| In a nested folder | The `descendants` scope of the open root above it. |
| In a project worktree | A fresh `project` catalog that contains this session ID with this directory. |
| Created by Varro in a registered worktree | The verified creation request. |
| Moved out of an open root | A saved link, verified against the server's record through an open root it left. |
| Subagent | The nearest ancestor with a grant, while its own recorded folder is that same directory. |

- A grant covers one session in one directory. It does not cover its neighbors, the folder's files or
  its configuration.
- Child grants are computed on each read, so revoking the parent also revokes its children. A child
  whose folder is unknown gets nothing.
- Hidden helper sessions and chats in the recycle bin answer `404 Session not found`, also to direct
  requests by ID.
- A session reference from another project can show its title and folder. It cannot read messages or
  receive events here.

## The owning root

`getAuthorizedSessionOwningRoot` decides:

1. If the session's directory is itself an open root, that root owns it, even when a parent folder is
   also open and lists it.
2. Otherwise its catalog root owns it.

Use this function, or `permissionAutomationOwnerForSession` for the view. **Do not compare paths to
find the owner.** A worktree or a moved chat lies outside every open folder, and a nested root lies
inside two of them.

If the owning root is open but none of its views is ready, the session has no acting view for now.
Do not hand it to a view of another root.

| Data | Goes to |
| --- | --- |
| Transcript events | Views of the session's folder, or of its owning root |
| Permission and question events, pending snapshots | The same; exactly one root owns attention |
| Session created, updated, deleted, status, idle | Every view of the window if the folder is open, else views whose catalog lists the session. Reduced to safe fields for views of other roots. |
| Reads without a directory, for a session outside the open roots | Only a view of the owning root, using the grant's directory |
| Linked, moved chat | The transfer link also permits transcript, status, update and deletion events. Attention still follows the owning root. |

The dedicated workspace directory can serve multiple views. Keep workspace-scoped events distinct
from folder events even if that directory is also open as a folder. For a catalog or attention event
that arrives before the session is known, the host can refresh authorization in the background.
Recheck the view, visibility of the session and pending request before posting. A late lookup must
never bring back an answered prompt or reveal a recycled chat or hidden helper.

Receiving an event does not mark the chat read. The host reports whether the user is attending
that view. See [unread and completion state](architecture.md#session-and-attention-model).

## Which view acts

One extension host elects a view for each kind of work. A view must be ready to be elected.

| Work | Elected view | Proof the host checks |
| --- | --- | --- |
| Automatic permission replies and judging | Per open root: the sidebar, else the current owner, else the first ready editor | Automation lease of that root |
| Automatic retry | The automation owner starts it | Claim in the shared continuation file |
| Queued prompts | Per chat: the editor showing it, else the sidebar, else the current owner, else any ready view | Dispatch lease |
| V1 continuation after a restart | One automation owner at a time | Claim ID, until the view acknowledges it |

- Leases change when ownership changes. Check them again after every `await` and right before the
  request, because a hidden or closed view can still finish old work.
- A view without ownership still shows a manual prompt. Losing ownership must never hide one.
- Manual replies need no lease.
- A queued prompt whose request has started keeps its old lease, so the new owner cannot send it too.
  The host still rejects it if the old view is gone before the last check.

Leases exist only in one extension host. Another editor or Varro app with the same folder elects its
own views. What must happen once across apps goes through a file with a lock, such as
`session-marks/continuations.json`. For everything else, expect that someone else already answered or
sent, and treat the server's state as final.

## When access changes

Folders open and close, history scope changes, and chats move while requests are running.

- `invalidateSessionCatalog` clears grants and raises the catalog generation. Compare the generation
  after each wait. If it changed, start over or drop the result. An old, wider scope must not write
  grants into the new one.
- After a move, only that chat loses its verified link. Others stay, if the folder they were verified
  through is still open.
- Closing a folder aborts its requests, closes its editor tabs and elects new views. A request for a
  nested folder or worktree continues while its owning root is open, although its own path is not a
  workspace folder.
- A changed directory during a read is reported as a moved conversation, not as a missing one.
- Only a missing session, or a complete record with another project or folder, disproves a link.
  Timeouts and incomplete records prove nothing. Reject the snapshot then. Leaving a request out would
  tell the webview that it was answered.

## Check before you finish

Test the change with each of these, since they fail differently:

- two open roots, one inside the other
- a chat in a project worktree outside the workspace
- a chat that moved, and its subagent, after a window reload
- a subagent whose permission request arrives before the subagent is loaded
- the same chat in the sidebar and in an editor tab, with the acting one closed mid-request
- a folder that closes, or a history scope that narrows, during a slow list

## Code and tests

| Part | Source |
| --- | --- |
| Catalogs, grants, owning root | `src/extension/rest-proxy/session-catalog.ts` |
| Request checks and cancellation | `src/extension/rest-proxy.ts` |
| Event routing, view elections, claims | `src/extension/sidebar-provider.ts` |
| Session tree, pending requests, busy state | `src/extension/session-state-manager.ts` |
| Links of moved chats | `src/extension/session-transfer-catalog.ts` |
| Hidden helper sessions | `src/extension/hidden-session-manager.ts` |
| Queue owners and leases | `src/extension/queued-message-store.ts` |

```sh
# Access, scopes, transfers and inherited grants
npm run test -- src/extension/rest-proxy/session-catalog.test.ts src/extension/rest-proxy/session-authorization.test.ts
npm run test -- src/extension/session-transfer-catalog.test.ts src/webview/hooks/mount-bridge.transfers.test.ts

# Event routing, elections, queue transfer and restart claims
npm run test -- src/extension/sidebar-provider.editor.test.ts
npm run test -- src/extension/sidebar-provider.permissions.test.ts
```
