# Varro guides by task

For setup and everyday use, start with the [usage guide](usage.md) and [permissions](permissions.md).
For changes, read the [repository rules](../AGENTS.md), then pick the guide for the behavior you
are changing. [Development](development.md) covers setup, commands and CI.
[Architecture](architecture.md) maps the runtime and which layer owns each decision.

## Follow a request

| Task or symptom | Start here | Also check |
| --- | --- | --- |
| Wrong workspace or view | [Session ownership](session-ownership.md) | [Session transfers](session-transfers.md), [cleanup](session-cleanup.md) |
| Unread state or notification | [Session and attention model](architecture.md#session-and-attention-model) | [Which view acts](session-ownership.md#which-view-acts) |
| Missing, duplicated, queued or steered prompt | [Prompt delivery](prompt-delivery.md) | [Pasted text](text-paste.md), [PDF attachments](pdf-compatibility.md) |
| Stop, continue or recover a turn | [Stop](prompt-delivery.md#stop), [restart recovery](restart-recovery.md) | [Silent streams](session-stall-recovery.md), [background commands](background-commands.md), [child tasks](child-task-controls.md) |
| Pending approval, child permissions or automatic review | [Permission lifecycle](permission-lifecycle.md) | [Native forms](native-forms.md) |
| Auxiliary inference | [Helper generation](helper-generation.md) | [Prompt tracing](prompt-tracing.md), [commit messages](commit-message-prompts.md), [empty chat](empty-chat-suggestions.md) |

## Change the webview

| Task or symptom | Start here | Also check |
| --- | --- | --- |
| Interaction, styling, themes or responsive layout | [UI conventions](ui.md) | [Host capabilities](host-extensions.md), [VS Code forks](vscode-forks.md) |
| Jumps, blank rows, pagination or streaming | [Message list invariants and reading map](message-list-virtualization.md#core-invariants) | [Resize clipping](webview-resize-clipping.md), [native paint regressions](native-paint-regressions.md) |
| Slow renders, animation, transport or bundle costs | [Performance](performance.md) | [Highlight worker](highlight-worker.md), [thumbnail distribution](thumbnail-distribution.md) |

## Connect and verify

| Task or symptom | Start here | Also check |
| --- | --- | --- |
| Startup, credentials, shared process or reconnect | [Server ownership](server-ownership.md) | [Windows startup and webview readiness](windows-startup.md), [onboarding checks](onboarding-verification.md) |
| Sandbox or external endpoint | [Docker sandboxes](docker-sandboxes.md) | [Docker and remote servers](docker-server.md) |
| OpenCode family, upgrade or API difference | [Supported versions and adapters](opencode-v2-support.md) | [Version bumps](opencode-version-bumps.md), [historical evidence](opencode-compatibility-history.md) |
| Add or fix an automated test | [Writing tests](development.md#writing-tests) | [Test runs](development.md#test-runs) |
| Interactive editor verification | [Choose the suite](ai-test-workflow.md#choose-the-suite) | [Live setup](ai-fuzzy-verification.md), [scenarios and diff checks](ai-scenarios.md), [action matrix](ai-action-matrix.md), [streaming replay](ai-streaming-verification.md) |
| Record a demo | [Recording procedure](../scripts/demo/README.md) | [Usage guide](usage.md) |

## Contributing changes

In an issue or pull request, include the affected editor, OS and OpenCode version, the smallest
reproduction, expected and observed behavior, and checks run. Redact credentials, paths and
conversation content. Link a regression test or state what remains unverified.

For [changelog](../CHANGELOG.md) entries, group related changes by what a user can now do or
what went wrong. Use the UI's exact labels. Name a changed default, affected platform or version
and how to restore the old behavior when possible. Link longer steps in [usage](usage.md).
Leave internal refactors and test counts in the pull request.

Keep one current description of each rule. Link to it from related guides. When moving sections,
check script comments and test expectations too. Run `npm run test -- scripts/docs-links.test.mjs`
to check local Markdown destinations and heading links, including this repository's GitHub `main` links.
