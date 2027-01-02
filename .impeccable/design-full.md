---
name: sprawl
description: Exposure Record terminal UI design system for recursive multi-agent swarms on @earendil-works/pi-tui
world: 'operate-b-exposure-record-zone-sheets'
colors:
  zone-0: '#101113'
  zone-1: '#141619'
  zone-2: '#181a1d'
  zone-3: '#1b1d21'
  zone-4: '#22252b'
  zone-5: '#2a2d33'
  zone-6: '#4d535d'
  zone-7: '#676d76'
  zone-8: '#838a94'
  zone-9: '#c7ccd4'
  zone-10: '#f0f2f5'
  filtration: 'oklch(62% 0.21 350)'
  gate-bg: '#22161d'
  filtration-sheet-bg: '#252229'
typography:
  heading:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: '14px'
    fontWeight: 700
    lineHeight: 1.4
    letterSpacing: '0.04em'
  legend:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: '12px'
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: '0.1em'
  body:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: '14px'
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: '0em'
  tabular:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: '13px'
    fontWeight: 500
    lineHeight: 1.4
    fontFeature: "'tnum' 1"
rounded:
  none: '0px'
spacing:
  cell-x: '1ch'
  gutter-hatch: '2ch'
  pane-pad: '1ch'
  prose-measure: '72ch'
components:
  top-zone-strip:
    backgroundColor: '{colors.zone-2}'
    textColor: '{colors.zone-10}'
    typography: '{typography.tabular}'
    height: '3 rows at 80×24 or larger, otherwise 1 row'
  urgency-band:
    backgroundColor: '{colors.gate-bg}'
    textColor: '{colors.zone-10}'
    typography: '{typography.body}'
    height: '1 row'
  filtration-pill:
    backgroundColor: '{colors.filtration}'
    textColor: '{colors.zone-0}'
    typography: '{typography.legend}'
    padding: '0 1ch'
  lineage-row-selected:
    backgroundColor: '{colors.zone-5}'
    textColor: '{colors.zone-10}'
    typography: '{typography.body}'
    height: '1 row'
  finding-sheet:
    backgroundColor: '{colors.zone-4}'
    textColor: '{colors.zone-9}'
    typography: '{typography.body}'
    padding: '1 row 2ch'
  finding-sheet-highlighted:
    backgroundColor: '{colors.filtration-sheet-bg}'
    textColor: '{colors.zone-10}'
    typography: '{typography.body}'
    padding: '1 row 2ch'
  composer-dock:
    backgroundColor: '{colors.zone-4}'
    textColor: '{colors.zone-10}'
    typography: '{typography.body}'
    height: '3-6 rows (1-4 input rows)'
---

# Design System: sprawl

## Overview

**Creative North Star: "Exposure Record"** _(internal visual design-system name only — never use "Exposure Record" or darkroom jargon in user-facing TUI copy; all user-facing strings follow `GLOSSARY.md`)_

`sprawl` renders its live multi-agent swarm dashboard and interactive TUI launcher as a calibrated darkroom exposure record: a quiet, eleven-step neutral tonal field where prose sits strictly on cleared neutral zones, branch load and conflicts read through non-color density hatching, and a single dichroic filtration magenta marks only live focus, active actions, and stall alerts.

Designed for Operate mode across 30–120+ minute terminal sessions, the system explicitly refuses rainbow ANSI box-drawing cages, raw scrolling stdout firehoses, full-screen `\x1b[2J` redraws, decorative spinners, and modal dialogs for routine steering or pruning. Every new screen (including the bare-`sprawl` TUI Launcher, Run Configurator, Resume Picker, and live Settings overlay) inherits the exact tokens and components implemented in `src/tui/theme.ts` and sibling modules.

**Key Characteristics:**

- Calibrated 11-step neutral zone ramp (`Z0`–`Z10`) in both darkroom (`EXPOSURE_DARK_RAW_TOKENS`) and archival-paper light (`EXPOSURE_LIGHT_RAW_TOKENS`) appearances with zero hue drift across backgrounds, hairlines, and ink.
- One dichroic filtration accent (`oklch(62% 0.21 350)` on dark, `oklch(48% 0.20 350)` on light) strictly bound to live focus, enabled actions, and critical stall alerts.
- Automatic terminal background detection (`--theme auto`, default) via `@earendil-works/pi-tui` OSC 10/11 luminance query (`onLateReply` supported), DEC mode 2031 live scheme updates, and `COLORFGBG` fallback, with instant in-TUI `Theme` switching (`auto` / `dark` / `light`).
- Non-color 2-cell density and cross-hatch geometry (`··`, `░░`, `▒▒`, `▓▓`, `╳╳`) guaranteeing 100% legibility under `NO_COLOR`.
- Adaptive terminal cell layouts across wide (`>= 110` cols), medium (`80–109` cols), and narrow (`60–79` cols) panes via `@earendil-works/pi-tui` `TuiAltScreen`.

