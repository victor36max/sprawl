import {
  colorToRgb,
  Input,
  SelectList,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  buildAddProfileHits,
  formatDiscoveredModelDescription,
  formatPoolInlineSummary,
  formatProfileInlineSummary,
  formatThinkingFlagHint,
  renderAddProfileView,
  renderEditProfileView,
  renderModelPickerView,
  renderOptionChips,
  renderProfileListView,
  renderSingleInputView,
} from './harness-pool-view'
import { createExposureSelectTheme } from './settings-submenus'
import { createExposureTheme } from './theme'

describe('harness-pool-view', () => {
  it('formats inline summaries, model descriptions, and native flag hints', () => {
    expect(
      formatProfileInlineSummary({
        harness: 'agy',
        model: 'claude-opus-5-5-high',
        effort: 'high',
      }),
    ).toBe('claude-opus-5-5-high · high')

    expect(
      formatPoolInlineSummary(['agy', 'pi', 'claude', 'codex'], {
        agy: { name: 'agy', harness: 'agy' },
        pi: { name: 'pi', harness: 'pi' },
        claude: { name: 'claude', harness: 'claude' },
        codex: { name: 'codex', harness: 'codex' },
      }),
    ).toBe('agy, pi +2')

    expect(
      formatPoolInlineSummary(['agy', 'pi', 'claude'], {
        agy: { name: 'agy', harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
        pi: { name: 'pi', harness: 'pi', thinking: 'medium' },
        claude: { name: 'claude', harness: 'claude' },
      }),
    ).toBe('agy (claude-opus-5-5-high · high), pi (default · medium) +1')

    expect(
      formatDiscoveredModelDescription({
        id: 'claude-opus-5-5-high',
        label: 'Claude Opus 5.5 (High)',
      }),
    ).toBe('Claude Opus 5.5 (High)')

    expect(
      formatDiscoveredModelDescription({
        id: 'openai-codex/gpt-6.3-astra',
        label: 'openai-codex/gpt-6.3-astra',
        provider: 'openai-codex',
        contextWindow: '272K',
        maxOutput: '128K',
        supportsThinking: true,
      }),
    ).toBe('ctx 272K · out 128K · thinking')

    expect(formatThinkingFlagHint('pi')).toBe('--thinking')
    expect(formatThinkingFlagHint('agy')).toBe('--effort')
    expect(formatThinkingFlagHint('opencode')).toBe('#variant')
    expect(formatThinkingFlagHint('grok')).toBe('--reasoning-effort')
    expect(formatThinkingFlagHint('acp')).toBe('thought_level')
    expect(formatThinkingFlagHint('shell')).toBe('SPRAWL_EFFORT')
  })

  it('renders chips, edit view, add shell profile view, and single-input view cleanly in truecolor and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const chips = renderOptionChips(theme, ['default', 'low', 'high'], 'high', true, true)
      if (color === 'none') {
        expect(chips).toBe('default low [high]')
        expect(chips).not.toContain('\u001b[')
      }

      const nameInput = new Input({ prompt: '▸ ' })
      const cmdInput = new Input({ prompt: '▸ ' })

      for (const width of [60, 90, 140]) {
        const editLines = renderEditProfileView({
          theme,
          bg: 'Z4',
          safeWidth: width,
          isFocused: true,
          profile: { name: 'sh-1', harness: 'shell', command: './agent.sh', effort: 'high' },
          editFieldIndex: 1,
          isLoadingModels: false,
        })
        const addLines = renderAddProfileView({
          theme,
          bg: 'Z4',
          safeWidth: width,
          isFocused: true,
          activeField: 'command',
          harness: 'shell',
          nameInput,
          commandInput: cmdInput,
          errorMessage: 'Shell harness profiles require a command.',
        })
        const inputLines = renderSingleInputView({
          theme,
          bg: 'Z4',
          safeWidth: width,
          isFocused: true,
          title: 'CUSTOM EFFORT · sh-1',
          subtitle: 'Enter a custom SPRAWL_EFFORT value.',
          input: cmdInput,
        })

        expect(stripTerminalSequences(editLines.join('\n'))).toContain('SPRAWL_EFFORT')
        expect(stripTerminalSequences(addLines.join('\n'))).toContain('Command')
        expect(stripTerminalSequences(addLines.join('\n'))).toContain('╳╳')
        expect(stripTerminalSequences(inputLines.join('\n'))).toContain('CUSTOM EFFORT')

        for (const line of [...editLines, ...addLines, ...inputLines]) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }
    }
  })

  it('prefixes list error notices with ╳╳ for NO_COLOR and gates FILTRATION on isFocused in list and add views', () => {
    const colorTheme = createExposureTheme({ color: 'truecolor' })
    const noColorTheme = createExposureTheme({ color: 'none' })
    const { r, g, b } = colorToRgb(colorTheme.colors.FILTRATION)
    const filtrationRgb = `${String(r)};${String(g)};${String(b)}`

    const profiles = { agy: { name: 'agy', harness: 'agy' as const } }
    const detectedSet = new Set(['agy'])

    // 1. NO_COLOR distinguishes error notice with ╳╳ prefix vs info notice without prefix
    const noColorError = renderProfileListView({
      theme: noColorTheme,
      bg: 'Z4',
      safeWidth: 80,
      isFocused: true,
      orderedNames: ['agy'],
      profiles,
      activePool: ['agy'],
      detectedSet,
      selectedIndex: 0,
      notice: 'At least one harness profile must remain active.',
      noticeIsError: true,
    })
    const noColorInfo = renderProfileListView({
      theme: noColorTheme,
      bg: 'Z4',
      safeWidth: 80,
      isFocused: true,
      orderedNames: ['agy'],
      profiles,
      activePool: ['agy'],
      detectedSet,
      selectedIndex: 0,
      notice: 'Updated profile "agy".',
      noticeIsError: false,
    })
    expect(noColorError.join('\n')).toContain('╳╳ At least one harness profile must remain active.')
    expect(noColorInfo.join('\n')).toContain('Updated profile "agy".')
    expect(noColorInfo.join('\n')).not.toContain('╳╳')
    for (const line of [...noColorError, ...noColorInfo]) {
      expect(line).not.toContain('\u001b[')
    }

    // 2. Unfocused list & add views never emit FILTRATION on error text; focused views do
    const focusedListErr = renderProfileListView({
      theme: colorTheme,
      bg: 'Z4',
      safeWidth: 80,
      isFocused: true,
      orderedNames: ['agy'],
      profiles,
      activePool: ['agy'],
      detectedSet,
      selectedIndex: 0,
      notice: 'Built-in profile cannot be deleted.',
      noticeIsError: true,
    })
    const unfocusedListErr = renderProfileListView({
      theme: colorTheme,
      bg: 'Z4',
      safeWidth: 80,
      isFocused: false,
      orderedNames: ['agy'],
      profiles,
      activePool: ['agy'],
      detectedSet,
      selectedIndex: 0,
      notice: 'Built-in profile cannot be deleted.',
      noticeIsError: true,
    })
    const focusedErrRow = focusedListErr.find((line) =>
      stripTerminalSequences(line).includes('╳╳ Built-in profile'),
    )
    expect(focusedErrRow).toContain(filtrationRgb)
    for (const line of unfocusedListErr) {
      expect(line).not.toContain(filtrationRgb)
    }

    const nameInput = new Input({ prompt: '▸ ' })
    const cmdInput = new Input({ prompt: '▸ ' })
    const focusedAddErr = renderAddProfileView({
      theme: colorTheme,
      bg: 'Z4',
      safeWidth: 80,
      isFocused: true,
      activeField: 'name',
      harness: 'agy',
      nameInput,
      commandInput: cmdInput,
      errorMessage: 'Profile name cannot be empty.',
    })
    const unfocusedAddErr = renderAddProfileView({
      theme: colorTheme,
      bg: 'Z4',
      safeWidth: 80,
      isFocused: false,
      activeField: 'name',
      harness: 'agy',
      nameInput,
      commandInput: cmdInput,
      errorMessage: 'Profile name cannot be empty.',
    })
    const focusedAddErrRow = focusedAddErr.find((line) =>
      stripTerminalSequences(line).includes('╳╳ Profile name cannot be empty.'),
    )
    expect(focusedAddErrRow).toContain(filtrationRgb)
    for (const line of unfocusedAddErr) {
      expect(line).not.toContain(filtrationRgb)
    }
  })

  it('enforces Light-theme Z5/Z10/Z9/Z8 ink and full-width selection bars across list, edit, model-picker, add, and single-input views', () => {
    const light = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const fgSeq = (token: 'Z8' | 'Z9' | 'Z10' | 'FILTRATION'): string => {
      const { r, g, b } = colorToRgb(light.colors[token])
      return `\u001b[38;2;${String(r)};${String(g)};${String(b)}m`
    }
    const bgSeq = (token: 'Z4' | 'Z5'): string => {
      const { r, g, b } = colorToRgb(light.colors[token])
      return `\u001b[48;2;${String(r)};${String(g)};${String(b)}m`
    }

    const filterInput = new Input({ prompt: '▸ ' })
    filterInput.setValue('opus')
    const selectList = new SelectList(
      [
        { value: '__default__', label: '(CLI default)' },
        {
          value: 'claude-opus-5-5-high',
          label: 'claude-opus-5-5-high',
          description: 'Claude Opus',
        },
      ],
      6,
      createExposureSelectTheme(light),
    )

    const nameInput = new Input({ prompt: '▸ ' })
    nameInput.setValue('agy-fast')
    const cmdInput = new Input({ prompt: '▸ ' })
    cmdInput.setValue('./agent.sh')

    for (const width of [60, 90, 140]) {
      const listLines = renderProfileListView({
        theme: light,
        bg: 'Z4',
        safeWidth: width,
        isFocused: true,
        orderedNames: ['agy', 'pi'],
        profiles: {
          agy: { name: 'agy', harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
          pi: { name: 'pi', harness: 'pi' },
        },
        activePool: ['agy', 'pi'],
        detectedSet: new Set(['agy', 'pi']),
        selectedIndex: 0,
        notice: undefined,
        noticeIsError: false,
      })
      const selectedProfileRow = listLines.find((line) =>
        stripTerminalSequences(line).includes('[✓] agy'),
      )
      const listFooter = listLines[listLines.length - 1] ?? ''
      expect(selectedProfileRow).toContain(bgSeq('Z5'))
      expect(selectedProfileRow).toContain(fgSeq('Z10'))
      expect(selectedProfileRow).toContain(fgSeq('FILTRATION'))
      expect(listFooter).toContain(fgSeq('Z8'))

      const pickerLines = renderModelPickerView({
        theme: light,
        bg: 'Z4',
        safeWidth: width,
        isFocused: true,
        profile: { name: 'agy', harness: 'agy' },
        isLoadingModels: false,
        discoveredCount: 2,
        filterInput,
        selectList,
      })
      const filterRow = pickerLines.find((line) => stripTerminalSequences(line).includes('opus'))
      const selectedModelRow = pickerLines.find((line) =>
        stripTerminalSequences(line).includes('(CLI default)'),
      )
      const unselectedModelRow = pickerLines.find((line) =>
        stripTerminalSequences(line).includes('claude-opus-5-5-high'),
      )
      expect(filterRow).toContain(fgSeq('Z10'))
      expect(selectedModelRow).toContain(bgSeq('Z5'))
      expect(selectedModelRow).toContain(fgSeq('Z10'))
      expect(unselectedModelRow).toContain(bgSeq('Z4'))
      expect(unselectedModelRow).toContain(fgSeq('Z9'))

      const editLines = renderEditProfileView({
        theme: light,
        bg: 'Z4',
        safeWidth: width,
        isFocused: true,
        profile: { name: 'agy', harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
        editFieldIndex: 0,
        isLoadingModels: false,
      })
      const addLines = renderAddProfileView({
        theme: light,
        bg: 'Z4',
        safeWidth: width,
        isFocused: true,
        activeField: 'name',
        harness: 'shell',
        nameInput,
        commandInput: cmdInput,
        errorMessage: undefined,
      })
      const singleLines = renderSingleInputView({
        theme: light,
        bg: 'Z4',
        safeWidth: width,
        isFocused: true,
        title: 'CUSTOM MODEL · agy',
        subtitle: 'Enter an explicit model ID.',
        input: nameInput,
      })
      const addNameRow = addLines.find((line) => stripTerminalSequences(line).includes('agy-fast'))
      const singleInputRow = singleLines.find((line) =>
        stripTerminalSequences(line).includes('agy-fast'),
      )
      expect(addNameRow).toContain(fgSeq('Z10'))
      expect(singleInputRow).toContain(fgSeq('Z10'))

      for (const line of [
        ...listLines,
        ...pickerLines,
        ...editLines,
        ...addLines,
        ...singleLines,
      ]) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).toContain('\u001b[48;2;')
      }
    }
  })

  it('does not bind harness-field mouse hits onto the Add Profile error row', () => {
    const theme = createExposureTheme({ color: 'none' })
    const nameInput = new Input({ prompt: '▸ ' })
    nameInput.setValue('agy')
    const cmdInput = new Input({ prompt: '▸ ' })

    for (const width of [60, 90, 140]) {
      // Non-command harness with an error banner: error row must stay outside harness hit rows.
      const nonCmdLines = renderAddProfileView({
        theme,
        bg: 'Z4',
        safeWidth: width,
        isFocused: true,
        activeField: 'name',
        harness: 'agy',
        nameInput,
        commandInput: cmdInput,
        errorMessage: 'Profile "agy" already exists.',
      })
      const nonCmdErrorRow = nonCmdLines.findIndex((line) =>
        stripTerminalSequences(line).includes('╳╳ Profile "agy" already exists.'),
      )
      expect(nonCmdErrorRow).toBeGreaterThan(3)
      const nonCmdHits = buildAddProfileHits(nonCmdLines, 'agy', width)
      expect(nonCmdHits.filter((hit) => hit.row === nonCmdErrorRow)).toEqual([])
      expect(
        nonCmdHits.some((hit) => hit.id.kind === 'add-field' && hit.id.field === 'harness'),
      ).toBe(true)
      expect(
        nonCmdHits.some((hit) => hit.id.kind === 'add-harness-chip' && hit.id.harness === 'acp'),
      ).toBe(true)

      // Command-requiring harness (`acp`) with an error banner: command row keeps its hit, error row has none.
      const acpLines = renderAddProfileView({
        theme,
        bg: 'Z4',
        safeWidth: width,
        isFocused: true,
        activeField: 'command',
        harness: 'acp',
        nameInput,
        commandInput: cmdInput,
        errorMessage: 'ACP harness profiles require a command.',
      })
      const acpErrorRow = acpLines.findIndex((line) =>
        stripTerminalSequences(line).includes('╳╳ ACP harness profiles require a command.'),
      )
      const acpCommandRow = acpLines.findIndex((line) =>
        /^.\s+Command\s+/.test(stripTerminalSequences(line)),
      )
      expect(acpCommandRow).toBeGreaterThan(3)
      expect(acpErrorRow).toBeGreaterThan(acpCommandRow)
      const acpHits = buildAddProfileHits(acpLines, 'acp', width)
      expect(acpHits.filter((hit) => hit.row === acpErrorRow)).toEqual([])
      expect(
        acpHits.some(
          (hit) =>
            hit.row === acpCommandRow && hit.id.kind === 'add-field' && hit.id.field === 'command',
        ),
      ).toBe(true)
    }
  })
})
