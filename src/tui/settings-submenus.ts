import {
  type Component,
  decodePrintableKey,
  type EditorTheme,
  type Focusable,
  Input,
  Key,
  matchesKey,
  type SelectListTheme,
  type SettingsListTheme,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { AUTO_DETECT_HARNESSES, type ConfigScope, type HarnessProfile } from '@/config/index'
import type { ExposureTheme, ZoneToken } from './theme'
import { PROSE_MAX_MEASURE } from './types'

export interface ExposureSettingsThemeOptions {
  readonly cancelHint?: string
}

export function createExposureSettingsTheme(
  theme: ExposureTheme,
  activeFocus: boolean | (() => boolean) = true,
  options: ExposureSettingsThemeOptions = {},
): SettingsListTheme {
  const isActive = typeof activeFocus === 'function' ? activeFocus : () => activeFocus
  const cancelHint = options.cancelHint ?? '[Esc] Back'
  return {
    get cursor(): string {
      if (theme.isNoColor) {
        return '> '
      }
      return isActive()
        ? theme.style('▎ ', 'FILTRATION', undefined, { bold: true })
        : theme.style('▎ ', 'Z6')
    },
    label: (text: string, selected: boolean) =>
      selected
        ? theme.style(text, isActive() ? 'Z10' : 'Z9', undefined, { bold: isActive() })
        : theme.style(text, 'Z9'),
    value: (text: string, selected: boolean) =>
      selected
        ? isActive()
          ? theme.style(text, 'FILTRATION', undefined, { bold: true })
          : theme.style(text, 'Z9')
        : theme.style(text, 'Z8'),
    description: (text: string) => theme.style(text, 'Z8'),
    hint: (text: string) => {
      // pi-tui SettingsList hardcodes "escape/ctrl+c to cancel", which is misleading because
      // Ctrl+C exits the launcher or pauses the active swarm run. Rewrite to truthful keys.
      const normalized = text.includes('to cancel')
        ? `  [Enter/Space] Change · ${cancelHint}`
        : text
      return theme.style(normalized, 'Z7')
    },
  }
}

export function createExposureSelectTheme(theme: ExposureTheme): SelectListTheme {
  return {
    selectedPrefix: (text: string) =>
      theme.isNoColor ? text : theme.style(text, 'FILTRATION', undefined, { bold: true }),
    selectedText: (text: string) => {
      if (text.startsWith('→ ')) {
        const rest = text.slice(2)
        if (theme.isNoColor) {
          return `> ${rest}`
        }
        return `${theme.style('▎ ', 'FILTRATION', 'Z5', { bold: true })}${theme.style(rest, 'Z10', 'Z5', { bold: true })}`
      }
      return theme.isNoColor ? text : theme.style(text, 'Z10', 'Z5', { bold: true })
    },
    description: (text: string) => theme.style(text, 'Z8'),
    scrollInfo: (text: string) => theme.style(text, 'Z8'),
    noMatch: (text: string) => theme.style(text, 'Z7'),
  }
}

export function createExposureEditorTheme(
  theme: ExposureTheme,
  activeBorder: boolean | (() => boolean) = false,
): EditorTheme {
  const isActive = typeof activeBorder === 'function' ? activeBorder : () => activeBorder
  return {
    borderColor: (str: string) => theme.style(str, isActive() ? 'FILTRATION' : 'Z5'),
    selectList: createExposureSelectTheme(theme),
  }
}

export interface InlineValueEditorOptions {
  readonly title: string
  readonly subtitle?: string
  readonly initialValue: string
  readonly placeholder?: string
  readonly presets?: readonly string[]
  readonly bgToken?: ZoneToken
  readonly theme: ExposureTheme
  readonly validate?: (raw: string) => string | undefined
  readonly onConfirm: (value: string) => void
  readonly onCancel: () => void
}

export class InlineValueEditorSubmenu implements Component, Focusable {
  readonly capturesViewportInput = true
  private readonly options: InlineValueEditorOptions
  private readonly input: Input
  private readonly bgToken: ZoneToken
  private isFocused = false
  private errorMessage: string | undefined
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(options: InlineValueEditorOptions) {
    this.options = options
    this.bgToken = options.bgToken ?? 'Z4'
    this.input = new Input({
      prompt: '▸ ',
      ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
      placeholderStyle: (text: string) => options.theme.style(text, 'Z7'),
    })
    this.input.setValue(options.initialValue)
    this.input.onSubmit = (raw: string) => {
      this.submitValue(raw)
    }
    this.input.onEscape = () => {
      this.options.onCancel()
    }
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.input.focused = value
    this.invalidate()
  }

  getValue(): string {
    return this.input.getValue()
  }

  getError(): string | undefined {
    return this.errorMessage
  }

  private submitValue(raw: string): void {
    const trimmed = raw.trim()
    const error = this.options.validate?.(trimmed)
    if (error !== undefined) {
      this.errorMessage = error
      this.invalidate()
      return
    }
    this.errorMessage = undefined
    this.options.onConfirm(trimmed)
  }

  private cyclePreset(delta: 1 | -1): void {
    const presets = this.options.presets
    if (!presets || presets.length === 0) {
      return
    }
    const current = this.input.getValue().trim()
    const idx = presets.indexOf(current)
    const nextIdx =
      idx === -1
        ? delta > 0
          ? 0
          : presets.length - 1
        : (idx + delta + presets.length) % presets.length
    const nextVal = presets[nextIdx]
    if (nextVal !== undefined) {
      this.input.setValue(nextVal)
      this.errorMessage = undefined
      this.invalidate()
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.options.onCancel()
      return
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.down)) {
      if (this.options.presets && this.options.presets.length > 0) {
        this.cyclePreset(1)
        return
      }
    }
    if (matchesKey(data, Key.shift('tab')) || matchesKey(data, Key.up)) {
      if (this.options.presets && this.options.presets.length > 0) {
        this.cyclePreset(-1)
        return
      }
    }
    this.errorMessage = undefined
    this.input.handleInput(data)
    this.invalidate()
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    this.input.invalidate()
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme } = this.options
    const bg = this.bgToken
    const lines: string[] = []

    const titleLine = `  ${theme.style(this.options.title, 'Z10', undefined, { bold: true })}`
    lines.push(theme.paintLine(titleLine, safeWidth, bg))

    if (this.options.subtitle) {
      const subtitleWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 2))
      for (const wrapped of wrapTextWithAnsi(
        theme.style(this.options.subtitle, 'Z8'),
        subtitleWidth,
      )) {
        lines.push(theme.paintLine(`  ${wrapped}`, safeWidth, bg))
      }
    }

    if (this.options.presets && this.options.presets.length > 0) {
      const current = this.input.getValue().trim()
      const chips = this.options.presets
        .map((preset) => {
          const displayLabel = preset.length === 0 ? 'none' : preset
          if (preset === current) {
            if (theme.isNoColor) {
              return `[${displayLabel}]`
            }
            return this.isFocused
              ? theme.style(` ${displayLabel} `, 'Z0', 'FILTRATION', { bold: true })
              : theme.style(` ${displayLabel} `, 'Z10', 'Z5', { bold: true })
          }
          return theme.isNoColor ? displayLabel : theme.style(`[${displayLabel}]`, 'Z8')
        })
        .join(' ')
      lines.push(theme.paintLine(`  ${theme.style('Presets:', 'Z8')} ${chips}`, safeWidth, bg))
    }

    lines.push(theme.paintLine('', safeWidth, bg))

    const inputWidth = Math.max(1, safeWidth - 2)
    const renderedInput = this.input.render(inputWidth)[0] ?? ''
    const inputMarker = this.isFocused
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style('▎', 'Z6')
    lines.push(theme.paintLine(`${inputMarker} ${renderedInput}`, safeWidth, bg))

    if (this.errorMessage !== undefined) {
      lines.push(
        theme.paintLine(
          `  ${theme.style(`╳╳ ${this.errorMessage}`, 'FILTRATION', undefined, { bold: true })}`,
          safeWidth,
          bg,
        ),
      )
    }

    lines.push(theme.paintLine('', safeWidth, bg))
    const hintText =
      this.options.presets && this.options.presets.length > 0
        ? '[Tab/↑↓] Preset · [Enter] Apply · [Esc] Back'
        : '[Enter] Apply · [Esc] Back'
    lines.push(theme.paintLine(`  ${theme.style(hintText, 'Z7')}`, safeWidth, bg))

    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}