## Colors

An eleven-step neutral tonal ramp carries all structural hierarchy and prose in both darkroom (`EXPOSURE_DARK_RAW_TOKENS`, aliased as `EXPOSURE_RAW_TOKENS`) and inverted archival-paper light (`EXPOSURE_LIGHT_RAW_TOKENS`) appearances, while one dichroic magenta filtration accent carries live interactivity and urgency—pre-cached from OKLCH/hex to RGB once at startup in `src/tui/theme.ts` with automatic 256-color and `NO_COLOR` fallback.

### Primary (Dark / Light)

- **Dichroic Filtration** (`oklch(62% 0.21 350)` / `#e03c91` dark; `oklch(48% 0.20 350)` / `#a7016d` light): Single interactive and urgency accent. Calibrated in light mode for >= 4.5:1 text contrast across paper surfaces (`Z0`–`Z5`, `GATE_BG`, `FILTRATION_SHEET_BG`) and >= 7:1 inverted `STALLED` pill contrast against `Z0`. Used exclusively for the selected tree left-edge marker (`▎`), active tab underline, `STALLED` inverted pill, and currently enabled hotkey verbs (`s`, `p`, `x`, `f`, `n`, `v`, `c`).
- **Gate Urgency Ground** (`#22161d` dark; `#f3e3eb` light): Subtle magenta-tinted ground for the conditional top critical stall urgency band and inline confirmation prompts (`GATE_BG`).
- **Filtration Sheet Ground** (`#252229` dark; `#eee9f0` light): Subtle tinted sheet fill for delivered final answers and leading findings (`FILTRATION_SHEET_BG`).

### Neutral (Darkroom `EXPOSURE_DARK_RAW_TOKENS` / Archival Paper `EXPOSURE_LIGHT_RAW_TOKENS`)

- **Zone 0 — Base Ground** (`#101113` dark / `#fafafa` light): Deepest viewport canvas (dark) or bright archival paper ground (light), and inverted foreground ink inside filtration pills (`Z0`).
- **Zone 1 — Rail Ground** (`#141619` dark / `#f3f3f3` light): Left lineage tree rail and inspector tab bar surface (`Z1`).
- **Zone 2 — Chrome Strip** (`#181a1d` dark / `#ececec` light): Top zone strip, bottom action rail, and Composer Dock bottom hairline ground (`Z2`).
- **Zone 3 — Cleared Reading Field** (`#1b1d21` dark / `#e6e6e6` light): Primary right-hand reading pane background where findings, channel threads, and stream output sit (`Z3`).
- **Zone 4 — Sheet Surface** (`#22252b` dark / `#e0e0e0` light): Elevated finding, dead-end, Composer Dock input rows, and Settings overlay sheet background (`Z4`).
- **Zone 5 — Hairline & Selection** (`#2a2d33` dark / `#d0d0d0` light): Vertical pane divider (`│`), horizontal separators (`─`), `[CAP]` pill fill, and selected row highlight (`Z5`).
- **Zone 6 — Inactive Stem** (`#4d535d` dark / `#9b9b9b` light): Tree connectors (`├─`, `╰─`), inactive sheet left borders, sleeping hatch glyphs, and open concurrency slot cells (`Z6`).
- **Zone 7 — Retired & Disabled** (`#676d76` dark / `#737373` light): Strictly reserved for pruned/failed/conflict rows (paired with strikethrough), disabled hotkeys, and input placeholders (`Z7`). Never used for active hotkey hints or scrollbar thumbs.
- **Zone 8 — Tracked Legend & Active Hints** (`#838a94` dark / `#525252` light): Uppercase column headers (`ACTIVE`, `AGENTS`, `DEPTH`, `AGENT TREE`), inactive tab labels, timestamps, active keyboard hints (`[j/k/↑↓]`, `[v] expand`, `Alt+1/2`), and scrollbar thumbs (`Z8`).
- **Zone 9 — Body Ink** (`#c7ccd4` dark / `#2c2c2c` light): Cleared-zone prose, running hatch glyphs, and secondary tabular values (`Z9`).
- **Zone 10 — Primary Ink** (`#f0f2f5` dark / `#141414` light): Active headings, active tab labels, key metric values, and filled concurrency gauge cells (`Z10`).

