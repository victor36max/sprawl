import {
  type Component,
  decodePrintableKey,
  Editor,
  type Focusable,
  Key,
  matchesKey,
  type SettingItem,
  SettingsList,
  truncateToWidth,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type {
  CliConfigOverrides,
  ConfigFile,
  ConfigScope,
  HarnessProfile,
  ThemeMode,
  VerifyDirection,
  WorkspaceModeOption,
} from '@/config/index'
import {
  CONFIG_SCOPE_LABELS,
  type LauncherDraftConfig,
  type LauncherVerifyMode,
  parseNonNegativeIntInput,
  parseOptionalCostInput,
  parseOptionalDurationInput,
  parsePositiveIntInput,
  validateLauncherDraft,
} from './launcher-types'
import {
  formatPoolInlineSummary,
  HarnessPoolSubmenu,
  type DiscoverModelsFn,
} from './harness-pool-submenu'
import {
  createExposureEditorTheme,
  createExposureSettingsTheme,
  createManagedInlineValueSubmenu,
  type InlineValueEditorSubmenu,
  invokeSaveDefaultsCallback,
} from './settings-submenus'
import type { ExposureTheme, ZoneToken } from './theme'
import { PROSE_MAX_MEASURE, resolveViewportBreakpoint } from './types'

export type ConfiguratorFocusZone = 'prompt' | 'settings'

export interface RunConfiguratorCallbacks {
  readonly onLaunch: (payload: {
    readonly prompt: string
    readonly overrides: CliConfigOverrides
    readonly configFile: ConfigFile
    readonly profiles: Readonly<Record<string, HarnessProfile>>
    readonly criticProfile?: string
  }) => void
  readonly onSaveDefaults: (
    configFile: ConfigFile,
    scope: ConfigScope,
  ) => string | void | Promise<string | void>
  readonly discoverModels?: DiscoverModelsFn
  readonly signal?: AbortSignal
  readonly onThemeChange?: (theme: ThemeMode) => void
  readonly onStateChanged?: () => void
  readonly onFocusZoneChanged?: (zone: ConfiguratorFocusZone) => void
  readonly getMinRows?: () => number
}

function isWorkspaceModeOption(value: string): value is WorkspaceModeOption {
  return value === 'auto' || value === 'worktree' || value === 'shared' || value === 'sandbox'
}

function isThemeMode(value: string): value is ThemeMode {
  return value === 'auto' || value === 'dark' || value === 'light'
}

function isLauncherVerifyMode(value: string): value is LauncherVerifyMode {
  return value === 'none' || value === 'pass-fail' || value === 'numeric'
}

function isVerifyDirection(value: string): value is VerifyDirection {
  return value === 'max' || value === 'min'
}

function stripMouseFocus(result: TuiMouseEventResult | undefined): TuiMouseEventResult | undefined {
  if (!result) {
    return undefined
  }
  const { focus, ...rest } = result
  return focus ? { ...rest, handled: true } : rest
}

export class RunConfiguratorPane implements Component, Focusable {
  readonly capturesViewportInput = true
  private readonly theme: ExposureTheme
  private readonly callbacks: RunConfiguratorCallbacks
  private readonly promptEditor: Editor
  private settingsList!: SettingsList

  private draft: LauncherDraftConfig
  private focusZone: ConfiguratorFocusZone = 'prompt'
  private activeSubmenu: (Component & Focusable & { dispose?: () => void }) | undefined
  private readonly parentSignal: AbortSignal | undefined
  private readonly discoveryAbortController = new AbortController()
  private readonly onParentAbort: () => void
  private disposed = false
  private isFocused = false
  private errorMessages: readonly string[] = []
  private statusNotice: string | undefined
  private lastStackedSettingsStartRow = 0
  private lastWideLeftWidth = 0
  private lastRenderedWidth = 0

  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    tui: TUI,
    initialDraft: LauncherDraftConfig,
    theme: ExposureTheme,
    callbacks: RunConfiguratorCallbacks,
  ) {
    this.draft = initialDraft
    this.theme = theme
    this.callbacks = callbacks
    this.parentSignal = callbacks.signal
    this.onParentAbort = () => {
      this.dispose()
    }
    if (this.parentSignal !== undefined) {
      if (this.parentSignal.aborted) {
        this.disposed = true
        this.discoveryAbortController.abort()
      } else {
        this.parentSignal.addEventListener('abort', this.onParentAbort, { once: true })
      }
    }

    this.promptEditor = new Editor(
      tui,
      createExposureEditorTheme(theme, () => this.isFocused && this.focusZone === 'prompt'),
      {
        paddingX: 1,
      },
    )
    if (initialDraft.prompt.length > 0) {
      this.promptEditor.setText(initialDraft.prompt)
    }
    this.promptEditor.onChange = (text: string) => {
      this.draft = { ...this.draft, prompt: text }
      if (this.errorMessages.length > 0) {
        this.errorMessages = []
      }
      this.invalidate()
      this.callbacks.onStateChanged?.()
    }
    this.promptEditor.onSubmit = (text: string) => {
      this.draft = { ...this.draft, prompt: text }
      // Restore text in editor (Editor.onSubmit clears itself before calling onSubmit)
      this.promptEditor.setText(text)
      this.attemptLaunch()
    }

    this.rebuildSettingsList()
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.syncChildFocus()
    this.invalidate()
  }

  getFocusZone(): ConfiguratorFocusZone {
    return this.focusZone
  }

  setFocusZone(zone: ConfiguratorFocusZone): void {
    if (zone === 'prompt' && this.activeSubmenu !== undefined) {
      this.dismissActiveSubmenu()
    }
    if (this.focusZone === zone) {
      return
    }
    this.focusZone = zone
    this.syncChildFocus()
    this.invalidate()
    this.callbacks.onFocusZoneChanged?.(zone)
    this.callbacks.onStateChanged?.()
  }

  private dismissActiveSubmenu(): void {
    this.activeSubmenu?.dispose?.()
    let guard = 0
    while (this.activeSubmenu !== undefined && guard < 6) {
      this.activeSubmenu.handleInput?.('\u001b')
      guard += 1
    }
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    if (this.parentSignal !== undefined) {
      this.parentSignal.removeEventListener('abort', this.onParentAbort)
    }
    this.activeSubmenu?.dispose?.()
    this.discoveryAbortController.abort()
  }

  isTextInputActive(): boolean {
    return this.focusZone === 'prompt' || this.activeSubmenu !== undefined
  }

  hasActiveSubmenu(): boolean {
    return this.activeSubmenu !== undefined
  }

  canLaunch(): boolean {
    return (
      !this.hasActiveSubmenu() &&
      this.draft.prompt.trim().length > 0 &&
      this.draft.activePool.length > 0
    )
  }

  canSaveDefaults(): boolean {
    return !this.hasActiveSubmenu() && this.draft.activePool.length > 0
  }

  getStackedSettingsStartRow(): number {
    return this.lastStackedSettingsStartRow
  }

  getDraft(): LauncherDraftConfig {
    return this.draft
  }

  getErrors(): readonly string[] {
    return this.errorMessages
  }

  getStatusNotice(): string | undefined {
    return this.statusNotice
  }

  setPromptText(text: string): void {
    this.draft = { ...this.draft, prompt: text }
    this.promptEditor.setText(text)
    this.invalidate()
    this.callbacks.onStateChanged?.()
  }

  private syncChildFocus(): void {
    this.promptEditor.focused = this.isFocused && this.focusZone === 'prompt'
    if (this.activeSubmenu) {
      this.activeSubmenu.focused = this.isFocused && this.focusZone === 'settings'
    }
  }

  private availableCriticValues(): string[] {
    const names = new Set<string>([...Object.keys(this.draft.profiles), ...this.draft.activePool])
    return ['auto', ...names]
  }

  private openInlineEditor(
    done: (selectedValue?: string) => void,
    config: {
      readonly title: string
      readonly subtitle: string
      readonly initialValue: string
      readonly placeholder?: string
      readonly presets?: readonly string[]
      readonly validate?: (raw: string) => string | undefined
      readonly onApply: (raw: string) => string | undefined
    },
  ): InlineValueEditorSubmenu {
    return createManagedInlineValueSubmenu({
      ...config,
      theme: this.theme,
      bgToken: 'Z4',
      isFocused: this.isFocused && this.focusZone === 'settings',
      onSubmenuChange: (submenu) => {
        if (this.activeSubmenu === submenu) {
          return
        }
        this.activeSubmenu = submenu
        this.invalidate()
        this.callbacks.onStateChanged?.()
      },
      done,
      onAfterChange: () => {
        this.invalidate()
        this.callbacks.onStateChanged?.()
      },
    })
  }

  private rebuildSettingsList(preserveId?: string): void {
    const items: SettingItem[] = [
      {
        id: 'branchFactor',
        label: 'Max Branch (-n)',
        description:
          'Maximum children a parent may spawn per expansion (parent chooses 1..N; presets 2–5 or custom >= 1).',
        currentValue: String(this.draft.branchFactor),
        submenu: (currentValue, done) =>
          this.openInlineEditor(done, {
            title: 'Max Branch (-n)',
            subtitle: 'Select a preset (2, 3, 4, 5) or type any positive integer.',
            initialValue: currentValue,
            presets: ['2', '3', '4', '5'],
            validate: (raw) =>
              parsePositiveIntInput(raw) !== undefined ? undefined : 'Must be an integer >= 1',
            onApply: (raw) => {
              const next = parsePositiveIntInput(raw)
              if (next === undefined) {
                return undefined
              }
              this.draft = { ...this.draft, branchFactor: next }
              return String(next)
            },
          }),
      },
      {
        id: 'leadFraming',
        label: 'Lead Framing (a0)',
        description:
          'Start with a0 root coordinator to frame the problem and fan out 1..maxBranch tailored tracks (--no-lead to skip).',
        currentValue: this.draft.leadFraming ? 'on' : 'off',
        values: ['on', 'off'],
      },
      {
        id: 'maxDepth',
        label: 'Max depth',
        description: 'Maximum recursive tree depth (root is 0; standard range 1–5).',
        currentValue: String(this.draft.maxDepth),
        values: ['1', '2', '3', '4', '5'],
      },
      {
        id: 'maxAgents',
        label: 'Max agents',
        description: 'Hard cap on total spawned agents across the run (6–50 or custom).',
        currentValue: String(this.draft.maxAgents),
        submenu: (currentValue, done) =>
          this.openInlineEditor(done, {
            title: 'Max agents (--max-agents)',
            subtitle: 'Total worker budget for this run (presets 6–50 or custom integer >= 1).',
            initialValue: currentValue,
            presets: ['6', '12', '20', '30', '50'],
            validate: (raw) =>
              parsePositiveIntInput(raw) !== undefined ? undefined : 'Must be an integer >= 1',
            onApply: (raw) => {
              const next = parsePositiveIntInput(raw)
              if (next === undefined) {
                return undefined
              }
              this.draft = { ...this.draft, maxAgents: next }
              return String(next)
            },
          }),
      },
      {
        id: 'maxConcurrent',
        label: 'Max concurrent',
        description: 'Maximum simultaneous active agent processes (2–12 or custom).',
        currentValue: String(this.draft.maxConcurrent),
        submenu: (currentValue, done) =>
          this.openInlineEditor(done, {
            title: 'Max concurrent (--max-concurrent)',
            subtitle: 'Active worker semaphore slots (presets 2–12 or custom integer >= 1).',
            initialValue: currentValue,
            presets: ['2', '4', '6', '8', '12'],
            validate: (raw) =>
              parsePositiveIntInput(raw) !== undefined ? undefined : 'Must be an integer >= 1',
            onApply: (raw) => {
              const next = parsePositiveIntInput(raw)
              if (next === undefined) {
                return undefined
              }
              this.draft = { ...this.draft, maxConcurrent: next }
              return String(next)
            },
          }),
      },
      {
        id: 'sandbox',
        label: 'Sandbox',
        description: 'Restrict shell/network permissions on child agent CLIs (--sandbox).',
        currentValue: this.draft.sandbox ? 'on' : 'off',
        values: ['off', 'on'],
      },
      {
        id: 'workspaceMode',
        label: 'Workspace mode',
        description:
          this.draft.workspaceMode === 'shared'
            ? 'CAUTION: shared mode runs agents directly in the working directory without git worktree isolation.'
            : 'auto (worktree in git repos, sandbox outside), worktree, shared, or sandbox.',
        currentValue: this.draft.workspaceMode,
        values: ['auto', 'worktree', 'shared', 'sandbox'],
      },
      {
        id: 'harnessPool',
        label: 'Harness pool',
        description:
          'Toggle CLI profiles, pick discovered models, set thinking level, or add/clone/delete profiles.',
        currentValue: formatPoolInlineSummary(this.draft.activePool, this.draft.profiles),
        submenu: (_currentValue, done) => {
          const poolMenu = new HarnessPoolSubmenu({
            profiles: this.draft.profiles,
            activePool: this.draft.activePool,
            detectedHarnesses: this.draft.detectedHarnesses,
            theme: this.theme,
            bgToken: 'Z4',
            signal: this.discoveryAbortController.signal,
            ...(this.callbacks.discoverModels !== undefined
              ? { discoverModels: this.callbacks.discoverModels }
              : {}),
            onAsyncUpdate: () => {
              this.invalidate()
              this.callbacks.onStateChanged?.()
            },
            onDone: (result) => {
              this.activeSubmenu = undefined
              const nextCriticValid =
                this.draft.criticProfile !== undefined &&
                Object.hasOwn(result.profiles, this.draft.criticProfile)
              const { criticProfile: _prevCritic, ...draftWithoutCritic } = this.draft
              this.draft = {
                ...draftWithoutCritic,
                profiles: result.profiles,
                activePool: result.activePool,
                ...(nextCriticValid && this.draft.criticProfile !== undefined
                  ? { criticProfile: this.draft.criticProfile }
                  : {}),
              }
              done(formatPoolInlineSummary(result.activePool, result.profiles))
              this.rebuildSettingsList('harnessPool')
              this.invalidate()
              this.callbacks.onStateChanged?.()
            },
          })
          poolMenu.focused = this.isFocused && this.focusZone === 'settings'
          this.activeSubmenu = poolMenu
          this.invalidate()
          this.callbacks.onStateChanged?.()
          return poolMenu
        },
      },
      {
        id: 'criticProfile',
        label: 'Critic profile',
        description:
          'Profile used for Adversarial Critic in open-ended mode (auto selects diverse profile).',
        currentValue: this.draft.criticProfile ?? 'auto',
        values: this.availableCriticValues(),
      },
      {
        id: 'verifyMode',
        label: 'Verify mode',
        description:
          'none (Critic + Human Gate), pass-fail (exit 0 wins), or numeric (Best-of-Sprawl).',
        currentValue: this.draft.verifyMode,
        values: ['none', 'pass-fail', 'numeric'],
      },
      {
        id: 'verifyCmd',
        label: 'Verify command',
        description: 'Shell command executed inside candidate workspace on propose_solution.',
        currentValue:
          this.draft.verifyCmd.trim().length > 0 ? this.draft.verifyCmd.trim() : '(none)',
        submenu: (_currentValue, done) =>
          this.openInlineEditor(done, {
            title: 'Verifier command (--verify)',
            subtitle:
              'Command run in candidate workspace (leave empty for open-ended Critic mode).',
            initialValue: this.draft.verifyCmd,
            placeholder: 'e.g. bun test or ./bench.sh',
            onApply: (raw) => {
              const nextMode: LauncherVerifyMode =
                raw.length === 0
                  ? 'none'
                  : this.draft.verifyMode === 'none'
                    ? 'pass-fail'
                    : this.draft.verifyMode
              this.draft = {
                ...this.draft,
                verifyCmd: raw,
                verifyMode: nextMode,
              }
              this.settingsList.updateValue('verifyMode', nextMode)
              return raw.length > 0 ? raw : '(none)'
            },
          }),
      },
      {
        id: 'direction',
        label: 'Score direction',
        description: 'Numeric optimization direction (--direction max | min).',
        currentValue: this.draft.direction,
        values: ['max', 'min'],
      },
      {
        id: 'targetScore',
        label: 'Target score',
        description: 'Optional numeric score threshold to trigger instant winner cancellation.',
        currentValue:
          this.draft.targetScoreRaw.trim().length > 0 ? this.draft.targetScoreRaw.trim() : '(none)',
        submenu: (_currentValue, done) =>
          this.openInlineEditor(done, {
            title: 'Target score (--target-score)',
            subtitle: 'Optional finite number (requires numeric verify mode + verify command).',
            initialValue: this.draft.targetScoreRaw,
            placeholder: 'e.g. 95.5 or empty',
            validate: (raw) => {
              if (raw.length === 0) {
                return undefined
              }
              return Number.isFinite(Number(raw)) ? undefined : 'Must be a finite number'
            },
            onApply: (raw) => {
              this.draft = { ...this.draft, targetScoreRaw: raw }
              return raw.length > 0 ? raw : '(none)'
            },
          }),
      },
      {
        id: 'maxTime',
        label: 'Max time',
        description: 'Optional wall-clock duration cap (e.g. 30m, 2h, 90s).',
        currentValue:
          this.draft.maxTimeRaw.trim().length > 0 ? this.draft.maxTimeRaw.trim() : '(none)',
        submenu: (_currentValue, done) =>
          this.openInlineEditor(done, {
            title: 'Max time (--max-time)',
            subtitle: 'Optional duration such as 30m, 1h30m, or empty for no limit.',
            initialValue: this.draft.maxTimeRaw,
            placeholder: 'e.g. 60m',
            presets: ['', '15m', '30m', '1h', '2h'],
            validate: (raw) => parseOptionalDurationInput(raw).error,
            onApply: (raw) => {
              this.draft = { ...this.draft, maxTimeRaw: raw }
              return raw.length > 0 ? raw : '(none)'
            },
          }),
      },
      {
        id: 'maxCost',
        label: 'Max cost (USD)',
        description: 'Optional spend cap in USD (--max-cost).',
        currentValue:
          this.draft.maxCostRaw.trim().length > 0
            ? `$${this.draft.maxCostRaw.trim().replace(/^\$/, '')}`
            : '(none)',
        submenu: (_currentValue, done) =>
          this.openInlineEditor(done, {
            title: 'Max cost USD (--max-cost)',
            subtitle: 'Optional positive dollar cap (e.g. 25) or empty for no limit.',
            initialValue: this.draft.maxCostRaw.replace(/^\$/, ''),
            placeholder: 'e.g. 25',
            presets: ['', '5', '10', '25', '50'],
            validate: (raw) => parseOptionalCostInput(raw).error,
            onApply: (raw) => {
              const cleaned = raw.replace(/^\$/, '').trim()
              this.draft = { ...this.draft, maxCostRaw: cleaned }
              return cleaned.length > 0 ? `$${cleaned}` : '(none)'
            },
          }),
      },
      {
        id: 'saveScope',
        label: 'Defaults scope',
        description:
          'Destination file for [Ctrl+S] Save Defaults: project (.sprawl/config.json) or user (~/.sprawl/config.json).',
        currentValue: CONFIG_SCOPE_LABELS[this.draft.saveScope],
        values: [CONFIG_SCOPE_LABELS.project, CONFIG_SCOPE_LABELS.user],
      },
      {
        id: 'theme',
        label: 'Theme',
        description:
          'Terminal palette appearance: auto (detect terminal light/dark), dark, or light.',
        currentValue: this.draft.theme,
        values: ['auto', 'dark', 'light'],
      },
    ]

    this.settingsList = new SettingsList(
      items,
      10,
      createExposureSettingsTheme(
        this.theme,
        () => this.isFocused && this.focusZone === 'settings',
        { cancelHint: '[Esc] Prompt' },
      ),
      (id, newValue) => {
        this.handleSettingChange(id, newValue)
      },
      () => {
        this.setFocusZone('prompt')
      },
    )
    if (preserveId) {
      this.settingsList.selectItem(preserveId)
    }
  }

  private handleSettingChange(id: string, newValue: string): void {
    this.errorMessages = []
    this.statusNotice = undefined

    switch (id) {
      case 'leadFraming':
        this.draft = { ...this.draft, leadFraming: newValue === 'on' }
        break
      case 'maxDepth': {
        const parsed = parseNonNegativeIntInput(newValue)
        if (parsed !== undefined) {
          this.draft = { ...this.draft, maxDepth: parsed }
        }
        break
      }
      case 'sandbox':
        this.draft = { ...this.draft, sandbox: newValue === 'on' }
        break
      case 'workspaceMode': {
        if (isWorkspaceModeOption(newValue)) {
          this.draft = { ...this.draft, workspaceMode: newValue }
          this.rebuildSettingsList('workspaceMode')
        }
        break
      }
      case 'criticProfile': {
        const { criticProfile: _prev, ...rest } = this.draft
        this.draft = newValue === 'auto' ? rest : { ...rest, criticProfile: newValue }
        break
      }
      case 'verifyMode':
        if (isLauncherVerifyMode(newValue)) {
          this.draft = { ...this.draft, verifyMode: newValue }
        }
        break
      case 'direction':
        if (isVerifyDirection(newValue)) {
          this.draft = { ...this.draft, direction: newValue }
        }
        break
      case 'saveScope':
        this.draft = {
          ...this.draft,
          saveScope: newValue === CONFIG_SCOPE_LABELS.user ? 'user' : 'project',
        }
        break
      case 'theme':
        if (isThemeMode(newValue)) {
          this.draft = { ...this.draft, theme: newValue }
          this.callbacks.onThemeChange?.(newValue)
        }
        break
      default:
        break
    }

    this.invalidate()
    this.callbacks.onStateChanged?.()
  }

  attemptLaunch(): boolean {
    const validated = validateLauncherDraft(this.draft, { requirePrompt: true })
    if (!validated.ok) {
      this.errorMessages = validated.errors
      this.statusNotice = undefined
      this.invalidate()
      this.callbacks.onStateChanged?.()
      return false
    }
    this.errorMessages = []
    this.statusNotice = undefined
    this.callbacks.onLaunch({
      prompt: validated.prompt,
      overrides: validated.overrides,
      configFile: validated.configFile,
      profiles: validated.profiles,
      ...(validated.criticProfile !== undefined ? { criticProfile: validated.criticProfile } : {}),
    })
    return true
  }

  attemptSaveDefaults(): boolean {
    const validated = validateLauncherDraft(this.draft, { requirePrompt: false })
    if (!validated.ok) {
      this.errorMessages = validated.errors
      this.statusNotice = undefined
      this.invalidate()
      this.callbacks.onStateChanged?.()
      return false
    }
    this.errorMessages = []
    return invokeSaveDefaultsCallback(
      () => this.callbacks.onSaveDefaults(validated.configFile, this.draft.saveScope),
      this.draft.saveScope,
      {
        onSuccess: (notice) => {
          this.statusNotice = notice
          this.invalidate()
          this.callbacks.onStateChanged?.()
        },
        onError: (message) => {
          this.errorMessages = [`Failed to save defaults: ${message}`]
          this.invalidate()
          this.callbacks.onStateChanged?.()
        },
      },
    )
  }

  handleInput(data: string): void {
    // Global configurator shortcuts when not inside a submenu
    if (this.activeSubmenu === undefined) {
      if (matchesKey(data, Key.ctrl('r'))) {
        this.attemptLaunch()
        return
      }
      if (matchesKey(data, Key.ctrl('s'))) {
        this.attemptSaveDefaults()
        return
      }
      if (matchesKey(data, Key.tab)) {
        this.setFocusZone(this.focusZone === 'prompt' ? 'settings' : 'prompt')
        return
      }
    }

    if (this.focusZone === 'prompt') {
      this.promptEditor.handleInput(data)
      this.invalidate()
      return
    }

    let listInput = data
    if (this.activeSubmenu === undefined) {
      if (matchesKey(data, Key.space)) {
        listInput = ' '
      } else {
        const printable = decodePrintableKey(data) ?? data
        if (printable === 'j') {
          listInput = '\u001b[B'
        } else if (printable === 'k') {
          listInput = '\u001b[A'
        }
      }
    }
    this.settingsList.handleInput(listInput)
    this.invalidate()
  }

  private dispatchPromptMouse(
    event: TuiMouseEvent,
    localX: number,
    localY: number,
    columnWidth: number,
  ): TuiMouseEventResult | undefined {
    if (event.type === 'press' && event.button === 'left') {
      this.setFocusZone('prompt')
    }
    if (localY >= 1) {
      const res = this.promptEditor.handleMouse?.({
        ...event,
        x: localX,
        y: localY - 1,
        width: columnWidth,
      })
      if (res) {
        this.invalidate()
        return stripMouseFocus(res)
      }
    }
    return event.type === 'press' && event.button === 'left'
      ? { handled: true, render: true }
      : undefined
  }

  private dispatchSettingsMouse(
    event: TuiMouseEvent,
    localX: number,
    localY: number,
    columnWidth: number,
  ): TuiMouseEventResult | undefined {
    if (event.type === 'press' && event.button === 'left') {
      this.setFocusZone('settings')
    }
    if (localY >= 2) {
      const res = this.settingsList.handleMouse?.({
        ...event,
        x: localX,
        y: localY - 2,
        width: columnWidth,
      })
      if (res) {
        this.invalidate()
        return stripMouseFocus(res)
      }
    }
    return event.type === 'press' && event.button === 'left'
      ? { handled: true, render: true }
      : undefined
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const containerWidth = this.lastRenderedWidth || event.width
    const isWide = resolveViewportBreakpoint(containerWidth) === 'wide'
    if (isWide && this.lastWideLeftWidth > 0) {
      if (event.x < this.lastWideLeftWidth) {
        return this.dispatchPromptMouse(event, event.x, event.y, this.lastWideLeftWidth)
      }
      if (event.x > this.lastWideLeftWidth) {
        const rightWidth = Math.max(1, containerWidth - this.lastWideLeftWidth - 1)
        return this.dispatchSettingsMouse(
          event,
          event.x - this.lastWideLeftWidth - 1,
          event.y,
          rightWidth,
        )
      }
      return undefined
    }

    // Stacked (medium / narrow) layout
    if (this.lastStackedSettingsStartRow > 0 && event.y >= this.lastStackedSettingsStartRow) {
      return this.dispatchSettingsMouse(
        event,
        event.x,
        event.y - this.lastStackedSettingsStartRow,
        containerWidth,
      )
    }

    return this.dispatchPromptMouse(event, event.x, event.y, containerWidth)
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    this.promptEditor.invalidate()
    this.settingsList.invalidate()
  }

  private renderPromptColumn(width: number): string[] {
    const safeWidth = Math.max(1, width)
    const { theme } = this
    const bg: ZoneToken = 'Z3'
    const isPromptActive = this.isFocused && this.focusZone === 'prompt'
    const lines: string[] = []

    const headingMarker = isPromptActive
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style(' ', 'Z6')
    const heading = `${headingMarker} ${theme.style('PROBLEM PROMPT', isPromptActive ? 'Z10' : 'Z8', undefined, { bold: isPromptActive })}`
    const hint =
      safeWidth >= 50
        ? theme.style('Enter Launch · ⇧Enter Newline ', 'Z8')
        : safeWidth >= 34
          ? theme.style('^R Launch ', 'Z8')
          : ''
    lines.push(theme.alignLeftRight(heading, hint, safeWidth, bg))

    for (const editorLine of this.promptEditor.render(safeWidth)) {
      lines.push(theme.paintLine(editorLine, safeWidth, bg, 'Z10'))
    }

    if (this.draft.prompt.trim().length === 0) {
      const guideWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 2))
      for (const wrapped of wrapTextWithAnsi(
        theme.style(
          'Describe the problem, constraints, and acceptance criteria. Press Enter or ^R to launch.',
          'Z8',
        ),
        guideWidth,
      )) {
        lines.push(theme.paintLine(` ${wrapped}`, safeWidth, bg))
      }
    }

    if (this.draft.workspaceMode === 'shared') {
      lines.push(theme.paintLine('', safeWidth, bg))
      const cautionWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 2))
      const cautionText = `${theme.filtrationPill('CAUTION')} ${theme.style('Shared workspace mode edits files directly in place (no git worktrees).', 'Z10')}`
      for (const wrapped of wrapTextWithAnsi(cautionText, cautionWidth)) {
        lines.push(theme.paintLine(` ${wrapped}`, safeWidth, 'GATE_BG'))
      }
    }

    if (this.errorMessages.length > 0) {
      lines.push(theme.paintLine('', safeWidth, bg))
      const proseWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 2))
      for (const err of this.errorMessages.slice(0, 3)) {
        for (const wrapped of wrapTextWithAnsi(
          theme.style(`╳╳ ${err}`, 'FILTRATION', undefined, { bold: true }),
          proseWidth,
        )) {
          lines.push(theme.paintLine(` ${wrapped}`, safeWidth, 'GATE_BG'))
        }
      }
    } else if (this.statusNotice !== undefined) {
      lines.push(theme.paintLine('', safeWidth, bg))
      const noticeWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 2))
      for (const wrapped of wrapTextWithAnsi(
        theme.style(this.statusNotice, 'Z10', undefined, { bold: true }),
        noticeWidth,
      )) {
        lines.push(theme.paintLine(` ${wrapped}`, safeWidth, 'Z4'))
      }
    }

    lines.push(theme.paintLine('', safeWidth, bg))
    const canLaunch = this.canLaunch()
    const canSave = this.canSaveDefaults()
    const launchKeyLabel = this.focusZone === 'prompt' ? 'Enter / ^R' : '^R'
    const launchAction = canLaunch
      ? `${theme.filtrationPill(launchKeyLabel)} ${theme.style('Launch Run', 'Z10', undefined, { bold: true })}`
      : `${theme.hotkey('^R', false)} ${theme.style('Launch Run', 'Z7')}`
    const saveAction = `${theme.hotkey('^S', canSave)} ${theme.style('Save Defaults', canSave ? 'Z9' : 'Z7')}`
    lines.push(theme.paintLine(` ${launchAction}   ${saveAction}`, safeWidth, bg))

    return lines
  }

  private renderSettingsColumn(width: number): string[] {
    const safeWidth = Math.max(1, width)
    const { theme } = this
    const bg: ZoneToken = 'Z4'
    const isSettingsActive = this.isFocused && this.focusZone === 'settings'
    const lines: string[] = []

    const headingMarker = isSettingsActive
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style(' ', 'Z6')
    const headerLeft = `${headingMarker} ${theme.style('RUN CONFIGURATION', isSettingsActive ? 'Z10' : 'Z8', undefined, { bold: isSettingsActive })}`
    const headerRight =
      safeWidth >= 42
        ? theme.style(this.activeSubmenu !== undefined ? '[Esc] Back ' : '[Tab] Switch pane ', 'Z8')
        : ''
    lines.push(theme.alignLeftRight(headerLeft, headerRight, safeWidth, bg))
    lines.push(theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, bg))

    // Fit long dynamic values with a clean ellipsis so SettingsList never hard-chops mid-token.
    const valueBudget = Math.max(12, safeWidth - 24)
    const rawPoolSummary = formatPoolInlineSummary(this.draft.activePool, this.draft.profiles)
    this.settingsList.updateValue(
      'harnessPool',
      truncateToWidth(rawPoolSummary, valueBudget, '…', false),
    )
    const rawVerifyCmd =
      this.draft.verifyCmd.trim().length > 0 ? this.draft.verifyCmd.trim() : '(none)'
    this.settingsList.updateValue(
      'verifyCmd',
      truncateToWidth(rawVerifyCmd, valueBudget, '…', false),
    )

    for (const row of this.settingsList.render(safeWidth)) {
      lines.push(theme.paintLine(row, safeWidth, bg))
    }

    return lines
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }

    this.lastRenderedWidth = safeWidth
    const breakpoint = resolveViewportBreakpoint(safeWidth)
    const { theme } = this
    const lines: string[] = []

    const minRows = Math.max(0, Math.floor(this.callbacks.getMinRows?.() ?? 0))

    if (breakpoint === 'wide') {
      this.lastStackedSettingsStartRow = 0
      const leftWidth = Math.max(40, Math.min(60, Math.floor(safeWidth * 0.44)))
      this.lastWideLeftWidth = leftWidth
      const rightWidth = Math.max(1, safeWidth - leftWidth - 1)
      const leftLines = this.renderPromptColumn(leftWidth)
      const rightLines = this.renderSettingsColumn(rightWidth)
      const totalRows = Math.max(leftLines.length, rightLines.length, minRows)
      const dividerCell = theme.style('│', 'Z5', 'Z1')
      const emptyLeft = theme.paintLine('', leftWidth, 'Z3')
      const emptyRight = theme.paintLine('', rightWidth, 'Z4')

      for (let i = 0; i < totalRows; i += 1) {
        const l = leftLines[i] ?? emptyLeft
        const r = rightLines[i] ?? emptyRight
        lines.push(`${l}${dividerCell}${r}`)
      }
    } else {
      const promptLines = this.renderPromptColumn(safeWidth)
      const settingsLines = this.renderSettingsColumn(safeWidth)
      lines.push(...promptLines)
      lines.push(theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z2'))
      this.lastStackedSettingsStartRow = lines.length
      lines.push(...settingsLines)
      while (lines.length < minRows) {
        lines.push(theme.paintLine('', safeWidth, 'Z4'))
      }
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (line !== undefined && visibleWidth(line) > safeWidth) {
        lines[i] = theme.paintLine(line, safeWidth, 'Z3')
      }
    }

    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}