export interface ManagedInlineSubmenuOptions extends Omit<
  InlineValueEditorOptions,
  'onConfirm' | 'onCancel'
> {
  readonly isFocused: boolean
  readonly onSubmenuChange: (submenu: InlineValueEditorSubmenu | undefined) => void
  readonly onApply: (raw: string) => string | undefined
  readonly done: (selectedValue?: string) => void
  readonly onAfterChange?: () => void
}

export function createManagedInlineValueSubmenu(
  options: ManagedInlineSubmenuOptions,
): InlineValueEditorSubmenu {
  const editor = new InlineValueEditorSubmenu({
    title: options.title,
    ...(options.subtitle !== undefined ? { subtitle: options.subtitle } : {}),
    initialValue: options.initialValue,
    ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
    ...(options.presets !== undefined ? { presets: options.presets } : {}),
    ...(options.bgToken !== undefined ? { bgToken: options.bgToken } : {}),
    theme: options.theme,
    ...(options.validate !== undefined ? { validate: options.validate } : {}),
    onConfirm: (raw) => {
      options.onSubmenuChange(undefined)
      const nextLabel = options.onApply(raw)
      options.done(nextLabel)
      options.onAfterChange?.()
    },
    onCancel: () => {
      options.onSubmenuChange(undefined)
      options.done()
      options.onAfterChange?.()
    },
  })
  editor.focused = options.isFocused
  options.onSubmenuChange(editor)
  return editor
}

