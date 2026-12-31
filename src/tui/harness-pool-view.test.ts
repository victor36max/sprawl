import { Input, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import {
  formatDiscoveredModelDescription,
  formatPoolInlineSummary,
  formatProfileInlineSummary,
  formatThinkingFlagHint,
  renderAddProfileView,
  renderEditProfileView,
  renderOptionChips,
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
          addFieldIndex: 2,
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
})
