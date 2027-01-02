import { createAcpDriver, type AcpDriverOptions } from '@/adapters/acp'
import { createAgyDriver, type AgyDriverOptions } from '@/adapters/agy'
import { createClaudeDriver, type ClaudeDriverOptions } from '@/adapters/claude'
import { createCodexDriver, type CodexDriverOptions } from '@/adapters/codex'
import { createGrokDriver, type GrokDriverOptions } from '@/adapters/grok'
import type {
  CliAvailabilityResult,
  CliDriver,
  HarnessKind,
  HarnessProfile,
} from '@/adapters/driver'
import { createOpenCodeDriver, type OpenCodeDriverOptions } from '@/adapters/opencode'
import { createPiDriver, type PiDriverOptions } from '@/adapters/pi'
import { createShellDriver, type ShellDriverOptions } from '@/adapters/shell'

export const ALL_HARNESS_KINDS: readonly HarnessKind[] = [
  'agy',
  'pi',
  'claude',
  'codex',
  'opencode',
  'grok',
  'acp',
  'shell',
] as const

export const AUTO_DETECT_HARNESS_KINDS: readonly HarnessKind[] = [
  'agy',
  'pi',
  'claude',
  'codex',
  'opencode',
  'grok',
] as const

export interface DefaultDriversOptions {
  readonly agy?: AgyDriverOptions
  readonly pi?: PiDriverOptions
  readonly claude?: ClaudeDriverOptions
  readonly codex?: CodexDriverOptions
  readonly opencode?: OpenCodeDriverOptions
  readonly grok?: GrokDriverOptions
  readonly acp?: AcpDriverOptions
  readonly shell?: ShellDriverOptions
  readonly env?: Record<string, string>
  readonly probeTimeoutMs?: number
}

export interface ProbedDriverAvailability {
  readonly kind: HarnessKind
  readonly result: CliAvailabilityResult
}

export interface DetectAvailableOptions {
  readonly kinds?: readonly HarnessKind[]
  readonly includeUnavailable?: boolean
}

export interface DriverRegistry {
  has(kind: HarnessKind): boolean
  get(kind: HarnessKind): CliDriver
  resolve(profile: Pick<HarnessProfile, 'harness'>): CliDriver
  list(): CliDriver[]
  register(driver: CliDriver): void
  detectAvailable(options?: DetectAvailableOptions): Promise<ProbedDriverAvailability[]>
  detectAvailableProfiles(
    options?: Omit<DetectAvailableOptions, 'includeUnavailable'>,
  ): Promise<HarnessProfile[]>
}

export interface DriverRegistryOptions extends DefaultDriversOptions {
  readonly drivers?: Iterable<CliDriver>
}

interface ProbeDriverOptions {
  readonly command?: string
  readonly probeTimeoutMs?: number
  readonly env?: Record<string, string>
}

function mergeProbeOptions(
  specific: ProbeDriverOptions | undefined,
  shared: Pick<DefaultDriversOptions, 'env' | 'probeTimeoutMs'>,
): ProbeDriverOptions {
  return {
    ...(shared.probeTimeoutMs !== undefined ? { probeTimeoutMs: shared.probeTimeoutMs } : {}),
    ...(shared.env !== undefined ? { env: shared.env } : {}),
    ...specific,
  }
}

export function createDefaultDrivers(
  options: DefaultDriversOptions = {},
): Map<HarnessKind, CliDriver> {
  const drivers = new Map<HarnessKind, CliDriver>()
  drivers.set('agy', createAgyDriver(mergeProbeOptions(options.agy, options)))
  drivers.set('pi', createPiDriver(mergeProbeOptions(options.pi, options)))
  drivers.set('claude', createClaudeDriver(mergeProbeOptions(options.claude, options)))
  drivers.set('codex', createCodexDriver(mergeProbeOptions(options.codex, options)))
  drivers.set('opencode', createOpenCodeDriver(mergeProbeOptions(options.opencode, options)))
  drivers.set('grok', createGrokDriver(mergeProbeOptions(options.grok, options)))
  drivers.set(
    'acp',
    createAcpDriver({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...options.acp,
    }),
  )
  drivers.set(
    'shell',
    createShellDriver({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...options.shell,
    }),
  )
  return drivers
}

export async function probeAvailableDrivers(
  drivers: Iterable<CliDriver>,
): Promise<ProbedDriverAvailability[]> {
  const list = [...drivers]
  return Promise.all(
    list.map(async (driver) => ({
      kind: driver.kind,
      result: await driver.checkAvailable(),
    })),
  )
}

export function buildAutoDetectedProfiles(
  probed: readonly ProbedDriverAvailability[],
): HarnessProfile[] {
  return probed
    .filter((entry) => entry.result.available)
    .map((entry) => ({
      name: entry.kind,
      harness: entry.kind,
    }))
}

export function createDriverRegistry(options: DriverRegistryOptions = {}): DriverRegistry {
  const drivers =
    options.drivers !== undefined
      ? new Map<HarnessKind, CliDriver>(
          [...options.drivers].map((driver) => [driver.kind, driver] as const),
        )
      : createDefaultDrivers(options)

  const get = (kind: HarnessKind): CliDriver => {
    const driver = drivers.get(kind)
    if (driver === undefined) {
      throw new Error(`No CLI driver registered for harness "${kind}"`)
    }
    return driver
  }

  const detectAvailable = async (
    detectOptions: DetectAvailableOptions = {},
  ): Promise<ProbedDriverAvailability[]> => {
    const targetKinds = detectOptions.kinds ?? AUTO_DETECT_HARNESS_KINDS
    const targetDrivers: CliDriver[] = []
    for (const kind of targetKinds) {
      const driver = drivers.get(kind)
      if (driver !== undefined) {
        targetDrivers.push(driver)
      }
    }
    const probed = await probeAvailableDrivers(targetDrivers)
    if (detectOptions.includeUnavailable) {
      return probed
    }
    return probed.filter((entry) => entry.result.available)
  }

  return {
    has(kind: HarnessKind): boolean {
      return drivers.has(kind)
    },
    get,
    resolve(profile: Pick<HarnessProfile, 'harness'>): CliDriver {
      return get(profile.harness)
    },
    list(): CliDriver[] {
      return [...drivers.values()]
    },
    register(driver: CliDriver): void {
      drivers.set(driver.kind, driver)
    },
    detectAvailable,
    async detectAvailableProfiles(
      detectOptions: Omit<DetectAvailableOptions, 'includeUnavailable'> = {},
    ): Promise<HarnessProfile[]> {
      const available = await detectAvailable({
        ...detectOptions,
        includeUnavailable: false,
      })
      return buildAutoDetectedProfiles(available)
    },
  }
}
