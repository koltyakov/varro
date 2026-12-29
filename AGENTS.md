# Agent notes for Varro

Use npm (`npm install`) with Node 22.22.2+ on 22.x or Node 24.15.0+. Source lives in
`src/extension`, `src/webview`, and `src/shared`. Expect OpenCode at `../opencode`.

## Commands

After code changes, run `npm run lint` (fix), `npm run fmt`, the narrowest relevant
tests, `npm run typecheck` if types changed, then `npm run typecheck:suggestions`.
Report every command and result. Typecheck covers TS source, tests, E2E and tooling;
the suggestion check catches editor diagnostics `tsc` misses.

- Build extension and webview: `npm run build` (`build:extension` + `build:webview`).
- Watch: `npm run dev`. Preview only: `npm run preview:webview`. Check lint: `npm run lint:check`.
- Unit: `npm run test`. Coverage: `npm run test:coverage`. E2E: `npm run test:e2e`.

```sh
npm run test -- src/webview/components/ChatInput.test.ts
npm run test -- src/webview/components/ChatInput.test.ts -t "runs a typed slash command with args on Enter"
npm run test:e2e -- e2e/tests/layout.spec.ts
```

## Before changing these areas

Read the relevant guides first and preserve their invariants:

- [Message list](docs/message-list-virtualization.md): virtualization, pagination, sticky navigation,
  measurement, attachments or inline editing. Preserve identity, height, visible anchors and scroll ownership.
- [Permissions](docs/permission-lifecycle.md): modes, rules, automation, events, snapshots, grouping,
  attention or child approvals. Preserve pending visibility and server acknowledgement.
- [Startup](docs/windows-startup.md): probes, authorization, credentials or loaders. Preserve Windows
  process/account checks, bounded generation-aware recovery, essential vs background readiness and
  the verified private-lease credential fast path.
- [Performance](docs/performance.md): optimization, running animations, memo equality, webview
  payloads, code splitting or CSS targets. Compare work counts against a same-input baseline.
  Headless timings alone cannot establish an improvement.
- Follow [OpenCode version bumps](docs/opencode-version-bumps.md) and [demo recording](scripts/demo/README.md)
  for those tasks.

## Code and UI

- Keep changes local. Extract only for clear reuse or readability. Keep single-consumer splits
  private or use a class/object directly; avoid a public factory for one caller.
- Strict TypeScript. Prefer explicit boundary/protocol types, avoid `any`, narrow `unknown` in catches.
  Throw informative `Error`s, preserve actionable messages and only silence intentional best-effort
  cleanup or parsing fallbacks.
- Builtins/external imports first, then relative imports. No new aliases. Separate `import type` where practical.
- Follow `oxfmt`: two spaces, semicolons, single quotes, multiline trailing commas. Use hyphens
  instead of em dashes in prose.
- `PascalCase` components/classes/types, `camelCase` functions/variables, `UPPER_SNAKE_CASE` or
  `static readonly` constants. Colocate `*.test.ts`/`*.test.tsx`; use `e2e/tests/*.spec.ts` for E2E.
- Follow Solid signal/memo/effect patterns and call accessors (`value()`). Avoid React state APIs.
- Never decorate just one edge with an accent rail, thick border or inset shadow. Use full borders,
  backgrounds or shadows. Structural dividers between internal sections are fine.
- No repo-local Cursor/Copilot rules found in `.cursor/rules/`, `.cursorrules` or `.github/copilot-instructions.md`.

## AI verification

Start with [scope and workflow](docs/ai-test-workflow.md#choose-the-suite). Own setup and bounded
recovery. Ask only for decisions the user must make. Continue independent cases after a missed
precondition. Reproduce rendering with retained playback and record additional investigations.

- Never change production sessions, including timestamps, permissions, titles or messages, without
  an explicit request for that change. Tests never authorize migration or repair. Read history
  read-only and test copies. Live tests require a verified separate database under
  `artifacts/ai-test-data/`. Never bypass isolation or use the normal server or editor for live tests.
- [Test windows](docs/ai-test-workflow.md#keep-test-windows-in-the-background) run real VS Code in the
  background on macOS. When asked to use the secondary screen, set `VARRO_TEST_DISPLAY=secondary`.
  Every new or one-off VS Code launcher must use `prepareTestWindow()`. Never take focus by default.
- "Run AI tests" and "Run fuzzy tests" (case-insensitive): [fuzzy guide](docs/ai-fuzzy-verification.md).
  Unless narrowed, run preflight, real-editor scenarios, diff checks and the
  [action matrix](docs/ai-action-matrix.md). Follow the guide's OpenAI subscription and model rules.
  Run realistic tools/edits only in clean `../opencode` and verify rollback. Save the ledger under
  `artifacts/ai-fuzzy/`. Parity and live regression runs require results by action and backend:
  sends, queueing, pause/edit/resume/remove, steering, inline editing, tools, actual subagents,
  root/child permissions, questions, cancellation and view ownership recovery.
- "Run streaming tests" (case-insensitive): [isolated replay](docs/ai-streaming-verification.md).
  Review selection, preserve short gaps, cap long waits and attach AI watchers before playback.
  Never run recorded tools or mutate sources. Save evidence under `artifacts/ai-streaming/`.
  Browser, host, scheduler or canonical checks alone cannot pass editor visual or performance cases.
- [Supervise](docs/ai-test-workflow.md#run-long-work-through-the-supervisor) every AI step that can
  exceed two minutes with `scripts/ai-run.mjs`, timeouts and a run budget. Use foreground `watch`
  and update the user after each call. Bound direct interactions and report between scenarios.
  No sleep loops, unbounded `spawnSync` chains or serial machine waits.
- [Clean up and verify each machine](docs/ai-test-workflow.md#clean-up-each-run-on-every-machine),
  even on failure or interruption. Remove only verified run-owned output after collecting evidence.
  Never sweep by age or pattern. Report leftovers.
- [Report](docs/ai-test-workflow.md#results-and-recommendations) tested behavior, `Issues found`
  and `All cases complete` in a Markdown table. Recommend fixes or diagnostics for issues.
  Incomplete coverage alone is never a failure.
