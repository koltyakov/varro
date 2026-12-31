# OpenCode version bumps

Recommend V2. Keep both dependencies, support floors and verification matrices. Check both
families: the `opencode-ai` dist-tag covers only V1. Versions within a family normally match.

| Family | Check releases | Update the dependency and lockfile with npm |
| --- | --- | --- |
| V2 | `npm view @opencode/client version`, `npm view @opencode/cli version` | `npm install @opencode/client@^<version>` |
| V1 | `npm view @opencode-ai/sdk version`, `npm view opencode-ai version` | `npm install @opencode-ai/sdk@^<version>` |

## Review before editing

1. From Varro, run `git clone https://github.com/anomalyco/opencode.git ../opencode` if missing.
   Otherwise check `git -C ../opencode status --short`. Only update a clean checkout with
   `git -C ../opencode pull --ff-only`. Preserve unrelated changes.
2. Find release commits with `git -C ../opencode log --all --grep='v<version>'`. Read the full
   `git -C ../opencode diff <previous-commit> <target-commit>`. Prefer released contracts and the
   served OpenAPI document when `dev` or docs differ.
3. Check HTTP routes, V2 `/api/event` and V1 `/global/event` SSE names and payloads, generated
   clients/SDK/OpenAPI, protocol and schemas, config, provider/model metadata, permissions,
   questions, session/message/part shapes and `serve`/upgrade behavior. Compare
   `src/shared/opencode-types.ts`, `src/shared/protocol.ts`, `src/extension/open-code-transport.ts`,
   V2 adapters and extension request paths.
4. Update with npm as above. Never hand-edit the lockfile. Adapt only changed contracts Varro
   consumes and add targeted tests. App, desktop, TUI, localization and styling parity is optional
   unless Varro intentionally mirrors the behavior. Leave unused SDK differences alone.
5. Change `MINIMUM_SUPPORTED_OPENCODE_V2_VERSION` or `MINIMUM_SUPPORTED_OPENCODE_VERSION` only
   when a required API postdates that floor. Dependency versions record tested releases without
   capping runtime support or updates.
6. Update tested versions in `README.md`, `docs/usage.md` and the [current adapter guide](opencode-v2-support.md).
   Search for the previous version. Preserve historical observations and lower-bound fixtures.
   Put new requirements in the current guide and dated findings, counts, limitations and evidence
   under [release reviews](opencode-compatibility-history.md#release-reviews), newest first.

## Verify in order

1. Run `npm run test:compatibility:adapters` for either dependency, adapter or floor change.
   It checks published binaries and records observed versions. Each manifest permits only its
   pinned CLI install script, needed on npm 12 to replace the placeholder. Missing platform
   packages block verification. Never substitute older binaries or claim native coverage from
   another architecture.
2. For V1 dependency changes also run `npm run test:compatibility`. Docker probes published
   servers across the supported range, writes `artifacts/opencode-compatibility.json` and
   regenerates `scripts/opencode-compatibility/verified.json`. Never edit that summary manually.
3. Wait for compatibility to finish before `npm run test -- src/shared/opencode-compatibility.test.ts`;
   the test reads the regenerated summary. Also run `npm run lint:check`, `npm run typecheck` and
   `npm run build`. Report counts and separate advisory caveats from required failures.

## V2 releases

V2.0.6 added `/api/info` and `/api/location/reload`. Keep `/api/status` fallback for older
servers such as V2.0.5 so Varro can report their version without stopping them.

Optional real-editor startup check after build (expected version comes from `--version`):

```sh
VARRO_SANDBOX_V2_COMMAND=/absolute/path/to/opencode node scripts/vscode-sandbox/run.mjs v2-first-run
```
