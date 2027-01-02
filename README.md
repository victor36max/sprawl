# ![Sprawl](site/assets/banner.svg)

**Sprawl puts rival coding agents in one terminal to crack problems a single agent gets stuck on.** They test competing hypotheses in parallel, share dead ends, and challenge each other’s findings. You steer the lead as it checks the evidence and combines the strongest work into one verified answer.

Sprawl automatically detects Claude Code, Codex, Grok CLI, Antigravity (`agy`), Pi, and OpenCode on your `PATH`. You can also configure custom ACP and shell harnesses.

**Why did one checkout trigger two charges?** The real Sprawl TUI shows agents investigating a simulated incident. A US worker crashed after taking payment, and an EU worker replayed the job.

[![Open the full-size Sprawl Agent Tree and messages comparing the checkout logs with the worker crash and regional failover.](site/assets/agent-tree.png)](site/assets/agent-tree.png?raw=true)

[Open full size](site/assets/agent-tree.png?raw=true) · [Read the transcript](site/assets/agent-tree.txt) · [Follow the investigation](https://victor36max.github.io/sprawl/#example) · [Record a demo](tools/capture-demo.md)

## How Sprawl Works

Instead of hoping one agent guesses right on the first try, Sprawl runs a **Lead** (`a0`) that frames competing hypotheses, fans out recursive **Branches** across rival coding-agent **Harnesses**, coordinates them over shared SQLite **Channels**, and composes verified diffs into one **Deliverable**.

```mermaid
flowchart TB
    YOU["`**You (Live Co-Solver)**
    [1] Chat · /dead-end · /finding
    p Prune · v Challenge · f Favor · d Diff Peek`"]

    A0["`**Lead (a0)** — Depth 0
    Frames · Delegates · Verifies & Sole Judge
    (no separate critic gate)`"]

    subgraph TREE["Recursive Branches (Depth 1..N) — Isolated Worktrees or Sandboxes"]
        A1["`**a1 [Explorer]** · claude
        Hypothesis A`"]
        A2["`**a2 [Explorer]** · codex
        Hypothesis B`"]
        A21["`**a2.1 [Explorer]** · agy
        Depth 2 sub-branch`"]
        A3["`**a3 [Falsifier]** · grok (rival)
        Tries to break a2 with repro`"]
        A4["`**a4 [Synthesizer]** · pi / opencode / acp
        Composes seeded diffs`"]

        A2 -->|"spawn_children"| A21
        A3 -.->|"FALSIFIED / SURVIVED / INCONCLUSIVE"| A2
    end

    subgraph CHANNELS["Shared SQLite Channels (WAL)"]
        C_ROOT["`**Scoped Channels**
        #root & #cohort-*
        Selective @mention wakes`"]
        C_FIND["`**#findings**
        Branch Fold cards
        Optional CHECKPOINT compaction`"]
        C_DEAD["`**#dead-ends**
        Cross-tree repeat guard
        .sprawl/memory.md SHA-256 expiry`"]
    end

    RESULT["`**[5] Result + SPRAWL_REPORT.md**
    sprawl/{run-id} branch or --output export`"]

    YOU <-->|"[1] Chat · Steer · ask_user"| A0
    YOU -.->|"/finding"| C_FIND
    YOU -.->|"/dead-end"| C_DEAD

    A0 -->|"Diversity Contract"| A1
    A0 -->|"Diversity Contract"| A2
    A0 -->|"Cross-vendor dispatch"| A3
    A0 -->|"Elite Archive / seed_elite_ids"| A4

    A1 -.->|"post & read"| C_ROOT
    A21 -.->|"Branch Fold"| C_FIND
    A3 -.->|"verdict"| C_FIND
    A0 <-->|"wakes on #findings"| C_FIND
    A0 <-->|"enforces #dead-ends"| C_DEAD

    A1 -->|"inspect_branch + cherry_pick_branch"| A4
    A21 -->|"inspect_branch + cherry_pick_branch"| A4
    A4 -.->|"composed diff"| C_FIND
    A0 -->|"Verify & promote (or source_agent_id)"| RESULT
```

1. **Thin-Lead, Multi-Phase Orchestration (`a0`):** Every **Run** opens with **Lead** (`a0`) framing its competing hypotheses out loud in `[1] Chat` and delegating actual research, prototyping, and implementation across **Cohorts** (investigation → parallel builders → falsification/synthesis). `a0` owns final verification against real diffs, tests, and benchmarks ([ADR 0001](docs/adr/0001-lead-as-judge-no-separate-critic.md)) — with no separate critic committee or blocking gate — stays conversational for **Follow-ups**, and frees **Live Agents** (`--max-agents`) slots as soon as finished **Branches** settle.
2. **Recursive Branches with Forced Diversity:** A **Diversity Contract** blocks spawning four copies of the same guess. Each **Branch** executes inside an isolated Git **Worktree** (in repos) or **Sandbox** (outside repos), rotating across rival **Harnesses** in your **Pool**, and can recursively spawn deeper sub-**Branches** (`a2 → a2.1`) whenever a problem splits cleanly.
3. **Shared SQLite Channels & First-Class Negative Memory:**
   - `#root` / `#cohort-*`: Scoped sibling and parent **Channels** with selective `@mention` wakeups (no broadcast storms).
   - `#findings`: Grounded discoveries summarized automatically into **Branch Fold** outcome cards (`complete_branch`), with optional **Lead**-authored `CHECKPOINT` sheets so context stays sharp.
   - `#dead-ends`: Structured **Dead End** entries (`root_cause`, `evidence`, `reopen_if`) enforced across the whole **Agent Tree** so later **Branches** stop repeating disproven ideas — plus opt-in cross-run `.sprawl/memory.md` that auto-expires stale **Dead Ends** via SHA-256 file hashes.
4. **Specialized Roles & Multi-Branch Composition:**
   - **`Explorer`**: Implements and tests a distinct approach end-to-end inside its own isolated workspace.
   - **`Falsifier`**: On-demand, turn-bounded challenger **automatically routed to a rival vendor/Harness** to try breaking a candidate claim, returning a structured `FALSIFIED` | `SURVIVED` | `INCONCLUSIVE` verdict with reproduction evidence.
   - **`Synthesizer` & Elite Archive**: **Lead** (`a0`) curates niche champions across **Cohorts** in the **Elite Archive** instead of winner-take-all selection, seeding **`Synthesizer`** **Branches** (`seed_elite_ids`) to combine complementary diffs (`inspect_branch` + `cherry_pick_branch`) before `a0` verifies and delivers to `[5] Result`, `SPRAWL_REPORT.md`, and `sprawl/<run-id>` (or promotes a verified child workspace directly via `source_agent_id`).

## Why Sprawl (vs. Other Metaharnesses & Swarms)

| Approach                                                                                    | Built for                                                               | Cross-vendor falsification                                          | Negative memory                                                | Cross-branch synthesis                                                        |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **Sprawl**                                                                                  | One hard, ambiguous problem solved from the terminal (code or non-code) | Automatic rival-vendor **Falsifier** with structured repro verdicts | Cross-tree `#dead-ends` + SHA-256-expiring `.sprawl/memory.md` | **Synthesizer** + `inspect_branch` / `cherry_pick_branch` + **Elite Archive** |
| **Single-vendor native swarms** (Claude Agent Teams, Codex Subagents, Antigravity `/swarm`) | Sub-task splitting inside one provider’s ecosystem                      | None — shares one vendor’s priors and blind spots                   | Ad-hoc chat history                                            | Usually main-agent summary or single-workspace edits                          |
| **Parallel worktree cockpits** (Orca, t3code, Codex App, Cursor)                            | Humans babysitting _N_ known-spec tickets in parallel                   | Manual — you review each tab yourself                               | Manual — isolated per tab                                      | Human remains the sole synthesizer                                            |
| **Single-agent hill-climbing loops** (`autoresearch`-style)                                 | Iterative single-lineage metric optimization                            | None — single agent self-evaluates                                  | Linear keep/revert log                                         | No parallel recombination across distinct approaches                          |

**Live Co-Solving, not a black box:** You stay in the loop without babysitting every turn. Post `/dead-end` or `/finding` entries straight into the shared **Channels**, act on any **Branch** with `p` Prune-with-reason, `v` Challenge, or `f` Favor, inspect live workspace changes with `d` Diff Peek, and answer discretionary `ask_user` prompts only when genuine ambiguity makes parallel fan-out wasteful.

**The 90/10 rule:**

- **Use Sprawl (~10% of work):** Hard, ambiguous, high-stakes problems — root-cause debugging, performance optimization, high-stakes refactors, architecture tradeoffs, or deep research — where being right matters more than saving tokens.
- **Skip Sprawl (~90% of work):** Routine, clear-spec tickets, quick edits, or deterministic boilerplate — a single coding CLI will finish faster and cheaper.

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
- **Ed25519 release signing (`cli-ota/v1`):** `.github/workflows/release.yml` requires the `OTA_SIGNING_KEY` secret (unencrypted Ed25519 private PEM) to sign `SHA256SUMS.txt` into `SHA256SUMS.txt.sig` via `tools/sign-release.mjs`, and standalone builds verify every release signature against the pinned SPKI public key in `src/updater/public-key.ts` (`SPRAWL_OTA_PUBLIC_KEY`).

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
