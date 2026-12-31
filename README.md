# sprawl

Token-insensitive CLI metaharness for hard, open-ended problems. `sprawl` orchestrates diverse external coding-agent CLIs (`agy`, `pi`, Claude Code, Codex, OpenCode, and custom shell adapters) over scoped and global SQLite-backed message boards, recursively spawning specialist cohorts when branches stall until an objective verifier passes or an Adversarial Critic and human review gate approves a solution.

It runs in both git repositories (isolated `git worktree`s) and repo-less directories (isolated sandboxes + exported artifacts), and never touches your working tree until a solution is verified or accepted.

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
# Open the interactive TUI Launcher & Run Configurator in a TTY
sprawl

# Start a recursive swarm run
sprawl run "Reduce cold-start latency below 50ms" \
  -n 3 \
  --max-depth 3 \
  --max-agents 20 \
  --max-concurrent 6 \
  --verify "npm test"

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
- `sprawl run "<problem prompt>" [options]` — Launch a new swarm run (`-n`, `--max-depth`, `--max-agents`, `--max-concurrent`, `--max-time`, `--max-cost`, `--verify`, `--verify-mode`, `--target-score`, `--direction`, `--workspace-mode`, `--pool`, `--sandbox`, `--headless`, `--output`).
- `sprawl resume <run-id> [options]` — Resume an interrupted or paused run from `.sprawl/runs/<run-id>/state.db`.
- `sprawl status [run-id] [--json]` — List runs or inspect summary status for a specific run.
- `sprawl inspect <run-id> [--agent <id>] [--channel <name>] [--json]` — Inspect agent lineage, messages, and proposals.
- `sprawl ctl <subcommand>` / `sprawl-ctl <subcommand>` — CLI fallback mirroring `sprawl` MCP coordination tools (`post-message`, `read-messages`, `spawn-children`, `prune-branch`, `propose-solution`).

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
