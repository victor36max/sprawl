import {
  type Component,
  decodePrintableKey,
  type Focusable,
  isKeyRelease,
  Key,
  matchesKey,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import {
  findHitAt,
  findPlainTextSpan,
  type HitSpan,
  isLeftClick,
  isWheelEvent,
  mouseHandled,
} from './mouse-hit'
import type { ExposureAppearance, ExposureColorMode, ExposureTheme } from './theme'
import { type ExposureState, PROSE_MAX_MEASURE } from './types'

export type DiffPeekWorkspaceMode = 'worktree' | 'sandbox' | 'shared'

export type DiffPeekKind = 'patch' | 'sandbox' | 'empty' | 'shared' | 'unavailable'

export interface DiffPeekFileEntry {
  readonly path: string
  readonly status?: 'created' | 'modified' | 'deleted' | 'unchanged'
  readonly insertions?: number
  readonly deletions?: number
  readonly sizeBytes?: number
  readonly lineCount?: number | null
  readonly isBinary?: boolean
}

export interface DiffPeekSandboxPreview {
  readonly path: string
  readonly status: 'created' | 'modified' | 'unchanged'
  readonly content: string
  readonly truncated: boolean
  readonly totalBytes: number
}

export interface DiffPeekSummary {
  readonly filesChanged: number
  readonly insertions?: number
  readonly deletions?: number
  readonly baseCommit?: string
  readonly headCommit?: string
}

export interface DiffPeekData {
  readonly agentId: string
  readonly agentLabel: string
  readonly isDeliverable?: boolean
  readonly workspaceMode: DiffPeekWorkspaceMode
  readonly kind: DiffPeekKind
  readonly summary?: DiffPeekSummary
  readonly files: readonly DiffPeekFileEntry[]
  readonly patch?: string
  readonly sandboxPreviews?: readonly DiffPeekSandboxPreview[]
  readonly skippedBinaryPaths?: readonly string[]
  readonly truncated?: boolean
  readonly totalBytes?: number
  readonly shownBytes?: number
  readonly notice?: string
  readonly fallbackSource?: 'winner-patch'
}

export interface DiffPeekRequest {
  readonly agentId: string
  readonly isDeliverable?: boolean
}

export interface DiffPeekOverlayCallbacks {
  readonly onResetTextSelection?: () => void
  readonly onClose: () => void
}

const MAX_FILE_SUMMARY_ENTRIES = 40
const MAX_PREVIEW_LINES_PER_FILE = 400
const MAX_TOTAL_DIFF_LINES = 6_000

type DiffOverlayFooterHit = 'scroll-up' | 'scroll-down' | 'close'

type DiffOverlayViewState =
  | { readonly phase: 'loading'; readonly targetLabel: string; readonly isDeliverable: boolean }
  | { readonly phase: 'ready'; readonly data: DiffPeekData }
  | {
      readonly phase: 'error'
      readonly targetLabel: string
      readonly isDeliverable: boolean
      readonly message: string
    }

function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B'
  }
  if (bytes < 1_024) {
    return `${String(Math.round(bytes))} B`
  }
  if (bytes < 1_024 * 1_024) {
    const kb = bytes / 1_024
    return `${kb >= 100 ? String(Math.round(kb)) : kb.toFixed(1).replace(/\.0$/, '')} KB`
  }
  const mb = bytes / (1_024 * 1_024)
  return `${mb.toFixed(1).replace(/\.0$/, '')} MB`
}

function sanitizeDiffLine(rawLine: string): string {
  const normalized = rawLine.replace(/\r$/, '').replace(/\t/g, '  ')
  return replaceControlCharacters(stripTerminalSequences(normalized))
}

function formatFileSummaryRow(
  file: DiffPeekFileEntry,
  theme: ExposureTheme,
  maxWidth: number,
): string {
  const metaParts: string[] = []
  if (file.status && file.status !== 'unchanged') {
    metaParts.push(file.status)
  }
  if (file.isBinary) {
    metaParts.push('binary')
  } else if (file.insertions !== undefined || file.deletions !== undefined) {
    metaParts.push(`+${String(file.insertions ?? 0)}/-${String(file.deletions ?? 0)}`)
  } else {
    if (file.lineCount !== undefined && file.lineCount !== null) {
      metaParts.push(`${String(file.lineCount)} ${file.lineCount === 1 ? 'line' : 'lines'}`)
    }
    if (file.sizeBytes !== undefined) {
      metaParts.push(formatByteCount(file.sizeBytes))
    }
  }

  const metaPlain = metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : ''
  const pathBudget = Math.max(8, maxWidth - visibleWidth(metaPlain) - 2)
  const fittedPath = truncateToWidth(sanitizeDiffLine(file.path), pathBudget, '…', false)
  const styledPath = theme.style(`  ${fittedPath}`, 'Z10')
  const styledMeta = metaPlain.length > 0 ? theme.style(metaPlain, 'Z8') : ''
  return `${styledPath}${styledMeta}`
}

