import {
  colorToRgb,
  CURSOR_MARKER,
  stripTerminalSequences,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { describe, expect, it } from 'vitest'
import { listAvailableModels, type DiscoveredModel } from '@/adapters/models'
import {
  formatPoolInlineSummary,
  formatProfileInlineSummary,
  HarnessPoolSubmenu,
  type HarnessPoolSubmenuResult,
} from './harness-pool-submenu'
import { createExposureTheme } from './theme'

function rgbSequence(
  theme: ReturnType<typeof createExposureTheme>,
  token: 'FILTRATION' | 'Z5',
): string {
  const { r, g, b } = colorToRgb(theme.colors[token])
  return `${String(r)};${String(g)};${String(b)}`
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

const STUB_AGY_MODELS: readonly DiscoveredModel[] = [
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
]

const STUB_PI_MODELS: readonly DiscoveredModel[] = [
  {
    id: 'openai-codex/gpt-6.3-astra',
    label: 'openai-codex/gpt-6.3-astra',
    provider: 'openai-codex',
    contextWindow: '272K',
    maxOutput: '128K',
    supportsThinking: true,
  },
]

describe('harness-pool-submenu', () => {
  it('formats inline profile and pool summaries cleanly', () => {
    expect(
      formatProfileInlineSummary({
        harness: 'agy',
        model: 'claude-opus-5-5-high',
        effort: 'high',
      }),
    ).toBe('claude-opus-5-5-high · high')

    expect(formatProfileInlineSummary({ harness: 'pi', thinking: 'xhigh' })).toBe('default · xhigh')
    expect(formatProfileInlineSummary({ harness: 'agy', model: 'gemini-4-neon-high' })).toBe(
      'gemini-4-neon-high',
    )
    expect(formatProfileInlineSummary({ harness: 'agy' })).toBeUndefined()

    expect(formatPoolInlineSummary([], {})).toBe('(none detected)')
    expect(
      formatPoolInlineSummary(['agy', 'pi'], {
        agy: { name: 'agy', harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
        pi: { name: 'pi', harness: 'pi' },
      }),
    ).toBe('agy (claude-opus-5-5-high · high), pi')
  })

  it('displays inline model and thinking summaries across 60/90/140 cols and NO_COLOR while honoring FILTRATION-only focus', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const filtrationRgb = rgbSequence(theme, 'FILTRATION')

      const submenu = new HarnessPoolSubmenu({
        profiles: {
          agy: {
            name: 'agy',
            harness: 'agy',
            model: 'claude-opus-5-5-high',
            effort: 'high',
          },
          pi: {
            name: 'pi',
            harness: 'pi',
            model: 'openai-codex/gpt-6.3-astra',
            thinking: 'medium',
          },
        },
        activePool: ['agy', 'pi'],
        detectedHarnesses: ['agy', 'pi'],
        theme,
        discoverModels: async () => [],
        onDone: () => {},
      })

      if (color === 'truecolor') {
        for (const line of submenu.render(90)) {
          expect(line).not.toContain(filtrationRgb)
        }
      }

      submenu.focused = true

      for (const width of [60, 90, 140]) {
        const lines = submenu.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('[✓] agy')
        expect(plain).toContain('claude-opus-5-5-high · high')
        expect(plain).toContain('[✓] pi')

        if (color === 'truecolor') {
          expect(lines[0]).not.toContain(filtrationRgb)
          const selectedRow = lines.find((l) => stripTerminalSequences(l).includes('[✓] agy'))
          const unselectedRow = lines.find((l) => stripTerminalSequences(l).includes('[✓] pi'))
          expect(selectedRow).toContain(filtrationRgb)
          expect(unselectedRow).not.toContain(filtrationRgb)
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

  it('supports interactive discovered model picking, substring filtering, CLI default, and custom model entry', async () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      let asyncUpdates = 0

      const submenu = new HarnessPoolSubmenu({
        profiles: {
          agy: { name: 'agy', harness: 'agy' },
          pi: { name: 'pi', harness: 'pi' },
        },
        activePool: ['agy', 'pi'],
        detectedHarnesses: ['agy', 'pi'],
        theme,
        discoverModels: async (harness) => (harness === 'agy' ? STUB_AGY_MODELS : STUB_PI_MODELS),
        onAsyncUpdate: () => {
          asyncUpdates += 1
        },
        onDone: () => {},
      })
      submenu.focused = true

      // Press 'e' on agy -> configure profile
      submenu.handleInput('e')
      expect(submenu.getMode()).toBe('edit')
      await flushMicrotasks()
      expect(asyncUpdates).toBeGreaterThanOrEqual(1)

      // Enter opens filterable SelectList Model Picker
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('model-picker')

      for (const width of [60, 90, 140]) {
        const pickerLines = submenu.render(width)
        const joined = pickerLines.join('\n')
        expect(joined).toContain(CURSOR_MARKER)
        const plain = stripTerminalSequences(joined)
        expect(plain).toContain('(CLI default)')
        expect(plain).toContain('(custom model…)')
        expect(plain).toContain('claude-opus-5-5-high')
        for (const line of pickerLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Filter by 'opus' and press Enter -> selects discovered claude-opus-5-5-high
      for (const ch of 'opus') {
        submenu.handleInput(ch)
      }
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('edit')
      expect(submenu.getProfiles()['agy']?.model).toBe('claude-opus-5-5-high')

      // Re-open picker and select (custom model…) -> type custom model ID
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('model-picker')
      for (const ch of 'my-custom-model-v2') {
        submenu.handleInput(ch)
      }
      // Only '(custom model…)' remains when no discovered model matches
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('custom-model')
      const customLines = submenu.render(90)
      expect(customLines.join('\n')).toContain(CURSOR_MARKER)
      // Pre-seeded with filter text -> confirm immediately with Enter
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('edit')
      expect(submenu.getProfiles()['agy']?.model).toBe('my-custom-model-v2')

      // Re-open picker and select (CLI default) (first item) -> clears model
      submenu.handleInput('\r')
      // Move up to index 0 ('(CLI default)') from current custom item
      for (let i = 0; i < 2; i += 1) {
        submenu.handleInput('\u001b[A')
      }
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('edit')
      expect(submenu.getProfiles()['agy']?.model).toBeUndefined()
    }
  })

  it('cycles harness-specific thinking levels and persists cleanly to effort vs thinking while clearing opposing legacy field', () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const submenu = new HarnessPoolSubmenu({
      profiles: {
        agy: { name: 'agy', harness: 'agy', thinking: 'low' },
        pi: { name: 'pi', harness: 'pi', effort: 'low' },
      },
      activePool: ['agy', 'pi'],
      detectedHarnesses: ['agy', 'pi'],
      theme,
      discoverModels: async () => [],
      onDone: () => {},
    })
    submenu.focused = true

    // Edit agy: move to Thinking field, cycle forward (low -> medium -> high -> xhigh)
    submenu.handleInput('e')
    submenu.handleInput('\t')
    submenu.handleInput(' ') // medium
    submenu.handleInput(' ') // high
    submenu.handleInput(' ') // xhigh
    const agyProfile = submenu.getProfiles()['agy']
    expect(agyProfile?.effort).toBe('xhigh')
    expect(agyProfile?.thinking).toBeUndefined()

    // Cycle back to default (max -> default) clears both
    submenu.handleInput(' ') // max
    submenu.handleInput(' ') // default
    expect(submenu.getProfiles()['agy']?.effort).toBeUndefined()
    expect(submenu.getProfiles()['agy']?.thinking).toBeUndefined()
    submenu.handleInput('\u001b') // back to list

    // Move to pi (index 1) and edit thinking -> persists to `thinking`, clears legacy `effort`
    submenu.handleInput('j')
    submenu.handleInput('e')
    submenu.handleInput('\t')
    // pi levels: default, off, minimal, low, medium, high, xhigh, max (starts at legacy 'low')
    submenu.handleInput('\u001b[D') // Left -> minimal
    const piMinimal = submenu.getProfiles()['pi']
    expect(piMinimal?.thinking).toBe('minimal')
    expect(piMinimal?.effort).toBeUndefined()
  })

  it('adds, duplicates, and deletes custom profiles (including multiple agy profiles) with validation guards', () => {
    const theme = createExposureTheme({ color: 'none' })
    let donePayload:
      | {
          readonly activePool: readonly string[]
          readonly profiles: Readonly<Record<string, { harness: string; model?: string }>>
        }
      | undefined

    const submenu = new HarnessPoolSubmenu({
      profiles: {
        agy: { name: 'agy', harness: 'agy', model: 'gemini-4-neon-high', effort: 'high' },
        pi: { name: 'pi', harness: 'pi' },
      },
      activePool: ['agy', 'pi'],
      detectedHarnesses: ['agy', 'pi'],
      theme,
      discoverModels: async () => [],
      onDone: (res) => {
        donePayload = res
      },
    })
    submenu.focused = true

    // Press 'a' while on agy -> Add Custom Profile defaults harness to agy
    submenu.handleInput('a')
    expect(submenu.getMode()).toBe('add')

    // Reject empty name
    submenu.handleInput('\r')
    expect(submenu.getMode()).toBe('add')
    expect(stripTerminalSequences(submenu.render(90).join('\n'))).toContain('cannot be empty')

    // Reject duplicate name 'agy'
    for (const ch of 'agy') {
      submenu.handleInput(ch)
    }
    submenu.handleInput('\r')
    expect(submenu.getMode()).toBe('add')
    expect(stripTerminalSequences(submenu.render(90).join('\n'))).toContain('already exists')

    // Replace with 'agy-opus' and confirm -> created, active, selected
    submenu.handleInput('\u0015')
    for (const ch of 'agy-opus') {
      submenu.handleInput(ch)
    }
    submenu.handleInput('\r')
    expect(submenu.getMode()).toBe('list')
    expect(submenu.getProfiles()['agy-opus']?.harness).toBe('agy')
    expect(submenu.getActivePool()).toContain('agy-opus')

    // Press 'c' to duplicate 'agy-opus' -> creates 'agy-opus-2'
    submenu.handleInput('c')
    expect(submenu.getProfiles()['agy-opus-2']?.harness).toBe('agy')
    expect(submenu.getActivePool()).toContain('agy-opus-2')

    // Press 'd' to delete custom 'agy-opus-2' -> removed cleanly
    submenu.handleInput('d')
    expect(submenu.getProfiles()['agy-opus-2']).toBeUndefined()
    expect(submenu.getActivePool()).not.toContain('agy-opus-2')

    // Built-in profile 'agy' (now at cursor index 1 after deleting 'agy-opus-2') cannot be deleted
    submenu.handleInput('d')
    expect(submenu.getProfiles()['agy']).toBeDefined()
    expect(submenu.getNotice()).toContain('cannot be deleted')

    // Kitty Space toggles active state of 'agy' + Esc returns result
    submenu.handleInput('\u001b[32u')
    expect(submenu.getActivePool()).not.toContain('agy')
    submenu.handleInput('\u001b')
    expect(donePayload?.profiles['agy-opus']?.harness).toBe('agy')
    expect(donePayload?.activePool).toEqual(['pi', 'agy-opus'])
  })

  it('keeps footer hints untruncated across 52/60/90/140 cols in list and edit modes', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const pool = new HarnessPoolSubmenu({
        profiles: { agy: { name: 'agy', harness: 'agy' }, pi: { name: 'pi', harness: 'pi' } },
        activePool: ['agy', 'pi'],
        detectedHarnesses: ['agy', 'pi'],
        theme,
        discoverModels: async () => [],
        onDone: () => {},
      })
      pool.focused = true

      for (const width of [52, 60, 90, 140]) {
        const listLines = pool.render(width)
        const listFooter = stripTerminalSequences(listLines[listLines.length - 1] ?? '')
        expect(listFooter).toContain('[Esc] Done')
        expect(listFooter).not.toContain('…')
        for (const line of listLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      pool.handleInput('e')
      for (const width of [52, 60, 90, 140]) {
        const editLines = pool.render(width)
        const editFooter = stripTerminalSequences(editLines[editLines.length - 1] ?? '')
        expect(editFooter).toContain('[Esc] Back')
        expect(editFooter).not.toContain('…')
        for (const line of editLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }
    }
  })

  it('supports interactive shell [c] custom effort entry and clearing', () => {
    const theme = createExposureTheme({ color: 'none' })
    const submenu = new HarnessPoolSubmenu({
      profiles: {
        'custom-sh': { name: 'custom-sh', harness: 'shell', command: './scripts/agent.sh' },
        agy: { name: 'agy', harness: 'agy' },
      },
      activePool: ['custom-sh'],
      detectedHarnesses: ['agy'],
      theme,
      discoverModels: async () => [],
      onDone: () => {},
    })
    submenu.focused = true

    // Custom profiles are ordered first -> 'custom-sh' is at index 0
    submenu.handleInput('e')
    expect(submenu.getMode()).toBe('edit')
    // Move to Thinking field and press 'c' to enter custom SPRAWL_EFFORT
    submenu.handleInput('\t')
    submenu.handleInput('c')
    expect(submenu.getMode()).toBe('custom-thinking')
    const customView = stripTerminalSequences(submenu.render(90).join('\n'))
    expect(customView).toContain('CUSTOM EFFORT · custom-sh')
    expect(customView).toContain('SPRAWL_EFFORT')

    for (const ch of 'budget-4096') {
      submenu.handleInput(ch)
    }
    submenu.handleInput('\r')
    expect(submenu.getMode()).toBe('edit')
    expect(submenu.getProfiles()['custom-sh']?.effort).toBe('budget-4096')

    // Esc from custom-thinking keeps current value unchanged
    submenu.handleInput('c')
    expect(submenu.getMode()).toBe('custom-thinking')
    submenu.handleInput('x')
    submenu.handleInput('\u001b')
    expect(submenu.getMode()).toBe('edit')
    expect(submenu.getProfiles()['custom-sh']?.effort).toBe('budget-4096')

    // Clearing custom-thinking value resets effort to undefined (default)
    submenu.handleInput('c')
    submenu.handleInput('\u0015')
    submenu.handleInput('\r')
    expect(submenu.getMode()).toBe('edit')
    expect(submenu.getProfiles()['custom-sh']?.effort).toBeUndefined()
  })

  it('aborts in-flight model discovery on submenu dismissal and ignores stale async completions', async () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    let capturedSignal: AbortSignal | undefined
    let resolveDiscovery: ((models: readonly DiscoveredModel[]) => void) | undefined
    let asyncUpdates = 0

    const submenu = new HarnessPoolSubmenu({
      profiles: { agy: { name: 'agy', harness: 'agy' } },
      activePool: ['agy'],
      detectedHarnesses: ['agy'],
      theme,
      discoverModels: (_harness, opts) => {
        capturedSignal = opts?.signal
        return new Promise<readonly DiscoveredModel[]>((resolve) => {
          resolveDiscovery = resolve
        })
      },
      onAsyncUpdate: () => {
        asyncUpdates += 1
      },
      onDone: () => {},
    })
    submenu.focused = true

    // Enter edit mode triggers discovery with an active AbortSignal
    submenu.handleInput('e')
    expect(capturedSignal).toBeDefined()
    expect(capturedSignal?.aborted).toBe(false)

    // Exit edit -> list, then Esc dismisses submenu -> aborts signal immediately
    submenu.handleInput('\u001b')
    expect(capturedSignal?.aborted).toBe(false)
    submenu.handleInput('\u001b')
    expect(capturedSignal?.aborted).toBe(true)

    // Late resolution after dismissal must not trigger onAsyncUpdate
    resolveDiscovery?.(STUB_AGY_MODELS)
    await flushMicrotasks()
    expect(asyncUpdates).toBe(0)
  })

  it('supports opencode selection, discovered model picking, and thinking/variant cycling across 60/90/140 cols and NO_COLOR', async () => {
    const opencodeModels: readonly DiscoveredModel[] = [
      {
        id: 'anthropic/claude-sonnet-5-5',
        label: 'anthropic/claude-sonnet-5-5',
        provider: 'anthropic',
      },
      {
        id: 'openai/gpt-6.1-sol',
        label: 'openai/gpt-6.1-sol',
        provider: 'openai',
      },
    ]

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const submenu = new HarnessPoolSubmenu({
        profiles: {},
        activePool: ['opencode'],
        detectedHarnesses: ['opencode'],
        theme,
        discoverModels: async (harness) => (harness === 'opencode' ? opencodeModels : []),
        onDone: () => {},
      })
      submenu.focused = true

      // opencode is the only detected built-in, so it is sorted first at index 0
      for (const width of [60, 90, 140]) {
        const listLines = submenu.render(width)
        expect(stripTerminalSequences(listLines.join('\n'))).toContain('[✓] opencode')
        for (const line of listLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Press 'e' -> edit opencode profile, shows #variant hint across 60/90/140 cols + NO_COLOR
      submenu.handleInput('e')
      expect(submenu.getMode()).toBe('edit')
      await flushMicrotasks()
      for (const width of [60, 90, 140]) {
        const editLines = submenu.render(width)
        const plain = stripTerminalSequences(editLines.join('\n'))
        expect(plain).toContain('CONFIGURE PROFILE · opencode')
        expect(plain).toContain('#variant')
        for (const line of editLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Pick discovered model 'openai/gpt-6.1-sol' via filter
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('model-picker')
      for (const width of [60, 90, 140]) {
        const pickerLines = submenu.render(width)
        const plain = stripTerminalSequences(pickerLines.join('\n'))
        expect(plain).toContain('(CLI default)')
        expect(plain).toContain('(custom model…)')
        expect(plain).toContain('openai/gpt-6.1-sol')
        for (const line of pickerLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }
      for (const ch of 'gpt-6.1') {
        submenu.handleInput(ch)
      }
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('edit')
      expect(submenu.getProfiles()['opencode']?.model).toBe('openai/gpt-6.1-sol')

      // Move to Thinking field and cycle through opencode presets (default -> none -> minimal -> low -> medium -> high)
      submenu.handleInput('\t')
      submenu.handleInput(' ') // none
      expect(submenu.getProfiles()['opencode']?.effort).toBe('none')
      submenu.handleInput(' ') // minimal
      expect(submenu.getProfiles()['opencode']?.effort).toBe('minimal')
      submenu.handleInput(' ') // low
      submenu.handleInput(' ') // medium
      submenu.handleInput(' ') // high
      expect(submenu.getProfiles()['opencode']?.effort).toBe('high')
      expect(submenu.getProfiles()['opencode']?.thinking).toBeUndefined()

      // Back to list verifies inline summary shows model + thinking variant
      submenu.handleInput('\u001b')
      expect(stripTerminalSequences(submenu.render(140).join('\n'))).toContain(
        'openai/gpt-6.1-sol · high',
      )

      submenu.dispose()
    }
  })

  it('supports grok selection, discovered model picking, and reasoning-effort cycling across 60/90/140 cols and NO_COLOR', async () => {
    const grokModels: readonly DiscoveredModel[] = [
      {
        id: 'grok-4.7',
        label: 'Grok 4.7',
        provider: 'xai',
        contextWindow: '500K',
        supportsThinking: true,
      },
      {
        id: 'grok-5-beta',
        label: 'Grok 5 Beta',
        provider: 'xai',
        contextWindow: '576K',
        supportsThinking: true,
      },
    ]

    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const submenu = new HarnessPoolSubmenu({
        profiles: {},
        activePool: ['grok'],
        detectedHarnesses: ['grok'],
        theme,
        discoverModels: async (harness) => (harness === 'grok' ? grokModels : []),
        onDone: () => {},
      })
      submenu.focused = true

      for (const width of [60, 90, 140]) {
        const listLines = submenu.render(width)
        expect(stripTerminalSequences(listLines.join('\n'))).toContain('[✓] grok')
        for (const line of listLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Press 'e' -> edit grok profile, shows --reasoning-effort hint across 60/90/140 cols + NO_COLOR
      submenu.handleInput('e')
      expect(submenu.getMode()).toBe('edit')
      await flushMicrotasks()
      for (const width of [60, 90, 140]) {
        const editLines = submenu.render(width)
        const plain = stripTerminalSequences(editLines.join('\n'))
        expect(plain).toContain('CONFIGURE PROFILE · grok')
        expect(plain).toContain('--reasoning-effort')
        for (const line of editLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Pick discovered model 'grok-5-beta' via filter
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('model-picker')
      for (const ch of 'grok-5') {
        submenu.handleInput(ch)
      }
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('edit')
      expect(submenu.getProfiles()['grok']?.model).toBe('grok-5-beta')

      // Cycle reasoning effort (default -> none -> low -> medium -> high -> xhigh)
      submenu.handleInput('\t')
      submenu.handleInput(' ') // none
      expect(submenu.getProfiles()['grok']?.effort).toBe('none')
      submenu.handleInput(' ') // low
      expect(submenu.getProfiles()['grok']?.effort).toBe('low')
      submenu.handleInput(' ') // medium
      submenu.handleInput(' ') // high
      submenu.handleInput(' ') // xhigh
      expect(submenu.getProfiles()['grok']?.effort).toBe('xhigh')
      expect(submenu.getProfiles()['grok']?.thinking).toBeUndefined()

      submenu.handleInput('\u001b')
      expect(stripTerminalSequences(submenu.render(140).join('\n'))).toContain(
        'grok-5-beta · xhigh',
      )

      submenu.dispose()
    }
  })

  it('displays verified selectable models and thinking presets for claude and codex across 60/90/140 cols and NO_COLOR', async () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      const submenu = new HarnessPoolSubmenu({
        profiles: {
          claude: { name: 'claude', harness: 'claude' },
          codex: { name: 'codex', harness: 'codex' },
        },
        activePool: ['claude', 'codex'],
        detectedHarnesses: ['claude', 'codex'],
        theme,
        discoverModels: (harness, opts) =>
          listAvailableModels(harness, {
            ...opts,
            env: { PATH: '', CLAUDE_CONFIG_DIR: '/nonexistent', CODEX_HOME: '/nonexistent' },
          }),
        onDone: () => {},
      })
      submenu.focused = true

      // 1. Edit claude (index 0 among detected builtins: claude, codex)
      submenu.handleInput('e')
      expect(submenu.getMode()).toBe('edit')
      await new Promise<void>((resolve) => setTimeout(resolve, 25))

      // Verify edit view renders verified Claude effort levels (including xhigh, max, ultracode)
      for (const width of [60, 90, 140]) {
        const editLines = submenu.render(width)
        const plain = stripTerminalSequences(editLines.join('\n'))
        expect(plain).toContain('CONFIGURE PROFILE · claude')
        expect(plain).toContain('xhigh')
        expect(plain).toContain('ultracode')
        for (const line of editLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Open model picker for claude -> verified aliases & API IDs + (CLI default) + (custom model…)
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('model-picker')
      for (const width of [60, 90, 140]) {
        const pickerLines = submenu.render(width)
        const plain = stripTerminalSequences(pickerLines.join('\n'))
        expect(plain).toContain('(CLI default)')
        expect(plain).toContain('(custom model…)')
        expect(plain).toContain('opus')
        expect(plain).toContain('fable')
        for (const line of pickerLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Filter & select 'claude-opus-5-6'
      for (const ch of 'claude-opus-5-6') {
        submenu.handleInput(ch)
      }
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('edit')
      expect(submenu.getProfiles()['claude']?.model).toBe('claude-opus-5-6')

      // Cycle effort backward from 'default' -> 'ultracode'
      submenu.handleInput('\t')
      submenu.handleInput('\u001b[D')
      expect(submenu.getProfiles()['claude']?.effort).toBe('ultracode')
      expect(submenu.getProfiles()['claude']?.thinking).toBeUndefined()

      // Back to list, move to codex, open editor
      submenu.handleInput('\u001b')
      submenu.handleInput('j')
      submenu.handleInput('e')
      await new Promise<void>((resolve) => setTimeout(resolve, 25))

      // Verify edit view renders verified Codex ReasoningEffort levels (including max, ultra, persistent)
      for (const width of [60, 90, 140]) {
        const editLines = submenu.render(width)
        const plain = stripTerminalSequences(editLines.join('\n'))
        expect(plain).toContain('CONFIGURE PROFILE · codex')
        expect(plain).toContain('ultra')
        expect(plain).toContain('persistent')
        for (const line of editLines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Open model picker for codex -> verified gpt-6.3-astra & gpt-6.2-sol + default/custom
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('model-picker')
      const codexPickerPlain = stripTerminalSequences(submenu.render(90).join('\n'))
      expect(codexPickerPlain).toContain('(CLI default)')
      expect(codexPickerPlain).toContain('(custom model…)')
      expect(codexPickerPlain).toContain('gpt-6.3-astra')
      expect(codexPickerPlain).toContain('gpt-6.2-sol')

      // Filter & select 'gpt-6.3-astra'
      for (const ch of '6.3-astra') {
        submenu.handleInput(ch)
      }
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('edit')
      expect(submenu.getProfiles()['codex']?.model).toBe('gpt-6.3-astra')

      // Cycle effort backward from 'default' -> 'persistent'
      submenu.handleInput('\t')
      submenu.handleInput('\u001b[D')
      expect(submenu.getProfiles()['codex']?.effort).toBe('persistent')
      expect(submenu.getProfiles()['codex']?.thinking).toBeUndefined()

      submenu.dispose()
    }
  })

  it('renders HarnessPoolSubmenu cleanly in Light theme across 60/90/140 cols in list, edit, model-picker, and add views', async () => {
    const light = createExposureTheme({ color: 'truecolor', appearance: 'light' })
    const fgSeq = (token: 'Z8' | 'Z9' | 'Z10' | 'FILTRATION'): string => {
      const { r, g, b } = colorToRgb(light.colors[token])
      return `\u001b[38;2;${String(r)};${String(g)};${String(b)}m`
    }
    const bgSeq = (token: 'Z4' | 'Z5'): string => {
      const { r, g, b } = colorToRgb(light.colors[token])
      return `\u001b[48;2;${String(r)};${String(g)};${String(b)}m`
    }

    const submenu = new HarnessPoolSubmenu({
      profiles: {
        agy: { name: 'agy', harness: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
        pi: { name: 'pi', harness: 'pi' },
      },
      activePool: ['agy', 'pi'],
      detectedHarnesses: ['agy', 'pi'],
      theme: light,
      bgToken: 'Z4',
      discoverModels: async () => STUB_AGY_MODELS,
      onDone: () => {},
    })
    submenu.focused = true

    // 1. List view in Light theme
    for (const width of [60, 90, 140]) {
      const listLines = submenu.render(width)
      const selectedRow = listLines.find((line) => stripTerminalSequences(line).includes('[✓] agy'))
      expect(selectedRow).toContain(bgSeq('Z5'))
      expect(selectedRow).toContain(fgSeq('Z10'))
      expect(selectedRow).toContain(fgSeq('FILTRATION'))
      expect(listLines[listLines.length - 1]).toContain(fgSeq('Z8'))
      for (const line of listLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).toContain('\u001b[48;2;')
      }
    }

    // 2. Edit + Model Picker views in Light theme
    submenu.handleInput('e')
    await flushMicrotasks()
    for (const width of [60, 90, 140]) {
      for (const line of submenu.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).toContain('\u001b[48;2;')
      }
    }

    submenu.handleInput('\r')
    expect(submenu.getMode()).toBe('model-picker')
    for (const width of [60, 90, 140]) {
      const pickerLines = submenu.render(width)
      const filterRow = pickerLines.find((line) => stripTerminalSequences(line).includes('Filter'))
      const selectedRow = pickerLines.find((line) =>
        stripTerminalSequences(line).includes('claude-opus-5-5-high'),
      )
      const unselectedRow = pickerLines.find((line) =>
        stripTerminalSequences(line).includes('gemini-4-neon-high'),
      )
      expect(filterRow).toContain(fgSeq('Z10'))
      expect(selectedRow).toContain(bgSeq('Z5'))
      expect(selectedRow).toContain(fgSeq('Z10'))
      expect(unselectedRow).toContain(bgSeq('Z4'))
      expect(unselectedRow).toContain(fgSeq('Z9'))
      for (const line of pickerLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).toContain('\u001b[48;2;')
      }
    }

    // 3. Add view in Light theme
    submenu.handleInput('\u001b') // model-picker -> edit
    submenu.handleInput('\u001b') // edit -> list
    submenu.handleInput('a')
    expect(submenu.getMode()).toBe('add')
    for (const ch of 'agy-light') {
      submenu.handleInput(ch)
    }
    for (const width of [60, 90, 140]) {
      const addLines = submenu.render(width)
      const nameRow = addLines.find((line) => stripTerminalSequences(line).includes('agy-light'))
      expect(nameRow).toContain(fgSeq('Z10'))
      for (const line of addLines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).toContain('\u001b[48;2;')
      }
    }

    submenu.dispose()
  })

  it('supports left-click and wheel-scroll across list, edit, model-picker, and add-profile modes without capture', async () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    let completed: { activePool: readonly string[] } | undefined
    const submenu = new HarnessPoolSubmenu({
      profiles: {
        agy: { name: 'agy', harness: 'agy' },
        pi: { name: 'pi', harness: 'pi' },
        claude: { name: 'claude', harness: 'claude' },
      },
      activePool: ['agy', 'pi'],
      detectedHarnesses: ['agy', 'pi', 'claude'],
      theme,
      discoverModels: async () => [
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon' },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5' },
      ],
      onDone: (res) => {
        completed = res
      },
    })
    submenu.focused = true

    // 1. List mode: press/drag ignored; clicking [✓]/[ ] checkbox toggles immediately; clicking unselected row selects
    let lines = submenu.render(90)
    expect(submenu.handleMouse(makePoolMouse(3, 2, { type: 'press' }))).toBeUndefined()
    expect(submenu.handleMouse(makePoolMouse(3, 2, { type: 'drag' }))).toBeUndefined()

    // Click row 2 (claude, currently inactive) on its name -> selects claude without toggling yet
    const selectClaude = submenu.handleMouse(makePoolMouse(10, 4))
    expect(selectClaude?.handled).toBe(true)
    expect(selectClaude?.capture).toBeUndefined()
    expect(submenu.getActivePool()).toEqual(['agy', 'pi'])

    // Click row 2's checkbox [ ] at col 3 -> activates claude
    expect(submenu.handleMouse(makePoolMouse(3, 4))?.handled).toBe(true)
    expect(submenu.getActivePool()).toEqual(['agy', 'pi', 'claude'])

    // Wheel up moves selection back to pi (row 1)
    expect(
      submenu.handleMouse(makePoolMouse(10, 3, { type: 'wheel', wheelDelta: -1 }))?.handled,
    ).toBe(true)

    // Click [e] Configure in footer -> opens edit mode for pi
    lines = submenu.render(90)
    const footerRow = lines.length - 1
    const editCol = stripTerminalSequences(lines[footerRow] ?? '').indexOf('[e] Configure')
    expect(submenu.handleMouse(makePoolMouse(editCol + 2, footerRow))?.handled).toBe(true)
    expect(submenu.getMode()).toBe('edit')
    await Promise.resolve()

    // 2. Edit mode: click Thinking row to focus field, click thinking chip "high", then click Model row to open picker
    lines = submenu.render(90)
    expect(submenu.handleMouse(makePoolMouse(5, 3))?.handled).toBe(true) // focus Thinking field
    const chipRow = lines.findIndex((line) => stripTerminalSequences(line).includes('[high]'))
    expect(chipRow).toBeGreaterThanOrEqual(4)
    const highCol = stripTerminalSequences(lines[chipRow] ?? '').indexOf('[high]')
    expect(submenu.handleMouse(makePoolMouse(highCol + 2, chipRow))?.handled).toBe(true)
    expect(submenu.getProfiles()['pi']?.thinking).toBe('high')

    // Click [Enter] Pick / custom on Model row (row 2) -> opens model-picker
    lines = submenu.render(90)
    const pickCol = stripTerminalSequences(lines[2] ?? '').indexOf('[Enter] Pick / custom')
    expect(submenu.handleMouse(makePoolMouse(pickCol + 2, 2))?.handled).toBe(true)
    expect(submenu.getMode()).toBe('model-picker')

    // 3. Model picker: wheel scroll + click a discovered model row -> applies model and returns to edit
    lines = submenu.render(90)
    expect(
      submenu.handleMouse(makePoolMouse(10, 4, { type: 'wheel', wheelDelta: 1 }))?.handled,
    ).toBe(true)
    lines = submenu.render(90)
    const modelRow = lines.findIndex((line) =>
      stripTerminalSequences(line).includes('gemini-4-neon-high'),
    )
    expect(modelRow).toBeGreaterThanOrEqual(3)
    expect(submenu.handleMouse(makePoolMouse(10, modelRow))?.handled).toBe(true)
    expect(submenu.getMode()).toBe('edit')
    expect(submenu.getProfiles()['pi']?.model).toBe('gemini-4-neon-high')

    // Click [Esc] Back in edit footer -> back to list
    lines = submenu.render(90)
    const backRow = lines.length - 1
    const backCol = stripTerminalSequences(lines[backRow] ?? '').indexOf('[Esc] Back')
    expect(submenu.handleMouse(makePoolMouse(backCol + 2, backRow))?.handled).toBe(true)
    expect(submenu.getMode()).toBe('list')

    // 4. Add profile mode: click [a] Add, click harness chip "shell", click Command field, click [Esc] Cancel
    lines = submenu.render(90)
    const addCol = stripTerminalSequences(lines[lines.length - 1] ?? '').indexOf('[a] Add')
    expect(submenu.handleMouse(makePoolMouse(addCol + 2, lines.length - 1))?.handled).toBe(true)
    expect(submenu.getMode()).toBe('add')
    lines = submenu.render(90)
    const shellCol = stripTerminalSequences(lines[3] ?? '').indexOf('[shell]')
    expect(submenu.handleMouse(makePoolMouse(shellCol + 2, 3))?.handled).toBe(true)
    lines = submenu.render(90)
    expect(stripTerminalSequences(lines[4] ?? '')).toContain('Command')
    expect(submenu.handleMouse(makePoolMouse(15, 4))?.handled).toBe(true) // focus Command field
    expect(submenu.handleMouse(makePoolMouse(15, 2))?.handled).toBe(true) // click back to Name field
    const cancelCol = stripTerminalSequences(lines[lines.length - 1] ?? '').indexOf('[Esc] Cancel')
    expect(submenu.handleMouse(makePoolMouse(cancelCol + 2, lines.length - 1))?.handled).toBe(true)
    expect(submenu.getMode()).toBe('list')

    // 5. Click [Esc] Done -> finishes submenu
    lines = submenu.render(90)
    const doneCol = stripTerminalSequences(lines[lines.length - 1] ?? '').indexOf('[Esc] Done')
    expect(submenu.handleMouse(makePoolMouse(doneCol + 2, lines.length - 1))?.handled).toBe(true)
    expect(completed?.activePool).toEqual(['agy', 'pi', 'claude'])
  })

  it('makes narrow Edit Profile footer [Enter/←→] Edit clickable for both Model and Thinking active fields', async () => {
    const theme = createExposureTheme({ color: 'truecolor' })
    const submenu = new HarnessPoolSubmenu({
      profiles: {
        pi: { name: 'pi', harness: 'pi' },
      },
      activePool: ['pi'],
      detectedHarnesses: ['pi'],
      theme,
      discoverModels: async () => [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon' }],
      onDone: () => {},
    })
    submenu.focused = true

    // Enter edit mode for 'pi'
    submenu.handleInput('e')
    expect(submenu.getMode()).toBe('edit')
    await Promise.resolve()

    // Render at narrow width (< 55 cols, matching a 60-col overlay inner width) -> shortHint shows [Enter/←→] Edit
    let lines = submenu.render(50)
    let footerRow = lines.length - 1
    let footerPlain = stripTerminalSequences(lines[footerRow] ?? '')
    expect(footerPlain).toContain('[Enter/←→] Edit')
    let editCol = footerPlain.indexOf('[Enter/←→] Edit')

    // Active field is Model -> clicking [Enter/←→] Edit opens model-picker
    expect(
      submenu.handleMouse({ ...makePoolMouse(editCol + 2, footerRow), width: 50 })?.handled,
    ).toBe(true)
    expect(submenu.getMode()).toBe('model-picker')

    // Return to edit mode and click [Tab] Field to move active field to Thinking
    submenu.handleInput('\u001b')
    expect(submenu.getMode()).toBe('edit')
    lines = submenu.render(50)
    footerRow = lines.length - 1
    footerPlain = stripTerminalSequences(lines[footerRow] ?? '')
    const tabCol = footerPlain.indexOf('[Tab] Field')
    expect(
      submenu.handleMouse({ ...makePoolMouse(tabCol + 2, footerRow), width: 50 })?.handled,
    ).toBe(true)

    // Re-render at 50 cols with Thinking active -> clicking [Enter/←→] Edit cycles thinking level
    lines = submenu.render(50)
    footerRow = lines.length - 1
    footerPlain = stripTerminalSequences(lines[footerRow] ?? '')
    editCol = footerPlain.indexOf('[Enter/←→] Edit')
    expect(submenu.getProfiles()['pi']?.thinking).toBeUndefined()
    expect(
      submenu.handleMouse({ ...makePoolMouse(editCol + 2, footerRow), width: 50 })?.handled,
    ).toBe(true)
    expect(submenu.getMode()).toBe('edit')
    expect(submenu.getProfiles()['pi']?.thinking).toBe('off')
  })

  it('supports adding custom acp profiles requiring a command across 60/90/140 cols and NO_COLOR', () => {
    for (const color of ['truecolor', 'none'] as const) {
      const theme = createExposureTheme({ color })
      let result: HarnessPoolSubmenuResult | undefined
      const submenu = new HarnessPoolSubmenu({
        profiles: {},
        activePool: ['agy'],
        detectedHarnesses: ['agy'],
        theme,
        discoverModels: async () => [],
        onDone: (r) => {
          result = r
        },
      })
      submenu.focused = true

      // Open Add Profile mode and click [acp] chip
      submenu.handleInput('a')
      expect(submenu.getMode()).toBe('add')

      for (const width of [60, 90, 140]) {
        const lines = submenu.render(width)
        const plain = stripTerminalSequences(lines.join('\n'))
        expect(plain).toContain('acp')
        expect(plain).toContain('shell')
        for (const line of lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(width)
          if (color === 'none') {
            expect(line).not.toContain('\u001b[')
          }
        }
      }

      // Type profile name 'my-acp'
      for (const ch of 'my-acp') {
        submenu.handleInput(ch)
      }
      // Switch to Harness field and click [acp] chip on 90-col render
      const lines90 = submenu.render(90)
      const acpRow = lines90.findIndex(
        (line, idx) => idx >= 3 && stripTerminalSequences(line).includes('acp'),
      )
      expect(acpRow).toBeGreaterThanOrEqual(3)
      const acpCol = stripTerminalSequences(lines90[acpRow] ?? '').indexOf('acp')
      expect(submenu.handleMouse(makePoolMouse(acpCol, acpRow))?.handled).toBe(true)

      // Attempting to commit without command shows ACP command validation error
      submenu.handleInput('\r')
      expect(submenu.getMode()).toBe('add')
      expect(stripTerminalSequences(submenu.render(90).join('\n'))).toContain(
        'ACP harness profiles require a command.',
      )

      // Tab to Command field and type command
      submenu.handleInput('\t')
      for (const ch of 'goose-acp') {
        submenu.handleInput(ch)
      }
      submenu.handleInput('\r')

      expect(submenu.getMode()).toBe('list')
      expect(submenu.getProfiles()['my-acp']).toEqual({
        name: 'my-acp',
        harness: 'acp',
        command: 'goose-acp',
      })
      expect(submenu.getActivePool()).toContain('my-acp')

      submenu.handleInput('\u001b')
      expect(result?.profiles['my-acp']?.harness).toBe('acp')
      expect(result?.profiles['my-acp']?.command).toBe('goose-acp')
    }
  })
})

function makePoolMouse(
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
    width: 90,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    ...(extra.wheelDelta !== undefined ? { wheelDelta: extra.wheelDelta } : {}),
  }
}