### Automatic Terminal Theme Detection & Precedence (`src/tui/theme-detect.ts`)

Both the bare-`sprawl` Launcher (`ExposureLauncherTui`) and live dashboard (`ExposureRecordTui`) resolve appearance (`dark` vs `light`) in strict precedence order:

1. **Explicit override:** `--theme dark|light` CLI flag or `"theme": "dark" | "light"` in the per-project runtime config (`config.json` inside the gitignored `.sprawl` directory) or `~/.sprawl/config.json`, or live `Theme` toggle inside Launcher Configurator / `c` Settings overlay.
2. **Terminal color query & live scheme reports (`auto`):** Queries OSC 10/11 via `tui.queryTerminalColors({ timeoutMs, onLateReply })`, computing WCAG 2.1 relative luminance of `background` (or inverted `foreground` if `background` is absent) against `0.179`, and listens for DEC mode 2031 live theme-change reports (`parseTerminalColorSchemeReport` / `onTerminalColorSchemeChange`) to re-render cleanly in place.
3. **`COLORFGBG` fallback:** When OSC 11 times out or is unsupported, parses `COLORFGBG` (`bg >= 7 && bg !== 8` → `light`, else `dark`).
4. **Default:** Falls back to `dark` when undetermined (non-TTY, unsupported terminal, or timeout).

### Named Rules

**The Filtration-Only Accent Rule.** Never apply `FILTRATION` to passive chrome, static borders, or disabled controls; when an action becomes unavailable (for example, `x` Expand at `max_depth` or `max_agents`), strip `FILTRATION` immediately and render it in dim `Z7`.

**The Clear-Zone Prose Rule.** All readable prose in `#findings`, `#dead-ends`, channel threads, stream Markdown, final results, and overlays sits strictly on cleared neutral grounds (`Z3` or `Z4`); density hatching (`··`, `░░`, `▒▒`, `▓▓`, `╳╳`) halts at the 2-cell left gutter, top slot gauge, and compact conflict badges—never behind text.

**The Explicit Ink & Full-Bleed Ground Rule.** Every interactive text surface (`Editor`, `Input`, `SelectList`) passes an explicit foreground token (`Z10` or `Z9`) through `theme.paintLine(..., bgToken, fgToken)` (restoring foreground/background across SGR resets) so text remains high-contrast when the active TUI theme (`dark` or `light`) differs from the terminal emulator's default foreground/background. Scrollable panes fill short viewports to full height with their calibrated zone ground (`Z1`/`Z3`/`Z4`) so no unstyled terminal voids appear at the bottom of the screen.

## Typography

**Terminal Monospace Voice:** Fixed-cell terminal monospace (`ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`) where hierarchy comes from weight (bold vs normal), luminance stepping (`Z10` / `Z9` / `Z8` / `Z7`), tracked uppercase legends, strikethrough on pruned items, and strict right-aligned tabular columns rather than font-size scaling.

### Hierarchy

- **Heading** (bold, `Z10`, single-row): Brand title (`SPRAWL`), finding titles, active tab labels, and overlay headers.
- **Legend** (uppercase, `Z8`, spaced separators `·`): Pane headers (`AGENT TREE`, `STATUS · AGE`) and top metric labels (`ACTIVE`, `AGENTS`, `DEPTH`).
- **Body** (regular, `Z9`, capped at `PROSE_MAX_MEASURE = 72` columns): Markdown prose inside findings, dead ends, delivered answers, and channel messages.
- **Tabular** (right-aligned via `theme.alignLeftRight`, `Z9`/`Z10`): Active/agent/depth ratios (`4/6`, `9/20`, `2/3`), agent statuses, and elapsed ages (`42m 18s`).

## Layout

Built on `@earendil-works/pi-tui` `TuiAltScreen` with `setLayoutRoot(new VStack([...]))` and independent `ScrollView` regions—no global terminal scrollback mutation.

