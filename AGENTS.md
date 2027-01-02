# Agent notes for Varro

Use npm (`npm install`) with Node 22.22.2+ on 22.x or Node 24.15.0+. See [commands and CI](docs/development.md).
[Layers](docs/architecture.md): `src/extension`, `src/shared`, `src/webview`. Expect OpenCode at `../opencode`.

## Protect user data

- Preserve unrelated work. Never change production sessions, timestamps, permissions, titles or messages
  without an explicit request for that change. Inspect history in read-only mode and test isolated copies.
  Testing never authorizes migration or repair. Never execute recorded tools.
- Live tests require a separate editor and a verified database under `artifacts/ai-test-data/`.
  Never bypass isolation or use the normal editor or server. Verify ownership before cleanup.

## Before editing

Read the relevant guides first. The [task index](docs/README.md) covers additional cases.

| Changing | Preserve |
| --- | --- |
| [Message list](docs/message-list-virtualization.md), pagination, sticky navigation, measurement, attachments or inline edits | Identity, heights, visible anchors and scroll ownership |
| [Permissions](docs/permission-lifecycle.md), modes, rules, automation, events, snapshots, grouping, attention or child approvals | Pending visibility and server acknowledgement |
| [Startup](docs/windows-startup.md), probes, authorization, credentials or loaders | Windows process/account checks, verified private-lease credential fast path, bounded generation-aware recovery, essential vs background readiness |
| [Prompt delivery](docs/prompt-delivery.md) or [session ownership](docs/session-ownership.md) | Admission IDs, one owner per action, workspace and view scope |
| [Performance](docs/performance.md), animations, memo equality, webview payloads, code splitting or CSS targets | Compare work counts on identical inputs. Headless timings alone cannot establish improvement. |
| [UI](docs/ui.md) or [host integration](docs/host-extensions.md) | Theme, keyboard access, responsive layout and explicit capabilities |

Follow [OpenCode version bumps](docs/opencode-version-bumps.md) and [demo recording](scripts/demo/README.md) for those tasks.

## Code and checks

- Keep changes local. Extract only for reuse or readability. Keep single-caller helpers private.
- Strict TypeScript, explicit boundary types. Avoid `any`. Narrow `unknown` in catches. Throw informative
  `Error`s and silence only intentional best-effort cleanup or parsing fallbacks.
- Builtins and external imports first, then relative. No new aliases. Separate `import type` where practical.
- Follow `oxfmt`: two spaces, semicolons, single quotes, multiline trailing commas. Use hyphens instead of em dashes.
- `PascalCase` components/classes/types, `camelCase` functions/variables, `UPPER_SNAKE_CASE` or `static readonly` constants.
- Use Solid signals, memos and effects. Call accessors (`value()`). Avoid React state APIs.
- Never decorate a single edge with an accent rail, thick border or inset shadow. Internal dividers are fine.

After code changes run `npm run lint` (fix), `npm run fmt`, the narrowest relevant tests,
`npm run typecheck` if types changed, then `npm run typecheck:suggestions`. Report every command and result.
Follow [writing tests](docs/development.md#writing-tests): a test must fail when the behavior in its title breaks.
Colocate `*.test.ts`/`*.test.tsx` (`npm run test -- <path>`). Use `e2e/tests/*.spec.ts` for `npm run test:e2e -- <path>`.
Check layer changes with `npm run check:architecture` and documentation with `npm run test -- scripts/docs-links.test.mjs`.

## AI verification

Start with [scope and workflow](docs/ai-test-workflow.md#choose-the-suite). Own setup and bounded recovery.
Continue independent cases. Ask only for decisions the user must make.

- "Run AI tests" or "Run fuzzy tests": [live setup and model rules](docs/ai-fuzzy-verification.md),
  [scenarios](docs/ai-scenarios.md) and [actions by backend](docs/ai-action-matrix.md).
  Run realistic tools and edits only in clean `../opencode` and verify rollback.
- "Run streaming tests": [isolated replay](docs/ai-streaming-verification.md). Review selection and attach
  watchers before playback. Editor visual and performance verdicts require real editor evidence.
- Use `prepareTestWindow()` for every [VS Code test launcher](docs/ai-test-workflow.md#keep-test-windows-in-the-background).
  Keep macOS windows in the background. [Supervise](docs/ai-test-workflow.md#run-long-work-through-the-supervisor)
  steps that can exceed two minutes with `scripts/ai-run.mjs` and a budget. Update after every foreground `watch`.
- [Verify cleanup](docs/ai-test-workflow.md#clean-up-each-run-on-every-machine) on each machine even on interruption.
  Remove only run-owned output. [Report](docs/ai-test-workflow.md#results-and-recommendations) evidence,
  issues, coverage and leftovers separately. Incomplete coverage alone is never a failure.
