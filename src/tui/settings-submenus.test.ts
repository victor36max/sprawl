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
  HarnessPoolSubmenu,
  InlineValueEditorSubmenu,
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

    const selectTheme = createExposureSelectTheme(colorTheme)
    expect(stripTerminalSequences(selectTheme.selectedText('run-1'))).toBe('run-1')
    expect(stripTerminalSequences(selectTheme.selectedText('→ run-1'))).toBe('▎ run-1')
    expect(selectTheme.selectedText('→ run-1')).toContain(filtrationRgb)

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

      // Unfocused: must not paint FILTRATION on static title, preset chips, or unfocused input row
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
          // Static title row never uses FILTRATION; active input row does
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

      // Tab cycles preset 3 -> 4
      editor.handleInput('\t')
      expect(editor.getValue()).toBe('4')

      // Clear and enter invalid input -> stays open with inline error
      editor.handleInput('\u0015') // Ctrl+U clear line
      editor.handleInput('0')
      editor.handleInput('\r')
      expect(editor.getError()).toContain('integer >= 1')
      expect(confirmed).toEqual([])

      // Replace with custom numeric value 7 and confirm
      editor.handleInput('\u0015')
      editor.handleInput('7')
      editor.handleInput('\r')
      expect(confirmed).toEqual(['7'])

      // Escape cancels
      editor.handleInput('\u001b')
      expect(cancelled).toBe(1)
    }
  })

  it('toggles profiles via legacy and Kitty Space, enforces FILTRATION-only focus, and maintains truecolor/NO_COLOR parity in HarnessPoolSubmenu', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const filtrationRgb = rgbSequence(theme, 'FILTRATION')
      const doneResults: Array<{ activePool: readonly string[]; model?: string; effort?: string }> =
        []

      const submenu = new HarnessPoolSubmenu({
        profiles: {
          'agy-pro': { name: 'agy-pro', harness: 'agy', effort: 'medium' },
          pi: { name: 'pi', harness: 'pi' },
        },
        activePool: ['agy-pro', 'pi'],
        detectedHarnesses: ['agy', 'pi'],
        theme,
        onDone: (res) => {
          doneResults.push({
            activePool: res.activePool,
            ...(res.profiles['agy-pro']?.model !== undefined
              ? { model: res.profiles['agy-pro'].model }
              : {}),
            ...(res.profiles['agy-pro']?.effort !== undefined
              ? { effort: res.profiles['agy-pro'].effort }
              : {}),
          })
        },
      })

      // Unfocused: zero FILTRATION across passive header, active counter, checkboxes, and cursor
      if (color === 'truecolor') {
        const unfocusedLines = submenu.render(90)
        for (const line of unfocusedLines) {
          expect(line).not.toContain(filtrationRgb)
        }
      }

      submenu.focused = true

      for (const width of [60, 90, 140]) {
        const lines = submenu.render(width)
        if (color === 'truecolor') {
          // Header and passive active counter must not use FILTRATION
          expect(lines[0]).not.toContain(filtrationRgb)
          // Selected row (agy-pro) carries FILTRATION on its left focus marker
          const selectedRow = lines.find((line) => stripTerminalSequences(line).includes('agy-pro'))
          expect(selectedRow).toBeDefined()
          expect(selectedRow).toContain(filtrationRgb)
          // Unselected active checkbox row (pi [x]) must NOT carry FILTRATION
          const unselectedActiveRow = lines.find((line) =>
            stripTerminalSequences(line).includes('[x] pi'),
          )
          expect(unselectedActiveRow).toBeDefined()
          expect(unselectedActiveRow).not.toContain(filtrationRgb)
        }
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Kitty keyboard protocol Space (\x1b[32u) toggles selected profile off -> 1 remaining
      submenu.handleInput('\u001b[32u')
      expect(submenu.getActivePool()).toEqual(['pi'])

      // Kitty Space toggles it back on -> 2 active
      submenu.handleInput('\u001b[32u')
      expect(submenu.getActivePool()).toEqual(['pi', 'agy-pro'])

      // Legacy space toggles off again, then moving to 'pi' verifies >= 1 active profile guard
      submenu.handleInput(' ')
      expect(submenu.getActivePool()).toEqual(['pi'])
      // Move to 'pi' row (ordered: agy-pro, agy, pi -> down x2)
      submenu.handleInput('j')
      submenu.handleInput('j')
      submenu.handleInput('\u001b[32u')
      expect(submenu.getActivePool()).toEqual(['pi'])
      expect(submenu.getNotice()).toContain('At least one harness profile')

      // Move back up to 'agy-pro' and re-enable it, then press 'e' to edit model/effort/thinking
      submenu.handleInput('k')
      submenu.handleInput('k')
      submenu.handleInput('\u001b[32u')
      expect(submenu.getActivePool().length).toBe(2)

      submenu.handleInput('e')
      expect(submenu.isEditingProfile()).toBe(true)

      const editLines = submenu.render(90)
      expect(editLines.join('\n')).toContain(CURSOR_MARKER)
      expect(editLines.join('\n')).toContain('EDIT PROFILE')
      if (color === 'truecolor') {
        expect(editLines[0]).not.toContain(filtrationRgb)
        const modelRow = editLines.find((line) => stripTerminalSequences(line).includes('model'))
        const effortRow = editLines.find((line) => stripTerminalSequences(line).includes('effort'))
        expect(modelRow).toContain(filtrationRgb)
        expect(effortRow).not.toContain(filtrationRgb)
      }

      // Type model name
      for (const ch of 'gemini-3-pro') {
        submenu.handleInput(ch)
      }
      // Tab to effort field, replace with 'high'
      submenu.handleInput('\t')
      submenu.handleInput('\u0015')
      for (const ch of 'high') {
        submenu.handleInput(ch)
      }
      // Enter saves profile edits
      submenu.handleInput('\r')
      expect(submenu.isEditingProfile()).toBe(false)

      // Escape exits submenu and returns updated pool + profiles
      submenu.handleInput('\u001b')
      expect(doneResults).toHaveLength(1)
      expect(doneResults[0]?.model).toBe('gemini-3-pro')
      expect(doneResults[0]?.effort).toBe('high')
      expect(doneResults[0]?.activePool.length).toBe(2)
    }
  })

  it('renders explicit [none] chip for empty-string presets and untruncated HarnessPoolSubmenu edit hints at 52 cols', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const editor = new InlineValueEditorSubmenu({
        title: 'Max time',
        subtitle: 'Duration or empty for no limit.',
        initialValue: '',
        presets: ['', '15m', '30m'],
        theme,
        onConfirm: () => {},
        onCancel: () => {},
      })
      editor.focused = true
      const rendered = editor.render(52)
      const plain = stripTerminalSequences(rendered.join('\n'))
      expect(plain).toContain('none')
      expect(plain).not.toContain('[]')
      for (const line of rendered) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(52)
      }

      const pool = new HarnessPoolSubmenu({
        profiles: { agy: { name: 'agy', harness: 'agy' } },
        activePool: ['agy'],
        detectedHarnesses: ['agy'],
        theme,
        onDone: () => {},
      })
      pool.focused = true
      pool.handleInput('e')
      const editLines = pool.render(52)
      const editPlain = stripTerminalSequences(editLines.join('\n'))
      expect(editPlain).toContain('[Esc] Back')
      expect(editPlain).not.toContain('Can…')
      for (const line of editLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(52)
      }
    }
  })

  it('switches HarnessPoolSubmenu footer hint cleanly at 60/61/69 vs 70/90/140 cols without clipping Done', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const pool = new HarnessPoolSubmenu({
        profiles: { agy: { name: 'agy', harness: 'agy' }, pi: { name: 'pi', harness: 'pi' } },
        activePool: ['agy', 'pi'],
        detectedHarnesses: ['agy', 'pi'],
        theme,
        onDone: () => {},
      })
      pool.focused = true

      for (const narrowWidth of [60, 61, 69]) {
        const lines = pool.render(narrowWidth)
        const footer = stripTerminalSequences(lines[lines.length - 1] ?? '')
        expect(footer).toContain('[Space] Toggle · [e] Edit · [Esc] Done')
        expect(footer).not.toContain('…')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(narrowWidth)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      for (const wideWidth of [70, 90, 140]) {
        const lines = pool.render(wideWidth)
        const footer = stripTerminalSequences(lines[lines.length - 1] ?? '')
        expect(footer).toContain(
          '[Space/Enter] Toggle · [e] Edit model/effort/thinking · [Esc/d] Done',
        )
        expect(footer).not.toContain('…')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(wideWidth)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }
    }
  })

  it('distinguishes active vs inactive preset chips under NO_COLOR as presets cycle and custom values clear selection', () => {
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

    for (const width of [60, 90, 140]) {
      const lines = editor.render(width)
      const presetLine = lines.find((line) => line.includes('Presets:'))
      expect(presetLine).toBeDefined()
      expect(presetLine).toContain('Presets: [none] 15m 30m 1h 2h')
      expect(presetLine).not.toContain('[15m]')
      expect(presetLine).not.toContain('[30m]')
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).not.toContain('\u001b[')
      }
    }

    // Tab cycles selection from '' (none) -> '15m'
    editor.handleInput('\t')
    const afterTabLine = editor.render(90).find((line) => line.includes('Presets:'))
    expect(afterTabLine).toContain('Presets: none [15m] 30m 1h 2h')
    expect(afterTabLine).not.toContain('[none]')

    // Custom non-preset value leaves all preset chips unbracketed
    editor.handleInput('\u0015')
    for (const ch of '45m') {
      editor.handleInput(ch)
    }
    const customLine = editor.render(90).find((line) => line.includes('Presets:'))
    expect(customLine).toContain('Presets: none 15m 30m 1h 2h')
    expect(customLine).not.toContain('[')
  })
})