- **Vertical stack:** Top Zone Strip (`3` rows at `80×24` or larger, otherwise `1` row) → Conditional Urgency Band (`0` rows when idle, `1` row when a critical stall fires) → Adaptive Primary Workspace (`grow: 1`, `minSize: 5`) → Always-Visible Composer-First Dock (`3`–`6` rows on interactive runs, hidden in read-only inspect) → Bottom Action Rail / Inline Prune Confirm (`1` row).
- **Responsive breakpoints** (`src/tui/types.ts`):
  - **Wide (`>= 110` cols, `WIDE_BREAKPOINT`):** `HStack` mission control — left Lineage Tree (`~36%`, `38–56` cols) + 1-col `Z5` hairline divider (`│`) + right Tabbed Inspector (`grow: 1`, prose capped at `72` cols).
  - **Medium (`80–109` cols, `MEDIUM_BREAKPOINT`):** Compact split — `34`-col left tree (`compact = width <= 36`) + right inspector with condensed tab labels (`[1] Chat·2`, `[2] Find`, `[3] Dead`, `[4] Log`, and `[5] Res` when deliverable/terminal).
  - **Narrow (`< 80` cols, tested at `60` cols):** Single-pane view defaulting to `[1] Chat` on interactive runs (`[0] Tree` on read-only without Result) and flipping via `Alt+0–5` / Nav `0–5`: `[0] Tree` ↔ `[1] Chat` ↔ `[2] Find` ↔ `[3] Dead` ↔ `[4] Log` ↔ `[5] Res`, with Top Zone Strip, Conditional Urgency Band, and Composer-First Dock always pinned.

## Elevation & Depth

**Flat tonal cell layering — zero drop shadows.** Depth in an ANSI terminal is established strictly by stepping neutral zone fills (`Z0` base → `Z1` tree rail → `Z2` status/action chrome → `Z3` cleared reading field → `Z4` finding/overlay sheets) separated by 1-cell `Z5` hairline dividers (`─`, `│`). Overlays (`tui.showOverlay`) sit on `Z4` framed by a single hairline rule and `FILTRATION` header pill without fake ASCII drop shadows.

## Shapes

Sharp terminal-cell geometry (`0px` radius). Every structure uses clean 1-cell Unicode hairlines (`─`, `│`, `├─`, `╰─`, `▎`) rather than double-line or rounded decorative boxes.

**The Non-Color Hatch Rule.** Every agent and concurrency state is encoded by 2-cell geometric density in `HATCH_GLYPHS` (`src/tui/theme.ts`) so zero information is lost under `NO_COLOR`: `··` queued, `░░` sleeping parent/Lead, `▒▒` running agent, `▓▓` done/verified branch, and `╳╳` dead end/refuted/pruned.

**The Exposure Cadence Rule.** Implemented in `src/tui/exposure-cadence.ts`: purposeful motion replaces decorative spinners: while at least one non-stalled worker is `running` in an active (non-read-only, non-terminal) run, its 2-cell Lineage density gutter cycles on a calm ~400ms shutter cadence (`░▒` → `▒▓` → `▓▒` → `▒░`), freezing cleanly on `sleeping` (`░░`), `completed` (`▓▓`), `failed`/`pruned` (`╳╳`), or `queued` (`··`). Under reduced motion (`SPRAWL_REDUCED_MOTION=1` or `REDUCED_MOTION=1`) or static virtual-terminal snapshots, running workers fall back to static `▒▒` with no interval timer. The cadence timer is started strictly while running workers exist and cleared immediately when all agents settle, pause, terminate, or exit so idle CPU stays ~0%.

## Components

