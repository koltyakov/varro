# Record the Varro demo

Run from Varro with VS Code, Git, OpenCode v2, FFmpeg with libx264 and libx264rgb, and ffprobe installed.
Set `VARRO_VSCODE_EXECUTABLE` to the GUI executable for a nonstandard install.
Set `VARRO_DEMO_OPENCODE` if your v2 CLI is named something other than `opencode`.

```sh
npm install
npx playwright install chromium
npm run build
node scripts/demo/record.mjs
```

If only the demo scripts or edition changed, rerun the last command. Leave the window at its
launch size. The recorder captures the whole workbench in a disposable Dark+ profile with
Modern UI and Copilot disabled. The narrow sidebar is capped at 500 px; the diff shot maximizes it.

The command prints a directory under `artifacts/demo/`:

| Output | Use |
| --- | --- |
| `hero.gif` | Looping preview for GitHub and Marketplace READMEs. Workbench resolution, 8 fps, 256 palette entries, no dithering. |
| `hero.mp4` | Same cut and resolution as video. |
| `tour.mp4` | Full presentation at normal speed. |
| Named MKV shots | Lossless browser frames. Identical still frames compress well in the GIF. |
| `edition.json` | Repo pins, model names, build version, measured dimensions and final durations. |

Shots show pointer movement, click rings and keycaps for actions like Enter and Esc. Plain
typing has no keycaps. A failed checkpoint stops export and retains the temporary profile,
shots and workbench diagnostics. Success removes temporary clones and profile.

## Change the story or pace

Edit [edition.json](./edition.json) and bump `edition` when publishing a new cut.

- Set prompts, replies, follow-up, reading pauses and streaming cadence. `cursorMs` overlaps
  the pause before each action; the pause is the whole gap. Keep `window` small so the sidebar
  fills a large share of the frame.
- Before launch, [models.mjs](./models.mjs) uses the local `opencode api model.list` catalog
  to resolve Claude aliases and the newest enabled, active standard GPT Astra. The recording
  stops if Opus or Astra is missing. Only the display fields used by the demo enter the fixture.
  The tour starts on Opus in Auto approve, switches to Astra for the release note and selects
  Full access before saving. Only the disposable profile uses these permissions.
- Model `hidden` means unchecked; provider
  `hidden` removes the picker entry while retaining its rows.
- `displayName` renames a model. `audio` and `video` add input badges. `catalogOnly` supplies
  unlisted OpenRouter IDs so its header counts additions. `routes` adds OpenAI row badges.

[tour.mjs](./tour.mjs) drives the real composer and VS Code commands. Give each `shot` a name,
visual checkpoints and hero playback speed (`false` omits it). Keep streaming continuous.
Drag across the annotation sentence and verify selection before the reading pause.

[activate.ts](./activate.ts) seeds model preferences before startup. [mock-server.mjs](./mock-server.mjs)
supplies tool events, acknowledgements, survey, history and quotas. [decision-providers.ts](./decision-providers.ts)
supplies Jev status. Replay uses the normal UI and report generator without model or MCP calls or
Jev credentials. The status bar uses npm's latest `@opencode/cli`, falling back offline to the
installed `@opencode/client` version with a warning.

## Repository and tool provenance

Always clone repos into the system temporary directory before demo edits. [workspace.mjs](./workspace.mjs)
clones pinned `koltyakov/control` and `koltyakov/browser-bridge` from siblings or GitHub. They
supply the guide and Browser Bridge icon. The recorder draws an access panel with a gray icon
for the attachment and a tab and server for the comparison. Before launch it rewords the guide
to refer generically to the worker browser and fails on changed pinned text. Guide edits, release
note and source-control draft stay in the temporary Control clone. Never commit.

The Chrome scenario replays two authoring observations only. Browser Bridge `health.ping` found
a connected extension with window access disabled. Control `control_nodes` found an available
worker. MCP connection and window permission are separate. Exclude profile IDs, worker names
and private tab content.
