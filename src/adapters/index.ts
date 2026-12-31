export {
  AsyncEventQueue,
  buildAgentEnv,
  formatErrorMessage,
  getErrorCode,
  isRecord,
  NdjsonLineSplitter,
  readFiniteNumber,
  writeJsonLine,
  writeTextAndCloseStdin,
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

export {
  buildClaudeArgs,
  buildClaudeUserMessage,
  ClaudeDriver,
  createClaudeDriver,
  prepareClaudeEphemeralConfig,
  type ClaudeDriverOptions,
  type ClaudeEphemeralPaths,
} from '@/adapters/claude'

export {
  buildCodexArgs,
  CodexDriver,
  createCodexDriver,
  formatCodexPrompt,
  type CodexDriverOptions,
} from '@/adapters/codex'

export {
  buildOpenCodeArgs,
  buildOpenCodeConfig,
  createOpenCodeDriver,
  formatOpenCodeModelArg,
  OPENCODE_CONFIG_SCHEMA_URL,
  OpenCodeDriver,
  prepareOpenCodeEphemeralConfig,
  type OpenCodeDriverOptions,
  type OpenCodeEphemeralPaths,
  type OpenCodePermissionRule,
} from '@/adapters/opencode'

export {
  buildShellEnv,
  createShellDriver,
  expandShellArgs,
  ShellDriver,
  type ExpandedShellArgs,
  type ShellDriverOptions,
  type ShellTemplateVariables,
} from '@/adapters/shell'

export {
  isFatalProviderError,
  isHtmlErrorPayload,
  isUnfencedHtmlErrorPayload,
  summarizeErrorMessage,
  type SummarizeErrorOptions,
} from '@/adapters/error-summary'

export {
  ALL_HARNESS_KINDS,
  AUTO_DETECT_HARNESS_KINDS,
  buildAutoDetectedProfiles,
  createDefaultDrivers,
  createDriverRegistry,
  probeAvailableDrivers,
  type DefaultDriversOptions,
  type DetectAvailableOptions,
  type DriverRegistry,
  type DriverRegistryOptions,
  type ProbedDriverAvailability,
} from '@/adapters/registry'

export {
  applyProfileThinkingLevel,
  clearModelDiscoveryCache,
  CURATED_MODELS_BY_HARNESS,
  DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  getCuratedModelsForHarness,
  getNativeThinkingField,
  getProfileThinkingLevel,
  getThinkingLevelsForHarness,
  isValidThinkingLevelForHarness,
  listAvailableModels,
  parseAgyModelsOutput,
  parseClaudeSettingsModels,
  parseCodexModelsJson,
  parseOpenCodeModelsOutput,
  parsePiListModelsOutput,
  THINKING_LEVELS_BY_HARNESS,
  type DiscoveredModel,
  type ListAvailableModelsOptions,
} from '@/adapters/models'