- **Top Zone Strip (`TopZoneStripComponent`)** shares the launcher masthead on `Z2`. At 80 columns and 24 rows or more, the 7×3 split S in regular `Z10` sits beside bold `SPRAWL` and the run ID or `LAUNCHER`. The same glyphs work with `NO_COLOR`. Right-aligned status can move beside the lower stroke when the center row fills. Smaller terminals use one text row. Shorten the run ID and optional usage details to keep `[INSPECT]`, the active slot count, `NEEDS INPUT` and `[CAP]` visible. Medium and wide layouts show `AGENTS` and elapsed time. Wide layouts add `DEPTH`.
- **Urgency Band (`UrgencyBandComponent`):** Zero-height when idle; renders a single-row `#22161d` (`GATE_BG`) band with inverted `STALLED` (`FILTRATION` bg, `Z0` bold text) pill, one-line summary, and right-aligned `[s] Steer · [x] Expand` (omitting `[x]` whenever `canExpandAgent` is false—at `[CAP]`, branch-factor budget exhaustion, `maxDepth`, or terminal run status—so disabled actions never carry `FILTRATION`). In read-only inspect mode (`state.readOnly`) or terminal run statuses, `FILTRATION` is stripped from both the left badge (neutral `Z5`) and right-side hint.
- **Lineage Tree (`LineageTreePane`):** Left `ScrollView` on `Z1` with uppercase `Z8` header (`AGENT TREE` / `STATUS · AGE`; compact `AGENTS` / `ST · AGE`) and clickable `MouseRegion` rows. Selected row sits on `Z5` with a left `▎` `FILTRATION` bar; active `running` agents pulse their 2-cell left density gutter on the ~400ms Exposure Cadence (`░▒` → `▒▓` → `▓▒` → `▒░`, falling back to static `▒▒` in reduced motion); pruned/failed rows render `╳╳` with dim `Z7` strikethrough; right gutter aligns status and age.
- **Tabbed Inspector (`InspectorPane`):** Right `VStack` pairing `InspectorTabBarComponent` (`[1] Chat` default landing tab for conversational runs, `[2] #findings`, `[3] #dead-ends`, `[4] Stream`, and `[5] Result` / `r` when a deliverable checkpoint is promoted or on terminal runs, with unread counts cleared on view and suppressed on initial completed/read-only runs + `FILTRATION` active underline) over `primary: true` `ScrollView`s on `Z3` with `Z8` scrollbar thumbs, `scrollToEndIndicator`, and built-in `Ctrl+Shift+F` search:
  - **Unified `[1] Chat` Timeline (`src/tui/chat-view.ts`, `src/tui/chat-story-beats.ts`):** Cleared-zone (`Z3`/`Z4`, `72ch` prose measure) continuous conversation with **Lead** `a0` topped by pinned `ChatHeaderStripComponent` (`CHAT · a0 [harness] · status` + clickable `[5] Result` / `[4] Stream`). Renders distinct _Exposure Record_ sheets: **Human turns** (`YOU → a0` / `YOU → @a2` with crisp `STEERED` / `QUEUED` badges and instantaneous mid-turn optimistic echo), **`a0` Replies** (`a0 [harness]` full rendered Markdown), **quiet clickable 1-line story-rail narrative beats** (`Z7`/`Z8` on cleared `Z3`, subordinate to `Z4` dialogue sheets, coalescing consecutive identical events) for only high-signal turning points (**Cohort** spawns, `#dead-ends` entries, **Falsifier** dispatches/verdicts, user-authored `/dead-end` & `/finding` whiteboard notes, `p`/`v`/`f` tree co-pilot controls, `Elite`/`Composed` milestones, and **Deliverable** promotions—clicking jumps straight to the referenced **Branch** or tab), and **`FILTRATION`-accented inline Deliverable cards** (full Markdown summary, promoted branch/patch/diff stats, OSC-8 clickable `SPRAWL_REPORT.md` link, and clickable `[5] Open in Result` shortcut) without interrupting composer focus.
  - **Pinned Context Strips & Live Activity Footers:** `StreamHeaderStripComponent` (`STREAM · <agent> [<harness>] · <STATUS>` + `[v] Compact / Verbose`) stays pinned above `[4] Stream` even under `follow: 'end'`. While the selected agent is `running` in an active run, `[4] Stream` pins a single-row `StreamActivityFooterComponent` on `Z2` (`▒ Thinking… · 14s` or `▓ Running <toolName> (<target>) · 11s`). In `[1] Chat`, a quiet inline status row renders at the bottom of the cleared `Z3` thread (`▒ a0 [pi] working · 18s · [4] Stream to watch live`) with clickable `[4] Stream` until settled.
  - **Harness-Style Stream View (`src/tui/stream-view.ts`):** Coalesces assistant prose into 72ch Markdown blocks on `Z3`, pairs `tool_call`/`tool_result` into `Z4` tool cards (`▸` running, `✓` done, `✕` error on `GATE_BG`), collapses JSON blobs and long outputs with discoverable `Z8` `[v] expand` hints toggled live by `[v]`, and renders system turn dividers and failed-agent banners.
  - **Dedicated Final Result View (`src/tui/result-view.ts`):** Available on Tab `[5] Result` as soon as **Lead** `a0` promotes a **Deliverable** checkpoint (auto-switching once per newly delivered initial or **Follow-up** **Deliverable** without overriding subsequent manual tab switches, and auto-focused on terminal/inspected runs), presenting `a0`'s full Markdown answer sheet (`FILTRATION_SHEET_BG` on live runs, neutral `Z4` on failed/read-only), Promotion/Diff/Report/Artifacts metadata, Key `#findings` digest, and pinned viewport-aware `ResultFooterStripComponent`.
