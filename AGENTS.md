# sprawl

`sprawl` is a token-insensitive CLI metaharness for hard, open-ended problems. It orchestrates `N` diverse external coding-agent CLIs (`agy`, `pi`, Claude Code, Codex, OpenCode, and custom shell adapters) over scoped and global SQLite-backed message boards, recursively spawning specialist cohorts when branches stall until an objective verifier passes or an Adversarial Critic + human gate approves a solution. It operates in both git repositories (isolated `git worktree`s) and repo-less directories (isolated sandboxes + shared artifacts).

## Source of Truth

Take the current deliverable, contracts, and acceptance criteria from the user or the Supersonic project documents before designing, implementing, or reviewing changes:

- **Project Brief** — High-level outcome, settled decisions, and success criteria.
- **`GLOSSARY.md`** — Canonical domain vocabulary; follow `GLOSSARY.md` for all user-facing copy, TUI labels, and domain terminology (keep internal design-system names like _Exposure Record_ out of user-facing surfaces).
- **Architecture & Contracts** — Module layout (`src/`), CLI flags (`sprawl` & `sprawl-ctl`), `node:sqlite` WAL schema, `.sprawl/runs/<id>/` layout, MCP tools, diversity rules, agent/parent state machine, turn-boundary push, and watchdog semantics.
- **CLI Adapters & Workspaces** — Unified `CliDriver` contract, external CLI flags, harness pool configuration, workspace isolation, and mode-aware result promotion.
- **Verification, Critic & TUI** — Objective verifiers (`pass-fail` and `numeric`), Adversarial Critic + human `[a]ccept / [s]teer / [e]xpand` gate, `SPRAWL_REPORT.md`, `@earendil-works/pi-tui` dashboard (_Exposure Record_), and `--headless` mode.
- **Engineering Standards & CI** — Runtime pinning, quality gates, testing rules, and GitHub Actions CI.

## Non-Negotiable Operational & Safety Invariants

- **Never mutate user global agent configs:** Drivers and tests must never modify `~/.gemini/`, `~/.pi/`, `~/.claude/`, `~/.codex/`, or `~/.config/opencode/`. Inject MCP server endpoints, system prompts, and session paths exclusively via ephemeral per-session flags or temporary files inside the run directory.
- **Never touch the user's working tree before verification/acceptance:** Repo mode executes inside isolated `git worktree`s under `.sprawl/runs/<run-id>/worktrees/`; non-repo mode executes inside isolated sandboxes. Only promote results (new `sprawl/<run-id>` branch, explicit patch apply, or `--output` export) after verifier pass or human acceptance.
- **No live paid swarms or committed credentials in tests:** Never invoke live paid LLM APIs or real multi-agent swarms in automated `vitest` runs, and never commit secrets, tokens, or API keys. Test CLI adapters against deterministic local stub/fake CLI scripts and reserve live `agy`/`pi` smoke checks for explicit opt-in spikes.
- **Clean process-group teardown:** Every spawned child CLI, verifier command, or local MCP server must be torn down cleanly (`SIGTERM` to the entire child process group → short grace window → `SIGKILL`) on completion, pruning, cancellation, Ctrl-C, or test teardown so no orphaned processes or occupied ports survive.

## Third-Party CLI & Library Verification

Before designing, implementing, reviewing, or documenting any external CLI adapter or third-party library integration, verify directly against the **upstream official docs and primary contracts**:

- **External agent CLIs (`agy`, `pi`, `claude`, `codex`, `opencode`):** Verify flags, streaming NDJSON / JSON-RPC framing, session resume behavior, and sandbox options against live installed CLI `--help` output and real spike runs—never guess flags from memory.
- **TypeScript dependencies (`@earendil-works/pi-tui`, MCP SDK, etc.):** Inspect the installed `node_modules/<pkg>/dist/*.d.ts` and `README.md` before designing or editing code.
- Never build from web-search summaries or memory, never hand-author fake upstream type stubs or mirror validators that produce false-green CI, and never document install commands or release artifacts until they exist and are verified live.

## Engineering Standards

