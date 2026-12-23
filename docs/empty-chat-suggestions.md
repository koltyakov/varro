# Empty chat suggestions

Start with three relevant tasks. Each extra row needs a distinct task supported by local evidence. Show at most five, and only as many as fit. There is no model request, suggestion-mode setting, random rotation, pagination or "show more" control.

## Choosing the list

Use one snapshot per [choice cycle](#choice-cycles). Apply these rules in order: determine scope, collect candidates, deduplicate, rank, then fit the ranked prefix. IDs below are stable across translations and label changes. Each ID selects one label and editable draft template. Never interpolate source contents, draft text or diagnostic messages.

### Evidence and scope

- Use only the selected folder's Git state. Whole-workspace mode has no Git scope. With live context off, ignore the file, selection, buffer and diagnostics. Otherwise use the attached editor document, with a nonempty selection taking precedence. Treat a file outside the selected folder as standalone. In whole-workspace mode a file inside any open root can use file-specific tasks, but no Git tasks.
- A file is changed or conflicted only if Git identifies its normalized path in the corresponding set. Folder-level counts and branch names cannot establish this. The host compares the watched path with Git entries and returns only its status. Unknown evidence never qualifies. A dirty editor buffer with a backing path qualifies for unsaved review independently of Git status. An untitled buffer does not.
- A comparison requires known, nonempty, distinct current and default branch names from the same repository. Never infer the default from a conventional name. Compare committed work against the merge base. For a file, ask **whether** it changed, without asserting that it did.
- A folder is empty only when the folder scan reports no project content. Untracked files count as unstaged. Any unresolved conflict in scope suppresses local diff review and branch comparison, including for a live file.

Choose the **first** matching row. Take exactly the three base IDs in the stated order. The same row determines which priority actions are eligible.

| Scope | Base IDs, in order |
| --- | --- |
| Selected prose | `selection.clarify`, `selection.verify`, `selection.example` |
| Other selection | `selection.explain`, `selection.edgeCases`, `selection.simplify` |
| Standalone file | `file.explain`, `file.review`, `project.plan` |
| Project file | Use the file table below |
| Whole multi-root workspace | `workspace.map`, `workspace.startOrder`, `workspace.trace` |
| No folder | `general.debug`, `general.explain`, `project.plan` |
| Folder with conflicts | `merge.explain`, `merge.resolve`, `merge.verify` |
| Empty folder | `project.plan`, `project.stack`, `project.structure` |
| Folder with local changes | `diff.review`, `diff.summary`, `diff.tests`. Replace `diff.summary` with `diff.independence` when both staged and unstaged work exist. |
| Clean folder eligible for comparison | `branch.compare`, `branch.review`, `branch.tests`. Replace `branch.tests` with `branch.regression` for a branch starting with `fix/`, `bugfix/` or `hotfix/`. |
| Other project | `project.entry`, `project.setup`, `project.tests` |

Classify the project-relative path after converting separators to `/`. Match case-insensitively, first row wins. Use the documentation rule for selected prose too. A specialist match enables only the extra ID in that row.

| File match | Base IDs, in order | Extra ID |
| --- | --- | --- |
| Markdown, AsciiDoc or reStructuredText language, `README` with any or no extension, or `.md`, `.mdx`, `.rst` | `docs.accuracy`, `docs.prerequisites`, `docs.examples` | `docs.links` |
| YAML under `.github/workflows/`, `.gitlab-ci.yml` or `.gitlab-ci.yaml` | `ci.triggers`, `ci.reproduce`, `ci.skipped` | `ci.permissions` |
| `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `pom.xml`, `build.gradle`, `build.gradle.kts`, `composer.json`, `Gemfile`, `pubspec.yaml` | `manifest.build`, `manifest.dependencies`, `manifest.versions` | None. Version drift is already covered. |
| Directory segment `test`, `tests`, `__tests__`, `spec` or `e2e`; basename starting `test_` or `test.`; stem ending in `.test`, `.spec`, `.e2e` or `_test`; Java, Kotlin, C# or Swift stem ending in `Test` or `Tests` | `test.missing`, `test.run`, `test.flaky` | `test.trace` |
| `tsconfig.json`, `tsconfig.*.json`, `*.config.*`, `Dockerfile`, `Dockerfile.*`, `Makefile`, `compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml` | `config.overrides`, `config.consumers`, `config.validate` | None. Overrides are already covered. |
| Other project file | `file.explain`, `file.callers`, `file.coverage` | None |

### Eligibility and ranking

Each priority contributes at most one candidate. No other evidence adds a row. In particular, selection scopes allow only priority 1. Workspace, no-folder, empty-folder and other-project scopes have no extras.

| Rank | Eligible scope and evidence | ID and task |
| --- | --- | --- |
| 1 | File or selection with an error on the same path. For a selection the inclusive line ranges must overlap. | `error.diagnose`: explain the earliest matching error. Sort by start line, then column (missing = 1). Use only its line in the prompt. |
| 2 | Project file itself has an unresolved conflict | `file.conflict`: compare both sides in this file. The folder conflict scope already has three merge tasks. |
| 3 | File with an attached unsaved buffer and a saved version | `buffer.review`: compare the buffer with the saved version. |
| 4 | Project file itself changed on disk, or folder with local changes. No conflicts. | File: `file.impact` on its callers. Folder: `diff.staged` if anything is staged, otherwise `diff.review`. |
| 5 | Project file, local-changes folder or clean comparison folder meets the comparison rule. No conflicts. | `branch.compare`: compare the file or folder with the merge base. |
| 6 | Project file with an extra ID in the file table | Use that ID: verify links, inspect job permissions or trace a test to the implementation. |
| 7, 8, 9 | The three base actions | Original base positions, even if another candidate replaces one. |

**Deduplication is mechanical.** Use `(intent group, target)` as the key. The target is the chosen scope's normalized file path and optional line range, folder path, sorted workspace roots or no-folder sentinel. Use the ID as its own group except for these aliases:

| Group | Preferred ID first | Why |
| --- | --- | --- |
| Diff review | `diff.staged`, `diff.review` | One review. `diff.independence` separately asks whether the index builds without unstaged work. |
| Coverage | `test.missing`, `file.coverage`, `diff.tests`, `branch.regression`, `branch.tests` | One gap or regression task for the same target. Running existing tests is a separate task. |
| Run tests | `test.run`, `project.tests` | One invocation task. Name a runner only if uniquely identified. Conflicting lockfiles use the generic version. |

Keep the preferred eligible ID at the group's lowest numeric rank. Identical IDs collapse the same way, so a base `branch.compare` promoted to rank 5 still occupies one slot. Do not compare prompt wording. Sort survivors by ascending rank, then diagnostic line and column where applicable, then ASCII ID. Never use event arrival order.

Three survivors request three rows, four request four, and five or more request the first five. With fewer than three, request only the survivors. Extra space never adds a task. Height can only shorten this prefix.

## Fitting the available height

Measure the canvas above the composer after the footer with Shortcuts takes its space. Measure before revealing the group and again when the canvas or content resizes. Use actual rendered dimensions at the current width, font size and zoom, including wrapping and fractional pixels.

Let `H(n)` include the paper plane, heading and scope, first `n` buttons, gaps, Hide suggestions and vertical padding for focus rings. Let `m` be the smaller of three and the number of ranked actions.

1. If `H(m)` fits, show the largest ranked prefix that fits with all decorations. Equality counts. Do not trade decorations for a fourth or fifth row.
2. Otherwise cap the count at `m`. Try `m` without the plane, then without the heading and scope as well. Keep the first layout that fits.
3. If neither fits, keep only complete leading rows plus Hide suggestions. At zero rows hide the entire group. Keep Shortcuts and the composer accessible. Restore the group when it fits, without changing the quiet-mode preference.

Hidden rows must not receive clicks, keyboard focus or screen-reader navigation. No scrolling, partially visible buttons or overlaps. At fixed width, text size and evidence, increasing height must never reduce the count. Do not use the currently visible rows to estimate the cost of hidden ones.

## Choice cycles

A cycle starts when an empty draft becomes eligible for suggestions. This includes New Chat, restoring suggestions, Undo and deliberately clearing a draft. A change of chat, workspace roots, selected folder, live-context setting, attached file, language, selection range or buffer kind starts a new cycle. Cancel the old press, discard pending updates and reject old watch IDs even if the folder is unchanged.

With a selected folder, wait up to 350 ms for one combined folder, Git and remote HEAD snapshot. Without a folder or host bridge use the editor evidence immediately. On timeout publish the available evidence once. The first late response and any number of subsequent repository, HEAD or remote discovery responses establish a baseline only. Diagnostic notifications alone do not refresh a displayed list. They contribute at the next genuine change or new cycle.

After initialization, changes to folder emptiness, recognized markers, branch, default branch, staged/unstaged/conflict state or watched file status can refresh the same target. Use a complete snapshot. Equivalent notifications, including repeats of late discovery, do nothing. Stop watching while hidden and compare with the last baseline on return. Resizing never starts a cycle.

### Interaction lock

- Lock the entire group, including gaps and Hide suggestions, on pointer hover, focus within the group or primary pointer down. Touch needs no hover. Moving between controls or dragging outside while pressed does not unlock. Freeze the title, scope, IDs, order, labels and drafts. Retain only the latest eligible update.
- Activate only the original visible button. Keep a tap locked through its click. Release outside, pointer cancellation and window blur cancel the press. Blur clears hover and focus locks. After all locks clear, apply the latest pending list once and refit. An explicit target change takes precedence over the lock.
- While locked, defer growth and keep the first row in place where possible. On shrink use the fitting rules with the current count as the ceiling. Remove only a suffix. Cancel a press on a removed control and move focus to the composer if a focused control disappears. Neither release nor keyboard activation may select a replacement.
- Insert the displayed draft and focus the composer without sending. Undo lasts until the first edit. Keep Shortcuts available while typing and beside Undo. A send clearing the composer is not a deliberate clear: suppress suggestions through session creation and first-message publication. A failed send may restore the draft. A first send from the session list also hides the logo and Shortcuts until its message appears or the send fails.

## Ordered fixtures

Each row starts independently with an empty new chat, suggestions visible, no interaction, live context enabled and one selected root `/repo`. The root is nonempty with no recognized markers, no attached document, selection, unsaved edits or diagnostics. Git is clean on `trunk`, default `trunk`, with no file status. All data arrives before the deadline. The full five-row layout fits unless stated. Each row overrides only the named inputs. Files are saved TypeScript files relative to `/repo`. Errors are single-line errors in that file at column 1. "Dirty" means an attached unsaved buffer covering lines 1 to 60. "Feature" sets the branch to `feature/login`.

| Overrides | Visible action IDs, first to last |
| --- | --- |
| Empty folder | `project.plan`, `project.stack`, `project.structure` |
| `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml` | `project.entry`, `project.setup`, `project.tests` with generic test wording |
| `src/login.test.ts` | `test.trace`, `test.missing`, `test.run`, `test.flaky` |
| Feature, dirty `src/login.ts`, error 42 | `error.diagnose`, `buffer.review`, `branch.compare`, `file.explain`, `file.callers` |
| Feature, dirty `src/login.ts`, error 42, canvas exactly `H(3)` | `error.diagnose`, `buffer.review`, `branch.compare` |
| Feature, dirty `src/login.ts`, error 42, unstaged change to this file | `error.diagnose`, `buffer.review`, `file.impact`, `branch.compare`, `file.explain` |
| `fix/login`, `src/login.ts` changed on disk, selection 20 to 30, errors 26, 5, 22 | `error.diagnose` at 22, `selection.explain`, `selection.edgeCases`, `selection.simplify` |
| Feature, staged and unstaged work | `diff.staged`, `branch.compare`, `diff.independence`, `diff.tests` |
| Feature, unknown default branch | `project.entry`, `project.setup`, `project.tests` |
| `src/login.ts`, unstaged change only to `src/other.ts` | `file.explain`, `file.callers`, `file.coverage` |
| Feature, dirty `src/login.ts`, error 42, conflict in this file | `error.diagnose`, `file.conflict`, `buffer.review`, `file.explain`, `file.callers` |
| Feature, dirty `src/login.ts`, error 42, live context disabled | `branch.compare`, `branch.review`, `branch.tests` |
| Feature in `/repo`, unstaged `src/login.ts` attached, second root `/api`, whole workspace selected | `file.explain`, `file.callers`, `file.coverage` |

## Acceptance criteria

- Match every ordered fixture. Reverse diagnostics and repeat equivalent snapshots. IDs, labels and drafts must be stable. Check conflicting lockfiles, duplicate review intents, seven eligible actions, unrelated changes and no filler in tall panels.
- Test one pixel below, at and above each measured count boundary at normal and enlarged text sizes, including zero rows. Resize in both directions. Check visible bounds, keyboard order, hidden controls, Shortcuts and the composer.
- Delay initialization past 350 ms, then deliver multiple discovery and diagnostic updates, a duplicate, a stale watch ID and a genuine work change. Only the genuine change may refresh the same target.
- Deliver two changes while hovering a gap and moving focus between buttons. Activation inserts the original draft. Leaving without activating applies only the last change. Repeat with a touch press, cancellation, window blur, a target switch and a resize that removes the pressed or focused row.
- Verify Undo, first edit, manual clear, delayed first send and failure recovery. No transient suggestions during send. Quiet mode persists across reloads. The quiet logo sweeps once on New Chat unless reduced motion is enabled. No suggestion generation or automatic submission.

## Product decisions

No blocking decisions remain. The current policy favors a stable choice over refreshing diagnostics in place, and keeps the full illustration ahead of optional rows. Changing either priority would change the expected behavior above.
