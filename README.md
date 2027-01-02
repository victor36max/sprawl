# ![Sprawl](site/assets/banner.svg)

**Sprawl puts rival coding agents in one terminal to crack problems a single agent gets stuck on.** They test competing hypotheses in parallel, share dead ends, and challenge each other’s findings. You steer the lead as it checks the evidence and combines the strongest work into one verified answer.

Sprawl automatically detects Claude Code, Codex, Grok CLI, Antigravity (`agy`), Pi, and OpenCode on your `PATH`. You can also configure custom ACP and shell harnesses.

**Why did one checkout trigger two charges?** The real Sprawl TUI shows agents investigating a simulated incident. A US worker crashed after taking payment, and an EU worker replayed the job.

[![Open the full-size Sprawl Agent Tree and messages comparing the checkout logs with the worker crash and regional failover.](site/assets/agent-tree.png)](site/assets/agent-tree.png?raw=true)

[Open full size](site/assets/agent-tree.png?raw=true) · [Read the transcript](site/assets/agent-tree.txt) · [Follow the investigation](https://victor36max.github.io/sprawl/#example) · [Record a demo](tools/capture-demo.md)

<details>
<summary>How a run works</summary>

You talk to the Lead (`a0`) in Chat. It can start several branches (`a1`, `a2`, …) to explore different explanations. Agents share evidence in `#findings` and record disproven ideas in `#dead-ends`. The Lead checks their work and delivers the answer in `[5] Result` and `SPRAWL_REPORT.md`.

In a Git repository, each branch works in an isolated worktree by default. Outside a repository, branches use separate sandboxes and can export files with `--output`.

</details>

## Install

Requires Node.js `>= 22.19.0` (built-in `node:sqlite`) or Bun `1.4.5+`:

```bash
npm install -g sprawl
# or run without global install:
npx sprawl --help
```

Standalone binaries for macOS (`arm64`, `x64`) and Linux (`x64`, `arm64`) are also published on [GitHub Releases](https://github.com/victor36max/sprawl/releases) alongside `SHA256SUMS.txt`.

## Usage

```bash
# Open the interactive TUI Launcher & Run Configurator
sprawl

# Start a run directly in the TUI using saved defaults
sprawl "Why did checkout double-charge?"

# Check harnesses, auth, workspace, and version health
sprawl doctor

# Check for or install sprawl updates
sprawl update
```

## Commands

- `sprawl` — Open the interactive TUI Launcher, Run Configurator, Resume Picker, and Settings overlay. Press `d` during a run to open a read-only Diff Peek for the selected Branch or Deliverable.
- `sprawl "<prompt>"` — Start a run directly in the TUI using your saved defaults (also accepts run flags such as `--pool`, `--model`, `--theme`, `--workspace-mode`, `--headless`, and `--output`; see `sprawl run --help`).
- `sprawl doctor [--json]` — Run a non-destructive preflight check across runtime, version/update status, installed Harnesses/Profiles, active Pool, Workspace readiness, and config files.
- `sprawl update [--check] [--json]` — Check for or install `sprawl` updates (SHA-256 verified atomic binary swap for standalone macOS/Linux binaries, or pinned global package upgrade for verified global `npm`/`bun`/`pnpm` installs).

<details>
<summary>Headless automation & scripting</summary>

```bash
# Run non-interactively with NDJSON output and artifact export (see "sprawl run --help" for all flags)
sprawl run "Audit memory leaks across the parser" --headless --output ./out

# Resume an interrupted run or send a headless follow-up to a completed run
sprawl resume <run-id>
sprawl resume <run-id> --follow-up "Verify the edge-case patch" --headless

# Check run status or inspect channels and agent streams as JSON
sprawl status --json
sprawl inspect <run-id> --channel findings --json
```

</details>

### Automatic Updates & One-Key TUI Reload

Interactive TUI sessions (`sprawl`, `sprawl "<prompt>"`, `sprawl run`, `sprawl resume`) coordinate background updates via `cli-ota` at most once every 4 hours (and refresh every 30 minutes while open) for standalone binaries and verified global `npm`, `bun`, or `pnpm` installs. Every `sprawl` and `sprawl-ctl` invocation registers an active session in `~/.sprawl/ota-cache` so a background worker waits until live sessions exit before swapping the executable or running the global package manager.

- When an update is ready or waiting in a background `cli-ota` worker, the top bar displays `↑ vX.Y.Z ready · U reload`. Press `U` outside text inputs and modals to gracefully pause the run (or close the Launcher), exit cleanly so the active session lease is released and any waiting background worker finishes installing immediately, and print the exact `sprawl resume <run-id>` (or `sprawl`) command.
- Set `SPRAWL_NO_AUTO_UPDATE=1`, `CLI_OTA_DISABLE=1`, or `CI=1` to disable automatic background update checks. Run `sprawl update` at any time to update explicitly.
- If a command starts during the brief atomic install commit window, `sprawl` exits with `An update is being installed. Please retry this command.` (`CLI_OTA_BUSY`); simply retry the command.
- **Standalone recovery (`.ota.bak`):** Automatic macOS/Linux standalone updates run a staged `--version` smoke check before swapping and keep the previous executable at `<binaryPath>.ota.bak`. To recover, set `CLI_OTA_DISABLE=1`, stop all `sprawl`/`sprawl-ctl` sessions, verify `<binaryPath>.ota.bak`, and move it back over `<binaryPath>`.
- **Ed25519 release signing (`cli-ota/v1`):** `.github/workflows/release.yml` signs `SHA256SUMS.txt` into `SHA256SUMS.txt.sig` via `tools/sign-release.mjs` whenever the `OTA_SIGNING_KEY` secret (unencrypted Ed25519 private PEM) is configured. To enable mandatory client-side signature verification, provision `OTA_SIGNING_KEY` in GitHub Actions and pin the matching SPKI `public.pem` in `src/updater/public-key.ts` (`SPRAWL_OTA_PUBLIC_KEY`).

## Development

See [the site guide](site/README.md) to regenerate the artwork, preview the Three.js scene, or publish to GitHub Pages.

```bash
bun install --frozen-lockfile
bun run format:check
bun run lint
bun run test:lint
bun run typecheck
bun run test:coverage
bun run smoke:cli
bun run smoke:npm
```

## License

MIT