function buildWrappedPlainRows(
  text: string,
  width: number,
  styleFn: (chunk: string) => string,
): string[] {
  const safeWidth = Math.max(1, width)
  const wrapped = wrapTextWithAnsi(sanitizeDiffLine(text), safeWidth)
  return wrapped.map((chunk) => styleFn(chunk))
}

function styleUnifiedDiffLine(
  rawLine: string,
  width: number,
  theme: ExposureTheme,
): readonly string[] {
  const line = sanitizeDiffLine(rawLine)
  const safeWidth = Math.max(1, width)

  if (line.startsWith('diff --git ')) {
    const fitted = truncateToWidth(line, safeWidth, '…', false)
    return [theme.paintLine(theme.style(fitted, 'Z10', 'Z5', { bold: true }), safeWidth, 'Z5')]
  }

  if (
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('similarity index ')
  ) {
    const fitted = truncateToWidth(line, safeWidth, '…', false)
    return [theme.paintLine(theme.style(fitted, 'Z7'), safeWidth, 'Z4')]
  }

  if (line.startsWith('@@')) {
    const fitted = truncateToWidth(line, safeWidth, '…', false)
    return [theme.paintLine(theme.style(fitted, 'Z9', 'Z3', { bold: true }), safeWidth, 'Z3')]
  }

  if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
    const fitted = truncateToWidth(line, safeWidth, '…', false)
    return [
      theme.paintLine(theme.style(fitted, 'Z8', undefined, { italic: true }), safeWidth, 'Z4'),
    ]
  }

  if (line.startsWith('+') && !line.startsWith('+++')) {
    const wrapped = wrapTextWithAnsi(line, safeWidth)
    return wrapped.map((chunk) =>
      theme.paintLine(theme.style(chunk, 'Z10', 'Z5', { bold: true }), safeWidth, 'Z5'),
    )
  }

  if (line.startsWith('-') && !line.startsWith('---')) {
    const wrapped = wrapTextWithAnsi(line, safeWidth)
    return wrapped.map((chunk) =>
      theme.paintLine(theme.style(chunk, 'Z7', 'Z3', { dim: true }), safeWidth, 'Z3'),
    )
  }

  if (line.startsWith('\\ No newline at end of file')) {
    const fitted = truncateToWidth(line, safeWidth, '…', false)
    return [
      theme.paintLine(theme.style(fitted, 'Z7', undefined, { italic: true }), safeWidth, 'Z4'),
    ]
  }

  const wrapped = wrapTextWithAnsi(line, safeWidth)
  return wrapped.map((chunk) => theme.paintLine(theme.style(chunk, 'Z9'), safeWidth, 'Z4'))
}

