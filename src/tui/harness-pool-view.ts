import {
  type Input,
  type SelectList,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type { DiscoveredModel } from '@/adapters/models'
import {
  getNativeThinkingField,
  getProfileThinkingLevel,
  getThinkingLevelsForHarness,
  HARNESS_KINDS,
  type HarnessKind,
  type HarnessProfile,
} from '@/config/index'
import type { ExposureTheme, ZoneToken } from './theme'
import { PROSE_MAX_MEASURE } from './types'

export function formatProfileInlineSummary(
  profile: Pick<HarnessProfile, 'harness' | 'model' | 'effort' | 'thinking'>,
): string | undefined {
  const model = profile.model?.trim()
  const thinking = getProfileThinkingLevel(profile)
  if (model && thinking) {
    return `${model} · ${thinking}`
  }
  if (model) {
    return model
  }
  if (thinking) {
    return `default · ${thinking}`
  }
  return undefined
}

export function formatPoolInlineSummary(
  activePool: readonly string[],
  profiles: Readonly<Record<string, HarnessProfile>>,
): string {
  if (activePool.length === 0) {
    return '(none detected)'
  }

  const formatted = activePool.map((name) => {
    const profile = profiles[name]
    if (!profile) {
      return name
    }
    const summary = formatProfileInlineSummary(profile)
    return summary !== undefined ? `${name} (${summary})` : name
  })

  const hasDetail = formatted.some((entry, idx) => entry !== activePool[idx])
  if (!hasDetail) {
    if (formatted.length <= 3) {
      return formatted.join(', ')
    }
    return `${formatted.slice(0, 2).join(', ')} +${String(formatted.length - 2)}`
  }

  if (formatted.length <= 2) {
    return formatted.join(', ')
  }
  return `${formatted.slice(0, 2).join(', ')} +${String(formatted.length - 2)}`
}

export function formatDiscoveredModelDescription(model: DiscoveredModel): string | undefined {
  if (model.label.length > 0 && model.label !== model.id) {
    return model.label
  }
  const parts: string[] = []
  if (model.contextWindow) {
    parts.push(`ctx ${model.contextWindow}`)
  }
  if (model.maxOutput) {
    parts.push(`out ${model.maxOutput}`)
  }
  if (model.supportsThinking === true) {
    parts.push('thinking')
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

export function formatThinkingFlagHint(harness: HarnessKind): string {
  if (harness === 'pi') {
    return '--thinking'
  }
  if (harness === 'opencode') {
    return '#variant'
  }
  if (harness === 'shell') {
    return 'SPRAWL_EFFORT'
  }
  return '--effort'
}

export function renderOptionChips(
  theme: ExposureTheme,
  values: readonly string[],
  current: string,
  rowActive: boolean,
  isFocused: boolean,
): string {
  return values
    .map((val) => {
      if (val === current) {
        if (theme.isNoColor) {
          return `[${val}]`
        }
        return rowActive && isFocused
          ? theme.style(` ${val} `, 'Z0', 'FILTRATION', { bold: true })
          : theme.style(` ${val} `, 'Z10', 'Z5', { bold: true })
      }
      return theme.isNoColor ? val : theme.style(`[${val}]`, 'Z8')
    })
    .join(' ')
}

function renderFocusMarker(theme: ExposureTheme, active: boolean, isFocused: boolean): string {
  if (active && isFocused) {
    return theme.style('▎', 'FILTRATION', undefined, { bold: true })
  }
  if (active) {
    return theme.style('▎', 'Z6')
  }
  return theme.style(' ', 'Z6')
}

export interface RenderEditProfileParams {
  readonly theme: ExposureTheme
  readonly bg: ZoneToken
  readonly safeWidth: number
  readonly isFocused: boolean
  readonly profile: HarnessProfile
  readonly editFieldIndex: number
  readonly isLoadingModels: boolean
}

export function renderEditProfileView(params: RenderEditProfileParams): string[] {
  const { theme, bg, safeWidth, isFocused, profile, editFieldIndex, isLoadingModels } = params
  const lines: string[] = []
  const headerLeft = `  ${theme.style(`CONFIGURE PROFILE · ${profile.name}`, 'Z10', undefined, { bold: true })} ${theme.style(`[${profile.harness}]`, 'Z8')}`
  const flagTag = theme.style(`${formatThinkingFlagHint(profile.harness)} `, 'Z8')
  lines.push(theme.alignLeftRight(headerLeft, flagTag, safeWidth, bg))
  lines.push(theme.paintLine('', safeWidth, bg))

  const modelActive = editFieldIndex === 0
  const modelMarker = renderFocusMarker(theme, modelActive, isFocused)
  const modelLabel = theme.style('Model'.padEnd(10), modelActive ? 'Z10' : 'Z8', undefined, {
    bold: modelActive,
  })
  const modelText = profile.model ?? '(CLI default)'
  const modelVal =
    modelActive && isFocused
      ? theme.style(modelText, 'FILTRATION', undefined, { bold: true })
      : theme.style(modelText, profile.model ? 'Z10' : 'Z8')
  const modelRight = isLoadingModels
    ? theme.style('discovering… ', 'Z8')
    : safeWidth >= 56
      ? theme.style('[Enter] Pick / custom ', 'Z8')
      : ''
  lines.push(
    theme.alignLeftRight(
      `${modelMarker} ${modelLabel}${modelVal}`,
      modelRight,
      safeWidth,
      modelActive ? 'Z5' : bg,
    ),
  )

  const thinkingActive = editFieldIndex === 1
  const thinkingMarker = renderFocusMarker(theme, thinkingActive, isFocused)
  const thinkingLabel = theme.style(
    'Thinking'.padEnd(10),
    thinkingActive ? 'Z10' : 'Z8',
    undefined,
    { bold: thinkingActive },
  )
  const currentThinking = getProfileThinkingLevel(profile) ?? 'default'
  const thinkingVal =
    thinkingActive && isFocused
      ? theme.style(currentThinking, 'FILTRATION', undefined, { bold: true })
      : theme.style(currentThinking, currentThinking !== 'default' ? 'Z10' : 'Z8')
  const nativeField = getNativeThinkingField(profile.harness)
  const thinkingRight =
    safeWidth >= 58
      ? theme.style(
          profile.harness === 'shell'
            ? '[←/→/Space] Cycle · [c] Custom '
            : `[←/→/Space] Cycle (${nativeField}) `,
          'Z8',
        )
      : ''
  lines.push(
    theme.alignLeftRight(
      `${thinkingMarker} ${thinkingLabel}${thinkingVal}`,
      thinkingRight,
      safeWidth,
      thinkingActive ? 'Z5' : bg,
    ),
  )

  const levels = getThinkingLevelsForHarness(profile.harness)
  const chipsText = renderOptionChips(theme, levels, currentThinking, thinkingActive, isFocused)
  const chipWrapWidth = Math.max(1, safeWidth - 12)
  for (const wrapped of wrapTextWithAnsi(chipsText, chipWrapWidth)) {
    lines.push(theme.paintLine(`            ${wrapped}`, safeWidth, bg))
  }

  lines.push(theme.paintLine('', safeWidth, bg))
  const longHint = '[↑↓/Tab] Field · [Enter] Pick model · [←/→/Space] Thinking · [Esc] Back'
  const mediumHint = '[Tab] Field · [Enter] Pick · [←/→] Level · [Esc] Back'
  const shortHint = '[Tab] Field · [Enter/←→] Edit · [Esc] Back'
  const hint =
    visibleWidth(longHint) + 2 <= safeWidth
      ? longHint
      : visibleWidth(mediumHint) + 2 <= safeWidth
        ? mediumHint
        : shortHint
  lines.push(theme.paintLine(`  ${theme.style(hint, 'Z8')}`, safeWidth, bg))
  return lines
}

export interface RenderModelPickerParams {
  readonly theme: ExposureTheme
  readonly bg: ZoneToken
  readonly safeWidth: number
  readonly isFocused: boolean
  readonly profile: HarnessProfile
  readonly isLoadingModels: boolean
  readonly discoveredCount: number
  readonly filterInput: Input
  readonly selectList: SelectList | undefined
}

export function renderModelPickerView(params: RenderModelPickerParams): string[] {
  const {
    theme,
    bg,
    safeWidth,
    isFocused,
    profile,
    isLoadingModels,
    discoveredCount,
    filterInput,
    selectList,
  } = params
  const lines: string[] = []
  const statusText = isLoadingModels
    ? 'discovering… '
    : discoveredCount > 0
      ? `${String(discoveredCount)} models `
      : 'custom / default '
  lines.push(
    theme.alignLeftRight(
      `  ${theme.style(`SELECT MODEL · ${profile.name}`, 'Z10', undefined, { bold: true })} ${theme.style(`[${profile.harness}]`, 'Z8')}`,
      theme.style(statusText, 'Z8'),
      safeWidth,
      bg,
    ),
  )

  const filterMarker = renderFocusMarker(theme, true, isFocused)
  const filterLabel = theme.style('Filter ', 'Z8')
  const filterWidth = Math.max(1, safeWidth - 10)
  const filterRow = filterInput.render(filterWidth)[0] ?? ''
  lines.push(theme.paintLine(`${filterMarker} ${filterLabel}${filterRow}`, safeWidth, bg, 'Z10'))
  lines.push(theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, bg))

  if (selectList) {
    for (const row of selectList.render(safeWidth)) {
      const plain = stripTerminalSequences(row)
      const isSelectedRow = plain.startsWith('▎ ') || (theme.isNoColor && plain.startsWith('> '))
      lines.push(
        theme.paintLine(row, safeWidth, isSelectedRow ? 'Z5' : bg, isSelectedRow ? 'Z10' : 'Z9'),
      )
    }
  }

  lines.push(theme.paintLine('', safeWidth, bg))
  const longHint = '[Type] Filter · [↑↓] Select · [Enter] Choose · [Esc] Back'
  const shortHint = '[↑↓] Move · [Enter] Pick · [Esc] Back'
  const hint = visibleWidth(longHint) + 2 <= safeWidth ? longHint : shortHint
  lines.push(theme.paintLine(`  ${theme.style(hint, 'Z8')}`, safeWidth, bg))
  return lines
}

export function renderSingleInputView(params: {
  readonly theme: ExposureTheme
  readonly bg: ZoneToken
  readonly safeWidth: number
  readonly isFocused: boolean
  readonly title: string
  readonly subtitle: string
  readonly input: Input
}): string[] {
  const { theme, bg, safeWidth, isFocused, title, subtitle, input } = params
  const lines: string[] = []
  lines.push(
    theme.paintLine(`  ${theme.style(title, 'Z10', undefined, { bold: true })}`, safeWidth, bg),
  )
  const subWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 2))
  for (const wrapped of wrapTextWithAnsi(theme.style(subtitle, 'Z8'), subWidth)) {
    lines.push(theme.paintLine(`  ${wrapped}`, safeWidth, bg))
  }
  lines.push(theme.paintLine('', safeWidth, bg))
  const marker = renderFocusMarker(theme, true, isFocused)
  const rendered = input.render(Math.max(1, safeWidth - 2))[0] ?? ''
  lines.push(theme.paintLine(`${marker} ${rendered}`, safeWidth, bg, 'Z10'))
  lines.push(theme.paintLine('', safeWidth, bg))
  lines.push(theme.paintLine(`  ${theme.style('[Enter] Apply · [Esc] Back', 'Z8')}`, safeWidth, bg))
  return lines
}

