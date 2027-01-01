import {
  colorToRgb,
  CURSOR_MARKER,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { type LiveGuardrailUpdate, SettingsOverlayComponent } from './settings-overlay'
import { createExposureTheme } from './theme'
import type { ExposureState } from './types'

function createState(): ExposureState {
  return {
    runId: 'run-live-1',
    mode: 'repo',
    status: 'running',
    branchFactor: 3,
    activeSlots: 2,
    maxConcurrent: 6,
    totalNodes: 5,
    maxAgents: 20,
    currentDepth: 1,
    maxDepth: 3,
    elapsedLabel: '04m 12s',
    agents: [],
    channelMessages: [],
    findings: [],
    deadEnds: [],
    streamEntries: [],
    settings: {
      workspaceMode: 'worktree',
      sandbox: true,
      maxTimeMs: 3_600_000,
      maxCost: 25,
      activePoolNames: ['agy', 'pi'],
      defaultSaveScope: 'project',
    },
  }
}

describe('SettingsOverlayComponent', () => {
  it('renders active config and runtime guardrails cleanly at 60, 90, 140 cols and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const overlay = new SettingsOverlayComponent(createState(), theme, {
        onClose: () => {},
      })

      for (const width of [60, 90, 140]) {
        const lines = overlay.render(width)
        expect(lines.length).toBeGreaterThan(5)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('SETTINGS')
        expect(plain).toContain('run-live-1')
        expect(plain).toContain('Max concurrent')
        expect(plain).toContain('Max agents')
        expect(plain).toContain('Max time')
        expect(plain).toContain('Max cost (USD)')
        // Sharp 0px Exposure Record Z4 sheet with Z5 hairlines (no rounded corners or FILTRATION borders)
        expect(plain).not.toContain('╭')
        expect(plain).not.toContain('╮')
        expect(plain).not.toContain('╰')
        expect(plain).not.toContain('╯')
        if (color === 'truecolor') {
          const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
          const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
          expect(lines[0]).not.toContain(filtrationRgb)
          expect(lines[lines.length - 1]).not.toContain(filtrationRgb)
          // Header SETTINGS pill DOES use FILTRATION
          expect(lines[1]).toContain(filtrationRgb)
        }
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }
    }
  })

  it('edits live guardrails via submenus, saves defaults via [s], and closes cleanly on Esc', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const updates: LiveGuardrailUpdate[] = []
    const saves: Array<{ scope: string; maxConcurrent: number; maxAgents: number }> = []
    let closed = 0

    const overlay = new SettingsOverlayComponent(createState(), theme, {
      onUpdateGuardrails: (patch) => {
        updates.push(patch)
      },
      onSaveDefaults: (scope, guardrails) => {
        saves.push({
          scope,
          maxConcurrent: guardrails.maxConcurrent,
          maxAgents: guardrails.maxAgents,
        })
        return `/tmp/project/.sprawl/config.json`
      },
      onClose: () => {
        closed += 1
      },
    })
    overlay.focused = true

    // Open Max concurrent submenu (index 0) via Enter
    overlay.handleInput('\r')
    const subLines = overlay.render(80)
    expect(subLines.join('\n')).toContain(CURSOR_MARKER)
    expect(stripTerminalSequences(subLines.join('\n'))).toContain('Max concurrent slots')

    // Change 6 -> 8 and confirm
    overlay.handleInput('\u0015')
    overlay.handleInput('8')
    overlay.handleInput('\r')
    expect(updates).toEqual([{ maxConcurrent: 8 }])

    // Move down to Max time (index 2: down, down), open submenu, clear with "none"
    overlay.handleInput('\u001b[B')
    overlay.handleInput('\u001b[B')
    overlay.handleInput('\r')
    overlay.handleInput('\u0015')
    for (const ch of 'none') {
      overlay.handleInput(ch)
    }
    overlay.handleInput('\r')
    expect(updates[1]).toEqual({ maxTimeMs: null })

    // Move down to Defaults scope (index 4: down, down) and toggle to user
    overlay.handleInput('\u001b[B')
    overlay.handleInput('\u001b[B')
    overlay.handleInput(' ')
    expect(overlay.getSaveScope()).toBe('user')

    // [s] saves defaults (non-Ctrl+S, avoiding XON/XOFF terminal freeze traps)
    overlay.handleInput('s')
    expect(saves).toEqual([{ scope: 'user', maxConcurrent: 8, maxAgents: 20 }])
    expect(overlay.getStatusNotice()).toContain('Saved defaults')

    // Esc closes overlay
    overlay.handleInput('\u001b')
    expect(closed).toBe(1)
  })

  it('gates SettingsList FILTRATION on focus and supports Kitty Space (\\x1b[32u)', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const overlay = new SettingsOverlayComponent(createState(), theme, {
      onClose: () => {},
    })

    // Unfocused: selected SettingsList row (Max concurrent) must not paint FILTRATION
    const unfocusedRow = overlay
      .render(90)
      .find((line) => stripTerminalSequences(line).includes('Max concurrent'))
    expect(unfocusedRow).toBeDefined()
    expect(unfocusedRow).not.toContain(filtrationRgb)

    // Focused: selected SettingsList row paints FILTRATION
    overlay.focused = true
    const focusedRow = overlay
      .render(90)
      .find((line) => stripTerminalSequences(line).includes('Max concurrent'))
    expect(focusedRow).toBeDefined()
    expect(focusedRow).toContain(filtrationRgb)

    // Kitty Space opens submenu on index 0 (Max concurrent), Esc returns to list
    overlay.handleInput('\u001b[32u')
    expect(stripTerminalSequences(overlay.render(80).join('\n'))).toContain('Max concurrent slots')
    overlay.handleInput('\u001b')

    // Move down to Defaults scope (index 4: down x4) and toggle project -> user via Kitty Space
    for (let i = 0; i < 4; i += 1) {
      overlay.handleInput('\u001b[B')
    }
    expect(overlay.getSaveScope()).toBe('project')
    overlay.handleInput('\u001b[32u')
    expect(overlay.getSaveScope()).toBe('user')
  })

  it('syncs live state updates, uses truthful Esc Close hint, keeps Defaults scope untruncated, and protects submenu + statusNotice on short maxHeight', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const overlay = new SettingsOverlayComponent(
      createState(),
      theme,
      {
        onSaveDefaults: () => '/Users/builder/very-long-workspace-directory/.sprawl/config.json',
        onClose: () => {},
      },
      () => 14,
    )
    overlay.focused = true

    const initialLines = overlay.render(54)
    expect(initialLines.length).toBeLessThanOrEqual(14)
    const initialPlain = stripTerminalSequences(initialLines.join('\n'))
    expect(initialPlain).toContain('project (.sprawl)')
    expect(initialPlain).not.toContain('ctrl+c to cancel')
    for (const line of initialLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(54)
    }

    // Live state sync reflects updated guardrails immediately
    overlay.setState({ ...createState(), maxConcurrent: 10, maxAgents: 40 })
    const syncedPlain = stripTerminalSequences(overlay.render(54).join('\n'))
    expect(syncedPlain).toContain('Max concurrent')
    expect(syncedPlain).toContain('10')
    expect(syncedPlain).toContain('40')

    // [s] Save Defaults sticky status notice wraps and remains visible even at tight maxHeight = 14
    overlay.handleInput('s')
    const savedLines = overlay.render(54)
    expect(savedLines.length).toBeLessThanOrEqual(14)
    const unwrappedBody = savedLines
      .map((line) =>
        stripTerminalSequences(line)
          .replace(/^│\s?|\s?│$/g, '')
          .trim(),
      )
      .join('')
    expect(unwrappedBody).toContain('Saved defaults')
    expect(unwrappedBody).toContain('.sprawl/config.json')

    // Opening submenu under short maxHeight prioritizes submenu input/presets/hint
    overlay.handleInput('\r')
    const subLines = overlay.render(54)
    expect(subLines.length).toBeLessThanOrEqual(14)
    const subPlain = stripTerminalSequences(subLines.join('\n'))
    expect(subPlain).toContain('Max concurrent slots')
    expect(subPlain).toContain('[Enter] Apply')
  })

  it('caps statusNotice prose wrapping to PROSE_MAX_MEASURE (72 cols) at wide widths', () => {
    const theme = createExposureTheme({ color: 'none' })
    const longPath =
      '/Users/builder/workspace/very-deeply-nested-project/organization/sprawl-runtime/.sprawl/config.json'
    const overlay = new SettingsOverlayComponent(createState(), theme, {
      onSaveDefaults: () => longPath,
      onClose: () => {},
    })
    overlay.focused = true
    overlay.handleInput('s') // [s] Save Defaults -> statusNotice > 100 chars

    const wideLines = overlay.render(120)
    const noticeRows = wideLines
      .map((line) => line.replace(/^│\s?|\s?│$/g, '').trimEnd())
      .filter((content) => content.includes('Saved defaults') || content.includes('.sprawl/config'))
    expect(noticeRows.length).toBeGreaterThanOrEqual(2)
    for (const row of noticeRows) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(72)
    }
  })

  it('drops FILTRATION from disabled [s] Save Defaults and updates footer hint while a submenu is active', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const { r, g, b } = colorToRgb(theme.colors.FILTRATION)
      const filtrationRgb = `${String(r)};${String(g)};${String(b)}`
      let saveCalls = 0

      const overlay = new SettingsOverlayComponent(createState(), theme, {
        onSaveDefaults: () => {
          saveCalls += 1
          return '/tmp/.sprawl/config.json'
        },
        onClose: () => {},
      })
      overlay.focused = true

      for (const width of [60, 90, 140]) {
        const listLines = overlay.render(width)
        const listFooter = listLines[listLines.length - 2] ?? ''
        const listFooterPlain = stripTerminalSequences(listFooter)
        expect(listFooterPlain).toContain(color === 'none' ? '[s]' : 's Save Defaults')
        expect(listFooterPlain).toContain('Save Defaults')
        expect(listFooterPlain).not.toContain('^S')
        expect(listFooterPlain).toContain('[Enter] Edit · [Esc] Close')
        if (color === 'truecolor') {
          expect(listFooter).toContain(filtrationRgb)
        } else {
          expect(listFooter).not.toContain('\u001b[')
        }
      }

      // Open Max concurrent submenu -> 's' types into input rather than saving, footer drops FILTRATION
      overlay.handleInput('\r')
      overlay.handleInput('s')
      expect(saveCalls).toBe(0)

      for (const width of [60, 90, 140]) {
        const subLines = overlay.render(width)
        const subFooter = subLines[subLines.length - 2] ?? ''
        const subFooterPlain = stripTerminalSequences(subFooter)
        expect(subFooterPlain).toContain('Save Defaults')
        expect(subFooterPlain).toContain('[Enter] Apply · [Esc] Back')
        expect(subFooterPlain).not.toContain('[Esc] Close')
        expect(subFooter).not.toContain(filtrationRgb)
        for (const line of subLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Close submenu via Esc -> footer restores FILTRATION on ^S and [Enter] Edit · [Esc] Close
      overlay.handleInput('\u001b')
      const restoredLines = overlay.render(90)
      const restoredFooter = restoredLines[restoredLines.length - 2] ?? ''
      expect(stripTerminalSequences(restoredFooter)).toContain('[Enter] Edit · [Esc] Close')
      if (color === 'truecolor') {
        expect(restoredFooter).toContain(filtrationRgb)
      }
    }
  })

  it('exposes Theme setting (auto/dark/light), auto-persists globally via onPersistTheme, surfaces write errors, and omits theme from [s] Save Defaults', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'dark' })
    const themeChanges: string[] = []
    const persistedThemes: string[] = []
    const savedThemes: Array<string | undefined> = []
    let failThemePersist = false

    const overlay = new SettingsOverlayComponent(createState(), theme, {
      initialTheme: 'auto',
      onThemeChange: (next) => {
        themeChanges.push(next)
        if (next === 'light' || next === 'dark') {
          theme.setAppearance(next)
        }
      },
      onPersistTheme: (next) => {
        if (failThemePersist) {
          throw new Error('read-only fs')
        }
        persistedThemes.push(next)
        return '/home/user/.sprawl/config.json'
      },
      onSaveDefaults: (_scope, guardrails) => {
        savedThemes.push(guardrails.theme)
        return '/tmp/.sprawl/config.json'
      },
      onClose: () => {},
    })
    overlay.focused = true

    // Initial render includes Theme item with auto value
    const initialPlain = stripTerminalSequences(overlay.render(90).join('\n'))
    expect(initialPlain).toContain('Theme')
    expect(overlay.getThemeMode()).toBe('auto')

    // Move down 5 times to Theme row (index 5) and cycle auto -> dark -> light
    for (let i = 0; i < 5; i += 1) {
      overlay.handleInput('\u001b[B')
    }
    overlay.handleInput(' ') // dark
    expect(overlay.getThemeMode()).toBe('dark')
    expect(overlay.getStatusNotice()).toBe('Theme set to dark · saved → ~/.sprawl/config.json')
    overlay.handleInput(' ') // light
    expect(overlay.getThemeMode()).toBe('light')
    expect(theme.appearance).toBe('light')
    expect(themeChanges).toEqual(['dark', 'light'])
    expect(persistedThemes).toEqual(['dark', 'light'])

    // [s] Save Defaults saves guardrails without polluting project defaults with theme
    overlay.handleInput('s')
    expect(savedThemes).toEqual([undefined])

    // Write failure on theme persist surfaces cleanly in statusNotice without crashing
    failThemePersist = true
    overlay.handleInput(' ') // light -> auto
    expect(overlay.getStatusNotice()).toContain('save failed: read-only fs')
  })

  it('supports j/k navigation in Settings list, preserves j/k typing in submenus, and reports resolved appearance for auto theme', () => {
    const theme = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const overlay = new SettingsOverlayComponent(createState(), theme, {
      initialTheme: 'dark',
      onThemeChange: (next) => {
        if (next === 'dark') {
          theme.setAppearance('dark')
        } else {
          theme.setAppearance('light')
        }
      },
      onSaveDefaults: () => '/tmp/.sprawl/config.json',
      onClose: () => {},
    })
    overlay.focused = true

    // Navigate down 5 rows using 'j' to Theme (index 5), then up/down with 'k'/'j'
    for (let i = 0; i < 5; i += 1) {
      overlay.handleInput('j')
    }
    overlay.handleInput('k')
    overlay.handleInput('j')
    // Cycle dark -> light -> auto
    overlay.handleInput(' ')
    expect(overlay.getThemeMode()).toBe('light')
    expect(overlay.getStatusNotice()).toBe('Theme set to light.')
    overlay.handleInput(' ')
    expect(overlay.getThemeMode()).toBe('auto')
    expect(overlay.getStatusNotice()).toBe('Theme set to auto (light).')

    // Footer shows j/k hint on wide overlays and stays within width across 60/90/140
    expect(stripTerminalSequences(overlay.render(90).join('\n'))).toContain('[j/k/↑↓] Move')
    for (const width of [50, 60, 90, 140]) {
      for (const line of overlay.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }

    // Move back up to Max time (index 2) via 'k' x3, open submenu, and ensure 'j'/'k' type into input rather than navigating list
    overlay.handleInput('k')
    overlay.handleInput('k')
    overlay.handleInput('k')
    overlay.handleInput('\r')
    overlay.handleInput('j')
    expect(stripTerminalSequences(overlay.render(90).join('\n'))).toContain('j')
  })

  it('renders 50-col SettingsOverlayComponent (60-col terminal, maxHeight 24) without mid-token hint truncation in dark, light, and NO_COLOR', () => {
    const modes = [
      { color: 'truecolor' as const, appearance: 'dark' as const },
      { color: 'truecolor' as const, appearance: 'light' as const },
      { color: 'none' as const, appearance: 'dark' as const },
    ]

    for (const mode of modes) {
      const theme = createExposureTheme(mode)
      const overlay = new SettingsOverlayComponent(
        createState(),
        theme,
        {
          onSaveDefaults: () => '/tmp/.sprawl/config.json',
          onClose: () => {},
        },
        () => 24,
      )
      overlay.focused = true

      const lines = overlay.render(50)
      expect(lines.length).toBeLessThanOrEqual(24)
      const plainLines = lines.map(stripTerminalSequences)
      const plainAll = plainLines.join('\n')

      // SettingsList hint fits inside 46-col inner width with zero mid-token truncation (no "[E..." chop)
      expect(plainAll).toContain('[j/k/↑↓] Move · [Enter/Space] Change')
      expect(plainAll).not.toContain('...')
      expect(plainAll).not.toContain('[E…')
      // Sticky footer keeps Save Defaults and [Enter] Edit · [Esc] Close intact
      const footerPlain = plainLines[plainLines.length - 2] ?? ''
      expect(footerPlain).toContain('Save Defaults')
      expect(footerPlain).toContain('[Enter] Edit · [Esc] Close')
      expect(footerPlain).not.toContain('…')

      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(50)
        if (mode.color === 'none') {
          expect(line).not.toContain('\u001b[')
        }
      }

      // Opening an inline submenu at 50 cols / maxHeight 24 also stays free of mid-token truncation
      overlay.handleInput('\r')
      const subLines = overlay.render(50)
      expect(subLines.length).toBeLessThanOrEqual(24)
      const subPlain = subLines.map(stripTerminalSequences).join('\n')
      expect(subPlain).toContain('[Tab/↑↓] Preset · [Enter] Apply · [Esc] Back')
      expect(subPlain).not.toContain('...')
      for (const line of subLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(50)
        if (mode.color === 'none') {
          expect(line).not.toContain('\u001b[')
        }
      }
    }
  })

  it('forwards wheel scroll and left-click to SettingsList rows, InlineValueEditorSubmenu chips/actions, Save Defaults, and Close without capture', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const patches: Array<Record<string, unknown>> = []
    let saved = 0
    let closed = 0
    const themes: string[] = []
    const overlay = new SettingsOverlayComponent(
      createState(),
      theme,
      {
        initialTheme: 'dark',
        onUpdateGuardrails: (patch) => {
          patches.push({ ...patch })
        },
        onThemeChange: (mode) => themes.push(mode),
        onSaveDefaults: () => {
          saved += 1
          return '.sprawl/config.json'
        },
        onClose: () => {
          closed += 1
        },
      },
      () => 26,
    )
    overlay.focused = true

    let lines = overlay.render(74)
    const themeRow = lines.findIndex((line) => stripTerminalSequences(line).includes('Theme'))
    const maxConcRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('Max concurrent'),
    )
    expect(themeRow).toBeGreaterThan(maxConcRow)

    // press/drag ignored
    expect(overlay.handleMouse(makeOverlayMouse(10, themeRow, { type: 'press' }))).toBeUndefined()
    expect(overlay.handleMouse(makeOverlayMouse(10, themeRow, { type: 'drag' }))).toBeUndefined()

    // Wheel scroll moves selection without stealing focus or capturing
    const wheelRes = overlay.handleMouse(
      makeOverlayMouse(10, maxConcRow, { type: 'wheel', wheelDelta: 1 }),
    )
    expect(wheelRes?.handled).toBe(true)
    expect(wheelRes?.capture).toBeUndefined()

    // Left-click Theme row cycles dark -> light
    const clickTheme = overlay.handleMouse(makeOverlayMouse(10, themeRow))
    expect(clickTheme?.handled).toBe(true)
    expect(clickTheme?.capture).toBeUndefined()
    expect(themes).toEqual(['light'])

    // Left-click Max concurrent row opens inline value editor submenu
    expect(overlay.handleMouse(makeOverlayMouse(10, maxConcRow))?.handled).toBe(true)
    lines = overlay.render(74)
    const presetRow = lines.findIndex((line) => stripTerminalSequences(line).includes('Presets:'))
    expect(presetRow).toBeGreaterThan(0)
    const chip12Col = stripTerminalSequences(lines[presetRow] ?? '').indexOf('12')
    expect(overlay.handleMouse(makeOverlayMouse(chip12Col, presetRow))?.handled).toBe(true)
    const applyRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('[Enter] Apply'),
    )
    const applyCol = stripTerminalSequences(lines[applyRow] ?? '').indexOf('[Enter] Apply')
    expect(overlay.handleMouse(makeOverlayMouse(applyCol + 2, applyRow))?.handled).toBe(true)
    expect(patches).toEqual([{ maxConcurrent: 12 }])

    // Click s Save Defaults in overlay footer
    lines = overlay.render(74)
    const footerRow = lines.length - 2
    const saveCol = stripTerminalSequences(lines[footerRow] ?? '').indexOf('Save Defaults')
    expect(overlay.handleMouse(makeOverlayMouse(saveCol, footerRow))?.handled).toBe(true)
    expect(saved).toBe(1)

    // Click [Esc] Close in overlay footer
    lines = overlay.render(74)
    const closeRow = lines.length - 2
    const closeCol = stripTerminalSequences(lines[closeRow] ?? '').indexOf('[Esc] Close')
    expect(overlay.handleMouse(makeOverlayMouse(closeCol + 2, closeRow))?.handled).toBe(true)
    expect(closed).toBe(1)
  })
})

function makeOverlayMouse(
  x: number,
  y: number,
  extra: { type?: 'click' | 'press' | 'drag' | 'wheel'; wheelDelta?: number } = {},
) {
  return {
    type: extra.type ?? ('click' as const),
    button: extra.type === 'wheel' ? ('none' as const) : ('left' as const),
    x,
    y,
    screenX: x,
    screenY: y,
    width: 74,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
    ...(extra.wheelDelta !== undefined ? { wheelDelta: extra.wheelDelta } : {}),
  }
}
