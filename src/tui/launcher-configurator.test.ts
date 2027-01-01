import {
  colorToRgb,
  CURSOR_MARKER,
  stripTerminalSequences,
  TuiAltScreen,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { DEFAULT_RUN_CONFIG, type ConfigFile, type ConfigScope } from '@/config/index'
import { RunConfiguratorPane } from './launcher-configurator'
import { createLauncherDraft } from './launcher-types'
import { createExposureTheme } from './theme'
import { VirtualTerminal } from './virtual-terminal'

function makeDraft() {
  return createLauncherDraft({
    merged: {
      branchFactor: DEFAULT_RUN_CONFIG.branchFactor,
      maxDepth: DEFAULT_RUN_CONFIG.maxDepth,
      maxAgents: DEFAULT_RUN_CONFIG.maxAgents,
      maxConcurrent: DEFAULT_RUN_CONFIG.maxConcurrent,
      workspaceMode: 'auto',
      theme: 'auto',
      sandbox: false,
      headless: false,
      profiles: {
        agy: { name: 'agy', harness: 'agy' },
        pi: { name: 'pi', harness: 'pi' },
      },
    },
    detectedHarnesses: ['agy', 'pi'],
    availableProfiles: {
      agy: { name: 'agy', harness: 'agy' },
      pi: { name: 'pi', harness: 'pi' },
    },
    activePoolNames: ['agy', 'pi'],
    sources: {},
    defaultScope: 'project',
  })
}

describe('RunConfiguratorPane', () => {
  it('renders cleanly across 60, 90, 140 cols and NO_COLOR with IME CURSOR_MARKER in Editor', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
      const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
      const theme = createExposureTheme({ color })
      const pane = new RunConfiguratorPane(tui, makeDraft(), theme, {
        onLaunch: () => {},
        onSaveDefaults: () => '/tmp/.sprawl/config.json',
      })
      pane.focused = true

      for (const width of [60, 90, 140]) {
        const lines = pane.render(width)
        const joined = lines.join('\n')
        expect(joined).toContain(CURSOR_MARKER)
        const plain = stripTerminalSequences(joined)
        expect(plain).toContain('PROBLEM PROMPT')
        expect(plain).toContain('RUN CONFIGURATION')
        expect(plain).toContain('Max Branch (-n)')
        expect(plain).toContain('Max depth')
        expect(plain).toContain('Workspace mode')
        expect(plain).not.toContain('Lead Framing')
        expect(plain).not.toContain('Verify mode')
        expect(plain).not.toContain('Critic profile')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }
    }
  })

  it('supports editing prompt, cycling settings, surfacing shared-mode caution, validating errors, saving defaults, and launching', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor' })
    const launched: Array<{
      prompt: string
      workspaceMode?: string
      branchFactor?: number
      maxDepth?: number
    }> = []
    const saved: Array<{ scope: ConfigScope; config: ConfigFile }> = []

    const pane = new RunConfiguratorPane(tui, makeDraft(), theme, {
      onLaunch: (payload) => {
        launched.push({
          prompt: payload.prompt,
          ...(payload.overrides.workspaceMode !== undefined
            ? { workspaceMode: payload.overrides.workspaceMode }
            : {}),
          ...(payload.overrides.branchFactor !== undefined
            ? { branchFactor: payload.overrides.branchFactor }
            : {}),
          ...(payload.overrides.maxDepth !== undefined
            ? { maxDepth: payload.overrides.maxDepth }
            : {}),
        })
      },
      onSaveDefaults: (config, scope) => {
        saved.push({ scope, config })
        return `/tmp/project/.sprawl/config.json`
      },
    })
    pane.focused = true

    // Attempt launch with empty prompt -> inline validation error
    pane.handleInput('\u0012') // Ctrl+R
    expect(launched).toHaveLength(0)
    expect(pane.getErrors()[0]).toContain('Problem prompt is required')

    // Type a problem prompt into Editor
    for (const ch of 'Optimize bloom filter lookup') {
      pane.handleInput(ch)
    }
    expect(pane.getDraft().prompt).toBe('Optimize bloom filter lookup')

    // Switch focus to SettingsList via Tab
    pane.handleInput('\t')
    expect(pane.getFocusZone()).toBe('settings')

    // Edit Max Branch (-n) submenu (index 0): Enter -> type 4 -> Enter
    pane.handleInput('\r')
    pane.handleInput('\u0015')
    pane.handleInput('4')
    pane.handleInput('\r')
    expect(pane.getDraft().branchFactor).toBe(4)

    // Move down to Max depth (index 1: down x1) and cycle 3 -> 4
    const initialDepth = pane.getDraft().maxDepth
    pane.handleInput('\u001b[B')
    pane.handleInput(' ')
    expect(pane.getDraft().maxDepth).not.toBe(initialDepth)
    const updatedDepth = pane.getDraft().maxDepth

    // Move down to Workspace mode (index 5: down x4) and cycle auto -> worktree -> shared
    for (let i = 0; i < 4; i += 1) {
      pane.handleInput('\u001b[B')
    }
    pane.handleInput(' ') // worktree
    pane.handleInput(' ') // shared
    expect(pane.getDraft().workspaceMode).toBe('shared')
    const sharedRendered = stripTerminalSequences(pane.render(140).join('\n'))
    expect(sharedRendered).toContain('CAUTION')
    expect(sharedRendered).toContain('Shared workspace mode')

    // Auto-saved valid run config without needing Ctrl+S
    const latestSaved = saved[saved.length - 1]
    expect(latestSaved?.scope).toBe('project')
    expect(latestSaved?.config.branchFactor).toBe(4)
    expect(latestSaved?.config.maxDepth).toBe(updatedDepth)
    expect(latestSaved?.config.workspaceMode).toBe('shared')
    expect(latestSaved?.config.theme).toBeUndefined()
    expect(pane.getStatusNotice()).toBe('Saved · .sprawl/config.json')

    // Ctrl+R launches run cleanly (and ensures latest valid config is persisted before launch)
    const savesBeforeLaunch = saved.length
    pane.handleInput('\u0012')
    expect(saved.length).toBeGreaterThanOrEqual(savesBeforeLaunch + 1)
    expect(launched).toEqual([
      {
        prompt: 'Optimize bloom filter lookup',
        workspaceMode: 'shared',
        branchFactor: 4,
        maxDepth: updatedDepth,
      },
    ])
  })

  it('applies FILTRATION to Editor border and SettingsList cursor/value only for the active focus zone', () => {
    const terminal = new VirtualTerminal({ columns: 90, rows: 36 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor' })
    const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const pane = new RunConfiguratorPane(tui, makeDraft(), theme, {
      onLaunch: () => {},
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })

    // Unfocused: neither Editor top border nor SettingsList rows may paint FILTRATION
    const unfocusedLines = pane.render(90)
    expect(stripTerminalSequences(unfocusedLines[1] ?? '')).toMatch(/^─+$/)
    expect(unfocusedLines[1]).not.toContain(filtrationRgb)
    const unfocusedSettingsLines = unfocusedLines.slice(pane.getStackedSettingsStartRow())
    for (const line of unfocusedSettingsLines) {
      expect(line).not.toContain(filtrationRgb)
    }

    // Focused on prompt zone: Editor top border uses FILTRATION, unfocused SettingsList rows stay neutral
    pane.focused = true
    const promptFocusedLines = pane.render(90)
    expect(promptFocusedLines[1]).toContain(filtrationRgb)
    const promptZoneSettingsLines = promptFocusedLines.slice(pane.getStackedSettingsStartRow())
    for (const line of promptZoneSettingsLines) {
      expect(line).not.toContain(filtrationRgb)
    }

    // Tab moves focus to settings zone: Editor border drops FILTRATION; selected SettingsList row gains FILTRATION
    pane.handleInput('\t')
    expect(pane.getFocusZone()).toBe('settings')
    const settingsFocusedLines = pane.render(90)
    expect(settingsFocusedLines[1]).not.toContain(filtrationRgb)
    const selectedSettingsRow = settingsFocusedLines
      .slice(pane.getStackedSettingsStartRow())
      .find((line) => stripTerminalSequences(line).includes('Max Branch (-n)'))
    expect(selectedSettingsRow).toBeDefined()
    expect(selectedSettingsRow).toContain(filtrationRgb)
  })

  it('handles Kitty keyboard protocol Space (\\x1b[32u) on SettingsList value rows and submenus', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor' })
    const pane = new RunConfiguratorPane(tui, makeDraft(), theme, {
      onLaunch: () => {},
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    pane.focused = true
    pane.handleInput('\t') // focus settings

    // Index 0 (Branch factor) has a submenu: Kitty Space opens it
    pane.handleInput('\u001b[32u')
    expect(pane.hasActiveSubmenu()).toBe(true)
    pane.handleInput('\u001b') // close submenu
    expect(pane.hasActiveSubmenu()).toBe(false)

    // Move down to Sandbox (index 4: down x4) and cycle off -> on via Kitty Space
    for (let i = 0; i < 4; i += 1) {
      pane.handleInput('\u001b[B')
    }
    expect(pane.getDraft().sandbox).toBe(false)
    pane.handleInput('\u001b[32u')
    expect(pane.getDraft().sandbox).toBe(true)
  })

  it('wraps shared workspace caution and long saved notice cleanly at 60/90/140 cols, updates Launch key label by focus zone, and routes mouse clicks', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor' })
    const pane = new RunConfiguratorPane(tui, { ...makeDraft(), workspaceMode: 'shared' }, theme, {
      onLaunch: () => {},
      onSaveDefaults: () => '/Users/builder/deeply-nested-repository/.sprawl/config.json',
    })
    pane.focused = true

    // Empty prompt shows concise guidance copy; shared caution wraps completely without clipping "(no git worktrees)"
    for (const width of [60, 90, 140]) {
      const lines = pane.render(width)
      const leftColumnPlain = lines
        .map((line) => {
          const stripped = stripTerminalSequences(line)
          return width >= 110 ? (stripped.split('│')[0] ?? stripped) : stripped
        })
        .join(' ')
        .replace(/\s+/g, ' ')
      expect(leftColumnPlain).toContain(
        'Describe the problem, constraints, and acceptance criteria.',
      )
      expect(leftColumnPlain).toContain(
        'Shared workspace mode edits files directly in the working directory (no git worktrees).',
      )
      const fullPlain = stripTerminalSequences(lines.join('\n'))
      expect(fullPlain).not.toContain('ctrl+c to cancel')
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }

    // Type prompt -> guidance hides, Launch shows "Enter / ^R" when prompt focused and "^R" only when settings focused
    pane.setPromptText('Fix lock contention')
    const promptFocusedPlain = stripTerminalSequences(pane.render(140).join('\n'))
    expect(promptFocusedPlain).not.toContain('Describe the problem, constraints')
    expect(promptFocusedPlain).toContain('Enter / ^R')
    expect(promptFocusedPlain).not.toContain('^S Save Defaults')
    expect(promptFocusedPlain).toContain(
      'Theme → ~/.sprawl/config.json · Run config → .sprawl/config.json',
    )

    // Triggering a setting change auto-saves and shows subtle Saved notice cleanly at 60 cols
    pane.attemptSaveDefaults()
    const savedAt60 = pane
      .render(60)
      .map((line) => stripTerminalSequences(line).trim())
      .join('')
    expect(savedAt60).toContain('Saved · .sprawl/config.json')
    expect(savedAt60).toContain('Theme → ~/.sprawl · Run → .sprawl')

    // press / drag / release must be ignored so native terminal drag-to-select stays intact
    pane.render(140)
    expect(
      pane.handleMouse({
        type: 'press',
        button: 'left',
        x: 80,
        y: 2,
        screenX: 80,
        screenY: 5,
        width: 140,
        height: 30,
        shift: false,
        alt: false,
        ctrl: false,
        clickCount: 1,
      }),
    ).toBeUndefined()
    expect(
      pane.handleMouse({
        type: 'drag',
        button: 'left',
        x: 85,
        y: 2,
        screenX: 85,
        screenY: 5,
        width: 140,
        height: 30,
        shift: false,
        alt: false,
        ctrl: false,
      }),
    ).toBeUndefined()
    expect(pane.getFocusZone()).toBe('prompt')

    // Mouse click in right settings column (wide 140) on row y=2 (index 0: Branch factor) switches focus without stealing TuiAltScreen focus
    const clickSettings = pane.handleMouse({
      type: 'click',
      button: 'left',
      x: 80,
      y: 2,
      screenX: 80,
      screenY: 5,
      width: 140,
      height: 30,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    })
    expect(clickSettings?.handled).toBe(true)
    expect(clickSettings?.focus).toBeUndefined()
    expect(clickSettings?.capture).toBeUndefined()
    expect(pane.getFocusZone()).toBe('settings')
    expect(pane.hasActiveSubmenu()).toBe(true)
    const settingsFocusedPlain = stripTerminalSequences(pane.render(140).join('\n'))
    expect(settingsFocusedPlain).not.toContain('Enter / ^R')
    expect(settingsFocusedPlain).toContain('^R')

    // Clicking the prompt column while a submenu is open dismisses the submenu cleanly (no ghost-submenu trap)
    const clickPrompt = pane.handleMouse({
      type: 'click',
      button: 'left',
      x: 10,
      y: 2,
      screenX: 10,
      screenY: 5,
      width: 140,
      height: 30,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    })
    expect(clickPrompt?.handled).toBe(true)
    expect(clickPrompt?.focus).toBeUndefined()
    expect(clickPrompt?.capture).toBeUndefined()
    expect(pane.getFocusZone()).toBe('prompt')
    expect(pane.hasActiveSubmenu()).toBe(false)

    // Wide-mode click on prompt editor narrows event.width to leftWidth (60 at container width 140) and never steals focus
    const clickPromptCursor = pane.handleMouse({
      type: 'click',
      button: 'left',
      x: 5,
      y: 2,
      screenX: 5,
      screenY: 5,
      width: 140,
      height: 30,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    })
    expect(clickPromptCursor?.handled).toBe(true)
    expect(clickPromptCursor?.focus).toBeUndefined()
  })

  it('disables Launch and Save Defaults, strips FILTRATION, and notifies onStateChanged while inline or harness-pool submenus are open', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor' })
    const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    let stateChanges = 0
    let launchCalls = 0
    let saveCalls = 0
    const pane = new RunConfiguratorPane(tui, makeDraft(), theme, {
      onLaunch: () => {
        launchCalls += 1
      },
      onSaveDefaults: () => {
        saveCalls += 1
        return '/tmp/.sprawl/config.json'
      },
      onStateChanged: () => {
        stateChanges += 1
      },
    })
    pane.focused = true
    pane.setPromptText('Investigate deadlock')
    pane.handleInput('\t') // focus settings
    expect(pane.canLaunch()).toBe(true)
    expect(pane.canSaveDefaults()).toBe(true)

    const getPromptActionCell = (): string => {
      const lines = pane.render(140)
      const actionLine = lines.find((line) => stripTerminalSequences(line).includes('Launch Run'))
      expect(actionLine).toBeDefined()
      return (actionLine ?? '').split('│')[0] ?? ''
    }

    // Submenu closed: prompt-column action row uses FILTRATION on both Launch and Save
    expect(getPromptActionCell()).toContain(filtrationRgb)
    expect(stripTerminalSequences(pane.render(140).join('\n'))).toContain('[Tab] Switch pane')

    // 1. Open inline submenu (Branch factor, index 0)
    const changesBeforeInline = stateChanges
    pane.handleInput('\r')
    expect(pane.hasActiveSubmenu()).toBe(true)
    expect(pane.canLaunch()).toBe(false)
    expect(pane.canSaveDefaults()).toBe(false)
    expect(stateChanges).toBeGreaterThan(changesBeforeInline)
    expect(getPromptActionCell()).not.toContain(filtrationRgb)
    expect(stripTerminalSequences(pane.render(140).join('\n'))).toContain('[Esc] Back')

    // Ctrl+R and Ctrl+S must be inert while submenu is open
    pane.handleInput('\u0012')
    pane.handleInput('\u0013')
    expect(launchCalls).toBe(0)
    expect(saveCalls).toBe(0)

    // Close inline submenu -> restores Launch/Save availability and notifies onStateChanged
    const changesBeforeInlineClose = stateChanges
    pane.handleInput('\u001b')
    expect(pane.hasActiveSubmenu()).toBe(false)
    expect(pane.canLaunch()).toBe(true)
    expect(pane.canSaveDefaults()).toBe(true)
    expect(stateChanges).toBeGreaterThan(changesBeforeInlineClose)
    expect(getPromptActionCell()).toContain(filtrationRgb)

    // 2. Open Harness pool submenu (index 6: down x6)
    for (let i = 0; i < 6; i += 1) {
      pane.handleInput('\u001b[B')
    }
    const changesBeforePool = stateChanges
    pane.handleInput('\r')
    expect(pane.hasActiveSubmenu()).toBe(true)
    expect(pane.canLaunch()).toBe(false)
    expect(pane.canSaveDefaults()).toBe(false)
    expect(stateChanges).toBeGreaterThan(changesBeforePool)
    expect(getPromptActionCell()).not.toContain(filtrationRgb)

    // Close Harness pool submenu -> restores Launch/Save availability and notifies onStateChanged
    const changesBeforePoolClose = stateChanges
    pane.handleInput('\u001b')
    expect(pane.hasActiveSubmenu()).toBe(false)
    expect(pane.canLaunch()).toBe(true)
    expect(pane.canSaveDefaults()).toBe(true)
    expect(stateChanges).toBeGreaterThan(changesBeforePoolClose)
    expect(getPromptActionCell()).toContain(filtrationRgb)
  })

  it('displays inline model + thinking in Launcher Harness Pool, picks discovered models, adds second agy profile, and saves defaults', async () => {
    for (const color of ['truecolor', 'none'] as const) {
      const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
      const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
      const theme = createExposureTheme({ color })
      const saved: Array<{ scope: ConfigScope; config: ConfigFile }> = []

      const initial = makeDraft()
      const pane = new RunConfiguratorPane(
        tui,
        {
          ...initial,
          profiles: {
            agy: { name: 'agy', harness: 'agy', model: 'gemini-4-neon-high', effort: 'medium' },
            pi: { name: 'pi', harness: 'pi' },
          },
        },
        theme,
        {
          discoverModels: async (harness) =>
            harness === 'agy'
              ? [
                  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
                  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
                ]
              : [],
          onLaunch: () => {},
          onSaveDefaults: (config, scope) => {
            saved.push({ scope, config })
            return '/tmp/.sprawl/config.json'
          },
        },
      )
      pane.focused = true

      // Launcher Harness pool row shows inline model + thinking summary at 60/90/140 cols
      for (const width of [60, 90, 140]) {
        const lines = pane.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('Harness pool')
        expect(plain).toContain('agy (gemini-4-neon-high')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Open Harness pool submenu (Tab -> down x6 -> Enter)
      pane.handleInput('\t')
      for (let i = 0; i < 6; i += 1) {
        pane.handleInput('\u001b[B')
      }
      pane.handleInput('\r')
      expect(pane.hasActiveSubmenu()).toBe(true)

      // Add a second agy profile ('agy-opus'): 'a' -> type 'agy-opus' -> Enter
      pane.handleInput('a')
      for (const ch of 'agy-opus') {
        pane.handleInput(ch)
      }
      pane.handleInput('\r')

      // Configure 'agy-opus': 'e' -> await discovery -> Enter (Model Picker) -> filter 'opus' -> Enter
      pane.handleInput('e')
      await Promise.resolve()
      await Promise.resolve()
      pane.handleInput('\r')
      for (const ch of 'opus') {
        pane.handleInput(ch)
      }
      pane.handleInput('\r')

      // Cycle Thinking to 'high' (default -> none -> low -> medium -> high = 4x Space)
      pane.handleInput('\t')
      for (let i = 0; i < 4; i += 1) {
        pane.handleInput(' ')
      }

      // Esc back to pool list -> Esc closes submenu back to Launcher
      pane.handleInput('\u001b')
      pane.handleInput('\u001b')
      expect(pane.hasActiveSubmenu()).toBe(false)

      // Draft now holds both agy profiles and activePool includes agy-opus, and already auto-saved on submenu close!
      expect(pane.getDraft().profiles['agy-opus']).toEqual({
        name: 'agy-opus',
        harness: 'agy',
        model: 'claude-opus-5-5-high',
        effort: 'high',
      })
      expect(pane.getDraft().activePool).toEqual(['agy', 'pi', 'agy-opus'])

      expect(saved).toHaveLength(1)
      expect(saved[0]?.config.defaultPool).toEqual(['agy', 'pi', 'agy-opus'])
      expect(saved[0]?.config.profiles?.['agy']).toEqual({
        harness: 'agy',
        model: 'gemini-4-neon-high',
        effort: 'medium',
      })
      expect(saved[0]?.config.profiles?.['agy-opus']).toEqual({
        harness: 'agy',
        model: 'claude-opus-5-5-high',
        effort: 'high',
      })
    }
  })

  it('supports j/k navigation in Settings zone, fits long Harness pool values with ellipsis, paints Editor text with Z10 ink in Light theme, and fills viewport rows via getMinRows', () => {
    const term = new VirtualTerminal({ columns: 140, rows: 32 })
    const tui = new TuiAltScreen(term, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const lightZ10 = colorToRgb(theme.colors.Z10)
    const lightZ10Fg = `\u001b[38;2;${String(lightZ10.r)};${String(lightZ10.g)};${String(lightZ10.b)}m`

    const pane = new RunConfiguratorPane(
      tui,
      {
        ...makeDraft(),
        prompt: 'Optimize distributed WAL checkpoints',
        profiles: {
          agy: {
            name: 'agy',
            harness: 'agy',
            model: 'gemini-4-neon-super-long-model-name',
            effort: 'high',
          },
          claude: {
            name: 'claude',
            harness: 'claude',
            model: 'claude-sonnet-4-5-extended-thinking',
            effort: 'medium',
          },
        },
        activePool: ['agy', 'claude'],
      },
      theme,
      {
        onLaunch: () => {},
        onSaveDefaults: () => '/tmp/.sprawl/config.json',
        getMinRows: () => 28,
      },
    )
    pane.focused = true

    // Editor text in Light theme carries explicit Z10 foreground ANSI (never unstyled terminal-default white)
    const wideLines = pane.render(140)
    expect(wideLines.length).toBeGreaterThanOrEqual(28)
    const promptRow = wideLines.find((line) =>
      stripTerminalSequences(line).includes('Optimize distributed'),
    )
    expect(promptRow).toBeDefined()
    expect(promptRow).toContain(lightZ10Fg)

    // Long Harness pool value truncates cleanly with ellipsis across 60/90/140 without mid-paren hard chop
    for (const width of [60, 90, 140]) {
      const lines = pane.render(width)
      const poolLine = lines.find((line) => stripTerminalSequences(line).includes('Harness pool'))
      expect(poolLine).toBeDefined()
      expect(stripTerminalSequences(poolLine ?? '')).toContain('…')
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }

    // Tab into Settings and navigate with 'j'/'k' (Max depth is index 1 -> Space cycles value)
    pane.handleInput('\t')
    expect(pane.getFocusZone()).toBe('settings')
    const beforeDepth = pane.getDraft().maxDepth
    pane.handleInput('j')
    pane.handleInput(' ')
    expect(pane.getDraft().maxDepth).not.toBe(beforeDepth)
    pane.handleInput('k')
    pane.handleInput('j')
    pane.handleInput(' ')
    expect(pane.getDraft().maxDepth).not.toBe(beforeDepth)
  })

  it('auto-persists theme globally without calling onSaveDefaults, respects Defaults scope user switch, and surfaces I/O save errors cleanly', () => {
    const terminal = new VirtualTerminal({ columns: 140, rows: 36 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor' })
    const runSaves: Array<{ scope: ConfigScope; config: ConfigFile }> = []
    const themeSaves: string[] = []
    let failRunSave = false
    let failThemeSave = false

    const pane = new RunConfiguratorPane(tui, makeDraft(), theme, {
      onLaunch: () => {},
      onSaveDefaults: (config, scope) => {
        if (failRunSave) {
          throw new Error('disk full')
        }
        runSaves.push({ scope, config })
        return scope === 'user' ? '/home/user/.sprawl/config.json' : '/project/.sprawl/config.json'
      },
      onPersistTheme: (nextTheme) => {
        if (failThemeSave) {
          throw new Error('EACCES permission denied')
        }
        themeSaves.push(nextTheme)
        return '/home/user/.sprawl/config.json'
      },
    })
    pane.focused = true
    pane.handleInput('\t') // focus settings

    // Opening and closing Harness pool submenu (index 6) without changes must NOT trigger an unnecessary write
    for (let i = 0; i < 6; i += 1) {
      pane.handleInput('\u001b[B')
    }
    pane.handleInput('\r')
    pane.handleInput('\u001b')
    expect(runSaves).toHaveLength(0)

    // Move down to Defaults scope (index 9: down x3) and toggle to user -> auto-saves run config to user scope
    for (let i = 0; i < 3; i += 1) {
      pane.handleInput('\u001b[B')
    }
    pane.handleInput(' ')
    expect(pane.getDraft().saveScope).toBe('user')
    expect(runSaves).toHaveLength(1)
    expect(runSaves[0]?.scope).toBe('user')
    expect(runSaves[0]?.config.theme).toBeUndefined()
    expect(pane.getStatusNotice()).toBe('Saved · ~/.sprawl/config.json')
    expect(stripTerminalSequences(pane.render(140).join('\n'))).toContain(
      'Theme & Run config → ~/.sprawl/config.json',
    )

    // Move down to Theme (index 10) and toggle auto -> dark -> calls ONLY onPersistTheme (never onSaveDefaults)
    pane.handleInput('\u001b[B')
    pane.handleInput(' ')
    expect(themeSaves).toEqual(['dark'])
    expect(runSaves).toHaveLength(1)
    expect(pane.getStatusNotice()).toBe('Saved · Theme → ~/.sprawl/config.json')

    // I/O errors surface inline via getErrors() without throwing
    failThemeSave = true
    pane.handleInput(' ') // dark -> light
    expect(pane.getErrors()[0]).toContain('Failed to save theme: EACCES permission denied')

    failRunSave = true
    pane.handleInput('\u001b[A') // back to Defaults scope
    pane.handleInput(' ') // user -> project
    expect(pane.getErrors()[0]).toContain('Failed to save config: disk full')
  })

  it('bounds settings wheel forwarding to rendered SettingsList rows so save-scope footer wheel events bubble to parent ScrollView', () => {
    const terminal = new VirtualTerminal({ columns: 60, rows: 30 })
    const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false })
    const theme = createExposureTheme({ color: 'truecolor' })
    const pane = new RunConfiguratorPane(tui, makeDraft(), theme, {
      onLaunch: () => {},
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
    })
    pane.focused = true

    const lines = pane.render(60)
    const settingsStart = pane.getStackedSettingsStartRow()
    expect(settingsStart).toBeGreaterThan(0)
    const footerRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('Theme → ~/.sprawl'),
    )
    expect(footerRow).toBeGreaterThan(settingsStart + 2)

    const makeWheel = (y: number) => ({
      type: 'wheel' as const,
      button: 'none' as const,
      wheelDelta: 1,
      x: 10,
      y,
      screenX: 10,
      screenY: y,
      width: 60,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    })

    // Inside rendered SettingsList rows -> handled by SettingsList
    expect(pane.handleMouse(makeWheel(settingsStart + 2))?.handled).toBe(true)
    // On save-scope divider (footerRow - 1), save-scope footer (footerRow), and below -> undefined (bubbles to ScrollView)
    expect(pane.handleMouse(makeWheel(footerRow - 1))).toBeUndefined()
    expect(pane.handleMouse(makeWheel(footerRow))).toBeUndefined()
    expect(pane.handleMouse(makeWheel(footerRow + 1))).toBeUndefined()
  })
})