export type AddProfileField = 'name' | 'harness' | 'command'

export interface RenderAddProfileParams {
  readonly theme: ExposureTheme
  readonly bg: ZoneToken
  readonly safeWidth: number
  readonly isFocused: boolean
  readonly activeField: AddProfileField
  readonly harness: HarnessKind
  readonly nameInput: Input
  readonly commandInput: Input
  readonly errorMessage: string | undefined
}

export function renderAddProfileView(params: RenderAddProfileParams): string[] {
  const {
    theme,
    bg,
    safeWidth,
    isFocused,
    activeField,
    harness,
    nameInput,
    commandInput,
    errorMessage,
  } = params
  const lines: string[] = []

  lines.push(
    theme.paintLine(
      `  ${theme.style('ADD CUSTOM PROFILE', 'Z10', undefined, { bold: true })}`,
      safeWidth,
      bg,
    ),
  )
  lines.push(theme.paintLine('', safeWidth, bg))

  const inputWidth = Math.max(1, safeWidth - 13)

  const nameActive = activeField === 'name'
  const nameLabel = theme.style('Name'.padEnd(9), nameActive ? 'Z10' : 'Z8', undefined, {
    bold: nameActive,
  })
  lines.push(
    theme.paintLine(
      `${renderFocusMarker(theme, nameActive, isFocused)} ${nameLabel} ${nameInput.render(inputWidth)[0] ?? ''}`,
      safeWidth,
      bg,
      'Z10',
    ),
  )

  const harnessActive = activeField === 'harness'
  const harnessLabel = theme.style('Harness'.padEnd(9), harnessActive ? 'Z10' : 'Z8', undefined, {
    bold: harnessActive,
  })
  const harnessChips = renderOptionChips(theme, HARNESS_KINDS, harness, harnessActive, isFocused)
  lines.push(
    theme.paintLine(
      `${renderFocusMarker(theme, harnessActive, isFocused)} ${harnessLabel} ${harnessChips}`,
      safeWidth,
      bg,
    ),
  )

  if (harness === 'shell') {
    const cmdActive = activeField === 'command'
    const cmdLabel = theme.style('Command'.padEnd(9), cmdActive ? 'Z10' : 'Z8', undefined, {
      bold: cmdActive,
    })
    lines.push(
      theme.paintLine(
        `${renderFocusMarker(theme, cmdActive, isFocused)} ${cmdLabel} ${commandInput.render(inputWidth)[0] ?? ''}`,
        safeWidth,
        bg,
        'Z10',
      ),
    )
  }

  if (errorMessage !== undefined) {
    const errorToken: ZoneToken = isFocused ? 'FILTRATION' : 'Z9'
    lines.push(
      theme.paintLine(
        `  ${theme.style(`╳╳ ${errorMessage.trim()}`, errorToken, undefined, { bold: true })}`,
        safeWidth,
        bg,
      ),
    )
  }

  lines.push(theme.paintLine('', safeWidth, bg))
  const longHint = '[Tab/↑↓] Field · [←/→/Space] Harness · [Enter] Create · [Esc] Cancel'
  const shortHint = '[Tab] Field · [←/→] Harness · [Enter] Add · [Esc] Back'
  const hint = visibleWidth(longHint) + 2 <= safeWidth ? longHint : shortHint
  lines.push(theme.paintLine(`  ${theme.style(hint, 'Z8')}`, safeWidth, bg))
  return lines
}