- **Pinned runtimes & lockfiles:** Use `.tool-versions` (`bun 1.4.5`, `nodejs 26.13.1`), `packageManager: "bun@1.4.5"`, and committed `bun.lock` installed with `bun install --frozen-lockfile`.
- **Strict TypeScript:** Extend `@tsconfig/strictest/tsconfig.json` with `verbatimModuleSyntax: true`, `noEmit: true`, `noUncheckedSideEffectImports: true`, and `@/*` path alias to `./src/*`. Run `bun run typecheck` (`tsc --noEmit`) with zero errors.
- **Type-aware Oxlint & Oxfmt:** Run `bun run format:check` (`oxfmt --check .`), `bun run lint` (`oxlint --type-aware --deny-warnings .`), and `bun run test:lint` (`node tools/test-lint.mjs`). Never disable lint rules to bypass quality gates.
- **Colocated sibling tests (`foundation/sibling-test`):** Every non-test, non-`.d.ts` source file under `src/` must have a colocated `<source>.test.ts` sibling file.
- **1,200-line per-source-file gate (`foundation/max-file-lines`):** Every non-test, non-`.d.ts` source file under `src/` must stay at or below **1,200 lines** (strictly failing at 1,201+ lines). Split large modules along clean domain boundaries rather than suppressing the rule.
- **Coverage gate (`>= 80%` lines):** Enforce at least 80% line coverage across `src/**/*.ts` under Vitest (`@vitest/coverage-v8`) via `bun run test:coverage`.
- **SQLite compatibility (`node:sqlite` only):** Always use **`node:sqlite` (`DatabaseSync`)** — never `bun:sqlite`. `node:sqlite` runs natively in both Bun 1.4.5 and Node 26.13.1-hosted Vitest. Enable `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;` on every connection.
- **Timestamps:** Store non-null ISO-8601 UTC timestamps with millisecond precision on every persisted record (`created_at`, `updated_at`, `last_activity_at`).
- **HTTP & MCP network testing (MSW):** When testing HTTP or remote/local HTTP MCP transport layers, intercept network traffic with **Mock Service Worker (MSW)** and exercise real clients end-to-end—never stub `fetch` or client methods.
- **Stateful lifecycle testing:** Any change to the orchestrator, concurrency semaphore, turn-boundary message router, parent wake/sleep loop, stall watchdog, git worktree isolation, or SQLite WAL crash recovery **must** include stateful multi-step lifecycle tests—not flat static mocks—covering transitions, race conditions, idempotency, failure exits, and clean process teardown.
- **Compiled binary verification:** Verify single-binary compilation (`bun build --compile`) via `bun run smoke:cli` (`./dist/sprawl --version && ./dist/sprawl --help`).

## TUI (`@earendil-works/pi-tui`)

All interactive TUI work in `src/tui/` uses **`@earendil-works/pi-tui`** (MIT, pure ESM TypeScript):

- **Primary contract:** Always inspect installed `node_modules/@earendil-works/pi-tui/dist/*.d.ts` and `README.md` before designing or editing TUI components—never assume APIs from memory.
- **Renderer & lifecycle:** Use `TuiAltScreen` + `ProcessTerminal` (or `VirtualTerminal` / `StreamTerminal` in tests) for CSI 2026 synchronized output (`\x1b[?2026h`…`\x1b[?2026l`) and differential row updates. Never emit full-screen `\x1b[2J` wipes on redraws. Use `tui.stop({ preserveScreen: true })` on exit or prompt suspend so the final summary or `sprawl resume <run-id>` command remains visible.
- **Components & caching:** Compose small `Component`s (`render(width): readonly string[]` + `invalidate()`) with `(state, width)` line caching so containers reuse unchanged child outputs by reference. Every rendered line must stay within `width` visible columns.
- **Built-in primitives first:** Prefer `@earendil-works/pi-tui` primitives (`Markdown`, `ScrollView`, `SelectList`, `Input`, `VStack`/`HStack`/`Box`, `visibleWidth`, `truncateToWidth`, `wrapTextWithAnsi`) over custom ANSI/string width math.
- **Focus & keybindings:** Route keyboard input via `tui.setFocus(...)` and centralized `matchesKey` / `Key` / `decodePrintableKey` tables (supporting both Kitty keyboard protocol and legacy VT sequences).
- **Testing & debugging:** Test components deterministically via `render(width)` across `60`, `90`, and `140` columns plus `NO_COLOR` (`color: 'none'`). Support `PI_TUI_WRITE_LOG=/path/to/tui.log` to inspect raw ANSI output streams during debugging.

### Record a TUI demo

The real dashboard replays a simulated Run without calling agents or paid APIs. To create a scenario, copy `latency` in [tools/demo/catalog.ts](tools/demo/catalog.ts), give it unique `id` and `runId` values and add it to `scenarios`. Start with the Lead (`a0`) and a Finding in the first frame. Add `spawn`, `work` and `finding` events in chronological order. See the [recording guide](tools/capture-demo.md) for timing and examples.

Preview in a 128×42 terminal (`q` exits). Capture requires Chrome on macOS or Linux and a one-time `demo:setup`. MP4 also requires `ffmpeg` with `libx264` and `ffprobe` on `PATH`. Run from the repository root and replace `latency` and `miss` with your scenario and frame IDs from `--list`.

```sh
bun install --frozen-lockfile
bun run demo --list
bun tools/demo-run.ts --scenario latency --play
bun run demo:setup
bun run demo --scenario latency --frame miss --format both
```

In `dist/demo/`, `latency.png` and `latency.txt` show the selected frame and `latency.mp4` plays the full Run. Omit `--frame` for the final still. Use `--out` to keep separate takes. Running `bun tools/capture-demo.mjs` without arguments overwrites the PNG and transcript shared by the README and site.

Run `bun run test tools/demo-run.test.ts` to check every frame of every scenario without media tools. For `checkout` only, `bun run smoke:demo` renders the PNG and MP4, checks for motion and compares the transcript with the published one.
