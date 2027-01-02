# Record a Sprawl demo

The production dashboard replays either a simulated Run or a real historical Run from `.sprawl/runs/<run-id>/`. No coding agents or paid APIs run.

## Quick start

From the repository root on macOS or Linux, use [the pinned runtimes](../.tool-versions) and Google Chrome. MP4 also needs `ffmpeg` with `libx264` and `ffprobe` on `PATH`.

```sh
bun install --frozen-lockfile
bun run demo:setup
bun run demo --format both
```

Open `dist/demo/checkout.mp4` to watch the investigation. The final screen is in `checkout.png` with a reading-order transcript in `checkout.txt` beside it. Running just `bun run demo` writes the PNG and transcript.

Setup installs pinned versions of xterm.js, JetBrains Mono and Playwright Core under `node_modules/.sprawl-capture/`. It leaves the CLI dependencies alone. Chrome and FFmpeg are separate system requirements. Skip setup for `--help`, `--list` or a terminal preview.

## Choose a scene

```sh
bun run demo --list
bun run demo --scenario checkout --frame crash --out dist/stills
bun run demo --scenario latency --format mp4
```

- `--list` shows scenarios and their frame IDs. The checkout Run investigates a duplicate payment. The latency Run traces a slow orders page.
- `--format png|mp4|both` selects the files to write. `--frame` selects the PNG and transcript. With `both`, the movie still plays the entire Run.
- `--out` sets the output directory. Files share the scenario name, so use separate directories to keep multiple stills. Save anything you want to keep outside `dist/` before `bun run build:npm` clears it.

## Replay a historical Run (`--from-run`)

Pass a bare `<run-id>` (searched in `./.sprawl/runs/<run-id>` and `~/.sprawl/runs/<run-id>`), a run directory, or a direct path to `state.db`. Source run directories, `state.db`, and `logs/` are read via a private scratch copy and never mutated.

```sh
# Live 128×42 terminal timelapse preview (q exits)
bun tools/demo-run.ts --from-run <run-id|path> --play

# Reading-order plain-text transcript
bun tools/demo-run.ts --from-run <run-id|path> --transcript

# Capture PNG, transcript, and fast-forward MP4
bun run demo --from-run <run-id|path> --format both --out dist/replays
```

Options for `--from-run` (mutually exclusive with `--scenario`):

- `--duration <seconds>` — Target length (default `30`), rounded to the nearest 50 ms. The replay advances at up to 20 fps and shortens gaps longer than 15 seconds. With at least 8 seconds and 3 frames available, it holds the final screen for 3 seconds.
- `--max-frames <N>` — Limit dashboard updates (default `600`). The default 30-second video uses 540 updates and one final hold. For longer videos, increase the limit to 20 times the duration in seconds to keep the same pace of updates.
- `--tab <chat|findings|dead-ends|result>` — Override the camera. By default, the replay follows the latest message in `[1] Chat`, shows `[5] Result` at each Lead checkpoint and returns to Chat when a follow-up or new Cohort starts.
- `--theme <dark|light>` — Dashboard appearance (default `dark`).
- `--show-finished` — Keep finished branches expanded during active replay frames (default `false`, matching the live TUI auto-hide behavior behind `▸ N finished`).
- `--redact` — Apply stricter repo/project path redaction (`<repo>` / `<path>`). Home paths (`/Users/<name>`, `/home/<name>`) are always sanitized to `~` by default.
- `--out <dir>` — Output directory (default `dist/demo`); files are named `<sanitized-run-id>.png`, `.txt`, and `.mp4`. Adjacent identical frames merge silently during MP4 capture.

## Write a scenario

Copy the short `latency` scenario in [the catalog](demo/catalog.ts), give it distinct scenario and Run IDs, then add it to `scenarios`. Each frame adds events to the previous state.

- `spawn` introduces an Agent. Start with the Lead (`a0`) and create parents before children, such as `a1` before `a1.1`.
- `work` records cumulative token usage and status. `finding` posts a message from an existing Agent to the listed recipients. Include a Finding in the opening frame.
- Event times and each frame’s `elapsedSeconds` count seconds from the simulated start. Keep them chronological. `durationMs` sets the on-screen hold in the movie. Use multiples of 50 ms for 20 fps.

Preview at 128 columns by 42 rows. Press `q` to leave early.

```sh
bun tools/demo-run.ts --scenario latency --play
bun tools/demo-run.ts --scenario latency --frame miss --transcript
```

## Verify a capture

```sh
bun run smoke:demo
```

This opt-in check renders checkout in a temporary directory, compares its transcript with the published one and checks the media with `ffprobe` and `ffmpeg`. It samples each scene for a visible logo, Agent Tree, Finding and bottom controls, checks that the panes change and compares the final scene with the PNG. It removes its temporary files on exit. Regular tests need no browser or video tools.

Scripted captures run the TUI in a pseudo-terminal. Historical replays keep one virtual terminal open for the entire Run. Both send 128×42 truecolor output to xterm.js in headless Chrome at 2×. Font fallback can change pixels across machines. Inspect the full image and watch the video before publishing. If capture reports clipped content, shorten the Agent label or Finding and preview that frame again.

## Refresh the published example

`bun tools/capture-demo.mjs --launcher` checks the real launcher and saves `node_modules/.sprawl-capture/launcher.png`. To replace the shared checkout PNG and transcript, use the [site refresh instructions](../site/README.md#refresh-the-terminal-capture). That refresh also saves the original terminal bytes (`agent-tree.ansi`) and visible screen rows (`agent-tree.txt`) under `node_modules/.sprawl-capture/` for debugging.