export interface RenderProfileListParams {
  readonly theme: ExposureTheme
  readonly bg: ZoneToken
  readonly safeWidth: number
  readonly isFocused: boolean
  readonly orderedNames: readonly string[]
  readonly profiles: Readonly<Record<string, HarnessProfile>>
  readonly activePool: readonly string[]
  readonly detectedSet: ReadonlySet<string>
  readonly selectedIndex: number
  readonly notice: string | undefined
  readonly noticeIsError: boolean
}

export function renderProfileListView(params: RenderProfileListParams): string[] {
  const {
    theme,
    bg,
    safeWidth,
    isFocused,
    orderedNames,
    profiles,
    activePool,
    detectedSet,
    selectedIndex,
    notice,
    noticeIsError,
  } = params
  const lines: string[] = []

  lines.push(
    theme.alignLeftRight(
      `  ${theme.style('HARNESS POOL & PROFILES', 'Z10', undefined, { bold: true })}`,
      theme.style(`${String(activePool.length)} active `, 'Z8'),
      safeWidth,
      bg,
    ),
  )
  lines.push(theme.paintLine('', safeWidth, bg))

  for (let i = 0; i < orderedNames.length; i += 1) {
    const name = orderedNames[i]
    if (!name) {
      continue
    }
    const profile = profiles[name]
    if (!profile) {
      continue
    }
    const selected = i === selectedIndex
    const active = activePool.includes(name)
    const detected = detectedSet.has(profile.harness)

    const cursor = selected
      ? theme.isNoColor
        ? '> '
        : theme.style('▎ ', isFocused ? 'FILTRATION' : 'Z6', undefined, {
            bold: isFocused,
          })
      : '  '
    const check = active
      ? theme.style('[✓]', selected ? 'Z10' : 'Z9', undefined, { bold: selected })
      : theme.style('[ ]', 'Z7')
    const nameText = theme.style(name, selected ? 'Z10' : active ? 'Z9' : 'Z7', undefined, {
      bold: selected,
    })
    const showHarnessBadge = profile.name !== profile.harness
    const harnessBadge = showHarnessBadge ? ` ${theme.style(`[${profile.harness}]`, 'Z8')}` : ''
    const left = `${cursor}${check} ${nameText}${harnessBadge}`

    const inlineSummary = formatProfileInlineSummary(profile)
    const rawRightText =
      inlineSummary !== undefined ? inlineSummary : detected ? 'detected' : 'not on PATH'
    const rightToken: ZoneToken =
      inlineSummary !== undefined ? (selected ? 'Z10' : 'Z9') : detected ? 'Z8' : 'Z7'

    const rowBg: ZoneToken = selected ? 'Z5' : bg
    const availableRight = safeWidth - visibleWidth(left) - 3
    if (availableRight >= 8) {
      const fittedRight = truncateToWidth(rawRightText, availableRight, '…', false)
      const styledRight = `${theme.style(fittedRight, rightToken)} `
      lines.push(theme.alignLeftRight(left, styledRight, safeWidth, rowBg))
    } else {
      lines.push(theme.paintLine(left, safeWidth, rowBg))
    }
  }

  if (notice !== undefined) {
    const noticeToken: ZoneToken = noticeIsError ? (isFocused ? 'FILTRATION' : 'Z9') : 'Z10'
    const displayNotice = noticeIsError && !notice.startsWith('╳╳ ') ? `╳╳ ${notice}` : notice
    lines.push(theme.paintLine('', safeWidth, bg))
    const noticeWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 2))
    for (const wrapped of wrapTextWithAnsi(
      theme.style(displayNotice, noticeToken, undefined, { bold: true }),
      noticeWidth,
    )) {
      lines.push(theme.paintLine(`  ${wrapped}`, safeWidth, bg))
    }
  }

  lines.push(theme.paintLine('', safeWidth, bg))
  const wideHint = '[Space] Toggle · [e] Configure · [a] Add · [c] Clone · [d] Delete · [Esc] Done'
  const mediumHint = '[Space] Toggle · [e] Config · [a] Add · [c] Clone · [d] Del · [Esc] Done'
  const narrowHint = '[Space] Toggle · [e] Edit · [a/c/d] ± · [Esc] Done'
  const hint =
    visibleWidth(wideHint) + 2 <= safeWidth
      ? wideHint
      : visibleWidth(mediumHint) + 2 <= safeWidth
        ? mediumHint
        : narrowHint
  lines.push(theme.paintLine(`  ${theme.style(hint, 'Z8')}`, safeWidth, bg))
  return lines
}
