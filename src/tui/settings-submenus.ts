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
  type TuiMouseEvent,
  type TuiMouseEventResult,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type { ConfigScope } from '@/config/index'
import {
  findHitAt,
  type HitSegment,
  type HitSpan,
  isLeftClick,
  joinHitSegments,
  mouseHandled,
  paintLineWithHits,
  positionInputCursorOnClick,
} from './mouse-hit'
import type { ExposureTheme, ZoneToken } from './theme'
import { PROSE_MAX_MEASURE } from './types'

export {
  formatPoolInlineSummary,
  formatProfileInlineSummary,
  HarnessPoolSubmenu,
  MODEL_PICKER_CUSTOM_VALUE,
  MODEL_PICKER_DEFAULT_VALUE,
  type DiscoverModelsFn,
  type HarnessPoolSubmenuOptions,
  type HarnessPoolSubmenuResult,
} from './harness-pool-submenu'

export function normalizeSettingsListInput(data: string): string {
  if (matchesKey(data, Key.space)) {
    return ' '
  }
  const printable = decodePrintableKey(data) ?? data
  if (printable === 'j') {
    return '\u001b[B'
  }
  if (printable === 'k') {
    return '\u001b[A'
  }
  return data
}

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
  const cancelSuffix = cancelHint.length > 0 ? ` · ${cancelHint}` : ''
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
        ? `  [j/k/↑↓] Move · [Enter/Space] Change${cancelSuffix}`
        : text
      return theme.style(normalized, 'Z8')
    },
  }
}

export function createExposureSelectTheme(
  theme: ExposureTheme,
  activeFocus: boolean | (() => boolean) = true,
): SelectListTheme {
  const isActive = typeof activeFocus === 'function' ? activeFocus : () => activeFocus
  return {
    selectedPrefix: (text: string) =>
      theme.isNoColor
        ? text
        : isActive()
          ? theme.style(text, 'FILTRATION', undefined, { bold: true })
          : theme.style(text, 'Z6'),
    selectedText: (text: string) => {
      if (text.startsWith('→ ')) {
        const rest = text.slice(2)
        if (theme.isNoColor) {
          return `> ${rest}`
        }
        const marker = isActive()
          ? theme.style('▎ ', 'FILTRATION', 'Z5', { bold: true })
          : theme.style('▎ ', 'Z6', 'Z5')
        return `${marker}${theme.style(rest, isActive() ? 'Z10' : 'Z9', 'Z5', { bold: isActive() })}`
      }
      return theme.isNoColor
        ? text
        : theme.style(text, isActive() ? 'Z10' : 'Z9', 'Z5', { bold: isActive() })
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

type InlineValueHit =
  | { readonly kind: 'preset'; readonly value: string }
  | { readonly kind: 'cycle-preset' }
  | { readonly kind: 'confirm' }
  | { readonly kind: 'cancel' }

export class InlineValueEditorSubmenu implements Component, Focusable {
  readonly capturesViewportInput = true
  private readonly options: InlineValueEditorOptions
  private readonly input: Input
  private readonly bgToken: ZoneToken
  private isFocused = false
  private errorMessage: string | undefined
  private hitSpans: readonly HitSpan<InlineValueHit>[] = []
  private inputRow = -1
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

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event)) {
      return undefined
    }
    const hit = findHitAt(this.hitSpans, event.x, event.y)
    if (hit !== undefined) {
      if (hit.kind === 'preset') {
        this.input.setValue(hit.value)
        this.errorMessage = undefined
        this.invalidate()
        return mouseHandled()
      }
      if (hit.kind === 'cycle-preset') {
        this.cyclePreset(1)
        return mouseHandled()
      }
      if (hit.kind === 'confirm') {
        this.submitValue(this.input.getValue())
        return mouseHandled()
      }
      if (hit.kind === 'cancel') {
        this.options.onCancel()
        return mouseHandled()
      }
    }
    if (event.y === this.inputRow) {
      positionInputCursorOnClick(this.input, event, 2)
      this.invalidate()
      return mouseHandled()
    }
    return undefined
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
    const hits: HitSpan<InlineValueHit>[] = []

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
      const chipSegments: HitSegment<InlineValueHit>[] = this.options.presets.map((preset) => {
        const displayLabel = preset.length === 0 ? 'none' : preset
        let text: string
        if (preset === current) {
          if (theme.isNoColor) {
            text = `[${displayLabel}]`
          } else {
            text = this.isFocused
              ? theme.style(` ${displayLabel} `, 'Z0', 'FILTRATION', { bold: true })
              : theme.style(` ${displayLabel} `, 'Z10', 'Z5', { bold: true })
          }
        } else {
          text = theme.isNoColor ? displayLabel : theme.style(`[${displayLabel}]`, 'Z8')
        }
        return { text, hitId: { kind: 'preset', value: preset } }
      })
      const renderedPresets = paintLineWithHits<InlineValueHit>({
        theme,
        segments: [
          { text: `  ${theme.style('Presets:', 'Z8')} ` },
          ...joinHitSegments(chipSegments, ' '),
        ],
        width: safeWidth,
        bgToken: bg,
        row: lines.length,
      })
      lines.push(renderedPresets.line)
      hits.push(...renderedPresets.hits)
    }

    lines.push(theme.paintLine('', safeWidth, bg))

    this.inputRow = lines.length
    const inputWidth = Math.max(1, safeWidth - 2)
    const renderedInput = this.input.render(inputWidth)[0] ?? ''
    const inputMarker = this.isFocused
      ? theme.style('▎', 'FILTRATION', undefined, { bold: true })
      : theme.style('▎', 'Z6')
    lines.push(theme.paintLine(`${inputMarker} ${renderedInput}`, safeWidth, bg, 'Z10'))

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
    const hintSep = theme.style(' · ', 'Z8')
    const hintItems: HitSegment<InlineValueHit>[] = [
      ...(this.options.presets && this.options.presets.length > 0
        ? [{ text: theme.style('[Tab/↑↓] Preset', 'Z8'), hitId: { kind: 'cycle-preset' as const } }]
        : []),
      { text: theme.style('[Enter] Apply', 'Z8'), hitId: { kind: 'confirm' as const } },
      { text: theme.style('[Esc] Back', 'Z8'), hitId: { kind: 'cancel' as const } },
    ]
    const renderedHint = paintLineWithHits<InlineValueHit>({
      theme,
      segments: joinHitSegments(hintItems, hintSep, '  '),
      width: safeWidth,
      bgToken: bg,
      row: lines.length,
    })
    lines.push(renderedHint.line)
    hits.push(...renderedHint.hits)

    this.hitSpans = hits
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

export function invokePersistCallback(
  invoke: () => string | void | Promise<string | void>,
  handlers: {
    readonly onSuccess: (savedPath: string | void) => void
    readonly onError: (message: string) => void
  },
): boolean {
  try {
    const result = invoke()
    if (result instanceof Promise) {
      void result
        .then((savedPath) => {
          handlers.onSuccess(savedPath)
        })
        .catch((error: unknown) => {
          handlers.onError(error instanceof Error ? error.message : String(error))
        })
    } else {
      handlers.onSuccess(result)
    }
    return true
  } catch (error) {
    handlers.onError(error instanceof Error ? error.message : String(error))
    return false
  }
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

  return invokePersistCallback(invoke, {
    onSuccess: (savedPath) => {
      handlers.onSuccess(formatSuccess(savedPath))
    },
    onError: handlers.onError,
  })
}
