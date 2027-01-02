# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

TypeScript on Bun (`bun 1.4.5`, `nodejs 26.13.1`), `@earendil-works/pi-tui` (terminal TUI with `TuiAltScreen`, CSI 2026 differential rendering, `VStack`/`HStack`/`ScrollView`, `SettingsList`, `SelectList`, `Editor`, `Input`, `showOverlay`, OKLCH/OKHSL/truecolor + 256-color + `NO_COLOR`), `node:sqlite` (`DatabaseSync`, WAL mode), MCP SDK. _(Note: `## Platform` uses `web` schema sentinel; actual delivery surface is an ANSI terminal TUI built on `@earendil-works/pi-tui` across 60–160+ columns.)_

## Users

Solo technical builders, systems engineers, and researchers running hard, open-ended, long-horizon problems (30–120+ minutes) where solution depth matters more than token economy. They operate `sprawl` adaptively: full-window mission control when wide (`>= 110` cols) and a glance-and-intervene split pane when narrow (`60–100` cols) while working in other windows.

## Product Purpose

`sprawl` is a token-insensitive CLI metaharness for hard, open-ended problems—both inside git repositories (e.g., performance optimization, gnarly debugging, architecture refactors) and in repo-less directories (e.g., deep research, strategy, design exploration). A mandatory **Lead** (`a0`) frames the problem on `#root` and spawns diverse specialist **Branches** across heterogeneous external coding-agent **Harnesses** (`agy`, `pi`, Claude Code, Codex, OpenCode, Grok CLI, and custom ACP/shell adapters) collaborating over scoped and global SQLite-backed **Channels** (`#root`/`#cohort-*`, `#findings`, `#dead-ends`, `#global`). **Branches** recursively expand under the **Diversity Contract**, coordinate via `@mention`/`to` selective wakeups, log structured **Dead Ends** (including human-authored `/dead-end` constraints and `/finding` entries shared directly from **Chat**), fold completed tracks into compact **Branch Fold** outcome cards, and compose complementary edits via `inspect_branch` and `cherry_pick_branch`. **Lead** `a0` acts as lead-as-judge—optionally dispatching bounded **Falsifier** or **Synthesizer** children, verifying claims directly against real workspace evidence, publishing verified **Deliverables** via `propose_solution` (auto-switching once to `[5] Result` on delivery), and continuing interactive **Chat** and **Follow-ups** with the user.

Success in the TUI means the operator can configure, launch, resume, monitor, co-solve, and **Steer** **Runs** entirely inside the TUI without memorizing CLI flags or `<run-id>`s—immediately scanning **Agent Tree** evolution, continuous `a0` **Chat** with quiet clickable narrative beats for high-signal swarm turning points, cross-branch `#findings` (with optional compaction checkpoints), structured `#dead-ends`, conversational tree co-pilot controls (`p` Prune-with-reason, `v` Challenge, `f` Favor), multi-branch composition provenance on `[5] Result`, and **Stall** alerts without drowning in raw **Stream** output (which stays on-demand).

## Positioning

Unlike single coding agents (which get stuck in one local minimum) or opaque fire-and-forget multi-agent runners, `sprawl` pairs a conversational root lead (`a0`) with lateral peer-to-peer Message Boards, recursive diversity-enforced tree expansion across heterogeneous frontier CLI harnesses, isolated workspaces (`worktree` / `sandbox` / `shared`), and Tier-1 swarm coordination primitives—explicitly embracing high token budgets to crack problems that cheaper harnesses cannot.

## Operating Context

- Invoked from a developer's terminal inside either a git repo or a plain directory:
  - Bare **`sprawl`** in an interactive TTY opens the TUI Launcher & Run Configurator (New Run prompt editor + settings, Resume/Inspect picker over recent runs, and defaults saved to `.sprawl/config.json` or `~/.sprawl/config.json`), and **`sprawl "<prompt>"`** launches directly into the TUI using saved defaults.
  - Explicit CLI commands (`sprawl doctor`, `sprawl update`, plus scripting/automation commands `sprawl run`, `sprawl resume`, `sprawl status`, `sprawl inspect`, internal `sprawl ctl`, and `--headless` NDJSON mode) support diagnostics, updates, scripting, automation, and CI.
- Runs alongside other terminal panes, editors, and browsers across `60`, `90`, and `140+` column viewports, including `NO_COLOR` and 256-color terminals as well as truecolor modern terminals (Ghostty, Kitty, WezTerm, iTerm2).
- Isolated modes (`worktree` and `sandbox`) never touch the user's working tree until verified and promoted (`sprawl/<run-id>` branch/patch + `SPRAWL_REPORT.md` in repos, or exported artifacts + report outside repos).

## Capabilities and Constraints

