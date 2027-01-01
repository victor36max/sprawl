import {
  colorToRgb,
  CURSOR_MARKER,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  createExposureEditorTheme,
  createExposureSelectTheme,
  createExposureSettingsTheme,
  InlineValueEditorSubmenu,
  normalizeSettingsListInput,
} from './settings-submenus'
import { createExposureTheme } from './theme'

function rgbSequence(
  theme: ReturnType<typeof createExposureTheme>,
  token: 'FILTRATION' | 'Z5',
): string {
  const { r, g, b } = colorToRgb(theme.colors[token])
  return `${String(r)};${String(g)};${String(b)}`
}

describe('settings-submenus', () => {
  it('provides Exposure Record themes for SettingsList, SelectList, and dynamic Editor focus border', () => {
    const colorTheme = createExposureTheme({ color: 'truecolor' })
    const noColorTheme = createExposureTheme({ color: 'none' })
    const filtrationRgb = rgbSequence(colorTheme, 'FILTRATION')
    const z5Rgb = rgbSequence(colorTheme, 'Z5')

    const settingsTheme = createExposureSettingsTheme(colorTheme)
    expect(stripTerminalSequences(settingsTheme.cursor)).toBe('▎ ')
    expect(stripTerminalSequences(settingsTheme.label('Max depth', true))).toBe('Max depth')
    expect(stripTerminalSequences(settingsTheme.value('3', false))).toBe('3')
    expect(settingsTheme.cursor).toContain(filtrationRgb)
    expect(settingsTheme.value('3', true)).toContain(filtrationRgb)

    let settingsActive = false
    const dynamicSettingsTheme = createExposureSettingsTheme(colorTheme, () => settingsActive)
    expect(stripTerminalSequences(dynamicSettingsTheme.cursor)).toBe('▎ ')
    expect(dynamicSettingsTheme.cursor).not.toContain(filtrationRgb)
    expect(dynamicSettingsTheme.value('3', true)).not.toContain(filtrationRgb)

    settingsActive = true
    expect(dynamicSettingsTheme.cursor).toContain(filtrationRgb)
    expect(dynamicSettingsTheme.value('3', true)).toContain(filtrationRgb)

    const noColorSettings = createExposureSettingsTheme(noColorTheme)
    expect(noColorSettings.cursor).toBe('> ')

    let selectActive = false
    const dynamicSelectTheme = createExposureSelectTheme(colorTheme, () => selectActive)
    expect(dynamicSelectTheme.selectedText('→ run-1')).not.toContain(filtrationRgb)
    selectActive = true
    expect(stripTerminalSequences(dynamicSelectTheme.selectedText('run-1'))).toBe('run-1')
    expect(stripTerminalSequences(dynamicSelectTheme.selectedText('→ run-1'))).toBe('▎ run-1')
    expect(dynamicSelectTheme.selectedText('→ run-1')).toContain(filtrationRgb)

    const noColorSelect = createExposureSelectTheme(noColorTheme)
    expect(noColorSelect.selectedText('→ run-1')).toBe('> run-1')

    // SettingsList hint normalizes pi-tui's misleading "escape/ctrl+c to cancel" copy
    const customSettingsTheme = createExposureSettingsTheme(colorTheme, true, {
      cancelHint: '[Esc] Close',
    })
    const normalizedHint = stripTerminalSequences(
      customSettingsTheme.hint('  enter/space to change · escape/ctrl+c to cancel'),
    )
    expect(normalizedHint).toContain('[Enter/Space] Change · [Esc] Close')
    expect(normalizedHint).not.toContain('ctrl+c')

    // Empty cancelHint omits redundant Esc legend to fit compact 46-col inner widths cleanly
    const compactSettingsTheme = createExposureSettingsTheme(colorTheme, true, {
      cancelHint: '',
    })
    const compactHint = stripTerminalSequences(
      compactSettingsTheme.hint('  enter/space to change · escape/ctrl+c to cancel'),
    )
    expect(compactHint).toBe('  [j/k/↑↓] Move · [Enter/Space] Change')
    expect(visibleWidth(compactHint)).toBeLessThanOrEqual(46)

    // normalizeSettingsListInput maps j/k and Kitty Space cleanly while passing other keys through
    expect(normalizeSettingsListInput('j')).toBe('\u001b[B')
    expect(normalizeSettingsListInput('k')).toBe('\u001b[A')
    expect(normalizeSettingsListInput('\u001b[32u')).toBe(' ')
    expect(normalizeSettingsListInput('\r')).toBe('\r')

    let active = false
    const dynamicEditorTheme = createExposureEditorTheme(colorTheme, () => active)
    expect(stripTerminalSequences(dynamicEditorTheme.borderColor('─'))).toBe('─')
    expect(dynamicEditorTheme.borderColor('─')).toContain(z5Rgb)
    expect(dynamicEditorTheme.borderColor('─')).not.toContain(filtrationRgb)

    active = true
    expect(dynamicEditorTheme.borderColor('─')).toContain(filtrationRgb)
  })

  it('cycles presets, validates custom values, enforces FILTRATION-only focus, and maintains truecolor/NO_COLOR parity in InlineValueEditorSubmenu', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const filtrationRgb = rgbSequence(theme, 'FILTRATION')
      const confirmed: string[] = []
      let cancelled = 0

      const editor = new InlineValueEditorSubmenu({
        title: 'Branch factor (-n)',
        subtitle: 'Cohort size per recursive expansion.',
        initialValue: '3',
        presets: ['2', '3', '4', '5'],
        theme,
        validate: (raw) => (/^[1-9]\d*$/.test(raw) ? undefined : 'Must be an integer >= 1'),
        onConfirm: (val) => confirmed.push(val),
        onCancel: () => {
          cancelled += 1
        },
      })

      if (color === 'truecolor') {
        const unfocusedLines = editor.render(90)
        for (const line of unfocusedLines) {
          expect(line).not.toContain(filtrationRgb)
        }
      }

      editor.focused = true
      expect(editor.focused).toBe(true)

      for (const width of [60, 90, 140]) {
        const lines = editor.render(width)
        expect(lines.join('\n')).toContain(CURSOR_MARKER)
        if (color === 'truecolor') {
          expect(lines[0]).not.toContain(filtrationRgb)
          const inputRow = lines.find((line) => stripTerminalSequences(line).includes('▸'))
          expect(inputRow).toBeDefined()
          expect(inputRow).toContain(filtrationRgb)
        }
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      editor.handleInput('\t')
      expect(editor.getValue()).toBe('4')

      editor.handleInput('\u0015')
      editor.handleInput('0')
      editor.handleInput('\r')
      expect(editor.getError()).toContain('integer >= 1')
      expect(confirmed).toEqual([])

      editor.handleInput('\u0015')
      editor.handleInput('7')
      editor.handleInput('\r')
      expect(confirmed).toEqual(['7'])

      editor.handleInput('\u001b')
      expect(cancelled).toBe(1)
    }
  })

  it('renders explicit [none] chip for empty-string presets and distinguishes active vs inactive chips under NO_COLOR', () => {
    const theme = createExposureTheme({ color: 'none' })
    const editor = new InlineValueEditorSubmenu({
      title: 'Max time (--max-time)',
      subtitle: 'Optional duration or empty for no limit.',
      initialValue: '',
      presets: ['', '15m', '30m', '1h', '2h'],
      theme,
      onConfirm: () => {},
      onCancel: () => {},
    })
    editor.focused = true

    for (const width of [52, 60, 90, 140]) {
      const lines = editor.render(width)
      const presetLine = lines.find((line) => line.includes('Presets:'))
      expect(presetLine).toBeDefined()
      expect(presetLine).toContain('Presets: [none] 15m 30m 1h 2h')
      expect(presetLine).not.toContain('[]')
      expect(presetLine).not.toContain('[15m]')
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).not.toContain('\u001b[')
      }
    }

    editor.handleInput('\t')
    const afterTabLine = editor.render(90).find((line) => line.includes('Presets:'))
    expect(afterTabLine).toContain('Presets: none [15m] 30m 1h 2h')
    expect(afterTabLine).not.toContain('[none]')

    editor.handleInput('\u0015')
    for (const ch of '45m') {
      editor.handleInput(ch)
    }
    const customLine = editor.render(90).find((line) => line.includes('Presets:'))
    expect(customLine).toContain('Presets: none 15m 30m 1h 2h')
    expect(customLine).not.toContain('[')
  })

  it('handles left-click on preset chips, input row, Confirm, and Cancel across color and NO_COLOR without capture', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const confirmed: string[] = []
      let cancelled = 0
      const editor = new InlineValueEditorSubmenu({
        title: 'Max time',
        subtitle: 'Select duration.',
        initialValue: '30m',
        presets: ['none', '15m', '30m', '1h', '2h'],
        theme,
        onConfirm: (value) => confirmed.push(value),
        onCancel: () => {
          cancelled += 1
        },
      })
      editor.focused = true

      const lines = editor.render(90)
      const presetRow = lines.findIndex((line) => stripTerminalSequences(line).includes('Presets:'))
      const presetPlain = stripTerminalSequences(lines[presetRow] ?? '')
      const chip1hCol = presetPlain.indexOf('1h')
      expect(chip1hCol).toBeGreaterThan(0)

      // press and drag are ignored
      expect(editor.handleMouse(makeSubmenuMouse(chip1hCol, presetRow, 'press'))).toBeUndefined()
      expect(editor.handleMouse(makeSubmenuMouse(chip1hCol, presetRow, 'drag'))).toBeUndefined()

      // Left-click preset chip "1h" updates value
      const chipRes = editor.handleMouse(makeSubmenuMouse(chip1hCol, presetRow))
      expect(chipRes?.handled).toBe(true)
      expect(chipRes?.capture).toBeUndefined()
      expect(editor.getValue()).toBe('1h')

      // Click input row positions cursor cleanly
      const inputRow = lines.findIndex((line) => stripTerminalSequences(line).includes('▸'))
      expect(editor.handleMouse(makeSubmenuMouse(8, inputRow))?.handled).toBe(true)

      // Click [Enter] Apply confirms
      const hintRow = lines.length - 1
      const hintPlain = stripTerminalSequences(lines[hintRow] ?? '')
      expect(
        editor.handleMouse(makeSubmenuMouse(hintPlain.indexOf('[Enter] Apply') + 2, hintRow))
          ?.handled,
      ).toBe(true)
      expect(confirmed).toEqual(['1h'])

      // Click [Esc] Back cancels
      expect(
        editor.handleMouse(makeSubmenuMouse(hintPlain.indexOf('[Esc] Back') + 2, hintRow))?.handled,
      ).toBe(true)
      expect(cancelled).toBe(1)
    }
  })
})

function makeSubmenuMouse(x: number, y: number, type: 'click' | 'press' | 'drag' = 'click') {
  return {
    type,
    button: 'left' as const,
    x,
    y,
    screenX: x,
    screenY: y,
    width: 90,
    height: 12,
    shift: false,
    alt: false,
    ctrl: false,
  }
}