export function invokeSaveDefaultsCallback(
  invoke: () => string | void | Promise<string | void>,
  scope: ConfigScope,
  handlers: {
    readonly onSuccess: (notice: string) => void
    readonly onError: (message: string) => void
  },
): boolean {
  const formatSuccess = (savedPath: string | void): string =>
    typeof savedPath === 'string' && savedPath.length > 0
      ? `Saved defaults → ${savedPath}`
      : `Saved defaults (${scope}).`

  try {
    const result = invoke()
    if (result instanceof Promise) {
      void result
        .then((savedPath) => {
          handlers.onSuccess(formatSuccess(savedPath))
        })
        .catch((error: unknown) => {
          handlers.onError(error instanceof Error ? error.message : String(error))
        })
    } else {
      handlers.onSuccess(formatSuccess(result))
    }
    return true
  } catch (error) {
    handlers.onError(error instanceof Error ? error.message : String(error))
    return false
  }
}

export interface HarnessPoolSubmenuResult {
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly activePool: readonly string[]
}

export interface HarnessPoolSubmenuOptions {
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly activePool: readonly string[]
  readonly detectedHarnesses: readonly string[]
  readonly theme: ExposureTheme
  readonly bgToken?: ZoneToken
  readonly onDone: (result: HarnessPoolSubmenuResult) => void
}

type ProfileEditField = 'model' | 'effort' | 'thinking'
const PROFILE_EDIT_FIELDS: readonly ProfileEditField[] = ['model', 'effort', 'thinking']

export class HarnessPoolSubmenu implements Component, Focusable {
  readonly capturesViewportInput = true
  private readonly theme: ExposureTheme
  private readonly bgToken: ZoneToken
  private readonly detectedSet: ReadonlySet<string>
  private readonly onDone: (result: HarnessPoolSubmenuResult) => void

  private profiles: Record<string, HarnessProfile>
  private activePool: string[]
  private orderedNames: string[]
  private selectedIndex = 0
  private notice: string | undefined
  private noticeIsError = false

