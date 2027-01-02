import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type {
  AgentNodeView,
  ChannelMessageView,
  CompletionSummaryView,
  DeadEndDetailsView,
  DeliverableCardView,
  ExposureState,
  InspectorTab,
  StreamEntryView,
  UserQuestionCardView,
} from '@/tui/index'

export type ReplayTabOption = 'chat' | 'findings' | 'dead-ends' | 'result'
export type ReplayThemeOption = 'dark' | 'light'

export const DEFAULT_REPLAY_DURATION_SECONDS = 30
export const DEFAULT_REPLAY_MAX_FRAMES = 600
export const DEFAULT_REPLAY_THEME: ReplayThemeOption = 'dark'
export const REPLAY_TAB_OPTIONS: readonly ReplayTabOption[] = [
  'chat',
  'findings',
  'dead-ends',
  'result',
]
export const REPLAY_THEME_OPTIONS: readonly ReplayThemeOption[] = ['dark', 'light']

export function isReplayTabOption(value: string): value is ReplayTabOption {
  return value === 'chat' || value === 'findings' || value === 'dead-ends' || value === 'result'
}

export function isReplayThemeOption(value: string): value is ReplayThemeOption {
  return value === 'dark' || value === 'light'
}

export function mapReplayTabToInspectorTab(tab: ReplayTabOption): InspectorTab {
  return tab === 'chat' ? 'channel' : tab
}

export function sanitizeRunFilename(runId: string): string {
  const cleaned = runId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 120)
  return cleaned.length > 0 ? cleaned : 'run'
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizePathPrefix(pathValue: string): string {
  return pathValue.replace(/[/\\]+$/, '')
}

export interface PathSanitizerOptions {
  readonly homeDir?: string
  readonly rootPath?: string
  readonly runDirPath?: string
  readonly redact?: boolean
}

