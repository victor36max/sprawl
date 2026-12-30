import { createAgyDriver, type AgyDriverOptions } from '@/adapters/agy'
import type { CliAvailabilityResult, CliDriver, HarnessKind } from '@/adapters/driver'
import { createPiDriver, type PiDriverOptions } from '@/adapters/pi'

export {
  AsyncEventQueue,
  buildAgentEnv,
  formatErrorMessage,
  getErrorCode,
  isRecord,
  NdjsonLineSplitter,
  writeJsonLine,
  type AgentSessionHandle,
  type AgentStartOptions,
  type AgentTurnEvent,
  type AgentTurnEventType,
  type CliAvailabilityResult,
  type CliDriver,
  type HarnessKind,
  type HarnessProfile,
} from '@/adapters/driver'

export {
  allocateEphemeralDir,
  attachNdjsonProcessSession,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
  isProcessGroupAlive,
  probeCliAvailability,
  resolveExecutableOnPath,
  sanitizePathSegment,
  signalProcessGroup,
  spawnManagedProcess,
  type AllocatedEphemeralDir,
  type ManagedProcess,
  type NdjsonProcessSession,
  type NdjsonProcessSessionOptions,
  type ProbeCliOptions,
  type ProcessExitInfo,
  type SpawnManagedOptions,
  type StopProcessOptions,
} from '@/adapters/process'

export {
  AgyDriver,
  buildAgyArgs,
  buildAgyUserMessage,
  createAgyDriver,
  prepareAgyEphemeralConfig,
  type AgyDriverOptions,
  type AgyEphemeralPaths,
} from '@/adapters/agy'

export {
  buildPiArgs,
  createPiDriver,
  PiDriver,
  preparePiSessionPaths,
  sanitizePiSessionId,
  type PiDriverOptions,
  type PiSessionPaths,
} from '@/adapters/pi'

export interface DefaultDriversOptions {
  readonly agy?: AgyDriverOptions
  readonly pi?: PiDriverOptions
}

export function createDefaultDrivers(
  options: DefaultDriversOptions = {},
): Map<HarnessKind, CliDriver> {
  const drivers = new Map<HarnessKind, CliDriver>()
  drivers.set('agy', createAgyDriver(options.agy))
  drivers.set('pi', createPiDriver(options.pi))
  return drivers
}

export interface ProbedDriverAvailability {
  readonly kind: HarnessKind
  readonly result: CliAvailabilityResult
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
