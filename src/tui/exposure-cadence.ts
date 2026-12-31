import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { summarizeToolCallTarget } from '@/adapters/tool-summary'
import type { ExposureTheme } from './theme'
import {
  type AgentLiveActivityView,
  type AgentNodeView,
  type AgentStatus,
  type ExposureState,
  isTerminalRunStatus,
  type StreamEntryView,
} from './types'

export const EXPOSURE_CADENCE_FRAMES = Object.freeze(['░▒', '▒▓', '▓▒', '▒░'] as const)

export const EXPOSURE_CADENCE_INTERVAL_MS = 400

const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on'])

export function isReducedMotionRequested(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const sprawlFlag = env['SPRAWL_REDUCED_MOTION']
  if (sprawlFlag !== undefined && sprawlFlag.trim().length > 0) {
    return TRUTHY_ENV_VALUES.has(sprawlFlag.trim().toLowerCase())
  }
  const genericFlag = env['REDUCED_MOTION']
  if (genericFlag !== undefined && genericFlag.trim().length > 0) {
    return TRUTHY_ENV_VALUES.has(genericFlag.trim().toLowerCase())
  }
  return false
}

export function getExposureCadenceGlyph(frame: number): string {
  const len = EXPOSURE_CADENCE_FRAMES.length
  const normalized = ((Math.floor(frame) % len) + len) % len
  return EXPOSURE_CADENCE_FRAMES[normalized] ?? '▒▒'
}

export function isLiveActiveRunState(state: ExposureState): boolean {
  return (
    state.readOnly !== true && !isTerminalRunStatus(state.status) && state.status !== 'paused_human'
  )
}

export function hasRunningWorkers(state: ExposureState): boolean {
  if (!isLiveActiveRunState(state)) {
    return false
  }
  return state.agents.some((agent) => agent.status === 'running')
}

