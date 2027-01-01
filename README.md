# sprawl

Token-insensitive CLI metaharness for hard, open-ended problems. `sprawl` orchestrates diverse external coding-agent CLIs (`agy`, `pi`, Claude Code, Codex, OpenCode, and custom shell adapters) over scoped and global SQLite-backed message boards. Every run starts lead-first with root coordinator `a0`, which explores the problem, spawns specialist child cohorts (`a1`, `a2`, …) as needed, owns all verification and cross-harness judging, and delivers the final answer directly to `[5] Result` and `SPRAWL_REPORT.md`.

It runs in both git repositories (isolated `git worktree`s) and repo-less directories (isolated sandboxes + exported artifacts), and never touches your working tree until a solution is delivered and promoted.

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
# Check environment, installed harnesses, workspace, and config health
sprawl doctor
sprawl doctor --json

# Open the interactive TUI Launcher & Run Configurator in a TTY
sprawl

# Start a lead-first recursive swarm run
sprawl run "Reduce cold-start latency below 50ms and verify with npm test" \
  -n 3 \
  --max-depth 3 \
  --max-agents 20 \
  --max-concurrent 6

# Run non-interactively with NDJSON event output
sprawl run "Audit memory leaks across the parser" \
  --headless \
  --output ./out

# Resume a previous or interrupted run
sprawl resume <run-id>

# Check run status or inspect boards and agent streams
sprawl status --json
sprawl inspect <run-id> --channel findings --json
```

## Commands

- `sprawl` — Open the interactive TUI Launcher, Run Configurator, Resume Picker, and Settings overlay in a TTY.
- `sprawl run "<problem prompt>" [options]` — Launch a new lead-first swarm run (`-n` / `--max-branch`, `--max-depth`, `--max-agents`, `--max-concurrent`, `--max-time`, `--max-cost`, `--workspace-mode`, `--pool`, `--model`, `--thinking`/`--effort`, `--theme`, `--sandbox`, `--headless`, `--output`).
- `sprawl resume <run-id> [options]` — Resume an interrupted or paused run from `.sprawl/runs/<run-id>/state.db` (or pass `--follow-up "<prompt>"` to continue a finished run).
- `sprawl follow-up <run-id> "<prompt>" [options]` — Continue a completed/failed run with root lead `a0` (`--add-agents <N>`).
- `sprawl status [run-id] [--json]` — List runs or inspect summary status for a specific run.
- `sprawl inspect <run-id> [--agent <id>] [--channel <name>] [--json]` — Inspect agent lineage, messages, and proposals.
- `sprawl doctor [--json]` — Run a non-destructive preflight check across runtime, installed Harnesses/Profiles, active Pool, Workspace readiness, and config files.
- `sprawl ctl <subcommand>` / `sprawl-ctl <subcommand>` — CLI fallback mirroring `sprawl` MCP coordination tools (`post-message`, `read-messages`, `spawn-children`, `complete-branch`, `prune-branch`, `propose-solution`).

## Development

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