const UNIX_HOME_PATH_RE = /\/(?:Users|home)\/[^/\s"'`<>|:,;)\]}]+/g
const WINDOWS_HOME_PATH_RE = /[A-Za-z]:\\Users\\[^\\\s"'`<>|:,;)\]}]+/g
const REDACT_ABSOLUTE_SYSTEM_PATH_RE =
  /(?:\/private\/var\/folders|\/var\/folders|\/private\/tmp|\/tmp|\/Volumes|\/opt|\/srv|\/mnt|\/workspace)(?:\/[^\s"'`<>|:,;)\]}]+)+/g
const PATH_BOUNDARY_SUFFIX = `(?=$|[/\\\\\\s"'\x60<>|:,;)\\]\\}])`

export function createPathSanitizer(options: PathSanitizerOptions = {}): (text: string) => string {
  const homeDir = normalizePathPrefix(resolve(options.homeDir ?? homedir()))
  const redact = options.redact === true

  const homeExactRe =
    homeDir.length > 1 ? new RegExp(`${escapeRegExp(homeDir)}${PATH_BOUNDARY_SUFFIX}`, 'g') : null

  const redactReplacements: Array<{ readonly re: RegExp; readonly replacement: string }> = []

  if (redact) {
    const addPrefix = (rawPath: string | undefined, replacement: string): void => {
      if (!rawPath) {
        return
      }
      const candidates = new Set<string>()
      const normalized = normalizePathPrefix(rawPath)
      if (normalized.length > 1) {
        candidates.add(normalized)
      }
      try {
        if (existsSync(rawPath)) {
          const real = normalizePathPrefix(realpathSync(rawPath))
          if (real.length > 1) {
            candidates.add(real)
          }
        }
      } catch {
        // Ignore unresolvable historical paths (e.g. from another machine).
      }
      const snapshot = Array.from(candidates)
      for (const candidate of snapshot) {
        const homeSanitized = candidate
          .replace(homeExactRe ?? /$^/, '~')
          .replace(UNIX_HOME_PATH_RE, '~')
          .replace(WINDOWS_HOME_PATH_RE, '~')
        if (homeSanitized !== candidate && homeSanitized.length > 2) {
          candidates.add(homeSanitized)
        }
      }
      const sorted = Array.from(candidates).toSorted((a, b) => b.length - a.length)
      for (const candidate of sorted) {
        redactReplacements.push({
          re: new RegExp(`${escapeRegExp(candidate)}${PATH_BOUNDARY_SUFFIX}`, 'g'),
          replacement,
        })
      }
    }

    if (options.runDirPath && options.rootPath) {
      const normRun = normalizePathPrefix(options.runDirPath)
      const normRoot = normalizePathPrefix(options.rootPath)
      if (normRun.startsWith(`${normRoot}/`) || normRun.startsWith(`${normRoot}\\`)) {
        addPrefix(normRoot, '<repo>')
      } else {
        addPrefix(normRun, '<run-dir>')
        addPrefix(normRoot, '<repo>')
      }
    } else {
      addPrefix(options.runDirPath, '<run-dir>')
      addPrefix(options.rootPath, '<repo>')
    }
  }

  return (text: string): string => {
    if (text.length === 0) {
      return text
    }
    let out = text
    if (redact) {
      for (const { re, replacement } of redactReplacements) {
        out = out.replace(re, replacement)
      }
    }
    if (homeExactRe !== null) {
      out = out.replace(homeExactRe, '~')
    }
    out = out.replace(UNIX_HOME_PATH_RE, '~').replace(WINDOWS_HOME_PATH_RE, '~')
    if (redact) {
      for (const { re, replacement } of redactReplacements) {
        out = out.replace(re, replacement)
      }
      out = out.replace(REDACT_ABSOLUTE_SYSTEM_PATH_RE, '<path>')
    }
    return out
  }
}

function sanitizeDeadEnd(
  deadEnd: DeadEndDetailsView,
  sanitize: (text: string) => string,
): DeadEndDetailsView {
  return {
    ...(deadEnd.hypothesis !== undefined ? { hypothesis: sanitize(deadEnd.hypothesis) } : {}),
    rootCause: sanitize(deadEnd.rootCause),
    ...(deadEnd.evidence !== undefined ? { evidence: sanitize(deadEnd.evidence) } : {}),
    ...(deadEnd.reopenIf !== undefined ? { reopenIf: sanitize(deadEnd.reopenIf) } : {}),
  }
}

function sanitizeDeliverable(
  deliverable: DeliverableCardView,
  sanitize: (text: string) => string,
): DeliverableCardView {
  return {
    ...deliverable,
    summary: sanitize(deliverable.summary),
    ...(deliverable.promotionTarget !== undefined
      ? { promotionTarget: sanitize(deliverable.promotionTarget) }
      : {}),
    ...(deliverable.reportPath !== undefined
      ? { reportPath: sanitize(deliverable.reportPath) }
      : {}),
    ...(deliverable.artifacts !== undefined
      ? { artifacts: deliverable.artifacts.map((entry) => sanitize(entry)) }
      : {}),
    ...(deliverable.diffStats !== undefined
      ? {
          diffStats: {
            ...deliverable.diffStats,
            ...(deliverable.diffStats.files !== undefined
              ? { files: deliverable.diffStats.files.map((file) => sanitize(file)) }
              : {}),
          },
        }
      : {}),
  }
}

function sanitizeUserQuestion(
  question: UserQuestionCardView,
  sanitize: (text: string) => string,
): UserQuestionCardView {
  return {
    ...question,
    question: sanitize(question.question),
    ...(question.context !== undefined ? { context: sanitize(question.context) } : {}),
    ...(question.answer !== undefined ? { answer: sanitize(question.answer) } : {}),
    ...(question.options !== undefined
      ? {
          options: question.options.map((opt) => ({
            label: sanitize(opt.label),
            ...(opt.description !== undefined ? { description: sanitize(opt.description) } : {}),
          })),
        }
      : {}),
  }
}

function sanitizeMessage(
  msg: ChannelMessageView,
  sanitize: (text: string) => string,
): ChannelMessageView {
  return {
    ...msg,
    senderLabel: sanitize(msg.senderLabel),
    ...(msg.title !== undefined ? { title: sanitize(msg.title) } : {}),
    body: sanitize(msg.body),
    ...(msg.deadEnd !== undefined ? { deadEnd: sanitizeDeadEnd(msg.deadEnd, sanitize) } : {}),
    ...(msg.deliverable !== undefined
      ? { deliverable: sanitizeDeliverable(msg.deliverable, sanitize) }
      : {}),
    ...(msg.userQuestion !== undefined
      ? { userQuestion: sanitizeUserQuestion(msg.userQuestion, sanitize) }
      : {}),
    ...(msg.storyBeat !== undefined
      ? { storyBeat: { ...msg.storyBeat, text: sanitize(msg.storyBeat.text) } }
      : {}),
  }
}

function sanitizeCompletion(
  completion: CompletionSummaryView,
  sanitize: (text: string) => string,
): CompletionSummaryView {
  return {
    ...completion,
    ...(completion.winnerHypothesis !== undefined
      ? { winnerHypothesis: sanitize(completion.winnerHypothesis) }
      : {}),
    ...(completion.winnerSummary !== undefined
      ? { winnerSummary: sanitize(completion.winnerSummary) }
      : {}),
    ...(completion.promotionTarget !== undefined
      ? { promotionTarget: sanitize(completion.promotionTarget) }
      : {}),
    ...(completion.reportPath !== undefined ? { reportPath: sanitize(completion.reportPath) } : {}),
    ...(completion.artifacts !== undefined
      ? { artifacts: completion.artifacts.map((entry) => sanitize(entry)) }
      : {}),
    resumeCommand: sanitize(completion.resumeCommand),
    ...(completion.message !== undefined ? { message: sanitize(completion.message) } : {}),
    ...(completion.diffStats !== undefined
      ? {
          diffStats: {
            ...completion.diffStats,
            ...(completion.diffStats.files !== undefined
              ? { files: completion.diffStats.files.map((file) => sanitize(file)) }
              : {}),
          },
        }
      : {}),
  }
}

function sanitizeAgentNode(
  agent: AgentNodeView,
  sanitize: (text: string) => string,
): AgentNodeView {
  return {
    ...agent,
    hypothesis: sanitize(agent.hypothesis),
    ...(agent.angle !== undefined ? { angle: sanitize(agent.angle) } : {}),
    ...(agent.errorReason !== undefined ? { errorReason: sanitize(agent.errorReason) } : {}),
    ...(agent.liveActivity !== undefined
      ? {
          liveActivity: {
            ...agent.liveActivity,
            ...(agent.liveActivity.toolTarget !== undefined
              ? { toolTarget: sanitize(agent.liveActivity.toolTarget) }
              : {}),
          },
        }
      : {}),
  }
}

function sanitizeUnknownValue(
  value: unknown,
  sanitize: (text: string) => string,
  depth = 0,
): unknown {
  if (typeof value === 'string') {
    return sanitize(value)
  }
  if (depth >= 10 || value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknownValue(item, sanitize, depth + 1))
  }
  const sanitizedObj: Record<string, unknown> = {}
  for (const [key, entryVal] of Object.entries(value)) {
    sanitizedObj[key] = sanitizeUnknownValue(entryVal, sanitize, depth + 1)
  }
  return sanitizedObj
}

export function sanitizeStreamEntry(
  entry: StreamEntryView,
  sanitize: (text: string) => string,
): StreamEntryView {
  return {
    ...entry,
    text: sanitize(entry.text),
    ...(entry.toolSummary !== undefined ? { toolSummary: sanitize(entry.toolSummary) } : {}),
    ...(entry.toolOutput !== undefined ? { toolOutput: sanitize(entry.toolOutput) } : {}),
    ...(entry.toolArgs !== undefined
      ? { toolArgs: sanitizeUnknownValue(entry.toolArgs, sanitize) }
      : {}),
  }
}

export function sanitizeExposureState(
  state: ExposureState,
  sanitize: (text: string) => string,
): ExposureState {
  return {
    ...state,
    agents: state.agents.map((agent) => sanitizeAgentNode(agent, sanitize)),
    channelMessages: state.channelMessages.map((msg) => sanitizeMessage(msg, sanitize)),
    findings: state.findings.map((msg) => sanitizeMessage(msg, sanitize)),
    deadEnds: state.deadEnds.map((msg) => sanitizeMessage(msg, sanitize)),
    streamEntries: state.streamEntries.map((entry) => sanitizeStreamEntry(entry, sanitize)),
    ...(state.completion !== undefined && state.completion !== null
      ? { completion: sanitizeCompletion(state.completion, sanitize) }
      : {}),
    ...(state.pendingQuestion !== undefined && state.pendingQuestion !== null
      ? { pendingQuestion: sanitizeUserQuestion(state.pendingQuestion, sanitize) }
      : {}),
    ...(state.urgency !== undefined && state.urgency !== null
      ? { urgency: { ...state.urgency, summary: sanitize(state.urgency.summary) } }
      : {}),
  }
}
