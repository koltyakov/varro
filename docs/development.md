# Development Guide

This document covers source setup, testing, packaging, and debugging for the Varro VS Code extension. For how the code works, see the [architecture guide](architecture.md).

## Prerequisites

- [Node.js](https://nodejs.org/) 22.22.2+ on Node 22, or Node 24.15.0+
- [VS Code](https://code.visualstudio.com/) 1.107 or newer
- [OpenCode v2 CLI](https://opencode.ai/v2/docs/) 2.0.6+ recommended, or v1 1.17.0+

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
```

This npm command is for macOS, Linux, or WSL. On native Windows, use the standalone CLI from the v2 install page. For v1 development, use `npm install -g --allow-scripts=opencode-ai opencode-ai`. Both current packages install `opencode`; use separate installation directories and `varro.server.command` paths when testing both. See [choosing and updating OpenCode](usage.md#choose-and-update-opencode).

## OpenCode source checkout

OpenCode sources are expected at `../opencode`, alongside the Varro repository.
Paths and commands below are relative to the Varro root.

If the sibling checkout is missing, clone it:

```sh
git clone https://github.com/anomalyco/opencode.git ../opencode
```

Use this checkout for upstream source inspection, [version-bump reviews](opencode-version-bumps.md),
native-form validation, and AI edit scenarios. AI edit scenarios must follow the
[fixture safety contract](ai-fuzzy-verification.md#repository-fixture-safety) and leave the checkout clean.

## Install Dependencies

Volta and CI use the Node and npm versions pinned in `package.json`. npm 12 blocks Git dependencies
and dependency install scripts by default. `.npmrc` allows direct Git dependencies for the lint
plugin, and `allowScripts` in `package.json` approves the locked build-tool scripts. After dependency
updates, use `npm install-scripts ls` to review blocked scripts before approving their new versions.

```sh
npm install
```

If you plan to run e2e tests locally for the first time, install the Playwright browser bundle once:

```sh
npx playwright install
```

## Validate The Project

For a quick contributor sanity check:

```sh
npm run lint:check
npm run typecheck
npm run typecheck:suggestions
npm run check:architecture
npm run test
```

`npm run check:architecture` enforces the [dependency rules](architecture.md#dependency-rules) between the host, shared and webview code.

`npm run typecheck` runs `tsc -p tsconfig.json`, which checks every TypeScript source, test, E2E harness, and root tooling configuration file, then `tsc -p tsconfig.scripts.json`, which checks the `scripts/**/*.mjs` tooling scripts.

While iterating, run the narrowest relevant command for the area you changed. Useful targeted commands include:

- `npm run test -- src/webview/components/ChatInput.test.ts`
- `npm run test -- src/shared/ralph-runner-core.test.ts`
- `npm run test -- src/webview/components/ChatInput.test.ts -t "runs a typed slash command with args on Enter"`
- `npm run test:e2e -- e2e/tests/layout.spec.ts`

Vitest runs most extension and shared tests in Node without loading jsdom. Webview tests that need
neither a DOM nor Solid run there too, listed in `webviewLogicTests` in `vitest.config.mts`. To move a
file, add it to that list and keep it there only if `npm run test -- --project webview-logic <path>`
runs the same number of tests and passes. Loading Solid there is an error, because Node gets its server
build, where effects never run and a test of broken reactivity would pass. Other webview tests,
About-page and command DOM tests, the v2 adapter/UI integration test, the host/webview attention
contract, and two legacy filesystem-mock fixtures retain jsdom and the browser setup. Native Windows
process inspection runs after the other projects so PowerShell startup does not compete with unit
workers. Both CI jobs keep all tests, and Linux keeps the full-project coverage thresholds.

### Writing tests

A test earns its place by failing when the behavior in its title breaks. Before keeping a new one,
break that behavior in the production code, watch the test fail on its assertion, then restore the code.
The rules below come from tests that stayed green when the code was broken this way.

- **Pair every refusal with a success.** A test that expects something to be denied, ignored or hidden
  also needs the same setup to be allowed or shown once the one thing under test changes. Otherwise an
  unrelated cause, such as a missing Git repository or a stopped server, keeps it green.
- **Write expected values by hand.** Don't compute them with the function under test, and don't assert
  on what the test's own mock or helper just produced.
- **Make mocks honor what matters.** Storage looks at its key, a lock stays held until it is removed,
  a server answers only on its real route.
- **Prove order with a held step.** Keep the first step pending on a deferred promise and check that the
  second has not started. Comparing call order passes even when nothing waits.
- **Use values that tell cases apart.** Give the wrong session, workspace or model its own ID, and choose
  names whose alphabetical and input order both differ from the expected order.
- **Assert outside callbacks.** A failed `expect` inside a mock can be caught by the production code. Record
  the value and check it in the test body, along with the fact that the call happened.
- **Match the title.** Check the outcome a user or caller sees. If the title promises more than the
  assertions cover, change one of them.
- **Extend before adding.** Look for a test that already covers the behavior. A second copy with other
  literals adds run time, not protection.

Tests in one file share module state, so a test can pass only because of the one before it:

- Reset the whole store with `resetDefaultAppState()`, not a list of keys. Writing `{}` through
  `storePath` merges into the old record instead of clearing it; use `reconcile` to replace one.
- Set mock defaults in `beforeEach`. Defaults set in `afterEach` are missing for the first test.
- State kept outside the store needs its own reset, or IDs that no other test uses.
- Run a new test alone with `-t "title"`. After changing setup or cleanup, also run the file in random
  order with a few seeds:
  `npm run test -- <path> --sequence.shuffle.tests --sequence.seed=11`

### Test runs

Unit, script, coverage, and E2E commands execute tests on every invocation; successful test results
are not cached. `npm test` runs unit and Node script tests, `npm run test:scripts:browser` runs browser
script tests, and `npm run test:coverage` runs the full unit suite with coverage thresholds.
`npm test` and `npm run test:scripts` share a four-file concurrency limit for Node script tests,
whose fixtures spawn additional processes. This leaves startup headroom without relaxing test
timeouts. On a busy machine, lower it with `npm run test:scripts -- --test-concurrency=2`.
Linux jobs in the main CI workflow are pinned to `ubuntu-24.04` to avoid automatic `ubuntu-latest` image migrations; the OpenCode compatibility workflow still uses `ubuntu-latest`.
CI runs these suites fresh and caches only npm dependency downloads. E2E duration history is saved
as an artifact, not as cached test results. Its pinned Playwright container
already includes Chromium, so CI skips the browser install hook and runs E2E across four shards.

The Playwright suite is browser-level webview E2E coverage. It runs the real Solid webview in Chromium through `e2e/harness/index.html`, while the harness mocks the VS Code message bridge and the OpenCode/Varro request and event boundary. It does not launch VS Code, an extension host, or a real OpenCode CLI/server.

The E2E server builds the harness once at startup and serves that bundle, so a page load takes about 30
requests instead of 700 and runs the production code paths for chunks, workers and styles. It still
serves source modules. A spec that imports one with `import('/src/...')`, or replaces one with
`page.route`, adds `&unbundled=1` to the page URL so that the app runs from the same modules. Without
it, the spec changes a second copy that the app never uses. To hold or fail a lazy chunk or the
highlight worker, route the bundled file instead, such as `**/__harness/ModelsPanel-*.js`. The bundle
lasts as long as its server: each run builds a new one, but restart a server that playback reuses after
editing source.

Specs that import `test` from `e2e/host/fixture.ts` run the production extension host instead of that mock. It is bundled for each worker, replaces only the VS Code API, and talks over HTTP to a simulated OpenCode V1 server that can drop, delay, or lose the reply to a request. Use it when the behavior under test is in the host, as in `session-rule-replacement.spec.ts`.

Local E2E runs use half the available CPU cores, capped at four workers to leave room for frame-sensitive browser checks. Override this with `npm run test:e2e -- --workers=2` on a busy machine. Playback and diagnostics default to one worker. CI splits the suite across four jobs with two workers each.

Each spec file belongs to exactly one shard, including all of its parameterized cases and projects.
Shards balance estimated total duration using the latest successful CI run on the current
branch, falling back to the default branch. All four jobs use the same timing artifact. The planner
sums each file's test durations and assigns the longest files first to the shard with the lowest
estimated duration; new tests use the average known duration. Without valid history, file weights
use test counts. A large spec file can limit how evenly the four jobs balance.
Timings include retry attempts and identify tests by project, file and full title, not line number.
Every test still runs fresh. Actual job times can differ because of retries, hooks and runner load.
Locally, `npm run test:e2e -- --shard=1/4` uses the same planner; optional history belongs at
`tmp/e2e-sharding/history/timings.json`. Every shard prints its owned files and test counts. CI uploads
its assignment JSON and exact test list alongside its timing report; merging reports rejects files
that appear in multiple shards. These files stay in `tmp/e2e-sharding/`, outside Playwright's cleaned
output directory.

For shorter feedback loops, select a spec as above, filter test names with `npm run test:e2e -- --grep "composer"`, or rerun failures with `npm run test:e2e -- --last-failed`. Standard and raster E2E runs use port 4174 when available and automatically select a free port when it is occupied. Runs on a port other than 4174 write artifacts to `tmp/playwright-<port>/` so concurrent runs do not delete each other's traces. To require a specific port, set `VARRO_E2E_PORT`, for example `VARRO_E2E_PORT=4184 npm run test:e2e` in macOS/Linux shells. Playback keeps its existing-server behavior. Each checkout allows one local run at a time, apart from playback; a second one fails and names the process that is already running.

Each E2E port has its own Vite dependency cache of about 25 MB in `node_modules/.vite-e2e/`. Every
E2E server start removes the caches that no server has used for seven days. A running server marks
its cache as used every hour, so long sessions keep theirs. Vite rebuilds a removed cache on the next
start with that port.

The normal E2E suite excludes `e2e/tests/diagnostics/`. Run those investigations explicitly with
`npm run test:e2e:diagnostics`; their evidence stays in `tmp/playwright-diagnostics/`. For the local
captured-transcript replay, use `npm run test:e2e:diagnostics -- scroll-reported.spec.ts`. It reads
`tmp/scroll-reported-messages.json` and skips when that capture is absent. The strict application
raster check remains separately available through `npm run test:e2e:raster`.

Do not wait out a countdown in real time. Call `page.clock.install()` before `page.goto()`, then
`page.clock.runFor(ms)`, and check the state on both sides of the deadline. `fastForward` skips interval
ticks. Keep real time where the test samples scrolling, CSS animations or native input, since the
installed clock also replaces `requestAnimationFrame`.

Repeated streaming bottom-follow assertions use shorter polling intervals without changing their
timeouts, pixel tolerances, frame waits, or chunk counts. Long-history traversal and repeated
tool-exit regressions still run in full in the normal suite.

For first-run and recovery checks in a disposable real Extension Host, run `npm run test:vscode-sandbox`. See [Onboarding Verification](onboarding-verification.md) for the scenario matrix and manual non-happy-path checks.

For message-list scrolling, pagination, sticky prompts, row measurement, attachments, or inline
editing, read [Message List Virtualization](message-list-virtualization.md) before making changes.
That guide defines the required invariants and exact-data debugging workflow for this coupled area.

Before changing how prompts are sent, queued, retried or stopped, read [Prompt delivery](prompt-delivery.md).
Before changing session lists, access checks, event routing or which view acts for a chat, read
[Session ownership](session-ownership.md). Both list the tests to run.

For performance work, read [Performance Principles](performance.md). It covers measurement, baseline
comparisons, animation and reactivity costs, webview transport, CSS build targets, and bundle checks.

Before packaging or publishing, a fuller verification sweep is:

```sh
npm run fmt
npm run lint
npm run typecheck
npm run typecheck:suggestions
npm run check:architecture
npm run test
npm run test:e2e
```

Use `npm run vscode:install` when you specifically want to package and install the VSIX into your local VS Code. The helper removes old Varro VSIX files, packages the current version, and passes its exact filename to the VS Code CLI on macOS, Linux, and Windows. Run `npm run vscode:install -- --dry-run` to inspect those operations without changing files or invoking the build or VS Code.

The default target is `code` only. `VARRO_VSCODE_CLI` can select another CLI or an executable path.
To install into multiple editors explicitly, use `npm run vscode:install -- --target code --target codium`.
Repeat `--target` for each editor; quote executable paths containing spaces. Explicit targets override
`VARRO_VSCODE_CLI`. The helper packages once, attempts every requested target, and reports failures
with a nonzero exit status. It never discovers or installs into other editors automatically.
Every target receives `--force`, including the default `code` target. Passing `--force` to this helper
explicitly is also accepted, but is not required.

### When CI fails

`ci.yml` runs on pushes to `main` and on pull requests that are not drafts. Run the failed step locally:

| Job | Steps |
| --- | --- |
| Linux build and test | `check:architecture`, `typecheck`, `typecheck:suggestions`, `lint:check`, `fmt:check`, `test:coverage`, `test:scripts`, `build`, `package:vsix` |
| Windows build and test | `typecheck`, `typecheck:suggestions`, `test`, `build`, `package:vsix` |
| E2E, four shards | `test:scripts:browser`, then the shard's specs |

- **Coverage** can fail although every test passes. Look for the threshold message at the end of the log.
- **E2E:** the shard prints the files it owns. Run the failed spec by name. CI retries a failed test twice
  and records a trace on the first retry; a local run does neither. Download the `playwright-shard-N`
  artifact and open its trace with `npx playwright show-trace <path to trace.zip>`.
- **E2E that fails only in CI** is often a timing problem. Repeat the spec with
  `npm run test:e2e -- <spec> --repeat-each=10 --workers=2`. Do not raise a timeout before you know what
  the test waits for.
- **Windows only:** check for path separators, drive-letter casing, line endings and process startup.
  [Windows startup](windows-startup.md) covers the last one.

Two workflows run separately. `opencode-compatibility.yml` runs weekly, on demand, and on pull requests
that touch dependencies, the server connection, the shared protocol or the v2 adapter.
`windows-vscode-smoke.yml` runs only on demand.

## Build

```sh
npm run build
```

This produces:

- `dist/extension/extension.js` for the extension host bundle
- `dist/webview/webview.mjs`, `dist/webview/webview.css`, and lazy chunks for the sidebar UI

The webview build groups Mermaid helpers into one shared chunk and loads each diagram
renderer on demand. A build regression test checks the VSCE JavaScript file budget and
verifies that diagram helpers and Mermaid stay out of the initial import graph. VSIX packaging
uses the `package.json` file allowlist; do not add a `.vscodeignore` alongside it.

## Load The Extension

There are two common ways to run the extension locally.

### Option A: Install A VSIX

Package the extension:

```sh
npm run package
```

This produces `varro-*.vsix` in the project root. Publish this VSIX with `vsce publish --packagePath`
and the exact filename. GitHub displays `assets/mindmap.svg` directly. The Marketplace
restricts embedded SVGs, so the packaging script links a PNG preview to the animation in the
staged README. Refresh `assets/mindmap.png` with reduced motion enabled after editing
the SVG. Both files must be on `main` before publishing because the Marketplace loads them from GitHub.

To install manually, pass the exact generated VSIX path to `code --install-extension`. Do not use a wildcard, because Windows command shells do not expand it consistently.

You can also install it from the VS Code UI through **Extensions** -> `...` -> **Install from VSIX...**.

There is also a convenience script for this flow:

```sh
npm run vscode:install
```

The script requires the `code` CLI on `PATH`. Set `VARRO_VSCODE_CLI` to another executable or command shim, such as `code-insiders`, when needed.

After installation, reload the window:

- Command Palette -> **Developer: Reload Window**

### Option B: Run In An Extension Development Host

1. Open this repository in VS Code.
2. Press `F5`.
3. If prompted, select **VS Code Extension Development**.
4. A new Extension Development Host window opens with the extension loaded.

To rebuild while developing and open the webview preview:

```sh
npm run dev
```

This uses `npx concurrently` to start the extension watcher, the webview bundle watcher, and `preview.html` in Vite so you can inspect style changes immediately in the browser. If you prefer not to use `npx concurrently`, start `npm run watch:extension`, `npm run watch:webview`, and `npm run preview:webview` in separate terminals.

Reload the Extension Development Host window after extension changes.

If you only want the standalone browser preview:

```sh
npm run preview:webview
```

This serves the existing `preview.html`, which proxies to your local OpenCode server and hot-reloads the webview source via Vite.

## Debugging

### Extension Host

- Press `F5` and set breakpoints in `src/extension/*.ts`. `F5` runs a full build first, and that build has no source maps. For breakpoints in TypeScript, keep `npm run watch:extension` running and reload the Extension Development Host window after its next rebuild.
- Extension logs are in the **Varro** output channel of the window that runs the extension. Open it with the **Varro: Show Output** command.
- You can also use **Attach to Node Process** from the Command Palette if needed.

### Webview

The chat UI runs inside a VS Code webview.

1. In the Extension Development Host window, open the Command Palette.
2. Run **Developer: Open Webview Developer Tools**.
3. Use DevTools to inspect the UI, view console logs, and debug the webview code.

The browser preview serves source through Vite, but the built webview has `sourcemap: false` and does not emit `dist/webview/webview.mjs.map`. Extension-host watch builds emit a source map; non-watch extension builds do not.

### Where to look first

| Symptom | Start with |
| --- | --- |
| Server does not start or connect | The **Varro** output channel, then [Troubleshooting](usage.md#troubleshooting) and [Server ownership](server-ownership.md) |
| Prompt missing, sent twice, or stuck in the queue | The queue trace below, then [Prompt delivery](prompt-delivery.md) |
| Chat or approval missing in one view or window | [Session ownership](session-ownership.md) and [Permission lifecycle](permission-lifecycle.md) |
| Turn seems to hang | [Session stall recovery](session-stall-recovery.md) |
| Transcript jumps, overlaps or shows gaps | [Message list virtualization](message-list-virtualization.md) |

To trace the queue, run `window.varroQueueTrace = []` in the console of the chat's webview frame, then
repeat the problem. The array takes up to 4096 events and then stops, so set it to `[]` again before a new
attempt. It has no prompt text, but it does include session and queue IDs.

## Connect To An Existing OpenCode Server

By default, Varro selects and remembers an automatic loopback port. You can connect to an already running server instead.

Start OpenCode manually:

```sh
opencode serve --port 4096
```

Then configure these VS Code settings as needed:

- `varro.server.port` (set an integer from 1 through 65535 for a manually managed endpoint; leave it empty to select a port automatically)
- `varro.server.autoStart`
- `varro.server.command`

Varro checks v2 `/api/info` or `/api/status`, or v1 `/global/health`, at `http://127.0.0.1:<port>` to verify the server.

Automatic launches use random ports in the dynamic range with bounded collision retries. An explicit port never changes after a collision. The existing default lease remains the coordination key for automatic mode so legacy windows and rollback can discover its recorded actual port. See [server ownership](server-ownership.md) for migration and admission checks.

## Project Structure

```text
src/
  extension/          VS Code extension host code
    extension.ts      Activation entry point
    server.ts         OpenCode server orchestration and policy
    open-code-process.ts   CLI, process, port, and update behavior
    open-code-transport.ts REST and SSE transport
    server-lifecycle.ts    Lifecycle state coordination
    sidebar-provider.ts
    context-provider.ts
    commands.ts
    file-search-service.ts
    session-state-manager.ts
    logger.ts
    util/
  webview/            Sidebar chat UI
    components/       Solid UI components
    hooks/            OpenCode integration hook
    lib/              State, bridge, formatting, helpers
  shared/             Shared protocol types
docs/
  usage.md              End-user workflow guide
  development.md        Build, test, and debug guide
  architecture.md       Runtime architecture and links to the area guides
  prompt-delivery.md    Sends, queue, retries, and Stop
  session-ownership.md  Session access and acting views
```

## Scripts

| Command | Description |
| --- | --- |
| `npm run build` | Build extension and webview |
| `npm run build:extension` | Build the extension host bundle |
| `npm run build:webview` | Build the webview bundle |
| `npm run preview:webview` | Serve `preview.html` for standalone webview preview |
| `npm run watch:extension` | Watch and rebuild the extension host |
| `npm run watch:webview` | Watch and rebuild the webview |
| `npm run dev` | Run both watch tasks and open `preview.html` |
| `npm run lint` | Run oxlint with `--fix` across the repository |
| `npm run lint:check` | Run oxlint without fixing across the repository |
| `npm run fmt` | Format `src/` with oxfmt |
| `npm run fmt:check` | Check `src/` formatting with oxfmt without writing |
| `npm run test` | Run the Vitest suite and Node script tests through `scripts/run-tests.mjs` |
| `npm run test:scripts` | Run only the Node script tests under `scripts/` |
| `npm run test:scripts:browser` | Run the browser script tests in `scripts/browser/` |
| `npm run test:e2e` | Run the Playwright webview E2E suite |
| `npm run test:e2e:diagnostics` | Run opt-in browser diagnostics and save their evidence |
| `npm run test:e2e:raster` | Run strict application and static native wheel raster checks |
| `npm run test:vscode-sandbox` | Run onboarding scenarios in disposable VS Code Extension Hosts |
| `npm run test:coverage` | Run tests with coverage output |
| `npm run test:compatibility` | Test the declared OpenCode compatibility range with Docker |
| `npm run test:compatibility:adapters` | Install the declared v1 and v2 floor and tested CLI versions and run the adapter integration tests against them |
| `npm run test:compatibility:ui` | Build, then run the real-editor v2 chat check against `VARRO_OPENCODE_TEST_BINARY` |
| `npm run compatibility:discover` | Probe selected published OpenCode versions with Docker |
| `npm run check:architecture` | Check import boundaries and runtime cycles |
| `npm run typecheck` | Check all TypeScript source, test, E2E, tooling, and `scripts/**/*.mjs` code |
| `npm run typecheck:suggestions` | Fail on TypeScript editor suggestion diagnostics that `tsc` does not report |
| `npm run artifacts:prune` | Report or remove old regenerable run output under `artifacts/` |
| `npm run build:notifications:macos` | Rebuild the macOS notification helper archive and manifest on macOS |
| `npm run test:notifications:macos` | Run the macOS notification helper native tests; they skip on other platforms |
| `npm run package:vsix` | Create a VSIX from existing build output |
| `npm run package` | Build and create a VSIX package |
| `npm run vscode:install` | Package and install the VSIX into local VS Code |

The OpenCode compatibility commands require a running Docker daemon. See the [compatibility harness guide](../scripts/opencode-compatibility/README.md) for floor checks, release discovery, and report behavior.

AI-driven verification runners, such as the AI/fuzzy, exploratory harness, streaming, playback, and native paint controllers, have no npm aliases. Their guides ([AI test workflow](ai-test-workflow.md), [AI/fuzzy verification](ai-fuzzy-verification.md), [streaming verification](ai-streaming-verification.md), and [native paint regressions](native-paint-regressions.md)) invoke the `node scripts/...` commands directly.