- **Core TUI capabilities:**
  - **Launcher & Configurator (bare `sprawl`):** Multi-line prompt `Editor`, interactive `SettingsList` (branch factor `-n`, max depth, max agents, max concurrent, workspace mode `worktree`/`shared`/`sandbox`, sandbox toggle, auto-detected harness pool, theme, time/cost caps, save defaults), and `SelectList` Resume/Inspect picker over `.sprawl/runs/`.
  - **Live Run Dashboard (`src/tui/`):** Collapsible recursive **Agent Tree** (`queued`, `running`, `sleeping`, `completed`, `pruned`, `failed`) with compact role badges (`[exp]`/`[fals]`/`[syn]`) and unread `@mention` indicators, Composer-first continuous `[1] Chat` tab with **Lead** `a0` (supporting `@agent` targeting, user-authored `/dead-end <text>` hard constraints and `/finding <text>` **Findings** shared into the whiteboard, quiet clickable 1-line narrative beats for major swarm turning points, mid-turn **Steer**, `Esc` **Interrupt** Lead, and `Ctrl+X` / double-`Esc` **Stop All**), global `[2] #findings` (preserving full immutable history with `CHECKPOINT` sheets) and `[3] #dead-ends` (structured root cause, evidence, and reopen conditions), on-demand `[4] Stream` inspector, `[5] Result` **Deliverable** and `Composed: a1 + a2` provenance view (auto-switching once per newly delivered **Deliverable**), inline **Branch** co-pilot controls (`p` Prune with instant 1-key confirmation or optional inline `#dead-ends` reason, `v` Challenge via rival-model **Falsifier**, `f` Favor to prioritize/compose/`record_elite`, `x` manual expansion), read-only Diff Peek (`d`), live settings overlay (`c`), graceful shutdown (`q` / `Ctrl-C`) preserving `sprawl resume <run-id>`, and built-in `Ctrl+Shift+F` search.
- **Technical constraints:** Must run via `@earendil-works/pi-tui` `TuiAltScreen` with CSI 2026 differential updates (no `\x1b[2J` full-screen wipes), respect visible column widths strictly across `60`/`90`/`140` columns, support keyboard-first navigation (arrows, `j`/`k`, `Tab`, `1-5`, single-key actions, Kitty + legacy VT key sequences) plus mouse wheel/click via `ScrollView`/`MouseRegion`, and degrade cleanly under `NO_COLOR`.
- **Safety constraints:** Never mutate user global agent configs (`~/.gemini/`, `~/.pi/`, `~/.claude/`, `~/.codex/`, `~/.config/opencode/`, `~/.grok/`) or the user's working tree in isolated modes during a run; enforce configurable tree guardrails (`-n 3`, `--max-depth 3`, `--max-agents 20`, `--max-concurrent 6`, optional `--max-time` / `--max-cost`).

## Evidence on Hand

- Supersonic `Project Brief` and linked specification docs (`Architecture & Contracts`, `CLI Adapters & Workspaces`, `Verification & TUI`, `Engineering Standards & CI`, `Swarm Terminology & Tier-1 Integration Spec`).
- Implemented _Exposure Record_ TUI (`src/tui/theme.ts`, `top-strip.ts`, `lineage-tree.ts`, `chat-view.ts`, `composer-dock.ts`, `inspector.ts`, `result-view.ts`, `stream-view.ts`, `settings-overlay.ts`, `exposure-app.ts`, `headless.ts`), CLI adapters (`src/adapters/`), MCP server & branch tools (`src/mcp/`), SQLite store (`src/store/`), orchestrator (`src/orchestrator/`), and workspace manager (`src/workspace/`).
- Public GitHub repository (`https://github.com/victor36max/sprawl`) and claimed npm package (`sprawl`) with OIDC Trusted Publishing configured.

## Product Principles

1. **Signal over firehose:** Surface tree structure, continuous `a0` chat, `#findings`, `#dead-ends`, and verified deliverables first; keep raw agent stdout on demand.
2. **Zero-memorization operation:** Everything a solo builder needs to start, configure, resume, converse with, or steer a run is reachable inside the TUI, while preserving scriptable CLI flags.
3. **Adaptive attention:** Reward wide terminals with full mission-control split views, and collapse cleanly into an immediately legible glance-and-intervene monitor in narrow panes (`60–100` cols).
4. **Earned restraint for long runs:** Operators watch this surface for hours; color, symbols, and motion exist strictly to carry live state and urgency, never decoration.
5. **Reversible, explicit control:** Steering, interrupting, pruning, expanding, following up, and graceful shutdown must be fast, keyboard-native, unambiguous, and crash-resumable.

## Accessibility & Inclusion

- Must remain fully legible under `NO_COLOR` (meaning never encoded by color alone—always paired with distinct density/conflict hatch glyphs and labels).
- Full keyboard operability without requiring a mouse, with clean focus indication and IME-safe `Focusable` input handling (`CURSOR_MARKER`) for the Composer dock, steering prompts, and run configuration editors.
