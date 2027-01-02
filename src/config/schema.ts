import { z } from 'zod'
import { DurationParseError, parseDurationMs } from '@/config/duration'

export const HARNESS_KINDS = [
  'agy',
  'pi',
  'claude',
  'codex',
  'opencode',
  'grok',
  'acp',
  'shell',
] as const
export type HarnessKind = (typeof HARNESS_KINDS)[number]

export function requiresProfileCommand(harness: HarnessKind): harness is 'shell' | 'acp' {
  return harness === 'shell' || harness === 'acp'
}

export const THINKING_LEVELS_BY_HARNESS: Readonly<Record<HarnessKind, readonly string[]>> = {
  agy: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
  pi: ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
  codex: [
    'default',
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    'persistent',
  ],
  opencode: ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  grok: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
  acp: ['default', 'low', 'medium', 'high', 'max'],
  shell: ['default', 'low', 'medium', 'high', 'max'],
}

export function getThinkingLevelsForHarness(harness: HarnessKind): readonly string[] {
  return THINKING_LEVELS_BY_HARNESS[harness]
}

export function getNativeThinkingField(harness: HarnessKind): 'thinking' | 'effort' {
  return harness === 'pi' ? 'thinking' : 'effort'
}

export function isValidThinkingLevelForHarness(harness: HarnessKind, level: string): boolean {
  const trimmed = level.trim()
  if (trimmed.length === 0) {
    return false
  }
  if (requiresProfileCommand(harness)) {
    return true
  }
  return THINKING_LEVELS_BY_HARNESS[harness].includes(trimmed)
}

export function getProfileThinkingLevel(
  profile: Pick<HarnessProfile, 'harness' | 'effort' | 'thinking'>,
): string | undefined {
  const raw =
    profile.harness === 'pi'
      ? (profile.thinking ?? profile.effort)
      : (profile.effort ?? profile.thinking)
  if (raw === undefined) {
    return undefined
  }
  const trimmed = raw.trim()
  return trimmed.length > 0 && trimmed !== 'default' ? trimmed : undefined
}

export function applyProfileThinkingLevel(
  profile: HarnessProfile,
  level: string | undefined,
): HarnessProfile {
  const { effort: _prevEffort, thinking: _prevThinking, ...rest } = profile
  const trimmed = level?.trim()
  if (trimmed === undefined || trimmed.length === 0 || trimmed === 'default') {
    return rest
  }
  if (profile.harness === 'pi') {
    return { ...rest, thinking: trimmed }
  }
  return { ...rest, effort: trimmed }
}

export const AUTO_DETECT_HARNESSES = ['agy', 'pi', 'claude', 'codex', 'opencode', 'grok'] as const
export type AutoDetectHarnessKind = (typeof AUTO_DETECT_HARNESSES)[number]

export const HEADLESS_FORMATS = ['json', 'text'] as const
export type HeadlessFormat = (typeof HEADLESS_FORMATS)[number]

export const WORKSPACE_MODES = ['auto', 'worktree', 'shared', 'sandbox'] as const
export type WorkspaceModeOption = (typeof WORKSPACE_MODES)[number]

export const THEME_MODES = ['auto', 'dark', 'light'] as const
export type ThemeMode = (typeof THEME_MODES)[number]

/**
 * Legacy config keys tolerated when reading existing `.sprawl/config.json` files
 * and automatically stripped on next save so upgrades never crash.
 */
export const LEGACY_CONFIG_KEYS = [
  'leadFraming',
  'criticProfile',
  'verify',
  'verifyMode',
  'direction',
  'targetScore',
] as const

const LEGACY_CONFIG_KEY_SET: ReadonlySet<string> = new Set(LEGACY_CONFIG_KEYS)

export const DEFAULT_RUN_CONFIG = {
  branchFactor: 3,
  maxDepth: 3,
  maxAgents: 20,
  maxConcurrent: 6,
  workspaceMode: 'auto' as WorkspaceModeOption,
  theme: 'auto' as ThemeMode,
  sandbox: false,
  headless: false,
} as const

export interface HarnessProfile {
  readonly name: string
  readonly harness: HarnessKind
  readonly command?: string
  readonly model?: string
  readonly effort?: string
  readonly thinking?: string
  readonly extraArgs?: readonly string[]
  readonly capabilities?: readonly string[]
}

const nonEmptyTrimmedString = z.string().trim().min(1, 'must be a non-empty string')

export const HarnessProfileInputSchema = z
  .strictObject({
    harness: z.enum(HARNESS_KINDS),
    command: nonEmptyTrimmedString.optional(),
    model: nonEmptyTrimmedString.optional(),
    effort: nonEmptyTrimmedString.optional(),
    thinking: nonEmptyTrimmedString.optional(),
    extraArgs: z.array(z.string()).optional(),
    capabilities: z.array(nonEmptyTrimmedString).optional(),
  })
  .superRefine((value, ctx) => {
    if (requiresProfileCommand(value.harness) && value.command === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['command'],
        message: `${value.harness} harness profiles must specify a non-empty "command"`,
      })
    }
  })

