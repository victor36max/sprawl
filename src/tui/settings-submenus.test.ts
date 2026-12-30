import { CURSOR_MARKER, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  createExposureEditorTheme,
  createExposureSelectTheme,
  createExposureSettingsTheme,
  HarnessPoolSubmenu,
  InlineValueEditorSubmenu,
} from './settings-submenus'
import { createExposureTheme } from './theme'

describe('settings-submenus', () => {
  it('provides Exposure Record themes for SettingsList, SelectList, and Editor', () => {
    const colorTheme = createExposureTheme({ color: 'truecolor' })
    const noColorTheme = createExposureTheme({ color: 'none' })

    const settingsTheme = createExposureSettingsTheme(colorTheme)
    expect(stripTerminalSequences(settingsTheme.cursor)).toBe('▎ ')
    expect(stripTerminalSequences(settingsTheme.label('Max depth', true))).toBe('Max depth')
    expect(stripTerminalSequences(settingsTheme.value('3', false))).toBe('3')

    const noColorSettings = createExposureSettingsTheme(noColorTheme)
    expect(noColorSettings.cursor).toBe('> ')

    const selectTheme = createExposureSelectTheme(colorTheme)
    expect(stripTerminalSequences(selectTheme.selectedText('run-1'))).toBe('run-1')

    const editorTheme = createExposureEditorTheme(colorTheme, true)
    expect(stripTerminalSequences(editorTheme.borderColor('─'))).toBe('─')
  })

  it('cycles presets, validates custom values, forwards CURSOR_MARKER, and fits widths in InlineValueEditorSubmenu', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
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

    editor.focused = true
    expect(editor.focused).toBe(true)

    for (const width of [60, 90, 140]) {
      const lines = editor.render(width)
      expect(lines.join('\n')).toContain(CURSOR_MARKER)
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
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
  })

  it('toggles detected/configured profiles, enforces >= 1 active profile, and edits model/effort/thinking in HarnessPoolSubmenu', () => {
    const theme = createExposureTheme({ color: 'none' })
    const doneResults: Array<{ activePool: readonly string[]; model?: string; effort?: string }> =
      []

    const submenu = new HarnessPoolSubmenu({
      profiles: {
        'agy-pro': { name: 'agy-pro', harness: 'agy', effort: 'medium' },
        pi: { name: 'pi', harness: 'pi' },
      },
      activePool: ['agy-pro'],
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

    submenu.focused = true

    for (const width of [60, 90, 140]) {
      const lines = submenu.render(width)
      expect(lines.join('\n')).not.toContain('\u001b[')
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      }
    }

    // Cannot deselect the sole active profile
    submenu.handleInput(' ')
    expect(submenu.getActivePool()).toEqual(['agy-pro'])
    expect(submenu.getNotice()).toContain('At least one harness profile')

    // Move down to 'agy' (detected builtin) or 'pi' and enable it
    submenu.handleInput('j')
    submenu.handleInput(' ')
    expect(submenu.getActivePool().length).toBe(2)

    // Move back up to 'agy-pro' and press 'e' to edit model/effort/thinking
    submenu.handleInput('k')
    submenu.handleInput('e')
    expect(submenu.isEditingProfile()).toBe(true)

    const editLines = submenu.render(90)
    expect(editLines.join('\n')).toContain(CURSOR_MARKER)
    expect(editLines.join('\n')).toContain('EDIT PROFILE')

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
  })
})
