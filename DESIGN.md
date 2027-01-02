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

<!-- impeccable:design-map -->

Name: sprawl
World: operate-b-exposure-record-zone-sheets
Colors: primary: filtration oklch(62% 0.21 350); neutral: zone-0 #101113; primary: gate-bg #22161d; primary: filtration-sheet-bg #252229; neutral: zone-1 #141619; neutral: zone-2 #181a1d (+8 more in the sidecar)
Fonts: ui-monospace (heading, legend, body, tabular)
Type sizes: heading 14px, legend 12px, body 14px, tabular 13px
Spacing: cell-x 1ch, gutter-hatch 2ch, pane-pad 1ch, prose-measure 72ch
Radius: none 0px
North Star: "Exposure Record"
Rules:

- The Filtration-Only Accent Rule. Never apply `FILTRATION` to passive chrome, static borders, or disabled controls; when an action becomes unavailable (for example, `x` Expand at `max_depth` or `max_agents`), strip `FILTRATION` immediately and render it in dim `Z7`.
- The Clear-Zone Prose Rule. All readable prose in `#findings`, `#dead-ends`, channel threads, stream Markdown, final results, and overlays sits strictly on cleared neutral grounds (`Z3` or `Z4`); density hatching (`··`, `░░`, `▒▒`, `▓▓`, `╳╳`) halts at the 2...
- The Explicit Ink & Full-Bleed Ground Rule. Every interactive text surface (`Editor`, `Input`, `SelectList`) passes an explicit foreground token (`Z10` or `Z9`) through `theme.paintLine(..., bgToken, fgToken)` (restoring foreground/background across SGR resets) so text remain...
- The Non-Color Hatch Rule. Every agent and concurrency state is encoded by 2-cell geometric density in `HATCH_GLYPHS` (`src/tui/theme.ts`) so zero information is lost under `NO_COLOR`: `··` queued, `░░` sleeping parent/Lead, `▒▒` running agent, `▓▓` done/verified...
- (+1 more)
  Don't:
- Don't emit full-screen `\x1b[2J` wipes or frame every pane in heavy box-drawing borders (`┌─┐│└─┘`).
- Don't apply `FILTRATION` (`oklch(62% 0.21 350)`) to decorative chrome, inactive tabs, or disabled hotkeys.
- Don't place density hatching (`░`, `▒`, `▓`, `╳`) behind readable prose or stream text.
- Don't introduce rainbow ANSI status colors outside `Z0`–`Z10` + `FILTRATION` / `GATE_BG` / `FILTRATION_SHEET_BG`.
- Don't dump raw streaming agent stdout onto the default landing view; keep execution streams on-demand in Tab 4.
  Components (9): Urgency Band (`UrgencyBandComponent`), Agent Tree (`LineageTreePane`), Tabbed Inspector (`InspectorPane` with `[1] Chat` `ChatTimelineView` quiet story-rail beats, `/dead-end` & `/finding` whiteboard notes, and auto-switch to `[5] Result`), Composer-First Dock (`ComposerDockComponent`), Top Zone Strip, Agent Tree Rows, Harness-Style Stream View, Dedicated Result View, Action Rail & Co-Pilot Controls (`p` Prune-with-reason, `v` Challenge, `f` Favor)
  Map: src/tui/theme.ts
  Map: src/tui/theme-detect.ts
  Map: src/tui/types.ts
  Map: src/tui/exposure-cadence.ts
  Map: src/tui/composer-dock.ts
  Map: src/tui/chat-view.ts
  Map: src/tui/chat-story-beats.ts
  Map: src/tui/stream-view.ts
  Map: src/tui/result-view.ts
  Map: src/tui/prompts.ts
  Map: src/tui/action-rail.ts
  Map: src/tui/launcher-app.ts
  Full: .impeccable/design-full.md (read a section when you need its detail)