export type HarnessProfileInput = z.infer<typeof HarnessProfileInputSchema>

export const ConfigFileSchema = z
  .strictObject({
    defaultPool: z
      .array(nonEmptyTrimmedString)
      .min(1, 'must contain at least one profile name')
      .optional(),
    profiles: z.record(z.string(), HarnessProfileInputSchema).optional(),
    branchFactor: z.number().int().min(1, 'must be an integer >= 1').optional(),
    maxDepth: z.number().int().min(0, 'must be an integer >= 0').optional(),
    maxAgents: z.number().int().min(1, 'must be an integer >= 1').optional(),
    maxConcurrent: z.number().int().min(1, 'must be an integer >= 1').optional(),
    maxTime: nonEmptyTrimmedString.optional(),
    maxCost: z.number().finite().positive('must be a positive number').optional(),
    workspaceMode: z.enum(WORKSPACE_MODES).optional(),
    theme: z.enum(THEME_MODES).optional(),
    sandbox: z.boolean().optional(),
    headless: z.boolean().optional(),
    output: nonEmptyTrimmedString.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.maxTime !== undefined) {
      try {
        parseDurationMs(value.maxTime)
      } catch (error) {
        const message =
          error instanceof DurationParseError ? error.message : 'invalid duration string'
        ctx.addIssue({
          code: 'custom',
          path: ['maxTime'],
          message,
        })
      }
    }

    if (value.profiles !== undefined) {
      for (const key of Object.keys(value.profiles)) {
        if (key.trim().length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['profiles', key],
            message: 'profile name must be a non-empty string',
          })
        }
      }
    }
  })

export type ConfigFile = z.infer<typeof ConfigFileSchema>

export type ConfigErrorCode =
  | 'INVALID_JSON'
  | 'INVALID_CONFIG'
  | 'UNKNOWN_PROFILE'
  | 'NO_HARNESS_AVAILABLE'
  | 'INVALID_OPTIONS'
  | 'READ_ERROR'
  | 'WRITE_ERROR'

export class ConfigError extends Error {
  readonly code: ConfigErrorCode
  readonly sourcePath?: string

  constructor(code: ConfigErrorCode, message: string, sourcePath?: string) {
    super(message)
    this.name = 'ConfigError'
    this.code = code
    if (sourcePath !== undefined) {
      this.sourcePath = sourcePath
    }
  }
}

export function normalizeProfileCapabilities(
  capabilities: readonly string[] | undefined,
): readonly string[] | undefined {
  if (capabilities === undefined || capabilities.length === 0) {
    return undefined
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const tag of capabilities) {
    const clean = tag.trim().toLowerCase()
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean)
      normalized.push(clean)
    }
  }
  return normalized.length > 0 ? normalized : undefined
}

export function normalizeHarnessProfile(name: string, input: HarnessProfileInput): HarnessProfile {
  const effort = input.effort?.trim()
  const thinking = input.thinking?.trim()
  const normalizedEffort =
    effort !== undefined && effort.length > 0 && effort !== 'default' ? effort : undefined
  const normalizedThinking =
    thinking !== undefined && thinking.length > 0 && thinking !== 'default' ? thinking : undefined
  const normalizedCapabilities = normalizeProfileCapabilities(input.capabilities)

  return {
    name,
    harness: input.harness,
    ...(input.command !== undefined ? { command: input.command } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(normalizedEffort !== undefined ? { effort: normalizedEffort } : {}),
    ...(normalizedThinking !== undefined ? { thinking: normalizedThinking } : {}),
    ...(input.extraArgs !== undefined ? { extraArgs: [...input.extraArgs] } : {}),
    ...(normalizedCapabilities !== undefined ? { capabilities: normalizedCapabilities } : {}),
  }
}

export function formatZodError(error: z.ZodError, sourceLabel: string): string {
  const details = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '<root>'
    return `  - ${path}: ${issue.message}`
  })
  return `Invalid configuration in ${sourceLabel}:\n${details.join('\n')}`
}

function stripLegacyConfigKeys(raw: unknown): unknown {
  const parsed = z.record(z.string(), z.unknown()).safeParse(raw)
  if (!parsed.success) {
    return raw
  }
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed.data)) {
    if (!LEGACY_CONFIG_KEY_SET.has(key)) {
      cleaned[key] = value
    }
  }
  return cleaned
}

export function parseConfigObject(raw: unknown, sourceLabel: string): ConfigFile {
  const result = ConfigFileSchema.safeParse(stripLegacyConfigKeys(raw))
  if (!result.success) {
    throw new ConfigError('INVALID_CONFIG', formatZodError(result.error, sourceLabel), sourceLabel)
  }
  return result.data
}