- **Always-Visible Composer-First Dock (`src/tui/composer-dock.ts`):** Pinned directly above the bottom action rail on interactive runs (hidden in read-only `sprawl inspect`) with Composer-first keyboard focus (`Message a0…`):
  - Multi-line `@earendil-works/pi-tui` `Editor` bounded cleanly to `1`–`4` input rows on elevated `Z4` with explicit `Z10` ink (`Enter` sends, `Shift+Enter` / `Ctrl+J` inserts newline), framed by a left `▎` `FILTRATION` focus bar (`│` `Z6` when blurred in Nav mode) and closed by a `Z5` hairline on `Z2`.
  - **Recipient Targeting (`To: a0 ▾`, `@aN`, & Shared Whiteboard `/dead-end` / `/finding`):** Always defaults to `To: a0`—selecting a child in **Agent Tree** to inspect `[4] Stream` never hijacks the composer target. Clicking the `To: a0 ▾` pill cycles `a0` and active children, or typing `@a2 <message>` highlights `@a2` inline and addresses `a2` directly. Typing `/dead-end <text>` or `/finding <text>` posts a human-authored (`you`) whiteboard note directly into `[3] #dead-ends` (activating the cross-tree **Diversity Contract** repeat guard) or `[2] #findings`, immediately steering/waking `a0` and active **Branches**, and echoing a clickable story-rail beat in `[1] Chat`.
  - **Live Busy / Interrupt Strip & Focus Controls:** When `a0` is busy, the composer header shows the Exposure Cadence pulse + clickable `[Esc] Stop` (calls `orchestrator.interruptLead()` while keeping Composer focus) and clickable `[Esc×2] Stop all (N)` when children are active (or double-pressing `Esc` within 1s calls `orchestrator.stopAllActive()` cleanly while keeping chat open). When `a0` is idle, `Esc` blurs into Nav mode (`j/k`, `1–5`, `p`, `v`, `f`, `x`, `d`, `c`, `n`, `q`); `Tab` toggles Composer ↔ Nav; `i` / `Enter` / clicking the composer refocuses it; `Alt+1`..`Alt+5`, mouse clicks, `PageUp`/`PageDown`, `Ctrl+Shift+F`, and `Ctrl+C` work in both modes.
