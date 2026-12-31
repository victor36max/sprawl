import {
  type Component,
  decodePrintableKey,
  type Focusable,
  Input,
  Key,
  matchesKey,
  type SelectItem,
  SelectList,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import {
  isFollowUpEligibleRunStatus,
  isResumableRunStatus,
  type RecentRunItem,
  resolveRunStatusHatch,
} from './launcher-types'
import { FOLLOW_UP_INPUT_PLACEHOLDER, renderPromptDockLines } from './prompts'
import { createExposureSelectTheme } from './settings-submenus'
import {
  type ExposureAppearance,
  type ExposureTheme,
  isExposureSelectedListRow,
  padLinesToMinRows,
} from './theme'
import { PROSE_MAX_MEASURE, resolveViewportBreakpoint } from './types'

export interface ResumePickerCallbacks {
  readonly onResume: (run: RecentRunItem) => void
  readonly onFollowUp?: (run: RecentRunItem, prompt: string) => void
  readonly onInspect: (run: RecentRunItem) => void
  readonly onStartNewRun: () => void
  readonly onSelectionChange?: (run: RecentRunItem | undefined) => void
  readonly onFollowUpModeChanged?: (open: boolean) => void
  readonly getMinRows?: () => number
}

function normalizePromptText(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > 0 ? clean : '(no prompt recorded)'
}

function fitDescriptionToWidth(metaPrefix: string, prompt: string, maxDescWidth: number): string {
  const full = `${metaPrefix} · ${normalizePromptText(prompt)}`
  if (maxDescWidth <= 0) {
    return full
  }
  return truncateToWidth(full, maxDescWidth, '…', false)
}

export class ResumePickerPane implements Component, Focusable {
  readonly capturesViewportInput = true
  private runs: readonly RecentRunItem[]
  private readonly theme: ExposureTheme
  private readonly callbacks: ResumePickerCallbacks
  private readonly followUpInput: Input
  private selectList: SelectList | undefined
  private selectedRun: RecentRunItem | undefined
  private followUpRun: RecentRunItem | undefined
  private isFocused = false
  private listBuiltForWidth: number | undefined
  private listBuiltForAppearance: ExposureAppearance | undefined
  private cachedWidth: number | undefined
  private cachedMinRows: number | undefined
  private cachedLines: readonly string[] | undefined

  constructor(
    runs: readonly RecentRunItem[],
    theme: ExposureTheme,
    callbacks: ResumePickerCallbacks,
  ) {
    this.runs = runs
    this.theme = theme
    this.callbacks = callbacks
    this.followUpInput = new Input({
      prompt: '▸ ',
      placeholder: FOLLOW_UP_INPUT_PLACEHOLDER,
      placeholderStyle: (text: string) => theme.style(text, 'Z7'),
    })
    this.followUpInput.onSubmit = (value: string) => {
      const target = this.followUpRun
      const trimmed = value.trim()
      this.closeFollowUpPrompt()
      if (target && trimmed.length > 0) {
        this.callbacks.onFollowUp?.(target, trimmed)
      }
    }
    this.followUpInput.onEscape = () => {
      this.closeFollowUpPrompt()
    }
    this.rebuildList(140)
  }

  get focused(): boolean {
    return this.isFocused
  }

  set focused(value: boolean) {
    if (this.isFocused === value) {
      return
    }
    this.isFocused = value
    this.followUpInput.focused = value && this.followUpRun !== undefined
    this.invalidate()
  }

  isFollowUpInputOpen(): boolean {
    return this.followUpRun !== undefined
  }

  openFollowUpPrompt(): boolean {
    if (!this.selectedRun || !isFollowUpEligibleRunStatus(this.selectedRun.status)) {
      return false
    }
    this.followUpRun = this.selectedRun
    this.followUpInput.setValue('')
    this.followUpInput.focused = this.isFocused
    this.invalidate()
    this.callbacks.onFollowUpModeChanged?.(true)
    return true
  }

  closeFollowUpPrompt(): void {
    if (this.followUpRun === undefined) {
      return
    }
    this.followUpRun = undefined
    this.followUpInput.setValue('')
    this.followUpInput.focused = false
    this.invalidate()
    this.callbacks.onFollowUpModeChanged?.(false)
  }

  setRuns(runs: readonly RecentRunItem[]): void {
    this.runs = runs
    if (this.followUpRun !== undefined && !runs.some((run) => run.id === this.followUpRun?.id)) {
      this.closeFollowUpPrompt()
    }
    this.rebuildList(this.listBuiltForWidth ?? 140)
    this.invalidate()
  }

  getSelectedRun(): RecentRunItem | undefined {
    return this.selectedRun
  }

  private rebuildList(targetWidth: number): void {
    this.listBuiltForWidth = targetWidth
    this.listBuiltForAppearance = this.theme.appearance
    if (this.runs.length === 0) {
      this.selectList = undefined
      this.selectedRun = undefined
      return
    }

    const prevSelectedId = this.selectedRun?.id
    const minPrimary = targetWidth < 80 ? 18 : 20
    const maxPrimary = targetWidth < 80 ? 24 : 30
    const rawLabels = this.runs.map((run) => {
      const hatch = this.theme.hatch(
        resolveRunStatusHatch(run.status),
        run.status === 'paused_human',
      )
      return `${hatch} ${run.id}`
    })
    const widestPrimary = rawLabels.reduce((max, lbl) => Math.max(max, visibleWidth(lbl) + 2), 0)
    const primaryColumnWidth = Math.max(minPrimary, Math.min(maxPrimary, widestPrimary))
    // Match pi-tui SelectList remainingWidth = width - prefixWidth(2) - primaryColumnWidth - 2
    const descBudget = Math.max(12, targetWidth - 4 - primaryColumnWidth)

    const items: SelectItem[] = this.runs.map((run, idx) => {
      const scorePart = run.bestScore !== null ? ` · ★${String(run.bestScore)}` : ''
      const depthPart = `d${String(run.maxDepthReached)}/${String(run.maxDepth)}`
      const metaPrefix = `${depthPart}${scorePart} · ${run.ageLabel}`
      return {
        value: run.id,
        label: rawLabels[idx] ?? run.id,
        description: fitDescriptionToWidth(metaPrefix, run.prompt, descBudget),
      }
    })

    const list = new SelectList(items, 10, createExposureSelectTheme(this.theme), {
      minPrimaryColumnWidth: minPrimary,
      maxPrimaryColumnWidth: maxPrimary,
      truncatePrimary: ({ text, maxWidth }) => truncateToWidth(text, maxWidth, '…', false),
    })

    if (prevSelectedId !== undefined) {
      const prevIdx = this.runs.findIndex((run) => run.id === prevSelectedId)
      if (prevIdx >= 0) {
        list.setSelectedIndex(prevIdx)
      }
    }

    list.onSelectionChange = (item) => {
      this.selectedRun = this.runs.find((run) => run.id === item.value)
      this.callbacks.onSelectionChange?.(this.selectedRun)
      this.invalidate()
    }
    list.onSelect = (item) => {
      const matched = this.runs.find((run) => run.id === item.value)
      if (!matched) {
        return
      }
      if (isResumableRunStatus(matched.status)) {
        this.callbacks.onResume(matched)
      } else {
        this.callbacks.onInspect(matched)
      }
    }

    this.selectList = list
    const selectedItem = list.getSelectedItem()
    this.selectedRun =
      (selectedItem ? this.runs.find((run) => run.id === selectedItem.value) : undefined) ??
      this.runs[0]
  }

  handleInput(data: string): void {
    if (this.followUpRun !== undefined) {
      if (matchesKey(data, Key.escape)) {
        this.closeFollowUpPrompt()
        return
      }
      this.followUpInput.handleInput(data)
      this.invalidate()
      return
    }

    if (this.runs.length === 0 || !this.selectList) {
      if (matchesKey(data, Key.enter) || (decodePrintableKey(data) ?? data) === 'n') {
        this.callbacks.onStartNewRun()
      }
      return
    }

    const printable = decodePrintableKey(data) ?? data
    if (printable === 'j') {
      this.selectList.handleInput('\u001b[B')
      this.syncSelectedFromList()
      this.invalidate()
      return
    }
    if (printable === 'k') {
      this.selectList.handleInput('\u001b[A')
      this.syncSelectedFromList()
      this.invalidate()
      return
    }
    if (printable === 'f') {
      this.openFollowUpPrompt()
      return
    }
    if (printable === 'i') {
      if (this.selectedRun) {
        this.callbacks.onInspect(this.selectedRun)
      }
      return
    }

    this.selectList.handleInput(data)
    this.syncSelectedFromList()
    this.invalidate()
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.followUpRun !== undefined) {
      return undefined
    }
    if (!this.selectList || event.y < 2) {
      return undefined
    }
    const localEvent: TuiMouseEvent = {
      ...event,
      y: event.y - 2,
    }
    const res = this.selectList.handleMouse(localEvent)
    if (res) {
      this.syncSelectedFromList()
      this.invalidate()
      const { focus, ...rest } = res
      return focus ? { ...rest, handled: true } : rest
    }
    return undefined
  }

  private syncSelectedFromList(): void {
    const item = this.selectList?.getSelectedItem()
    if (item) {
      const next = this.runs.find((run) => run.id === item.value)
      if (next !== this.selectedRun) {
        this.selectedRun = next
        this.callbacks.onSelectionChange?.(this.selectedRun)
      }
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined
    this.cachedMinRows = undefined
    this.cachedLines = undefined
    this.selectList?.invalidate()
    this.followUpInput.invalidate()
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const minRows = Math.max(0, Math.floor(this.callbacks.getMinRows?.() ?? 0))
    if (
      this.cachedLines !== undefined &&
      this.cachedWidth === safeWidth &&
      this.cachedMinRows === minRows
    ) {
      return this.cachedLines
    }

    const { theme } = this
    const lines: string[] = []

    const header = theme.alignLeftRight(
      ` ${theme.style('RECENT RUNS · RESUME / INSPECT', 'Z8')}`,
      theme.style(`${String(this.runs.length)} discovered `, 'Z8'),
      safeWidth,
      'Z3',
    )
    lines.push(header)
    lines.push(theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z3'))

    if (this.runs.length === 0 || !this.selectList) {
      lines.push(theme.paintLine('', safeWidth, 'Z3'))
      const emptyProseWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 5))
      const emptyLeadLines = wrapTextWithAnsi(
        theme.style('No prior sprawl runs discovered in .sprawl/runs/ or ~/.sprawl/runs/.', 'Z9'),
        emptyProseWidth,
      )
      emptyLeadLines.forEach((wrapped, idx) => {
        const prefix = idx === 0 ? `  ${theme.hatch('queued')} ` : '     '
        lines.push(theme.paintLine(`${prefix}${wrapped}`, safeWidth, 'Z3'))
      })
      const emptyHintLines = wrapTextWithAnsi(
        theme.style('Press [1] or [Enter] to configure and launch your first swarm run.', 'Z8'),
        emptyProseWidth,
      )
      for (const wrapped of emptyHintLines) {
        lines.push(theme.paintLine(`     ${wrapped}`, safeWidth, 'Z3'))
      }
      lines.push(theme.paintLine('', safeWidth, 'Z3'))
      lines.push(
        theme.paintLine(
          `  ${theme.hotkey('Enter', true)} ${theme.style('New Run Configurator', 'Z10', undefined, { bold: true })}`,
          safeWidth,
          'Z3',
        ),
      )

      padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

      this.cachedWidth = safeWidth
      this.cachedMinRows = minRows
      this.cachedLines = lines
      return lines
    }

    if (
      this.runs.length > 0 &&
      (this.listBuiltForWidth !== safeWidth ||
        this.listBuiltForAppearance !== this.theme.appearance)
    ) {
      this.rebuildList(safeWidth)
    }

    for (const row of this.selectList.render(safeWidth)) {
      const isSelectedRow = isExposureSelectedListRow(row, theme)
      lines.push(
        theme.paintLine(row, safeWidth, isSelectedRow ? 'Z5' : 'Z3', isSelectedRow ? 'Z10' : 'Z9'),
      )
    }

    const selected = this.selectedRun
    if (selected) {
      lines.push(theme.paintLine('', safeWidth, 'Z3'))
      lines.push(theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z4'))

      const hatch = theme.hatch(
        resolveRunStatusHatch(selected.status),
        selected.status === 'paused_human',
      )
      const resumable = isResumableRunStatus(selected.status)
      const titleLeft = ` ${hatch} ${theme.style(selected.id, 'Z10', undefined, { bold: true })} ${theme.style(`[${selected.status}]`, 'Z8')}`
      const metaText = `${selected.mode}/${selected.workspaceMode} · agents ${String(selected.totalAgents)}/${String(selected.maxAgents)} · depth ${String(selected.maxDepthReached)}/${String(selected.maxDepth)}`

      if (resolveViewportBreakpoint(safeWidth) === 'narrow') {
        lines.push(theme.paintLine(titleLeft, safeWidth, 'Z4'))
        lines.push(theme.paintLine(`  ${theme.style(metaText, 'Z8')}`, safeWidth, 'Z4'))
      } else {
        lines.push(
          theme.alignLeftRight(titleLeft, `${theme.style(metaText, 'Z8')} `, safeWidth, 'Z4'),
        )
      }

      const proseWidth = Math.max(1, Math.min(PROSE_MAX_MEASURE, safeWidth - 4))
      for (const wrapped of wrapTextWithAnsi(
        theme.style(normalizePromptText(selected.prompt), 'Z9'),
        proseWidth,
      )) {
        lines.push(theme.paintLine(`  ${wrapped}`, safeWidth, 'Z4'))
      }

      const extraParts: string[] = [`Updated ${selected.ageLabel} ago`]
      if (selected.bestScore !== null) {
        extraParts.push(
          `Best score ${String(selected.bestScore)} (${selected.verifyDirection ?? 'max'})`,
        )
      }
      if (selected.reportPath !== null) {
        extraParts.push(`Report ready`)
      }
      lines.push(theme.paintLine(`  ${theme.style(extraParts.join(' · '), 'Z8')}`, safeWidth, 'Z4'))

      const followUpEligible = isFollowUpEligibleRunStatus(selected.status)
      const isNarrow = resolveViewportBreakpoint(safeWidth) === 'narrow'
      if (this.followUpRun === undefined) {
        const actionLine = resumable
          ? `  ${theme.hotkey('Enter', true)} ${theme.style('Resume Run', 'Z10', undefined, { bold: true })}   ${theme.hotkey('i', true)} ${theme.style('Inspect (read-only)', 'Z9')}`
          : followUpEligible
            ? isNarrow
              ? `  ${theme.hotkey('f', true)} ${theme.style('Follow up a0', 'Z10', undefined, { bold: true })}  ${theme.hotkey('Enter/i', true)} ${theme.style('Inspect', 'Z9')}`
              : `  ${theme.hotkey('f', true)} ${theme.style('Follow up with a0', 'Z10', undefined, { bold: true })}   ${theme.hotkey('Enter/i', true)} ${theme.style('Inspect (read-only)', 'Z9')}`
            : `  ${theme.hotkey('Enter/i', true)} ${theme.style('Inspect (read-only)', 'Z10', undefined, { bold: true })}`
        lines.push(theme.paintLine(actionLine, safeWidth, 'Z4'))
      } else {
        const shortId = truncateToWidth(this.followUpRun.id, isNarrow ? 18 : 28, '…', false)
        const dockHeaderRight =
          safeWidth >= 70
            ? theme.style('[Enter] Send · [Esc] Cancel ', 'Z8')
            : safeWidth >= 42
              ? theme.style('[Enter] [Esc] ', 'Z8')
              : ''
        lines.push(theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z4'))
        lines.push(
          ...renderPromptDockLines({
            theme,
            width: safeWidth,
            promptPrefix: 'FOLLOW UP →',
            targetLabel: 'a0',
            targetDetail: `(${shortId})`,
            headerRight: dockHeaderRight,
            input: this.followUpInput,
          }),
        )
      }
    }

    padLinesToMinRows(lines, minRows, safeWidth, theme, 'Z3')

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (line !== undefined && visibleWidth(line) > safeWidth) {
        lines[i] = theme.paintLine(line, safeWidth, 'Z3')
      }
    }

    this.cachedWidth = safeWidth
    this.cachedMinRows = minRows
    this.cachedLines = lines
    return lines
  }
}
