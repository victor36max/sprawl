import { colorToRgb, Input, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  formatDiscoveredModelDescription,
  formatPoolInlineSummary,
  formatProfileInlineSummary,
  formatThinkingFlagHint,
  renderAddProfileView,
  renderEditProfileView,
  renderOptionChips,
  renderProfileListView,
  renderSingleInputView,
} from './harness-pool-view'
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
})