  private editingProfileName: string | undefined
  private editingFieldIndex = 0
  private readonly editInputs: Record<ProfileEditField, Input>

  private isFocused = false
  private cachedWidth: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(options: HarnessPoolSubmenuOptions) {
    this.theme = options.theme
    this.bgToken = options.bgToken ?? 'Z4'
    this.detectedSet = new Set(options.detectedHarnesses)
    this.onDone = options.onDone

    this.profiles = { ...options.profiles }
    for (const harness of AUTO_DETECT_HARNESSES) {
      if (!Object.hasOwn(this.profiles, harness)) {
        this.profiles[harness] = { name: harness, harness }
      }
    }
    this.activePool = [...options.activePool]
    this.orderedNames = this.buildOrderedNames()

    const makeInput = (placeholder: string): Input =>
      new Input({
        prompt: '▸ ',
        placeholder,
        placeholderStyle: (text: string) => options.theme.style(text, 'Z7'),
      })

    this.editInputs = {
      model: makeInput('default model (leave empty for CLI default)'),
      effort: makeInput('effort level (e.g. low, medium, high)'),
      thinking: makeInput('thinking budget/level (e.g. high)'),
    }
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.syncInputFocus()
    this.invalidate()
  }

  isEditingProfile(): boolean {
    return this.editingProfileName !== undefined
  }

  getActivePool(): readonly string[] {
    return [...this.activePool]
  }

  getProfiles(): Readonly<Record<string, HarnessProfile>> {
    return { ...this.profiles }
  }

  getNotice(): string | undefined {
    return this.notice
  }

  private buildOrderedNames(): string[] {
    const customNames = Object.keys(this.profiles).filter(
      (name) => !(AUTO_DETECT_HARNESSES as readonly string[]).includes(name),
    )
    const detectedBuiltins = AUTO_DETECT_HARNESSES.filter((h) => this.detectedSet.has(h))
    const undetectedBuiltins = AUTO_DETECT_HARNESSES.filter((h) => !this.detectedSet.has(h))
    return [...customNames, ...detectedBuiltins, ...undetectedBuiltins]
  }

  private syncInputFocus(): void {
    const activeField = PROFILE_EDIT_FIELDS[this.editingFieldIndex] ?? 'model'
    for (const field of PROFILE_EDIT_FIELDS) {
      this.editInputs[field].focused =
        this.isFocused && this.editingProfileName !== undefined && field === activeField
    }
  }

  private openProfileEditor(name: string): void {
    const profile = this.profiles[name]
    if (!profile) {
      return
    }
    this.editingProfileName = name
    this.editingFieldIndex = 0
    this.notice = undefined
    this.noticeIsError = false
    this.editInputs.model.setValue(profile.model ?? '')
    this.editInputs.effort.setValue(profile.effort ?? '')
    this.editInputs.thinking.setValue(profile.thinking ?? '')
    this.syncInputFocus()
    this.invalidate()
  }

  private saveProfileEditor(): void {
    if (!this.editingProfileName) {
      return
    }
    const existing = this.profiles[this.editingProfileName]
    if (!existing) {
      this.editingProfileName = undefined
      this.syncInputFocus()
      this.invalidate()
      return
    }
    const model = this.editInputs.model.getValue().trim()
    const effort = this.editInputs.effort.getValue().trim()
    const thinking = this.editInputs.thinking.getValue().trim()
    this.profiles[this.editingProfileName] = {
      name: existing.name,
      harness: existing.harness,
      ...(existing.command !== undefined ? { command: existing.command } : {}),
      ...(model.length > 0 ? { model } : {}),
      ...(effort.length > 0 ? { effort } : {}),
      ...(thinking.length > 0 ? { thinking } : {}),
      ...(existing.extraArgs !== undefined ? { extraArgs: existing.extraArgs } : {}),
    }
    this.notice = `Updated profile "${existing.name}".`
    this.noticeIsError = false
    this.editingProfileName = undefined
    this.syncInputFocus()
    this.invalidate()
  }

