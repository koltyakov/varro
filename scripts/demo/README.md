# Record the Varro demo

```sh
npm install
npx playwright install chromium
npm run build
node scripts/demo/record.mjs
```

Run from the Varro checkout with VS Code, Git, FFmpeg (including libx264), and ffprobe installed. If VS Code is not in a standard location, set `VARRO_VSCODE_EXECUTABLE` to its GUI executable. Leave the recording window at its launch size until the command finishes.

The recorder opens a disposable VS Code profile and records the whole workbench in Dark+ with Modern UI and Copilot disabled. The narrow Varro sidebar has a 500 px ceiling; a separate shot maximizes it to review the diff. If only the demo script or edition changed since the last build, rerun `node scripts/demo/record.mjs` directly.

Each run prints its directory under `artifacts/demo/`. Share `hero.gif` for the looping preview, `hero.mp4` for the same cut as video, or `tour.mp4` for the full presentation at normal speed. Both hero files are at workbench resolution. The GIF is the format that renders in both GitHub and Marketplace READMEs; it is encoded from the shots at 8 fps with 64 undithered colors to keep it small. Shots are captured from the browser's own frames into lossless MKV files, so a still screen yields identical frames that the GIF stores almost for free. Every shot shows the pointer moving to each target and a ring on each click, and meaningful key presses such as Enter and Esc show a keycap; plain typing does not. The run also saves each named MKV shot and an `edition.json` with the repo pins, model names, build version, measured dimensions, and final durations. A failed checkpoint stops the export and leaves the temporary profile, captured shots, and workbench diagnostics for inspection.

## Change the story or pace

- [edition.json](./edition.json) sets the prompts, replies, follow-up, reading pauses, pointer travel time (`cursorMs`), and streaming cadence. Pointer travel overlaps the pause before each action, so a pause is the full gap between actions. The `providers` and `models` arrays follow the reference screenshot in display order. Model `hidden` means unchecked; provider `hidden` hides that provider from the picker without changing its rows. `displayName` reproduces a renamed model; `audio` and `video` add those input badges. `catalogOnly` contains unlisted OpenRouter IDs so its header shows the number **added**. `routes` supplies the badges on the OpenAI rows. `openingModel` is the model in the seeded conversation and `selected` is the model every prompt must use; keep them equal so the demo never switches models mid-session. `window` sets the workbench size; keep it small so the Varro sidebar fills a large share of the frame. Bump `edition` when publishing a new cut.
- [tour.mjs](./tour.mjs) drives the real composer and VS Code commands. Each `shot` has a name, its playback speed in the short hero cut (or `false` to leave it out), and visual checkpoints. Keep the streaming shot continuous. For annotations, the script drags across a sentence and verifies the selection before starting the reading pause.
- [activate.ts](./activate.ts) seeds the disposable profile's model preferences before Varro starts. [mock-server.mjs](./mock-server.mjs) supplies the scripted tool events, permission acknowledgements, survey, session history and quota data. [decision-providers.ts](./decision-providers.ts) supplies the Jev status. The temporary extension uses the normal Varro UI and report generator. A replay makes no model or MCP calls and needs no Jev credential. The status bar shows the newest `@opencode/cli` release from npm; offline runs fall back to the installed `@opencode/client` version with a warning.

## Repository and tool provenance

The scenario asks which tool sees an existing Chrome tab. Browser Bridge's `health.ping` reported a connected extension with window access disabled during authoring. Control's `control_nodes` returned an available worker. The replay uses only those observations, without profile IDs, worker names, or private tab content. Connecting an MCP server and granting access to a Chrome window are separate actions.

For any demo that changes a repo, **clone it into the system temporary directory first**. [workspace.mjs](./workspace.mjs) clones both `koltyakov/control` and `koltyakov/browser-bridge` at the revisions in the edition. It uses sibling Git checkouts when available and GitHub otherwise. The browser guide, extension icon, and project logos come from these clones. Before VS Code opens, the recorder rewords the guide's working copy to name the worker browser generically; it fails if the pinned guide text changes. The guide edit, release note, and source-control draft all belong to the temporary Control clone. The recorder never commits. Successful runs remove the temporary clones and profile.