function buildDiffBodyLines(
  viewState: DiffOverlayViewState,
  width: number,
  theme: ExposureTheme,
): string[] {
  const safeWidth = Math.max(1, width)
  const proseWidth = Math.min(PROSE_MAX_MEASURE, safeWidth)
  const blank = theme.paintLine('', safeWidth, 'Z4')

  if (viewState.phase === 'loading') {
    const lines = buildWrappedPlainRows(
      `Inspecting read-only workspace changes for ${viewState.targetLabel}…`,
      proseWidth,
      (chunk) => theme.paintLine(theme.style(chunk, 'Z9'), safeWidth, 'Z4'),
    )
    return [blank, ...lines, blank]
  }

  if (viewState.phase === 'error') {
    const lines: string[] = [
      blank,
      theme.paintLine(
        theme.style('DIFF INSPECTION UNAVAILABLE', 'Z10', undefined, { bold: true }),
        safeWidth,
        'Z4',
      ),
      blank,
      ...buildWrappedPlainRows(viewState.message, proseWidth, (chunk) =>
        theme.paintLine(theme.style(chunk, 'Z9'), safeWidth, 'Z4'),
      ),
      blank,
    ]
    return lines
  }

  const { data } = viewState

  if (data.kind === 'shared') {
    const notice =
      data.notice ??
      'Shared workspace mode edits the working directory directly without per-branch isolation. Run `git diff` in your terminal to inspect local changes.'
    return [
      blank,
      theme.paintLine(
        theme.style('SHARED WORKSPACE MODE', 'Z10', undefined, { bold: true }),
        safeWidth,
        'Z4',
      ),
      blank,
      ...buildWrappedPlainRows(notice, proseWidth, (chunk) =>
        theme.paintLine(theme.style(chunk, 'Z9'), safeWidth, 'Z4'),
      ),
      blank,
    ]
  }

  if (data.kind === 'empty') {
    const notice =
      data.notice ??
      (data.workspaceMode === 'sandbox'
        ? `No created or modified files recorded in ${data.agentLabel} sandbox yet.`
        : `No workspace changes recorded in ${data.agentLabel} compared to base commit.`)
    return [
      blank,
      theme.paintLine(
        theme.style('NO WORKSPACE CHANGES', 'Z10', undefined, { bold: true }),
        safeWidth,
        'Z4',
      ),
      blank,
      ...buildWrappedPlainRows(notice, proseWidth, (chunk) =>
        theme.paintLine(theme.style(chunk, 'Z9'), safeWidth, 'Z4'),
      ),
      blank,
    ]
  }

  if (data.kind === 'unavailable') {
    const notice =
      data.notice ?? `Workspace diff is not available for ${data.agentLabel} in this session.`
    return [
      blank,
      theme.paintLine(
        theme.style('DIFF UNAVAILABLE', 'Z10', undefined, { bold: true }),
        safeWidth,
        'Z4',
      ),
      blank,
      ...buildWrappedPlainRows(notice, proseWidth, (chunk) =>
        theme.paintLine(theme.style(chunk, 'Z9'), safeWidth, 'Z4'),
      ),
      blank,
    ]
  }

  const lines: string[] = []

  // Optional provenance / fallback notice
  if (data.notice) {
    lines.push(
      ...buildWrappedPlainRows(data.notice, proseWidth, (chunk) =>
        theme.paintLine(theme.style(chunk, 'Z8'), safeWidth, 'Z4'),
      ),
    )
    lines.push(blank)
  }

  // 1. File summary section
  const fileCount = data.summary?.filesChanged ?? data.files.length
  const statParts: string[] = [`${String(fileCount)} ${fileCount === 1 ? 'file' : 'files'}`]
  if (data.summary?.insertions !== undefined || data.summary?.deletions !== undefined) {
    statParts.push(
      `+${String(data.summary.insertions ?? 0)}/-${String(data.summary.deletions ?? 0)}`,
    )
  }
  if (data.fallbackSource === 'winner-patch') {
    statParts.push('saved winner.patch')
  }
  lines.push(
    theme.paintLine(
      `${theme.style('FILES CHANGED', 'Z8', undefined, { bold: true })} ${theme.style(`· ${statParts.join(' · ')}`, 'Z9')}`,
      safeWidth,
      'Z4',
    ),
  )

  const visibleFiles = data.files.slice(0, MAX_FILE_SUMMARY_ENTRIES)
  for (const file of visibleFiles) {
    lines.push(theme.paintLine(formatFileSummaryRow(file, theme, safeWidth), safeWidth, 'Z4'))
  }
  if (data.files.length > MAX_FILE_SUMMARY_ENTRIES) {
    const remaining = data.files.length - MAX_FILE_SUMMARY_ENTRIES
    lines.push(
      theme.paintLine(theme.style(`  … +${String(remaining)} more files`, 'Z7'), safeWidth, 'Z4'),
    )
  }

  if (data.skippedBinaryPaths && data.skippedBinaryPaths.length > 0) {
    const binList = data.skippedBinaryPaths.slice(0, 6).join(', ')
    const suffix =
      data.skippedBinaryPaths.length > 6
        ? ` (+${String(data.skippedBinaryPaths.length - 6)} more)`
        : ''
    lines.push(
      ...buildWrappedPlainRows(
        `Binary files omitted from preview: ${binList}${suffix}`,
        proseWidth,
        (chunk) =>
          theme.paintLine(theme.style(chunk, 'Z7', undefined, { italic: true }), safeWidth, 'Z4'),
      ),
    )
  }

  const truncationBanner = (): string[] => {
    const shown =
      data.shownBytes !== undefined
        ? formatByteCount(data.shownBytes)
        : data.patch !== undefined
          ? formatByteCount(Buffer.byteLength(data.patch, 'utf8'))
          : undefined
    const total = data.totalBytes !== undefined ? formatByteCount(data.totalBytes) : undefined
    const sizeNote =
      shown && total && total !== shown
        ? ` (${shown} of ${total} shown)`
        : shown
          ? ` (${shown} shown)`
          : ''
    const label = `TRUNCATED · Preview bounded cleanly${sizeNote}. Full file summary listed above.`
    return buildWrappedPlainRows(label, safeWidth, (chunk) =>
      theme.paintLine(theme.style(chunk, 'Z10', 'Z5', { bold: true }), safeWidth, 'Z5'),
    )
  }

  if (data.truncated === true) {
    lines.push(blank)
    lines.push(...truncationBanner())
  }

  lines.push(theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z4'))

  // 2. Patch or Sandbox previews
  if (data.kind === 'patch') {
    const rawPatch = data.patch ?? ''
    if (rawPatch.trim().length === 0) {
      lines.push(
        ...buildWrappedPlainRows(
          'Diff summary available above; unified patch text was empty.',
          proseWidth,
          (chunk) => theme.paintLine(theme.style(chunk, 'Z8'), safeWidth, 'Z4'),
        ),
      )
    } else {
      const rawLines = rawPatch.split('\n')
      let lineCapHit = false
      let processed = 0
      for (const rawLine of rawLines) {
        if (processed >= MAX_TOTAL_DIFF_LINES) {
          lineCapHit = true
          break
        }
        const styled = styleUnifiedDiffLine(rawLine, safeWidth, theme)
        lines.push(...styled)
        processed += 1
      }
      if (lineCapHit) {
        lines.push(blank)
        lines.push(
          ...buildWrappedPlainRows(
            `TRUNCATED · Stopped rendering after ${String(MAX_TOTAL_DIFF_LINES)} diff lines to keep terminal responsive.`,
            safeWidth,
            (chunk) =>
              theme.paintLine(theme.style(chunk, 'Z10', 'Z5', { bold: true }), safeWidth, 'Z5'),
          ),
        )
      }
    }
  } else if (data.kind === 'sandbox') {
    const previews = data.sandboxPreviews ?? []
    if (previews.length === 0) {
      lines.push(
        ...buildWrappedPlainRows(
          'Changed sandbox files are binary or have no UTF-8 text preview.',
          proseWidth,
          (chunk) => theme.paintLine(theme.style(chunk, 'Z8'), safeWidth, 'Z4'),
        ),
      )
    } else {
      let totalRendered = 0
      let overallCapHit = false
      for (let idx = 0; idx < previews.length; idx += 1) {
        const preview = previews[idx]
        if (!preview) {
          continue
        }
        if (totalRendered >= MAX_TOTAL_DIFF_LINES) {
          overallCapHit = true
          break
        }
        if (idx > 0) {
          lines.push(blank)
        }
        const statusTag = preview.status.toUpperCase()
        const safePreviewPath = sanitizeDiffLine(preview.path)
        const headerText = truncateToWidth(
          `FILE · ${safePreviewPath} [${statusTag} · ${formatByteCount(preview.totalBytes)}]`,
          safeWidth,
          '…',
          false,
        )
        lines.push(
          theme.paintLine(theme.style(headerText, 'Z10', 'Z5', { bold: true }), safeWidth, 'Z5'),
        )

        const contentLines = preview.content.split('\n')
        const visibleCount = Math.min(contentLines.length, MAX_PREVIEW_LINES_PER_FILE)
        const gutterWidth = Math.max(2, String(visibleCount).length)
        for (let lineIdx = 0; lineIdx < visibleCount; lineIdx += 1) {
          if (totalRendered >= MAX_TOTAL_DIFF_LINES) {
            overallCapHit = true
            break
          }
          const num = String(lineIdx + 1).padStart(gutterWidth, ' ')
          const textLine = sanitizeDiffLine(contentLines[lineIdx] ?? '')
          const prefix = `${num} │ `
          const contentBudget = Math.max(1, safeWidth - prefix.length)
          const wrapped = wrapTextWithAnsi(textLine, contentBudget)
          for (let wrapIdx = 0; wrapIdx < wrapped.length; wrapIdx += 1) {
            const gutter =
              wrapIdx === 0
                ? theme.style(prefix, 'Z6')
                : theme.style(`${' '.repeat(gutterWidth)} · `, 'Z5')
            lines.push(
              theme.paintLine(
                `${gutter}${theme.style(wrapped[wrapIdx] ?? '', 'Z9')}`,
                safeWidth,
                'Z4',
              ),
            )
          }
          totalRendered += 1
        }

        if (contentLines.length > MAX_PREVIEW_LINES_PER_FILE) {
          const omitted = contentLines.length - MAX_PREVIEW_LINES_PER_FILE
          lines.push(
            theme.paintLine(
              theme.style(`… ${String(omitted)} more lines in ${safePreviewPath}`, 'Z7'),
              safeWidth,
              'Z4',
            ),
          )
        } else if (preview.truncated) {
          lines.push(
            theme.paintLine(
              theme.style(
                `… preview truncated (${formatByteCount(preview.totalBytes)} total)`,
                'Z7',
              ),
              safeWidth,
              'Z4',
            ),
          )
        }
      }

      if (overallCapHit) {
        lines.push(blank)
        lines.push(
          ...buildWrappedPlainRows(
            `TRUNCATED · Stopped rendering after ${String(MAX_TOTAL_DIFF_LINES)} preview lines.`,
            safeWidth,
            (chunk) =>
              theme.paintLine(theme.style(chunk, 'Z10', 'Z5', { bold: true }), safeWidth, 'Z5'),
          ),
        )
      }
    }
  }

  if (data.truncated === true) {
    lines.push(blank)
    lines.push(...truncationBanner())
  }

  return lines
}

function renderScrollbarCell(
  rowIndex: number,
  viewportRows: number,
  totalRows: number,
  scrollOffset: number,
  theme: ExposureTheme,
): string {
  if (totalRows <= viewportRows || viewportRows <= 0) {
    return ''
  }
  const maxScroll = Math.max(1, totalRows - viewportRows)
  const thumbSize = Math.max(1, Math.round((viewportRows / totalRows) * viewportRows))
  const maxThumbStart = Math.max(0, viewportRows - thumbSize)
  const thumbStart = Math.round((scrollOffset / maxScroll) * maxThumbStart)
  const isThumb = rowIndex >= thumbStart && rowIndex < thumbStart + thumbSize
  if (theme.isNoColor) {
    return isThumb ? '#' : '|'
  }
  return isThumb ? theme.style('┃', 'Z8', 'Z4') : theme.style('│', 'Z5', 'Z4')
}

export function resolveDiffPeekWorkspaceMode(state: ExposureState): DiffPeekWorkspaceMode {
  const rawMode = state.workspaceMode ?? state.settings?.workspaceMode
  if (rawMode === 'shared' || rawMode === 'sandbox' || rawMode === 'worktree') {
    return rawMode
  }
  return state.mode === 'repo' ? 'worktree' : 'sandbox'
}

export function buildFallbackDiffPeekData(
  state: ExposureState,
  request: DiffPeekRequest,
): DiffPeekData {
  const agent = state.agents.find((item) => item.id === request.agentId)
  const agentLabel = agent ? `${agent.id} (${agent.profileName ?? agent.harness})` : request.agentId
  const workspaceMode = resolveDiffPeekWorkspaceMode(state)

  if (workspaceMode === 'shared') {
    return {
      agentId: request.agentId,
      agentLabel,
      ...(request.isDeliverable === true ? { isDeliverable: true } : {}),
      workspaceMode: 'shared',
      kind: 'shared',
      files: [],
      notice:
        'Shared workspace mode edits the working directory directly without per-branch isolation. Run `git diff` in your terminal to inspect local working-tree changes.',
    }
  }

  return {
    agentId: request.agentId,
    agentLabel,
    ...(request.isDeliverable === true ? { isDeliverable: true } : {}),
    workspaceMode,
    kind: 'unavailable',
    files: [],
    notice: `Workspace diff inspection is not connected for ${agentLabel} in this session.`,
  }
}

export class DiffPeekOverlayComponent implements Component, Focusable {
  readonly capturesViewportInput = true

  private readonly theme: ExposureTheme
  private readonly callbacks: DiffPeekOverlayCallbacks
  private readonly getMaxHeight: (() => number | undefined) | undefined

  private viewState: DiffOverlayViewState
  private contentRevision = 0
  private scrollOffset = 0
  private lastViewportRows = 12
  private lastTotalBodyRows = 0
  private isFocused = false
  private footerHits: readonly HitSpan<DiffOverlayFooterHit>[] = []

  private cachedBodyLayout:
    | {
        readonly key: string
        readonly needsScrollbar: boolean
        readonly contentWidth: number
        readonly bodyLines: readonly string[]
      }
    | undefined
  private cachedFrameKey: string | undefined
  private cachedFrameLines: readonly string[] | undefined

  constructor(
    initial: DiffPeekData | { readonly targetLabel: string; readonly isDeliverable?: boolean },
    theme: ExposureTheme,
    callbacks: DiffPeekOverlayCallbacks,
    getMaxHeight?: () => number | undefined,
  ) {
    this.theme = theme
    this.callbacks = callbacks
    this.getMaxHeight = getMaxHeight
    this.viewState =
      'kind' in initial
        ? { phase: 'ready', data: initial }
        : {
            phase: 'loading',
            targetLabel: initial.targetLabel,
            isDeliverable: initial.isDeliverable === true,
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
    this.cachedFrameKey = undefined
    this.cachedFrameLines = undefined
  }

  getScrollOffset(): number {
    return this.scrollOffset
  }

  getMaxScrollOffset(): number {
    return Math.max(0, this.lastTotalBodyRows - this.lastViewportRows)
  }

  setData(data: DiffPeekData): void {
    this.viewState = { phase: 'ready', data }
    this.scrollOffset = 0
    this.contentRevision += 1
    this.invalidate()
  }

  setError(message: string): void {
    const targetLabel = sanitizeDiffLine(
      this.viewState.phase === 'ready'
        ? this.viewState.data.agentLabel
        : this.viewState.targetLabel,
    )
    const isDeliverable =
      this.viewState.phase === 'ready'
        ? this.viewState.data.isDeliverable === true
        : this.viewState.isDeliverable
    this.viewState = { phase: 'error', targetLabel, isDeliverable, message }
    this.scrollOffset = 0
    this.contentRevision += 1
    this.invalidate()
  }

  scrollBy(delta: number): boolean {
    if (!Number.isFinite(delta) || delta === 0) {
      return false
    }
    const maxOffset = this.getMaxScrollOffset()
    const next = Math.max(0, Math.min(maxOffset, this.scrollOffset + Math.trunc(delta)))
    if (next === this.scrollOffset) {
      return false
    }
    this.scrollOffset = next
    this.cachedFrameKey = undefined
    this.cachedFrameLines = undefined
    return true
  }

  scrollTo(offset: number): boolean {
    const maxOffset = this.getMaxScrollOffset()
    const next = Math.max(0, Math.min(maxOffset, Math.trunc(offset)))
    if (next === this.scrollOffset) {
      return false
    }
    this.scrollOffset = next
    this.cachedFrameKey = undefined
    this.cachedFrameLines = undefined
    return true
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) {
      return
    }
    const printable = decodePrintableKey(data) ?? data
    if (matchesKey(data, Key.escape) || printable === 'd' || printable === 'q') {
      this.callbacks.onResetTextSelection?.()
      this.callbacks.onClose()
      return
    }
    if (matchesKey(data, Key.down) || printable === 'j') {
      this.scrollBy(1)
      return
    }
    if (matchesKey(data, Key.up) || printable === 'k') {
      this.scrollBy(-1)
      return
    }
    const pageStep = Math.max(1, this.lastViewportRows - 1)
    if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl('d')) || printable === ' ') {
      this.scrollBy(pageStep)
      return
    }
    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl('u'))) {
      this.scrollBy(-pageStep)
      return
    }
    if (matchesKey(data, Key.home) || printable === 'g') {
      this.scrollTo(0)
      return
    }
    if (matchesKey(data, Key.end) || printable === 'G') {
      this.scrollTo(this.getMaxScrollOffset())
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Never handle or capture press/drag/release/move so native drag-to-copy remains intact.
    if (isWheelEvent(event)) {
      const delta = event.wheelDelta ?? 0
      const changed = this.scrollBy(delta)
      return mouseHandled(changed)
    }

    if (!isLeftClick(event)) {
      return undefined
    }

    const hit = findHitAt(this.footerHits, event.x, event.y)
    if (hit === 'close') {
      this.callbacks.onResetTextSelection?.()
      this.callbacks.onClose()
      return mouseHandled()
    }
    if (hit === 'scroll-up') {
      const changed = this.scrollBy(-Math.max(1, this.lastViewportRows - 1))
      return mouseHandled(changed)
    }
    if (hit === 'scroll-down') {
      const changed = this.scrollBy(Math.max(1, this.lastViewportRows - 1))
      return mouseHandled(changed)
    }

    return undefined
  }

  invalidate(): void {
    this.cachedBodyLayout = undefined
    this.cachedFrameKey = undefined
    this.cachedFrameLines = undefined
  }

  private resolveBodyLayout(
    innerWidth: number,
    viewportRows: number,
  ): {
    readonly needsScrollbar: boolean
    readonly contentWidth: number
    readonly bodyLines: readonly string[]
  } {
    const appearance: ExposureAppearance = this.theme.appearance
    const mode: ExposureColorMode = this.theme.mode
    const key = `${String(this.contentRevision)}:${String(innerWidth)}:${String(viewportRows)}:${appearance}:${mode}`
    if (this.cachedBodyLayout?.key === key) {
      return this.cachedBodyLayout
    }
    const probeBodyLines = buildDiffBodyLines(this.viewState, innerWidth, this.theme)
    const needsScrollbar = probeBodyLines.length > viewportRows && innerWidth >= 6
    const contentWidth = needsScrollbar ? innerWidth - 2 : innerWidth
    const bodyLines = needsScrollbar
      ? buildDiffBodyLines(this.viewState, contentWidth, this.theme)
      : probeBodyLines
    this.cachedBodyLayout = { key, needsScrollbar, contentWidth, bodyLines }
    return this.cachedBodyLayout
  }

  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width))
    const rawMaxHeight = this.getMaxHeight?.()
    const maxHeight = rawMaxHeight !== undefined ? Math.max(5, Math.floor(rawMaxHeight)) : 28

    const padded = safeWidth >= 6
    const innerWidth = padded ? safeWidth - 4 : safeWidth
    const chromeRows = padded ? 6 : 2
    const viewportRows = Math.max(1, maxHeight - chromeRows)

    const initialFrameKey = `${String(this.contentRevision)}:${String(safeWidth)}:${String(maxHeight)}:${String(this.scrollOffset)}:${this.theme.appearance}:${this.theme.mode}`
    if (this.cachedFrameKey === initialFrameKey && this.cachedFrameLines !== undefined) {
      return this.cachedFrameLines
    }

    const { needsScrollbar, contentWidth, bodyLines } = this.resolveBodyLayout(
      innerWidth,
      viewportRows,
    )

    this.lastTotalBodyRows = bodyLines.length
    this.lastViewportRows = viewportRows
    const maxScroll = Math.max(0, bodyLines.length - viewportRows)
    if (this.scrollOffset > maxScroll) {
      this.scrollOffset = maxScroll
    }

    const frameKey = `${String(this.contentRevision)}:${String(safeWidth)}:${String(maxHeight)}:${String(this.scrollOffset)}:${this.theme.appearance}:${this.theme.mode}`
    if (this.cachedFrameKey === frameKey && this.cachedFrameLines !== undefined) {
      return this.cachedFrameLines
    }

    const { theme } = this
    const hairlineRule = theme.paintLine(theme.style('─'.repeat(safeWidth), 'Z5'), safeWidth, 'Z4')
    const sheetRow = (content: string): string =>
      padded
        ? theme.paintLine(
            `${theme.style('│', 'Z5')} ${theme.paintLine(content, innerWidth, 'Z4')} ${theme.style('│', 'Z5')}`,
            safeWidth,
            'Z4',
          )
        : theme.paintLine(content, safeWidth, 'Z4')

    const diffBadge = theme.isNoColor ? '[DIFF]' : theme.style(' DIFF ', 'Z0', 'Z9', { bold: true })
    const targetKind =
      this.viewState.phase === 'ready'
        ? this.viewState.data.isDeliverable === true
          ? 'Deliverable'
          : 'Branch'
        : this.viewState.isDeliverable
          ? 'Deliverable'
          : 'Branch'
    const targetLabel = sanitizeDiffLine(
      this.viewState.phase === 'ready'
        ? this.viewState.data.agentLabel
        : this.viewState.targetLabel,
    )

    let headerRightPlain = 'read-only'
    if (this.viewState.phase === 'ready') {
      const { data } = this.viewState
      const rightParts: string[] = [data.workspaceMode]
      if (data.summary && data.summary.filesChanged > 0) {
        rightParts.push(`${String(data.summary.filesChanged)}f`)
        if (data.summary.insertions !== undefined || data.summary.deletions !== undefined) {
          rightParts.push(
            `+${String(data.summary.insertions ?? 0)}/-${String(data.summary.deletions ?? 0)}`,
          )
        }
      }
      headerRightPlain = rightParts.join(' · ')
    }

    const headerLeft = `${diffBadge} ${theme.style(`${targetKind} · ${targetLabel}`, 'Z10', undefined, { bold: true })}`
    const headerRight = theme.style(headerRightPlain, 'Z8')
    const headerRow = sheetRow(theme.alignLeftRight(headerLeft, headerRight, innerWidth, 'Z4'))
    const dividerRow = sheetRow(theme.style('─'.repeat(innerWidth), 'Z5'))

    const visibleSlice = bodyLines.slice(this.scrollOffset, this.scrollOffset + viewportRows)
    const renderedBody: string[] = []
    const actualRows = Math.min(viewportRows, Math.max(1, bodyLines.length))
    for (let i = 0; i < actualRows; i += 1) {
      const bodyLine = visibleSlice[i] ?? theme.paintLine('', contentWidth, 'Z4')
      if (needsScrollbar) {
        const barCell = renderScrollbarCell(
          i,
          viewportRows,
          bodyLines.length,
          this.scrollOffset,
          theme,
        )
        renderedBody.push(sheetRow(`${bodyLine} ${barCell}`))
      } else {
        renderedBody.push(sheetRow(bodyLine))
      }
    }

    const scrollStart = bodyLines.length === 0 ? 0 : this.scrollOffset + 1
    const scrollEnd = Math.min(bodyLines.length, this.scrollOffset + renderedBody.length)
    const posLabel =
      bodyLines.length > viewportRows
        ? `${String(scrollStart)}-${String(scrollEnd)}/${String(bodyLines.length)}`
        : 'READ-ONLY'

    const fullFooterLeft =
      bodyLines.length > viewportRows
        ? `${theme.style('[j/k/↑↓]', 'Z10', undefined, { bold: true })} ${theme.style('Scroll', 'Z8')} ${theme.style('·', 'Z6')} ${theme.style('[PgUp/PgDn]', 'Z10', undefined, { bold: true })} ${theme.style('Page', 'Z8')} ${theme.style('·', 'Z6')} ${theme.style('[Esc/d/q]', 'Z10', undefined, { bold: true })} ${theme.style('Close', 'Z8')}`
        : `${theme.style('[Esc/d/q]', 'Z10', undefined, { bold: true })} ${theme.style('Close', 'Z8')}`
    const compactFooterLeft =
      bodyLines.length > viewportRows
        ? `${theme.style('[↑↓]', 'Z10', undefined, { bold: true })} ${theme.style('[PgUp/PgDn]', 'Z10', undefined, { bold: true })} ${theme.style('[Esc/d/q]', 'Z10', undefined, { bold: true })} ${theme.style('Close', 'Z8')}`
        : `${theme.style('[Esc/d/q]', 'Z10', undefined, { bold: true })} ${theme.style('Close', 'Z8')}`
    const footerRight = theme.style(posLabel, 'Z8')
    const chosenFooterLeft =
      visibleWidth(fullFooterLeft) + 1 + visibleWidth(footerRight) <= innerWidth
        ? fullFooterLeft
        : compactFooterLeft
    const footerRow = sheetRow(
      theme.alignLeftRight(chosenFooterLeft, footerRight, innerWidth, 'Z4'),
    )

    const lines = padded
      ? [hairlineRule, headerRow, dividerRow, ...renderedBody, dividerRow, footerRow, hairlineRule]
      : [headerRow, ...renderedBody, footerRow]

    const footerRowIndex = padded ? lines.length - 2 : lines.length - 1
    const footerHits: HitSpan<DiffOverlayFooterHit>[] = []
    if (footerRowIndex >= 0 && footerRowIndex < lines.length) {
      const renderedFooter = lines[footerRowIndex] ?? ''
      const closeSpan = findPlainTextSpan<DiffOverlayFooterHit>(
        renderedFooter,
        '[Esc/d/q] Close',
        'close',
        footerRowIndex,
      )
      if (closeSpan) {
        footerHits.push(closeSpan)
      }
      const pgUpSpan = findPlainTextSpan<DiffOverlayFooterHit>(
        renderedFooter,
        'PgUp',
        'scroll-up',
        footerRowIndex,
      )
      if (pgUpSpan) {
        footerHits.push(pgUpSpan)
      }
      const pgDnSpan = findPlainTextSpan<DiffOverlayFooterHit>(
        renderedFooter,
        'PgDn',
        'scroll-down',
        footerRowIndex,
      )
      if (pgDnSpan) {
        footerHits.push(pgDnSpan)
      }
    }
    this.footerHits = footerHits

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (line !== undefined && visibleWidth(line) > safeWidth) {
        lines[i] = theme.paintLine(line, safeWidth, 'Z4')
      }
    }

    this.cachedFrameKey = frameKey
    this.cachedFrameLines = lines
    return lines
  }
}
