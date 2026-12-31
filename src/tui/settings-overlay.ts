import {
  type Component,
  decodePrintableKey,
  type Focusable,
  type SettingItem,
  SettingsList,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import {
  formatDurationMs,
  type ConfigScope,
  type ThemeMode,
  type VerifyDirection,
  type WorkspaceModeOption,
} from '@/config/index'
import {
  CONFIG_SCOPE_LABELS,
  parseOptionalCostInput,
  parseOptionalDurationInput,
  parsePositiveIntInput,
} from './launcher-types'
import {
  createExposureSettingsTheme,
  createManagedInlineValueSubmenu,
  type InlineValueEditorSubmenu,
  invokePersistCallback,
  invokeSaveDefaultsCallback,
  normalizeSettingsListInput,
} from './settings-submenus'
import type { ExposureTheme } from './theme'
import { type ExposureState, PROSE_MAX_MEASURE } from './types'

export interface LiveSettingsState {
  readonly workspaceMode: WorkspaceModeOption
  readonly sandbox: boolean
  readonly verifyCmd?: string
  readonly verifyDirection?: VerifyDirection
  readonly targetScore?: number
  readonly maxTimeMs?: number
  readonly maxCost?: number
  readonly activePoolNames: readonly string[]
  readonly criticProfileName?: string
  readonly defaultSaveScope?: ConfigScope
  readonly theme?: ThemeMode
}

export interface LiveGuardrailUpdate {
  readonly maxConcurrent?: number
  readonly maxAgents?: number
  readonly maxTimeMs?: number | null
  readonly maxCost?: number | null
}

export interface SettingsOverlayCallbacks {
  readonly initialTheme?: ThemeMode
  readonly onUpdateGuardrails?: (patch: LiveGuardrailUpdate) => void | Promise<void>
  readonly onThemeChange?: (theme: ThemeMode) => void
  readonly onPersistTheme?: (theme: ThemeMode) => string | void | Promise<string | void>
  readonly onSaveDefaults?: (
    scope: ConfigScope,
    guardrails: {
      readonly maxConcurrent: number
      readonly maxAgents: number
      readonly maxTimeMs?: number
      readonly maxCost?: number
      readonly theme?: ThemeMode
    },
  ) => string | void | Promise<string | void>
  readonly onClose: () => void
}

function isThemeMode(value: string): value is ThemeMode {
  return value === 'auto' || value === 'dark' || value === 'light'
}

export class SettingsOverlayComponent implements Component, Focusable {
  readonly capturesViewportInput = true
  private readonly theme: ExposureTheme
  private readonly callbacks: SettingsOverlayCallbacks
  private readonly getMaxHeight: (() => number | undefined) | undefined
  private readonly settingsList: SettingsList

  private state: ExposureState
  private maxConcurrent: number
  private maxAgents: number
  private maxTimeMs: number | undefined
  private maxCost: number | undefined
  private saveScope: ConfigScope
  private themeMode: ThemeMode
  private activeSubmenu: InlineValueEditorSubmenu | undefined
  private statusNotice: string | undefined
  private statusNoticeIsError = false
  private isFocused = false

  private cachedWidth: number | undefined
  private cachedMaxHeight: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    state: ExposureState,
    theme: ExposureTheme,
    callbacks: SettingsOverlayCallbacks,
    getMaxHeight?: () => number | undefined,
  ) {
    this.state = state
    this.theme = theme
    this.callbacks = callbacks
    this.getMaxHeight = getMaxHeight

    const live = state.settings
    this.maxConcurrent = state.maxConcurrent
    this.maxAgents = state.maxAgents
    this.maxTimeMs = live?.maxTimeMs
    this.maxCost = live?.maxCost
    this.saveScope = live?.defaultSaveScope ?? 'project'
    this.themeMode = callbacks.initialTheme ?? live?.theme ?? 'auto'

    const openInlineEditor = (
      done: (selectedValue?: string) => void,
      config: {
        readonly title: string
        readonly subtitle: string
        readonly initialValue: string
        readonly placeholder?: string
        readonly presets?: readonly string[]
        readonly validate: (raw: string) => string | undefined
        readonly onApply: (raw: string) => string | undefined
      },
    ): InlineValueEditorSubmenu =>
      createManagedInlineValueSubmenu({
        ...config,
        theme: this.theme,
        bgToken: 'Z4',
        isFocused: this.isFocused,
        onSubmenuChange: (submenu) => {
          this.activeSubmenu = submenu
          if (submenu !== undefined) {
            this.statusNotice = undefined
            this.statusNoticeIsError = false
          }
        },
        done,
        onAfterChange: () => {
          this.invalidate()
        },
      })

    const items: SettingItem[] = [
      {
        id: 'maxConcurrent',
        label: 'Max concurrent',
        description:
          'Runtime concurrency semaphore slots (--max-concurrent). Increasing drains queued agents immediately.',
        currentValue: String(this.maxConcurrent),
        submenu: (currentValue, done) =>
          openInlineEditor(done, {
            title: 'Max concurrent slots',
            subtitle: 'Active agent processes permitted simultaneously (>= 1).',
            initialValue: currentValue,
            presets: ['2', '4', '6', '8', '12'],
            validate: (raw) =>
              parsePositiveIntInput(raw) !== undefined ? undefined : 'Enter an integer >= 1',
            onApply: (raw) => {
              const next = parsePositiveIntInput(raw)
              if (next === undefined) {
                return undefined
              }
              this.maxConcurrent = next
              this.applyPatch({ maxConcurrent: next })
              return String(next)
            },
          }),
      },
      {
        id: 'maxAgents',
        label: 'Max agents',
        description:
          'Hard cap on total spawned workers for this run (--max-agents). Raise to unlock further expansion.',
        currentValue: String(this.maxAgents),
        submenu: (currentValue, done) =>
          openInlineEditor(done, {
            title: 'Max agents cap',
            subtitle: 'Total spawned worker limit for this run (>= 1).',
            initialValue: currentValue,
            presets: ['6', '12', '20', '30', '50'],
            validate: (raw) =>
              parsePositiveIntInput(raw) !== undefined ? undefined : 'Enter an integer >= 1',
            onApply: (raw) => {
              const next = parsePositiveIntInput(raw)
              if (next === undefined) {
                return undefined
              }
              this.maxAgents = next
              this.applyPatch({ maxAgents: next })
              return String(next)
            },
          }),
      },
      {
        id: 'maxTime',
        label: 'Max time',
        description:
          'Optional wall-clock timeout (--max-time, e.g. 45m, 2h). Enter "none" or empty to clear.',
        currentValue: this.maxTimeMs !== undefined ? formatDurationMs(this.maxTimeMs) : 'none',
        submenu: (currentValue, done) =>
          openInlineEditor(done, {
            title: 'Max wall-clock time',
            subtitle: 'Duration like 30m, 1h30m, 4h, or "none" for unlimited.',
            initialValue: currentValue === 'none' ? '' : currentValue,
            placeholder: 'e.g. 60m or none',
            presets: ['none', '15m', '30m', '1h', '2h'],
            validate: (raw) => parseOptionalDurationInput(raw, { allowNoneKeyword: true }).error,
            onApply: (raw) => {
              const parsed = parseOptionalDurationInput(raw, { allowNoneKeyword: true })
              if (!parsed.ok) {
                return undefined
              }
              this.maxTimeMs = parsed.ms ?? undefined
              this.applyPatch({ maxTimeMs: parsed.ms ?? null })
              return this.maxTimeMs !== undefined ? formatDurationMs(this.maxTimeMs) : 'none'
            },
          }),
      },
      {
        id: 'maxCost',
        label: 'Max cost (USD)',
        description:
          'Optional aggregate spend cap in USD (--max-cost). Enter "none" or empty to clear.',
        currentValue: this.maxCost !== undefined ? `$${String(this.maxCost)}` : 'none',
        submenu: (currentValue, done) =>
          openInlineEditor(done, {
            title: 'Max cost cap (USD)',
            subtitle: 'Positive dollar amount (e.g. 25) or "none" for unlimited.',
            initialValue: currentValue === 'none' ? '' : currentValue.replace(/^\$/, ''),
            placeholder: 'e.g. 25 or none',
            presets: ['none', '5', '10', '25', '50'],
            validate: (raw) => parseOptionalCostInput(raw, { allowNoneKeyword: true }).error,
            onApply: (raw) => {
              const parsed = parseOptionalCostInput(raw, { allowNoneKeyword: true })
              if (!parsed.ok) {
                return undefined
              }
              this.maxCost = parsed.cost ?? undefined
              this.applyPatch({ maxCost: parsed.cost ?? null })
              return this.maxCost !== undefined ? `$${String(this.maxCost)}` : 'none'
            },
          }),
      },
      {
        id: 'saveScope',
        label: 'Defaults scope',
        description:
          'Target file for [s] Save Defaults: project (.sprawl/config.json) or user (~/.sprawl/config.json). Theme always saves globally.',
        currentValue: CONFIG_SCOPE_LABELS[this.saveScope],
        values: [CONFIG_SCOPE_LABELS.project, CONFIG_SCOPE_LABELS.user],
      },
      {
        id: 'theme',
        label: 'Theme',
        description:
          'Terminal palette appearance (auto-saved globally to ~/.sprawl/config.json): auto, dark, or light.',
        currentValue: this.themeMode,
        values: ['auto', 'dark', 'light'],
      },
    ]

    this.settingsList = new SettingsList(
      items,
      6,
      // Omit redundant "[Esc] Close" here (shown in sticky footer below) so the hint stays <= 46 cols at 50-col overlay width.
      createExposureSettingsTheme(theme, () => this.isFocused, { cancelHint: '' }),
      (id, newValue) => {
        if (id === 'saveScope') {
          this.saveScope = newValue === CONFIG_SCOPE_LABELS.user ? 'user' : 'project'
          this.invalidate()
        } else if (id === 'theme' && isThemeMode(newValue)) {
          this.themeMode = newValue
          this.callbacks.onThemeChange?.(newValue)
          const baseLabel =
            newValue === 'auto'
              ? `Theme set to auto (${this.theme.appearance})`
              : `Theme set to ${newValue}`
          const persistTheme = this.callbacks.onPersistTheme
          if (persistTheme !== undefined) {
            invokePersistCallback(() => persistTheme(newValue), {
              onSuccess: () => {
                this.statusNotice = `${baseLabel} · saved → ~/.sprawl/config.json`
                this.statusNoticeIsError = false
                this.invalidate()
              },
              onError: (message) => {
                this.statusNotice = `${baseLabel} · save failed: ${message}`
                this.statusNoticeIsError = true
                this.invalidate()
              },
            })
          } else {
            this.statusNotice = `${baseLabel}.`
            this.statusNoticeIsError = false
          }
          this.invalidate()
        }
      },
      () => {
        this.callbacks.onClose()
      },
    )
  }

  setState(nextState: ExposureState): void {
    if (this.state === nextState) {
      return
    }
    this.state = nextState
    this.maxConcurrent = nextState.maxConcurrent
    this.maxAgents = nextState.maxAgents
    this.settingsList.updateValue('maxConcurrent', String(this.maxConcurrent))
    this.settingsList.updateValue('maxAgents', String(this.maxAgents))
    if (nextState.settings) {
      this.maxTimeMs = nextState.settings.maxTimeMs
      this.maxCost = nextState.settings.maxCost
      this.settingsList.updateValue(
        'maxTime',
        this.maxTimeMs !== undefined ? formatDurationMs(this.maxTimeMs) : 'none',
      )
      this.settingsList.updateValue(
        'maxCost',
        this.maxCost !== undefined ? `$${String(this.maxCost)}` : 'none',
      )
    }
    this.invalidate()
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    if (this.activeSubmenu) {
      this.activeSubmenu.focused = value
    }
    this.invalidate()
  }

  getStatusNotice(): string | undefined {
    return this.statusNotice
  }

  getSaveScope(): ConfigScope {
    return this.saveScope
  }

  getThemeMode(): ThemeMode {
    return this.themeMode
  }

  private applyPatch(patch: LiveGuardrailUpdate): void {
    this.statusNotice = 'Updated live run guardrails.'
    this.statusNoticeIsError = false
    const res = this.callbacks.onUpdateGuardrails?.(patch)
    if (res && typeof res.catch === 'function') {
      void res.catch((error: unknown) => {
        this.statusNotice = `Update failed: ${error instanceof Error ? error.message : String(error)}`
        this.statusNoticeIsError = true
        this.invalidate()
      })
    }
  }

  private triggerSaveDefaults(): void {
    const saveDefaults = this.callbacks.onSaveDefaults
    if (!saveDefaults) {
      this.statusNotice = 'Saving defaults is unavailable in read-only mode.'
      this.statusNoticeIsError = true
      this.invalidate()
      return
    }
    const payload = {
      maxConcurrent: this.maxConcurrent,
      maxAgents: this.maxAgents,
      ...(this.maxTimeMs !== undefined ? { maxTimeMs: this.maxTimeMs } : {}),
      ...(this.maxCost !== undefined ? { maxCost: this.maxCost } : {}),
    }
    invokeSaveDefaultsCallback(() => saveDefaults(this.saveScope, payload), this.saveScope, {
      onSuccess: (notice) => {
        this.statusNotice = notice
        this.statusNoticeIsError = false
        this.invalidate()
      },
      onError: (message) => {
        this.statusNotice = `Save failed: ${message}`
        this.statusNoticeIsError = true
        this.invalidate()
      },
    })
  }

  handleInput(data: string): void {
    if (!this.activeSubmenu && (decodePrintableKey(data) ?? data) === 's') {
      this.triggerSaveDefaults()
      return
    }
    const listInput = this.activeSubmenu === undefined ? normalizeSettingsListInput(data) : data
    this.settingsList.handleInput(listInput)
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMaxHeight = undefined
    this.cachedLines = undefined
    this.settingsList.invalidate()
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const rawMaxHeight = this.getMaxHeight?.()
    const maxHeight = rawMaxHeight !== undefined ? Math.max(1, Math.floor(rawMaxHeight)) : undefined

    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedMaxHeight === maxHeight
    ) {
      return this.cachedLines
    }

    const { theme, state } = this
    const live = state.settings
    const padded = safeWidth >= 5
    const innerWidth = padded ? safeWidth - 4 : safeWidth

    // Sharp 0px Exposure Record Z4 sheet framed by single Z5 hairline rules (zero FILTRATION on chrome).
    const hairlineRule = theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z4')
    const sheetRow = (content: string): string =>
      padded
        ? theme.paintLine(
            `${theme.style('│', 'Z5')} ${theme.paintLine(content, innerWidth, 'Z4')} ${theme.style('│', 'Z5')}`,
            safeWidth,
            'Z4',
          )
        : theme.paintLine(content, safeWidth, 'Z4')

    const headerLeft = `${theme.filtrationPill('SETTINGS')} ${theme.style(state.runId, 'Z10', undefined, { bold: true })}`
    const headerRight = theme.style(
      `${state.mode}/${live?.workspaceMode ?? (state.mode === 'repo' ? 'worktree' : 'sandbox')}`,
      'Z8',
    )
    const headerRow = sheetRow(theme.alignLeftRight(headerLeft, headerRight, innerWidth, 'Z4'))
    const dividerRow = sheetRow(theme.style('─'.repeat(innerWidth), 'Z5'))

    // Compact read-only run summary
    const poolSummary =
      live && live.activePoolNames.length > 0 ? live.activePoolNames.join(', ') : 'default'
    const verifySummary =
      state.verifyMode === 'open-ended'
        ? 'open-ended (Critic + Gate)'
        : `${state.verifyMode}${live?.verifyCmd ? `: ${live.verifyCmd}` : ''}`
    const fullSummaryLines: string[] = [
      sheetRow(
        `${theme.style('CONFIG', 'Z8')} · ${theme.style(`-n ${String(state.branchFactor)} · depth ${String(state.maxDepth)} · sandbox ${live?.sandbox ? 'on' : 'off'}`, 'Z9')}`,
      ),
      sheetRow(
        `${theme.style('POOL', 'Z8')}   · ${theme.style(poolSummary, 'Z9')}${live?.criticProfileName ? theme.style(` · critic=${live.criticProfileName}`, 'Z8') : ''}`,
      ),
      sheetRow(`${theme.style('VERIFY', 'Z8')} · ${theme.style(verifySummary, 'Z9')}`),
      sheetRow(theme.style('─'.repeat(innerWidth), 'Z5')),
    ]
    const compactSummaryLines: string[] = [
      sheetRow(
        `${theme.style('CONFIG', 'Z8')} · ${theme.style(`-n ${String(state.branchFactor)} · d${String(state.maxDepth)} · ${poolSummary}`, 'Z9')}`,
      ),
      sheetRow(theme.style('─'.repeat(innerWidth), 'Z5')),
    ]

    // SettingsList or active submenu
    const listLines = this.settingsList.render(innerWidth).map((row) => sheetRow(row))

    // Sticky status notice (hidden while editing a submenu so submenu input never gets squeezed)
    const noticeLines: string[] = []
    if (this.activeSubmenu === undefined && this.statusNotice !== undefined) {
      const noticeToken = this.statusNoticeIsError ? 'FILTRATION' : 'Z10'
      const noticeWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, innerWidth))
      for (const wrapped of wrapTextWithAnsi(
        theme.style(this.statusNotice, noticeToken, undefined, { bold: true }),
        noticeWidth,
      )) {
        noticeLines.push(sheetRow(wrapped))
      }
    }

    const submenuActive = this.activeSubmenu !== undefined
    const canSaveDefaults = this.callbacks.onSaveDefaults !== undefined && !submenuActive
    const saveAction = `${theme.hotkey('s', canSaveDefaults)} ${theme.style('Save Defaults', canSaveDefaults ? 'Z10' : 'Z7', undefined, { bold: canSaveDefaults })}`
    const fullFooterHint = submenuActive
      ? '[Enter] Apply · [Esc] Back'
      : '[j/k/↑↓] Move · [Enter] Edit · [Esc] Close'
    const compactFooterHint = submenuActive
      ? '[Enter] Apply · [Esc] Back'
      : '[Enter] Edit · [Esc] Close'
    const fullFooter = [saveAction, theme.style(fullFooterHint, 'Z8')].join('  ')
    const footerActions =
      visibleWidth(fullFooter) <= innerWidth
        ? fullFooter
        : [saveAction, theme.style(compactFooterHint, 'Z8')].join('  ')
    const footerRow = sheetRow(footerActions)

    const chromeLines = padded ? 6 : 2
    const availableForContent =
      maxHeight !== undefined
        ? Math.max(0, maxHeight - chromeLines - noticeLines.length)
        : undefined

    let bodyLines: string[]
    if (
      availableForContent !== undefined &&
      fullSummaryLines.length + listLines.length > availableForContent
    ) {
      if (this.activeSubmenu !== undefined) {
        // Prioritize the active submenu input, error, and hint over passive summary lines
        bodyLines = listLines.slice(0, availableForContent)
      } else if (compactSummaryLines.length + listLines.length <= availableForContent) {
        bodyLines = [...compactSummaryLines, ...listLines]
      } else {
        bodyLines = [...compactSummaryLines, ...listLines].slice(0, availableForContent)
      }
    } else {
      bodyLines = [...fullSummaryLines, ...listLines]
    }

    const allLines = padded
      ? [
          hairlineRule,
          headerRow,
          dividerRow,
          ...bodyLines,
          ...noticeLines,
          dividerRow,
          footerRow,
          hairlineRule,
        ]
      : [headerRow, ...bodyLines, ...noticeLines, footerRow]

    const lines =
      maxHeight !== undefined && allLines.length > maxHeight
        ? padded && maxHeight >= 4
          ? [
              hairlineRule,
              headerRow,
              ...bodyLines.slice(0, Math.max(0, maxHeight - 4 - noticeLines.length)),
              ...noticeLines.slice(0, Math.max(0, maxHeight - 4)),
              footerRow,
              hairlineRule,
            ]
          : allLines.slice(0, maxHeight)
        : allLines

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (line !== undefined && visibleWidth(line) > safeWidth) {
        lines[i] = theme.paintLine(line, safeWidth, 'Z4')
      }
    }

    this.cachedWidth = safeWidth
    this.cachedMaxHeight = maxHeight
    this.cachedLines = lines
    return lines
  }
}