export function formatLiveElapsedSeconds(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000))
  if (totalSeconds < 60) {
    return `${String(totalSeconds)}s`
  }
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${String(hours)}h ${String(minutes).padStart(2, '0')}m`
  }
  return `${String(minutes)}m ${String(seconds).padStart(2, '0')}s`
}

export function parseRelativeAgeToMs(ageLabel: string): number {
  const trimmed = ageLabel.trim()
  const match = /^(\d+)\s*([smh])$/i.exec(trimmed)
  if (!match) {
    return 0
  }
  const value = Number.parseInt(match[1] ?? '0', 10)
  if (!Number.isFinite(value) || value < 0) {
    return 0
  }
  const unit = (match[2] ?? 's').toLowerCase()
  if (unit === 'h') {
    return value * 3_600_000
  }
  if (unit === 'm') {
    return value * 60_000
  }
  return value * 1_000
}

export function parseIsoTimestampMs(isoTimestamp: string | undefined, fallbackMs: number): number {
  if (isoTimestamp === undefined || isoTimestamp.length === 0) {
    return fallbackMs
  }
  const parsed = Date.parse(isoTimestamp)
  return Number.isNaN(parsed) ? fallbackMs : parsed
}

interface OpenToolCallRecord {
  readonly toolCallId?: string
  readonly toolName: string
  readonly toolTarget?: string
  readonly startedAtMs: number
}

function findMatchingOpenToolIndex(
  openCalls: readonly OpenToolCallRecord[],
  params: { readonly toolCallId?: string; readonly toolName?: string },
): number {
  const callId =
    params.toolCallId !== undefined && params.toolCallId.length > 0 ? params.toolCallId : undefined
  if (callId !== undefined) {
    for (let i = openCalls.length - 1; i >= 0; i--) {
      if (openCalls[i]?.toolCallId === callId) {
        return i
      }
    }
    return -1
  }
  const toolName =
    params.toolName !== undefined && params.toolName.trim().length > 0
      ? params.toolName.trim()
      : undefined
  if (toolName !== undefined) {
    let fallbackIndex = -1
    for (let i = openCalls.length - 1; i >= 0; i--) {
      const candidate = openCalls[i]
      if (candidate !== undefined && candidate.toolName === toolName) {
        if (candidate.toolCallId === undefined || candidate.toolCallId.length === 0) {
          return i
        }
        if (fallbackIndex === -1) {
          fallbackIndex = i
        }
      }
    }
    return fallbackIndex
  }
  for (let i = openCalls.length - 1; i >= 0; i--) {
    const candidate = openCalls[i]
    if (
      candidate !== undefined &&
      (candidate.toolCallId === undefined || candidate.toolCallId.length === 0)
    ) {
      return i
    }
  }
  return -1
}

function cleanSingleLineTarget(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined
  }
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  return cleaned.length > 0 ? cleaned : undefined
}

interface MutableAgentActivityState {
  runningSinceMs: number
  phaseStartedAtMs: number
  readonly openTools: OpenToolCallRecord[]
}

/**
 * Tracks per-agent live running phase (`thinking` vs in-flight `tool`) and epoch start
 * timestamps from orchestrator lifecycle events so the TUI can render live elapsed timers.
 */
export class AgentLiveActivityTracker {
  private readonly activities = new Map<string, MutableAgentActivityState>()

  onAgentStatus(agentId: string, status: AgentStatus, timestampMs: number): void {
    if (status !== 'running') {
      this.activities.delete(agentId)
      return
    }
    if (!this.activities.has(agentId)) {
      this.activities.set(agentId, {
        runningSinceMs: timestampMs,
        phaseStartedAtMs: timestampMs,
        openTools: [],
      })
    }
  }

  onToolCall(params: {
    readonly agentId: string
    readonly toolCallId?: string
    readonly toolName?: string
    readonly toolTarget?: string
    readonly timestampMs: number
  }): void {
    const state = this.ensureRunningState(params.agentId, params.timestampMs)
    const toolName = params.toolName?.trim() || 'tool'
    const toolTarget = cleanSingleLineTarget(params.toolTarget)
    state.openTools.push({
      ...(params.toolCallId !== undefined && params.toolCallId.length > 0
        ? { toolCallId: params.toolCallId }
        : {}),
      toolName,
      ...(toolTarget !== undefined ? { toolTarget } : {}),
      startedAtMs: params.timestampMs,
    })
    state.phaseStartedAtMs = params.timestampMs
  }

  onToolResult(params: {
    readonly agentId: string
    readonly toolCallId?: string
    readonly toolName?: string
    readonly timestampMs: number
  }): void {
    const state = this.activities.get(params.agentId)
    if (state === undefined) {
      return
    }
    const matchIndex = findMatchingOpenToolIndex(state.openTools, {
      ...(params.toolCallId !== undefined ? { toolCallId: params.toolCallId } : {}),
      ...(params.toolName !== undefined ? { toolName: params.toolName } : {}),
    })
    if (matchIndex !== -1) {
      state.openTools.splice(matchIndex, 1)
    }
    const remaining = state.openTools[state.openTools.length - 1]
    state.phaseStartedAtMs = remaining !== undefined ? remaining.startedAtMs : params.timestampMs
  }

  onTurnCompleted(agentId: string, timestampMs: number): void {
    const state = this.activities.get(agentId)
    if (state === undefined) {
      return
    }
    state.openTools.length = 0
    state.phaseStartedAtMs = timestampMs
  }

  clearAgents(agentIds: readonly string[]): void {
    for (const id of agentIds) {
      this.activities.delete(id)
    }
  }

  clear(): void {
    this.activities.clear()
  }

  reconcileWorkers(
    workers: readonly {
      readonly id: string
      readonly status: AgentStatus
      readonly lastActivityAt: string
    }[],
    nowMs: number,
  ): void {
    const activeIds = new Set<string>()
    for (const worker of workers) {
      if (worker.status === 'running') {
        activeIds.add(worker.id)
        if (!this.activities.has(worker.id)) {
          const seededMs = parseIsoTimestampMs(worker.lastActivityAt, nowMs)
          this.activities.set(worker.id, {
            runningSinceMs: Math.min(seededMs, nowMs),
            phaseStartedAtMs: Math.min(seededMs, nowMs),
            openTools: [],
          })
        }
      } else {
        this.activities.delete(worker.id)
      }
    }
    for (const trackedId of this.activities.keys()) {
      if (!activeIds.has(trackedId)) {
        this.activities.delete(trackedId)
      }
    }
  }

  getView(agentId: string): AgentLiveActivityView | undefined {
    const state = this.activities.get(agentId)
    if (state === undefined) {
      return undefined
    }
    const activeTool = state.openTools[state.openTools.length - 1]
    if (activeTool !== undefined) {
      return {
        phase: 'tool',
        toolName: activeTool.toolName,
        ...(activeTool.toolTarget !== undefined ? { toolTarget: activeTool.toolTarget } : {}),
        phaseStartedAtMs: activeTool.startedAtMs,
        runningSinceMs: state.runningSinceMs,
      }
    }
    return {
      phase: 'thinking',
      phaseStartedAtMs: state.phaseStartedAtMs,
      runningSinceMs: state.runningSinceMs,
    }
  }

  private ensureRunningState(agentId: string, timestampMs: number): MutableAgentActivityState {
    const existing = this.activities.get(agentId)
    if (existing !== undefined) {
      return existing
    }
    const created: MutableAgentActivityState = {
      runningSinceMs: timestampMs,
      phaseStartedAtMs: timestampMs,
      openTools: [],
    }
    this.activities.set(agentId, created)
    return created
  }
}

export interface ResolvedAgentLiveActivity {
  readonly phase: 'thinking' | 'tool'
  readonly toolName?: string
  readonly toolTarget?: string
  readonly phaseElapsedMs: number
  readonly workingElapsedMs: number
}

function findLatestOpenToolFromStream(
  agentId: string,
  streamEntries: readonly StreamEntryView[],
): OpenToolCallRecord | undefined {
  const openCalls: OpenToolCallRecord[] = []
  for (const entry of streamEntries) {
    if (entry.agentId !== agentId) {
      continue
    }
    if (entry.eventKind === 'tool_call') {
      const toolName = entry.toolName?.trim() || 'tool'
      const rawTarget =
        entry.toolSummary ?? summarizeToolCallTarget(toolName, entry.toolArgs) ?? undefined
      const toolTarget = cleanSingleLineTarget(rawTarget)
      openCalls.push({
        ...(entry.toolCallId !== undefined && entry.toolCallId.length > 0
          ? { toolCallId: entry.toolCallId }
          : {}),
        toolName,
        ...(toolTarget !== undefined ? { toolTarget } : {}),
        startedAtMs: entry.timestampMs ?? 0,
      })
      continue
    }
    if (entry.eventKind === 'tool_result') {
      const matchIndex = findMatchingOpenToolIndex(openCalls, {
        ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
        ...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
      })
      if (matchIndex !== -1) {
        openCalls.splice(matchIndex, 1)
      }
    }
  }
  return openCalls[openCalls.length - 1]
}

export function resolveAgentLiveActivity(
  agent: AgentNodeView,
  streamEntries: readonly StreamEntryView[],
  nowMs: number,
): ResolvedAgentLiveActivity {
  const fallbackAgeMs = parseRelativeAgeToMs(agent.ageLabel)
  const explicit = agent.liveActivity
  if (explicit !== undefined) {
    const phaseElapsedMs =
      explicit.phaseStartedAtMs !== undefined
        ? Math.max(0, nowMs - explicit.phaseStartedAtMs)
        : fallbackAgeMs
    const workingElapsedMs =
      explicit.runningSinceMs !== undefined
        ? Math.max(0, nowMs - explicit.runningSinceMs)
        : phaseElapsedMs
    return {
      phase: explicit.phase,
      ...(explicit.toolName !== undefined ? { toolName: explicit.toolName } : {}),
      ...(explicit.toolTarget !== undefined ? { toolTarget: explicit.toolTarget } : {}),
      phaseElapsedMs,
      workingElapsedMs,
    }
  }

  const openTool = findLatestOpenToolFromStream(agent.id, streamEntries)
  if (openTool !== undefined) {
    const phaseElapsedMs =
      openTool.startedAtMs > 0 ? Math.max(0, nowMs - openTool.startedAtMs) : fallbackAgeMs
    return {
      phase: 'tool',
      toolName: openTool.toolName,
      ...(openTool.toolTarget !== undefined ? { toolTarget: openTool.toolTarget } : {}),
      phaseElapsedMs,
      workingElapsedMs: fallbackAgeMs,
    }
  }

  return {
    phase: 'thinking',
    phaseElapsedMs: fallbackAgeMs,
    workingElapsedMs: fallbackAgeMs,
  }
}

export function findChannelWorkingAgent(
  state: ExposureState,
  selectedAgent: AgentNodeView | undefined,
): AgentNodeView | undefined {
  if (!isLiveActiveRunState(state)) {
    return undefined
  }
  if (selectedAgent !== undefined && selectedAgent.status === 'running') {
    return selectedAgent
  }
  const lead = state.agents.find((agent) => agent.id === 'a0')
  if (lead !== undefined && lead.status === 'running') {
    return lead
  }
  return undefined
}

export function renderStreamActivityFooterLine(params: {
  readonly activity: ResolvedAgentLiveActivity
  readonly width: number
  readonly theme: ExposureTheme
}): string {
  const { activity, width, theme } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const elapsed = formatLiveElapsedSeconds(activity.phaseElapsedMs)

  if (activity.phase === 'tool') {
    const glyph = theme.style('▓', 'Z10', undefined, { bold: true })
    const toolName = activity.toolName?.trim() || 'tool'
    const target = cleanSingleLineTarget(activity.toolTarget)
    const elapsedStyled = theme.style(`· ${elapsed}`, 'Z9')

    if (target !== undefined) {
      const staticPrefix = ` ▓ Running ${toolName} (`
      const staticSuffix = `) · ${elapsed} `
      const targetBudget = safeWidth - visibleWidth(staticPrefix) - visibleWidth(staticSuffix)
      if (targetBudget >= 6) {
        const fittedTarget = truncateToWidth(target, targetBudget, '…', false)
        const line = ` ${glyph} ${theme.style('Running', 'Z9')} ${theme.style(toolName, 'Z10', undefined, { bold: true })} ${theme.style(`(${fittedTarget})`, 'Z8')} ${elapsedStyled}`
        return theme.paintLine(line, safeWidth, 'Z2')
      }
    }

    const noTargetStatic = ` ▓ Running  · ${elapsed} `
    const nameBudget = safeWidth - visibleWidth(noTargetStatic)
    const fittedName =
      nameBudget >= 3 ? truncateToWidth(toolName, nameBudget, '…', false) : toolName
    const line = ` ${glyph} ${theme.style('Running', 'Z9')} ${theme.style(fittedName, 'Z10', undefined, { bold: true })} ${elapsedStyled}`
    return theme.paintLine(line, safeWidth, 'Z2')
  }

  const glyph = theme.style('▒', 'Z9')
  const line = ` ${glyph} ${theme.style('Thinking…', 'Z10')} ${theme.style(`· ${elapsed}`, 'Z9')}`
  return theme.paintLine(line, safeWidth, 'Z2')
}

export function renderChannelWorkingStatusLine(params: {
  readonly agent: AgentNodeView
  readonly activity: ResolvedAgentLiveActivity
  readonly width: number
  readonly theme: ExposureTheme
}): string {
  const { agent, activity, width, theme } = params
  const safeWidth = Math.max(1, Math.floor(width))
  const indent = safeWidth >= 5 ? '  ' : ''
  const elapsed = formatLiveElapsedSeconds(activity.workingElapsedMs)

  const glyph = theme.style('▒', 'Z9')
  const idStyled = theme.style(agent.id, 'Z10', undefined, { bold: true })
  const harnessStyled = theme.style(`[${agent.harness}]`, 'Z8')
  const workingStyled = theme.style(`working · ${elapsed}`, 'Z9')

  const fullPlain = `${indent}▒ ${agent.id} [${agent.harness}] working · ${elapsed} · [4] Stream to watch live`
  if (visibleWidth(fullPlain) <= safeWidth) {
    const line = `${indent}${glyph} ${idStyled} ${harnessStyled} ${workingStyled} ${theme.style('· [4] Stream to watch live', 'Z8')}`
    return theme.paintLine(line, safeWidth, 'Z3')
  }

  const mediumPlain = `${indent}▒ ${agent.id} [${agent.harness}] working · ${elapsed} · [4] Stream`
  if (visibleWidth(mediumPlain) <= safeWidth) {
    const line = `${indent}${glyph} ${idStyled} ${harnessStyled} ${workingStyled} ${theme.style('· [4] Stream', 'Z8')}`
    return theme.paintLine(line, safeWidth, 'Z3')
  }

  const compactPlain = `${indent}▒ ${agent.id} working · ${elapsed}`
  if (visibleWidth(compactPlain) <= safeWidth) {
    const line = `${indent}${glyph} ${idStyled} ${workingStyled}`
    return theme.paintLine(line, safeWidth, 'Z3')
  }

  return theme.paintLine(`${indent}${glyph} ${idStyled} ${workingStyled}`, safeWidth, 'Z3')
}

export interface ExposureCadenceSchedulerOptions {
  readonly intervalMs: number
  readonly reducedMotion: boolean
  readonly shouldRun: () => boolean
  readonly onTick: (frame: number) => void
  readonly onStop: () => void
}

/**
 * Manages the ~400ms Exposure Cadence interval timer with a strict zero-idle-CPU budget:
 * starts only while running workers exist and reduced motion is off, and stops immediately
 * when all agents settle, pause, terminate, or the TUI stops.
 */
export class ExposureCadenceScheduler {
  private readonly intervalMs: number
  private readonly reducedMotion: boolean
  private readonly shouldRun: () => boolean
  private readonly onTick: (frame: number) => void
  private readonly onStop: () => void

  private timer: ReturnType<typeof setInterval> | null = null
  private frame: number | undefined = undefined

  constructor(options: ExposureCadenceSchedulerOptions) {
    this.intervalMs = options.intervalMs
    this.reducedMotion = options.reducedMotion
    this.shouldRun = options.shouldRun
    this.onTick = options.onTick
    this.onStop = options.onStop
  }

  isActive(): boolean {
    return this.timer !== null
  }

  isReducedMotion(): boolean {
    return this.reducedMotion
  }

  getFrame(): number | undefined {
    return this.frame
  }

  reconcile(): void {
    const active = !this.reducedMotion && this.intervalMs > 0 && this.shouldRun()
    if (!active) {
      this.stop()
      return
    }
    if (this.timer !== null) {
      return
    }
    this.frame = 0
    this.timer = setInterval(() => {
      if (!this.shouldRun() || this.reducedMotion) {
        this.stop()
        return
      }
      this.frame = ((this.frame ?? 0) + 1) % EXPOSURE_CADENCE_FRAMES.length
      this.onTick(this.frame)
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    const wasActive = this.timer !== null || this.frame !== undefined
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.frame = undefined
    if (wasActive) {
      this.onStop()
    }
  }
}