- **Action Rail & Inline Co-Pilot Confirmations (`src/tui/action-rail.ts`, `src/tui/prompts.ts`):** Single-row `Z2` footer adapting to focus mode and viewport width (`60`/`90`/`140` cols + `NO_COLOR`): in **Composer mode** displays `Alt+1-5 Tab · Tab Nav mode · ^⇧F Search · [Diff] · Config · Launcher` + right `^C Quit` (all clickable); in **Nav mode** displays `j/k Select · 1-5 Tab · [i] Type · [d Diff] · [p] Prune · [v] Challenge · [f] Favor · [x] Expand · [c] Config · [n] Launcher` + right `q Pause`.
  - **Prune-With-Reason (`p`):** Inline 1-row `GATE_BG` confirmation bar (`╳╳ Prune <id> [& <n> children]? │ ▸ reason (optional, #dead-ends)… [y] Yes [n/Esc] Cancel`) supporting instant 1-key confirmation (`Enter` or `y` when empty) and optional inline 1-line reason; confirming with a reason logs a human-authored `#dead-ends` hard-constraint entry (`you`) and echoes `You pruned <id> — "<reason>" (logged to #dead-ends)` in `[1] Chat` (empty reason echoes `You pruned <id>`).
  - **Challenge (`v`) & Favor (`f`) — Lead-Mediated Branch Steering:** Single-key and mouse-clickable non-modal controls on eligible non-**Lead** **Branches** that immediately echo a clickable beat in `[1] Chat` and wake/**Steer** `a0` with a high-priority directive (`v` requests an isolated cross-vendor **Falsifier** child targeting `challenge_agent_id`; `f` asks `a0` to prioritize, expand around, compose from, or `record_elite` for the branch). Strictly gated by the Filtration-Only Accent Rule: disabled (`Z7`, no `FILTRATION`, hotkey ignored) on `a0`, terminal/read-only runs, and pruned/failed/cancelled/**Falsifier** branches, with clean inline `Z2` status feedback when `v` hits an exhausted `max_agents` budget. While `[4] Stream` is visible, `v` continues toggling Compact/Verbose tool output and `Challenge` on the action rail is dimmed (`Z7`, no `FILTRATION`) and ignores clicks until leaving `[4] Stream`; on terminal runs, `f` continues focusing `[f] Follow up a0`.
  - Also renders inline 1-row `GATE_BG` confirmation for mid-run return to **Launcher** (`Pause current run and return to Launcher? [y] Yes [n/Esc] Cancel`). In read-only inspect mode, mutation verbs are replaced by neutral pane navigation, `READ-ONLY` badge, and `q/Esc Back`.
- **TUI Launcher, Harness Pool & Settings (`src/tui/launcher-app.ts`, `launcher-configurator.ts`, `resume-picker.ts`, `harness-pool-submenu.ts`, `settings-overlay.ts`):** Bare-`sprawl` Launcher pairs `[1] New Run` (multi-line `Editor` + 11-item `SettingsList` with ellipsis-fitted dynamic values, `j/k`/arrow navigation, `HarnessPoolSubmenu` model/thinking picker, automatic persistence of valid run config to the per-project runtime config (`config.json` inside the gitignored `.sprawl` directory)—or `~/.sprawl/config.json` when `Defaults scope` is switched to `user`—and global auto-persistence of `Theme` to `~/.sprawl/config.json`, plus a quiet `Z8` scope footer and subtle `Saved` / `Not saved` status feedback with no `Ctrl+S` XON/XOFF trap) with `[2] Recent Runs` (`SelectList` with full-width `Z5` highlight, explicit `Z9`/`Z10` ink, `Enter` resume/inspect, `i` inspect, and `[f]` inline `FOLLOW UP → a0` on completed/failed runs), keeping `Alt+1/2` visible across `60`/`90`/`140` cols. In-run `c` Settings overlay supports `j/k`/arrows, live guardrail updates, instant `Theme` switching auto-saved globally to `~/.sprawl/config.json` with resolved appearance feedback (`auto (light|dark)` / `dark` / `light`), and non-`Ctrl+S` `[s] Save Defaults` persistence for project/user guardrails.

## Do's and Don'ts

### Do:

- **Do** pre-cache both dark (`EXPOSURE_DARK_RAW_TOKENS`) and light (`EXPOSURE_LIGHT_RAW_TOKENS`) tokens via `createExposureTheme` and degrade cleanly across truecolor, 256-color, and `NO_COLOR`.
- **Do** pair every color cue with a `HATCH_GLYPHS` symbol or explicit text tag (`[CAP]`, `╳╳`) so `NO_COLOR` stays 100% operable.
- **Do** cap prose at `PROSE_MAX_MEASURE` (`72` columns) on cleared `Z3`/`Z4` surfaces and align numeric metrics cleanly via `theme.alignLeftRight`.
- **Do** test every TUI component deterministically with `render(width)` and `VirtualTerminal` across `60`, `90`, and `140` columns plus `NO_COLOR`.
- **Do** prefer inline docked controls (`ComposerDockComponent`, 1-row prune confirm) over overlays; reserve `tui.showOverlay` strictly for explicit settings inspection (`c`).

### Don't:

- **Don't** emit full-screen `\x1b[2J` wipes or frame every pane in heavy box-drawing borders (`┌─┐│└─┘`).
- **Don't** apply `FILTRATION` (`oklch(62% 0.21 350)`) to decorative chrome, inactive tabs, or disabled hotkeys.
- **Don't** place density hatching (`░`, `▒`, `▓`, `╳`) behind readable prose or stream text.
- **Don't** introduce rainbow ANSI status colors outside `Z0`–`Z10` + `FILTRATION` / `GATE_BG` / `FILTRATION_SHEET_BG`.
- **Don't** dump raw streaming agent stdout onto the default landing view; keep execution streams on-demand in Tab 4.