  private toggleSelected(): void {
    const name = this.orderedNames[this.selectedIndex]
    if (!name) {
      return
    }
    const idx = this.activePool.indexOf(name)
    if (idx !== -1) {
      if (this.activePool.length <= 1) {
        this.notice = 'At least one harness profile must remain active.'
        this.noticeIsError = true
        this.invalidate()
        return
      }
      this.activePool.splice(idx, 1)
      this.notice = undefined
      this.noticeIsError = false
    } else {
      this.activePool.push(name)
      this.notice = undefined
      this.noticeIsError = false
    }
    this.invalidate()
  }

  handleInput(data: string): void {
    if (this.editingProfileName !== undefined) {
      if (matchesKey(data, Key.escape)) {
        this.editingProfileName = undefined
        this.syncInputFocus()
        this.invalidate()
        return
      }
      if (matchesKey(data, Key.tab) || matchesKey(data, Key.down)) {
        this.editingFieldIndex = (this.editingFieldIndex + 1) % PROFILE_EDIT_FIELDS.length
        this.syncInputFocus()
        this.invalidate()
        return
      }
      if (matchesKey(data, Key.shift('tab')) || matchesKey(data, Key.up)) {
        this.editingFieldIndex =
          (this.editingFieldIndex - 1 + PROFILE_EDIT_FIELDS.length) % PROFILE_EDIT_FIELDS.length
        this.syncInputFocus()
        this.invalidate()
        return
      }
      if (matchesKey(data, Key.enter)) {
        this.saveProfileEditor()
        return
      }
      const field = PROFILE_EDIT_FIELDS[this.editingFieldIndex] ?? 'model'
      this.editInputs[field].handleInput(data)
      this.invalidate()
      return
    }

    if (matchesKey(data, Key.escape)) {
      this.onDone({
        profiles: { ...this.profiles },
        activePool: [...this.activePool],
      })
      return
    }
    if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
      this.selectedIndex =
        this.selectedIndex === 0 ? this.orderedNames.length - 1 : this.selectedIndex - 1
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
      this.selectedIndex = (this.selectedIndex + 1) % Math.max(1, this.orderedNames.length)
      this.invalidate()
      return
    }
    if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      this.toggleSelected()
      return
    }
    const printable = decodePrintableKey(data) ?? data
    if (printable === 'e') {
      const name = this.orderedNames[this.selectedIndex]
      if (name) {
        this.openProfileEditor(name)
      }
      return
    }
    if (printable === 'd') {
      this.onDone({
        profiles: { ...this.profiles },
        activePool: [...this.activePool],
      })
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedLines = undefined
    for (const field of PROFILE_EDIT_FIELDS) {
      this.editInputs[field].invalidate()
    }
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    if (this.cachedLines !== undefined && this.cachedWidth === safeWidth) {
      return this.cachedLines
    }
    const { theme } = this
    const bg = this.bgToken
    const lines: string[] = []

    if (this.editingProfileName !== undefined) {
      const profile = this.profiles[this.editingProfileName]
      const header = `  ${theme.style(`EDIT PROFILE · ${this.editingProfileName}`, 'Z10', undefined, { bold: true })} ${theme.style(`[${profile?.harness ?? ''}]`, 'Z8')}`
      lines.push(theme.paintLine(header, safeWidth, bg))
      lines.push(theme.paintLine('', safeWidth, bg))

      const inputWidth = Math.max(1, safeWidth - 13)
      for (let i = 0; i < PROFILE_EDIT_FIELDS.length; i += 1) {
        const field = PROFILE_EDIT_FIELDS[i]
        if (!field) {
          continue
        }
        const active = i === this.editingFieldIndex
        const marker =
          active && this.isFocused
            ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
            : active
              ? theme.style('▎', 'Z6')
              : theme.style(' ', 'Z6')
        const label = theme.style(field.padEnd(9), active ? 'Z10' : 'Z8', undefined, {
          bold: active,
        })
        const inputLine = this.editInputs[field].render(inputWidth)[0] ?? ''
        lines.push(theme.paintLine(`${marker} ${label} ${inputLine}`, safeWidth, bg))
      }

      lines.push(theme.paintLine('', safeWidth, bg))
      const longEditHint = '[Tab/↑↓] Field · [Enter] Save profile · [Esc] Cancel'
      const shortEditHint = '[Tab] Field · [Enter] Save · [Esc] Back'
      const editHint = visibleWidth(longEditHint) + 2 <= safeWidth ? longEditHint : shortEditHint
      lines.push(theme.paintLine(`  ${theme.style(editHint, 'Z7')}`, safeWidth, bg))

      this.cachedWidth = safeWidth
      this.cachedLines = lines
      return lines
    }

    lines.push(
      theme.alignLeftRight(
        `  ${theme.style('HARNESS POOL & PROFILES', 'Z10', undefined, { bold: true })}`,
        theme.style(`${String(this.activePool.length)} active `, 'Z8'),
        safeWidth,
        bg,
      ),
    )
    lines.push(theme.paintLine('', safeWidth, bg))

    for (let i = 0; i < this.orderedNames.length; i += 1) {
      const name = this.orderedNames[i]
      if (!name) {
        continue
      }
      const profile = this.profiles[name]
      if (!profile) {
        continue
      }
      const selected = i === this.selectedIndex
      const active = this.activePool.includes(name)
      const detected = this.detectedSet.has(profile.harness)

      const cursor = selected
        ? theme.isNoColor
          ? '> '
          : theme.style('▎ ', this.isFocused ? 'FILTRATION' : 'Z6', undefined, {
              bold: this.isFocused,
            })
        : '  '
      const check = active
        ? theme.style('[x]', selected ? 'Z10' : 'Z9', undefined, { bold: selected })
        : theme.style('[ ]', 'Z7')
      const nameText = theme.style(name, selected ? 'Z10' : active ? 'Z9' : 'Z7', undefined, {
        bold: selected,
      })
      const harnessBadge = theme.style(`[${profile.harness}]`, 'Z8')
      const statusTag = detected ? theme.style('detected', 'Z8') : theme.style('not on PATH', 'Z7')

      const attrs: string[] = []
      if (profile.model) {
        attrs.push(`model=${profile.model}`)
      }
      if (profile.effort) {
        attrs.push(`effort=${profile.effort}`)
      }
      if (profile.thinking) {
        attrs.push(`thinking=${profile.thinking}`)
      }
      const attrSummary = attrs.length > 0 ? theme.style(attrs.join(' '), 'Z9') : statusTag
      const rowBg: ZoneToken = selected ? 'Z5' : bg
      const left = `${cursor}${check} ${nameText} ${harnessBadge}`
      const row =
        safeWidth >= 46
          ? theme.alignLeftRight(left, `${attrSummary} `, safeWidth, rowBg)
          : theme.paintLine(left, safeWidth, rowBg)
      lines.push(row)
    }

    if (this.notice !== undefined) {
      const noticeToken = this.noticeIsError ? 'FILTRATION' : 'Z10'
      lines.push(theme.paintLine('', safeWidth, bg))
      lines.push(
        theme.paintLine(
          `  ${theme.style(this.notice, noticeToken, undefined, { bold: true })}`,
          safeWidth,
          bg,
        ),
      )
    }

    lines.push(theme.paintLine('', safeWidth, bg))
    const longHint = '[Space/Enter] Toggle · [e] Edit model/effort/thinking · [Esc/d] Done'
    const shortHint = '[Space] Toggle · [e] Edit · [Esc] Done'
    const hint = visibleWidth(longHint) + 2 <= safeWidth ? longHint : shortHint
    lines.push(theme.paintLine(`  ${theme.style(hint, 'Z7')}`, safeWidth, bg))

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (line !== undefined && visibleWidth(line) > safeWidth) {
        lines[i] = theme.paintLine(line, safeWidth, bg)
      }
    }

    this.cachedWidth = safeWidth
    this.cachedLines = lines
    return lines
  }
}
