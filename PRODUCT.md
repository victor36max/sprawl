# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

TypeScript on Bun (`bun 1.4.5`, `nodejs 26.13.1`), `@earendil-works/pi-tui` (terminal TUI with `TuiAltScreen`, CSI 2026 differential rendering, `VStack`/`HStack`/`ScrollView`, `showOverlay`, OKLCH/OKHSL/truecolor + 256-color + `NO_COLOR`), `node:sqlite` (WAL mode), MCP SDK. _(Note: `## Platform` uses `web` schema sentinel; actual delivery surface is an ANSI terminal TUI built on `@earendil-works/pi-tui` across 60–160+ columns.)_

## Users

Solo technical builders, systems engineers, and researchers running hard, open-ended, long-horizon problems (30–120+ minutes) where solution depth matters more than token economy. They operate `sprawl` adaptively: full-window mission control when wide (`>= 110` cols) and a glance-and-intervene split pane when narrow (`60–100` cols) while working in other windows.

## Product Purpose

`sprawl` is a token-insensitive CLI metaharness for hard, open-ended problems—both inside git repositories (e.g., performance optimization, gnarly debugging, architecture refactors) and in repo-less directories (e.g., deep research, strategy, design exploration). Starting with `N` diverse external coding-agent CLIs (`agy`, `pi`, Claude Code, Codex, generic shell) collaborating laterally over scoped and global message boards, any agent or cohort that stalls recursively spawns `N` specialist children with forced hypothesis diversity until verified by an objective oracle or approved through an Adversarial Critic + human gate.

Success in the TUI means the operator can immediately scan tree evolution, cross-branch `#findings` and `#dead-ends`, numeric score trajectories, and urgent Human Gate / stall alerts without drowning in raw streaming agent stdout (which stays on-demand).

## Positioning

Unlike single coding agents (which get stuck in one local minimum) or strict hub-and-spoke agent managers (which bottleneck context through a central lead), `sprawl` combines lateral peer-to-peer Message Boards with recursive, diversity-enforced tree expansion across heterogeneous frontier CLI harnesses—explicitly embracing high token budgets to crack problems that cheaper harnesses cannot.

## Operating Context

- Invoked from a developer's terminal (`sprawl run`, `sprawl resume`, `sprawl status`, `sprawl inspect`) inside either a git repo or a plain directory.
- Runs alongside other terminal panes, editors, and browsers across `60`, `90`, and `140+` column viewports, including `NO_COLOR` and 256-color terminals as well as truecolor modern terminals (Ghostty, Kitty, WezTerm, iTerm2).
- Paired with `--headless` NDJSON mode for scripts and CI; nothing touches the user's working tree until verified or explicitly promoted (`sprawl/<run-id>` branch/patch + `SPRAWL_REPORT.md` in repos, or exported artifacts + report outside repos).

## Capabilities and Constraints

- **Core TUI capabilities:** Live collapsible recursive agent tree (`queued`, `running`, `sleeping`, `completed`, `pruned`, `failed`), scoped parent-child channel feed, global `#findings` / `#dead-ends` / `#global` boards, on-demand per-agent stream inspector, score leaderboard (numeric best-of-sprawl), inline steering (`s`), branch pruning (`p`), manual expansion (`x`), Human Gate review (`[a]ccept`, `[s]teer`, `[e]xpand`), graceful shutdown (`q` / `Ctrl-C`) preserving `sprawl resume <run-id>`, and built-in `Ctrl+Shift+F` search.
- **Technical constraints:** Must run via `@earendil-works/pi-tui` `TuiAltScreen` with CSI 2026 differential updates (no `\x1b[2J` full-screen wipes), respect visible column widths strictly across `60`/`90`/`140` columns, support keyboard-first navigation (arrows, `j`/`k`, `Tab`, `1-4`, single-key actions, Kitty + legacy VT key sequences) plus mouse wheel/click via `ScrollView`/`MouseRegion`, and degrade cleanly under `NO_COLOR`.
- **Safety constraints:** Never mutate user global agent configs or working tree during a run; enforce configurable tree guardrails (`-n 3`, `--max-depth 3`, `--max-agents 20`, `--max-concurrent 6`, optional `--max-time` / `--max-cost`).

## Evidence on Hand

- Supersonic `Project Brief` and 4 child specification docs (`Architecture & Contracts`, `CLI Adapters & Workspaces`, `Verification, Critic & TUI`, `Engineering Standards & CI`).
- Verified `@earendil-works/pi-tui@1.10.0` capabilities in sibling repo `/Users/victorchan/Developer/supersonic-cli`.
- No shipping TUI implementation exists yet; all TUI demonstration data during shaping is synthetic.

## Product Principles

1. **Signal over firehose:** Surface tree structure, `#findings`, `#dead-ends`, score progress, and Human Gate decisions first; keep raw agent stdout on demand.
2. **Adaptive attention:** Reward wide terminals with full mission-control split views, and collapse cleanly into an immediately legible glance-and-intervene monitor in narrow panes (`60–100` cols).
3. **Earned restraint for long runs:** Operators watch this surface for hours; color, symbols, and motion exist strictly to carry live state and urgency, never decoration.
4. **Reversible, explicit control:** Steering, pruning, expanding, accepting, and graceful shutdown must be fast, keyboard-native, unambiguous, and crash-resumable.

## Accessibility & Inclusion

- Must remain fully legible under `NO_COLOR` (meaning never encoded by color alone—always paired with distinct glyphs/labels).
- Full keyboard operability without requiring a mouse, with clean focus indication and IME-safe `Focusable` input handling for steering prompts.
