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
  DEFAULT_WIN32_PATHEXT,
  findEnvKeysCaseInsensitive,
  getEnvCaseInsensitive,
  getEnvComSpec,
  getEnvPath,
  getEnvPathext,
  isExecutableFile,
  isExecutableFileSync,
  isWindowsBatchFile,
  mergeEnvRecords,
  parsePathext,
  prependEnvPath,
  resolveExecutableOnPath,
  resolveExecutableOnPathSync,
  setEnvPath,
  splitPathEntries,
  type MergeEnvOptions,
  type PathSplitOptions,
  type PrependEnvPathOptions,
  type ResolveExecutableOptions,
  type ResolveExecutableSyncOptions,
} from '@/adapters/path-utils'

export {
  allocateEphemeralDir,
  attachNdjsonProcessSession,
  buildSpawnPlan,
  buildWindowsCmdCommandLine,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
  escapeWindowsCmdArg,
  escapeWindowsCmdCommand,
  isProcessGroupAlive,
  probeCliAvailability,
  runWindowsTaskkill,
  sanitizePathSegment,
  signalProcessGroup,
  spawnManagedProcess,
  stopWindowsProcessTree,
  tryUnwrapWindowsCmdShim,
  type AllocatedEphemeralDir,
  type BuildSpawnPlanRuntime,
  type ManagedProcess,
  type NdjsonProcessSession,
  type NdjsonProcessSessionOptions,
  type ProbeCliOptions,
  type ProcessExitInfo,
  type ResolvedSpawnPlan,
  type SpawnManagedOptions,
  type StopProcessOptions,
  type StopWindowsProcessTreeOptions,
  type UnwrappedWindowsCmdShim,
  type WindowsTaskkillOptions,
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
  COMPACT_TOOL_PREVIEW_LINES,
  extractToolOutputLines,
  formatByteSize,
  formatToolCallSummary,
  MAX_STORED_TOOL_ARG_STRING_CHARS,
  MAX_STORED_TOOL_OUTPUT_CHARS,
  MAX_TOOL_TARGET_CHARS,
  sanitizeToolArgsForStream,
  summarizeToolCallTarget,
  summarizeToolOutput,
  VERBOSE_TOOL_PREVIEW_LINES,
  type ToolOutputSummary,
} from '@/adapters/tool-summary'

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
