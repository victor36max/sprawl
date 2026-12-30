import {
  type Component,
  type Focusable,
  Key,
  matchesKey,
  type SettingItem,
  SettingsList,
  visibleWidth,
} from '@earendil-works/pi-tui'
import {
  formatDurationMs,
  parseDurationMs,
  type ConfigFile,
  type ConfigScope,
  type VerifyDirection,
  type WorkspaceModeOption,
} from '@/config/index'
import { createExposureSettingsTheme, InlineValueEditorSubmenu } from './settings-submenus'
import type { ExposureTheme } from './theme'
import type { ExposureState } from './types'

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
  readonly configSnapshot?: ConfigFile
}

export interface LiveGuardrailUpdate {
  readonly maxConcurrent?: number
  readonly maxAgents?: number
  readonly maxTimeMs?: number | null
  readonly maxCost?: number | null
}

export interface SettingsOverlayCallbacks {
  readonly onUpdateGuardrails?: (patch: LiveGuardrailUpdate) => void | Promise<void>
  readonly onSaveDefaults?: (
    scope: ConfigScope,
    guardrails: {
      readonly maxConcurrent: number
      readonly maxAgents: number
      readonly maxTimeMs?: number
      readonly maxCost?: number
    },
  ) => string | void | Promise<string | void>
  readonly onClose: () => void
}

const SCOPE_LABELS: Readonly<Record<ConfigScope, string>> = {
  project: 'project (.sprawl/config.json)',
  user: 'user (~/.sprawl/config.json)',
}

