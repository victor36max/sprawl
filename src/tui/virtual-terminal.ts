import type { ProgramStatus, Terminal } from '@earendil-works/pi-tui'

export interface VirtualTerminalOptions {
  readonly columns?: number
  readonly rows?: number
  readonly kittyProtocolActive?: boolean
}

export class VirtualTerminal implements Terminal {
  private currentColumns: number
  private currentRows: number
  private kittyActive: boolean
  private inputHandler: ((data: string) => void) | undefined
  private resizeHandler: (() => void) | undefined
  private started = false

  readonly writes: string[] = []
  title = ''
  progressActive = false
  programStatus: ProgramStatus | undefined
  cursorVisible = true

  constructor(options: VirtualTerminalOptions = {}) {
    this.currentColumns = Math.max(1, options.columns ?? 140)
    this.currentRows = Math.max(1, options.rows ?? 36)
    this.kittyActive = options.kittyProtocolActive ?? false
  }

  get columns(): number {
    return this.currentColumns
  }

  get rows(): number {
    return this.currentRows
  }

  get kittyProtocolActive(): boolean {
    return this.kittyActive
  }

  get isStarted(): boolean {
    return this.started
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.started = true
    this.inputHandler = onInput
    this.resizeHandler = onResize
  }

  stop(): void {
    this.started = false
    this.inputHandler = undefined
    this.resizeHandler = undefined
  }

  restoreOnExit(before: string, after: string): void {
    if (before.length > 0) {
      this.writes.push(before)
    }
    if (after.length > 0) {
      this.writes.push(after)
    }
  }

  async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
    return Promise.resolve()
  }

  write(data: string): void {
    this.writes.push(data)
  }

  moveBy(lines: number): void {
    if (lines > 0) {
      this.writes.push(`\u001b[${String(lines)}B`)
    } else if (lines < 0) {
      this.writes.push(`\u001b[${String(-lines)}A`)
    }
  }

  hideCursor(): void {
    this.cursorVisible = false
    this.writes.push('\u001b[?25l')
  }

  showCursor(): void {
    this.cursorVisible = true
    this.writes.push('\u001b[?25h')
  }

  clearLine(): void {
    this.writes.push('\u001b[2K\r')
  }

  clearFromCursor(): void {
    this.writes.push('\u001b[J')
  }

  clearScreen(): void {
    this.writes.push('\u001b[2J\u001b[H')
  }

  setTitle(title: string): void {
    this.title = title
  }

  setProgress(active: boolean): void {
    this.progressActive = active
  }

  setProgramStatus(status: ProgramStatus): void {
    this.programStatus = status
  }

  sendInput(data: string): void {
    this.inputHandler?.(data)
  }

  resize(columns: number, rows: number): void {
    this.currentColumns = Math.max(1, columns)
    this.currentRows = Math.max(1, rows)
    this.resizeHandler?.()
  }

  setKittyProtocolActive(active: boolean): void {
    this.kittyActive = active
  }

  getCombinedOutput(): string {
    return this.writes.join('')
  }

  clearWrites(): void {
    this.writes.length = 0
  }
}