function parsePositiveIntInput(raw: string): number | undefined {
  if (!/^[1-9]\d*$/.test(raw)) {
    return undefined
  }
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function parseOptionalDurationInput(raw: string): {
  readonly ok: boolean
  readonly ms?: number | null
  readonly error?: string
} {
  if (raw.length === 0 || raw.toLowerCase() === 'none') {
    return { ok: true, ms: null }
  }
  try {
    return { ok: true, ms: parseDurationMs(raw) }
  } catch {
    return { ok: false, error: 'Use duration like 30m, 2h, 90s, or "none"' }
  }
}

function parseOptionalCostInput(raw: string): {
  readonly ok: boolean
  readonly cost?: number | null
  readonly error?: string
} {
  const cleaned = raw.replace(/^\$/, '').trim()
  if (cleaned.length === 0 || cleaned.toLowerCase() === 'none') {
    return { ok: true, cost: null }
  }
  const value = Number(cleaned)
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, error: 'Enter a positive USD amount (e.g. 25) or "none"' }
  }
  return { ok: true, cost: value }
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
  private activeSubmenu: InlineValueEditorSubmenu | undefined
  private statusNotice: string | undefined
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

    const items: SettingItem[] = [
      {
        id: 'maxConcurrent',
        label: 'Max concurrent',
        description:
          'Runtime concurrency semaphore slots (--max-concurrent). Increasing drains queued agents immediately.',
        currentValue: String(this.maxConcurrent),
        submenu: (currentValue, done) => {
          const editor = new InlineValueEditorSubmenu({
            title: 'Max concurrent slots',
            subtitle: 'Active agent processes permitted simultaneously (>= 1).',
            initialValue: currentValue,
            presets: ['2', '4', '6', '8', '12'],
            theme: this.theme,
            bgToken: 'Z4',
            validate: (raw) =>
              parsePositiveIntInput(raw) !== undefined ? undefined : 'Enter an integer >= 1',
            onConfirm: (raw) => {
              this.activeSubmenu = undefined
              const next = parsePositiveIntInput(raw)
              if (next !== undefined) {
                this.maxConcurrent = next
                this.applyPatch({ maxConcurrent: next })
                done(String(next))
                this.invalidate()
                return
              }
              done()
            },
            onCancel: () => {
              this.activeSubmenu = undefined
              done()
              this.invalidate()
            },
          })
          editor.focused = this.isFocused
          this.activeSubmenu = editor
          return editor
        },
      },
      {
        id: 'maxAgents',
        label: 'Max agents',
        description:
          'Hard cap on total spawned workers for this run (--max-agents). Raise to unlock further expansion.',
        currentValue: String(this.maxAgents),
        submenu: (currentValue, done) => {
          const editor = new InlineValueEditorSubmenu({
            title: 'Max agents cap',
            subtitle: 'Total spawned worker limit for this run (>= 1).',
            initialValue: currentValue,
            presets: ['6', '12', '20', '30', '50'],
            theme: this.theme,
            bgToken: 'Z4',
            validate: (raw) =>
              parsePositiveIntInput(raw) !== undefined ? undefined : 'Enter an integer >= 1',
            onConfirm: (raw) => {
              this.activeSubmenu = undefined
              const next = parsePositiveIntInput(raw)
              if (next !== undefined) {
                this.maxAgents = next
                this.applyPatch({ maxAgents: next })
                done(String(next))
                this.invalidate()
                return
              }
              done()
            },
            onCancel: () => {
              this.activeSubmenu = undefined
              done()
              this.invalidate()
            },
          })
          editor.focused = this.isFocused
          this.activeSubmenu = editor
          return editor
        },
      },
      {
        id: 'maxTime',
        label: 'Max time',
        description:
          'Optional wall-clock timeout (--max-time, e.g. 45m, 2h). Enter "none" or empty to clear.',
        currentValue: this.maxTimeMs !== undefined ? formatDurationMs(this.maxTimeMs) : 'none',
        submenu: (currentValue, done) => {
          const editor = new InlineValueEditorSubmenu({
            title: 'Max wall-clock time',
            subtitle: 'Duration like 30m, 1h30m, 4h, or "none" for unlimited.',
            initialValue: currentValue === 'none' ? '' : currentValue,
            placeholder: 'e.g. 60m or none',
            presets: ['none', '15m', '30m', '1h', '2h'],
            theme: this.theme,
            bgToken: 'Z4',
            validate: (raw) => parseOptionalDurationInput(raw).error,
            onConfirm: (raw) => {
              this.activeSubmenu = undefined
              const parsed = parseOptionalDurationInput(raw)
              if (parsed.ok) {
                this.maxTimeMs = parsed.ms ?? undefined
                this.applyPatch({ maxTimeMs: parsed.ms ?? null })
                done(this.maxTimeMs !== undefined ? formatDurationMs(this.maxTimeMs) : 'none')
                this.invalidate()
                return
              }
              done()
            },
            onCancel: () => {
              this.activeSubmenu = undefined
              done()
              this.invalidate()
            },
          })
          editor.focused = this.isFocused
          this.activeSubmenu = editor
          return editor
        },
      },
      {
        id: 'maxCost',
        label: 'Max cost (USD)',
        description:
          'Optional aggregate spend cap in USD (--max-cost). Enter "none" or empty to clear.',
        currentValue: this.maxCost !== undefined ? `$${String(this.maxCost)}` : 'none',
        submenu: (currentValue, done) => {
          const editor = new InlineValueEditorSubmenu({
            title: 'Max cost cap (USD)',
            subtitle: 'Positive dollar amount (e.g. 25) or "none" for unlimited.',
            initialValue: currentValue === 'none' ? '' : currentValue.replace(/^\$/, ''),
            placeholder: 'e.g. 25 or none',
            presets: ['none', '5', '10', '25', '50'],
            theme: this.theme,
            bgToken: 'Z4',
            validate: (raw) => parseOptionalCostInput(raw).error,
            onConfirm: (raw) => {
              this.activeSubmenu = undefined
              const parsed = parseOptionalCostInput(raw)
              if (parsed.ok) {
                this.maxCost = parsed.cost ?? undefined
                this.applyPatch({ maxCost: parsed.cost ?? null })
                done(this.maxCost !== undefined ? `$${String(this.maxCost)}` : 'none')
                this.invalidate()
                return
              }
              done()
            },
            onCancel: () => {
              this.activeSubmenu = undefined
              done()
              this.invalidate()
            },
          })
          editor.focused = this.isFocused
          this.activeSubmenu = editor
          return editor
        },
      },
      {
        id: 'saveScope',
        label: 'Defaults scope',
        description: 'Target file used when saving defaults via [Ctrl+S].',
        currentValue: SCOPE_LABELS[this.saveScope],
        values: [SCOPE_LABELS.project, SCOPE_LABELS.user],
      },
    ]

    this.settingsList = new SettingsList(
      items,
      6,
      createExposureSettingsTheme(theme),
      (id, newValue) => {
        if (id === 'saveScope') {
          this.saveScope = newValue === SCOPE_LABELS.user ? 'user' : 'project'
          this.invalidate()
        }
      },
      () => {
        this.callbacks.onClose()
      },
    )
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

  private applyPatch(patch: LiveGuardrailUpdate): void {
    this.statusNotice = 'Updated live run guardrails.'
    const res = this.callbacks.onUpdateGuardrails?.(patch)
    if (res && typeof res.catch === 'function') {
      void res.catch((error: unknown) => {
        this.statusNotice = `Update failed: ${error instanceof Error ? error.message : String(error)}`
        this.invalidate()
      })
    }
  }

  private triggerSaveDefaults(): void {
    if (!this.callbacks.onSaveDefaults) {
      this.statusNotice = 'Saving defaults is unavailable in read-only mode.'
      this.invalidate()
      return
    }
    const payload = {
      maxConcurrent: this.maxConcurrent,
      maxAgents: this.maxAgents,
      ...(this.maxTimeMs !== undefined ? { maxTimeMs: this.maxTimeMs } : {}),
      ...(this.maxCost !== undefined ? { maxCost: this.maxCost } : {}),
    }
    try {
      const result = this.callbacks.onSaveDefaults(this.saveScope, payload)
      if (result instanceof Promise) {
        void result
          .then((savedPath) => {
            this.statusNotice = savedPath
              ? `Saved defaults → ${savedPath}`
              : `Saved defaults (${this.saveScope}).`
            this.invalidate()
          })
          .catch((error: unknown) => {
            this.statusNotice = `Save failed: ${error instanceof Error ? error.message : String(error)}`
            this.invalidate()
          })
      } else {
        this.statusNotice =
          typeof result === 'string' && result.length > 0
            ? `Saved defaults → ${result}`
            : `Saved defaults (${this.saveScope}).`
        this.invalidate()
      }
    } catch (error) {
      this.statusNotice = `Save failed: ${error instanceof Error ? error.message : String(error)}`
      this.invalidate()
    }
  }

  handleInput(data: string): void {
    if (!this.activeSubmenu && matchesKey(data, Key.ctrl('s'))) {
      this.triggerSaveDefaults()
      return
    }
    this.settingsList.handleInput(data)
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
    const framed = safeWidth >= 5
    const innerWidth = framed ? safeWidth - 4 : safeWidth

    const frameTop = theme.paintLine(
      theme.style(`╭${'─'.repeat(Math.max(0, safeWidth - 2))}╮`, 'FILTRATION'),
      safeWidth,
      'Z4',
    )
    const frameBottom = theme.paintLine(
      theme.style(`╰${'─'.repeat(Math.max(0, safeWidth - 2))}╯`, 'FILTRATION'),
      safeWidth,
      'Z4',
    )
    const frameRow = (content: string): string =>
      framed
        ? theme.paintLine(
            `${theme.style('│', 'FILTRATION')} ${theme.paintLine(content, innerWidth, 'Z4')} ${theme.style('│', 'FILTRATION')}`,
            safeWidth,
            'Z4',
          )
        : theme.paintLine(content, safeWidth, 'Z4')

    const headerLeft = `${theme.filtrationPill('SETTINGS')} ${theme.style(state.runId, 'Z10', undefined, { bold: true })}`
    const headerRight = theme.style(
      `${state.mode}/${live?.workspaceMode ?? (state.mode === 'repo' ? 'worktree' : 'sandbox')}`,
      'Z8',
    )
    const headerRow = frameRow(theme.alignLeftRight(headerLeft, headerRight, innerWidth, 'Z4'))
    const dividerRow = frameRow(theme.style('─'.repeat(innerWidth), 'Z5'))

    const bodyLines: string[] = []

    // Compact read-only run summary
    const poolSummary =
      live && live.activePoolNames.length > 0 ? live.activePoolNames.join(', ') : 'default'
    const verifySummary =
      state.verifyMode === 'open-ended'
        ? 'open-ended (Critic + Gate)'
        : `${state.verifyMode}${live?.verifyCmd ? `: ${live.verifyCmd}` : ''}`
    bodyLines.push(
      frameRow(
        `${theme.style('CONFIG', 'Z8')} · ${theme.style(`-n ${String(state.branchFactor)} · depth ${String(state.maxDepth)} · sandbox ${live?.sandbox ? 'on' : 'off'}`, 'Z9')}`,
      ),
    )
    bodyLines.push(
      frameRow(
        `${theme.style('POOL', 'Z8')}   · ${theme.style(poolSummary, 'Z9')}${live?.criticProfileName ? theme.style(` · critic=${live.criticProfileName}`, 'Z8') : ''}`,
      ),
    )
    bodyLines.push(frameRow(`${theme.style('VERIFY', 'Z8')} · ${theme.style(verifySummary, 'Z9')}`))
    bodyLines.push(frameRow(theme.style('─'.repeat(innerWidth), 'Z5')))

    // SettingsList or active submenu
    for (const row of this.settingsList.render(innerWidth)) {
      bodyLines.push(frameRow(row))
    }

    if (this.statusNotice !== undefined) {
      bodyLines.push(
        frameRow(theme.style(this.statusNotice, 'FILTRATION', undefined, { bold: true })),
      )
    }

    const footerActions = [
      `${theme.hotkey('^S', true)} ${theme.style('Save Defaults', 'Z10', undefined, { bold: true })}`,
      theme.style('[Enter] Edit · [Esc] Close', 'Z8'),
    ].join('  ')
    const footerRow = frameRow(footerActions)

    const allLines = framed
      ? [frameTop, headerRow, dividerRow, ...bodyLines, dividerRow, footerRow, frameBottom]
      : [headerRow, ...bodyLines, footerRow]

    const lines =
      maxHeight !== undefined && allLines.length > maxHeight
        ? framed && maxHeight >= 4
          ? [
              frameTop,
              headerRow,
              ...bodyLines.slice(0, Math.max(0, maxHeight - 4)),
              footerRow,
              frameBottom,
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
