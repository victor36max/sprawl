import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import type { Terminal } from '@earendil-works/pi-tui'
import {
  createDriverRegistry,
  type CliDriver,
  type DriverRegistry,
  type HarnessKind,
} from '@/adapters/index'
import { ensureCtlShim } from '@/cli/ctl-shim'
import { HeadlessOrchestratorBridge, mapCliFormatToHeadlessFormat } from '@/cli/headless-bridge'
import type { ParsedFollowUpCommand, ParsedResumeCommand, ParsedRunCommand } from '@/cli/parser'
import {
  readPersistedOptionalCap,
  TuiOrchestratorBridge,
  type TuiNavigationAction,
} from '@/cli/tui-bridge'
import {
  ConfigError,
  validateVerificationConfig,
  type CliConfigOverrides,
  type ResolvedRunConfig,
} from '@/config/index'
import {
  createSwarmOrchestrator,
  OrchestratorError,
  type OrchestratorRunResult,
  type RootHypothesisSpec,
  type SwarmOrchestrator,
  type SwarmOrchestratorOptions,
  type WatchdogConfig,
} from '@/orchestrator/index'
import {
  locateRunDirectory,
  resolveRunDirectory,
  SprawlStore,
  StoreValidationError,
  type RunRecord,
} from '@/store/index'
import type {
  ExposureAppearance,
  ExposureThemeMode,
  ExposureThemeOptions,
  SignalTarget,
} from '@/tui/index'
import {
  createWorkspaceManager,
  detectWorkspace,
  WorkspaceError,
  type RepoPromotionStrategy,
  type WorkspaceDetection,
  type WorkspaceManager,
} from '@/workspace/index'

export interface CliRuntimeIo {
  readonly stdout?: Pick<NodeJS.WriteStream, 'write'>
  readonly stderr?: Pick<NodeJS.WriteStream, 'write'>
}

export interface ExecuteCliRunOptions {
  readonly cwd?: string
  readonly homeDir?: string
  readonly io?: CliRuntimeIo
  readonly isInteractiveTty?: boolean
  readonly terminal?: Terminal
  readonly canReturnToLauncher?: boolean
  readonly themeOptions?: ExposureThemeOptions
  readonly initialDetectedAppearance?: ExposureAppearance
  readonly signalTarget?: SignalTarget
  readonly drivers?: DriverRegistry | ReadonlyMap<HarnessKind, CliDriver>
  readonly ctlBinDir?: string
  readonly runIdFactory?: () => string
  readonly watchdog?: WatchdogConfig
  readonly verifierTimeoutMs?: number
  readonly criticTimeoutMs?: number
  readonly stopGraceMs?: number
  readonly rootHypotheses?: readonly RootHypothesisSpec[]
  readonly synthesizeChildren?: SwarmOrchestratorOptions['synthesizeChildren']
  readonly autoApproveHumanGate?: boolean
  readonly promotionStrategy?: RepoPromotionStrategy
  readonly env?: Readonly<Record<string, string>>
  readonly onOrchestratorCreated?: (orchestrator: SwarmOrchestrator) => void
  readonly onTuiCreated?: (bridge: TuiOrchestratorBridge) => void
}

export interface ExecuteCliRunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly runId?: string
  readonly orchestratorResult?: OrchestratorRunResult
  readonly navigationAction?: TuiNavigationAction
  readonly themePreference?: ExposureThemeMode
  readonly detectedThemeAppearance?: ExposureAppearance
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0')
}

export function generateRunId(now: Date = new Date()): string {
  const datePart = `${String(now.getUTCFullYear())}${padTwo(now.getUTCMonth() + 1)}${padTwo(now.getUTCDate())}`
  const timePart = `${padTwo(now.getUTCHours())}${padTwo(now.getUTCMinutes())}${padTwo(now.getUTCSeconds())}`
  const randPart = randomBytes(2).toString('hex')
  return `run-${datePart}-${timePart}-${randPart}`
}

function readPersistedBoolean(
  persisted: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const val = persisted[key]
  return typeof val === 'boolean' ? val : undefined
}

function readPersistedString(
  persisted: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const val = persisted[key]
  return typeof val === 'string' && val.trim().length > 0 ? val : undefined
}

export function mergeResumedRunConfig(
  existingRun: RunRecord,
  loadedConfig: ResolvedRunConfig,
  overrides: CliConfigOverrides,
): ResolvedRunConfig {
  const persisted = existingRun.config
  const verify = overrides.verify ?? existingRun.verifyCmd ?? undefined
  const verifyMode = overrides.verifyMode ?? existingRun.verifyMode ?? loadedConfig.verifyMode
  const direction = overrides.direction ?? existingRun.verifyDirection ?? loadedConfig.direction
  const targetScore =
    overrides.targetScore ??
    (verifyMode === 'numeric' ? (existingRun.targetScore ?? undefined) : undefined)
  const maxTimeMs =
    overrides.maxTimeMs ?? readPersistedOptionalCap(persisted, 'maxTimeMs', loadedConfig.maxTimeMs)
  const maxCost =
    overrides.maxCost ?? readPersistedOptionalCap(persisted, 'maxCost', loadedConfig.maxCost)
  const leadFraming =
    overrides.leadFraming ??
    readPersistedBoolean(persisted, 'leadFraming') ??
    loadedConfig.leadFraming
  const sandbox =
    overrides.sandbox ?? readPersistedBoolean(persisted, 'sandbox') ?? loadedConfig.sandbox
  const headless =
    overrides.headless ?? readPersistedBoolean(persisted, 'headless') ?? loadedConfig.headless
  const output = overrides.output ?? readPersistedString(persisted, 'output') ?? loadedConfig.output

  if (
    overrides.workspaceMode !== undefined &&
    overrides.workspaceMode !== 'auto' &&
    overrides.workspaceMode !== existingRun.workspaceMode
  ) {
    throw new ConfigError(
      'INVALID_OPTIONS',
      `Cannot change workspace mode when resuming run "${existingRun.id}" (persisted: "${existingRun.workspaceMode}", requested: "${overrides.workspaceMode}").`,
    )
  }

  validateVerificationConfig({
    ...(verify !== undefined ? { verify } : {}),
    verifyMode,
    ...(targetScore !== undefined ? { targetScore } : {}),
  })

  const {
    maxTimeMs: _loadedMaxTimeMs,
    maxCost: _loadedMaxCost,
    verify: _loadedVerify,
    targetScore: _loadedTargetScore,
    output: _loadedOutput,
    ...restLoadedConfig
  } = loadedConfig

  return {
    ...restLoadedConfig,
    branchFactor: overrides.branchFactor ?? existingRun.branchFactor,
    leadFraming,
    maxDepth: overrides.maxDepth ?? existingRun.maxDepth,
    maxAgents: overrides.maxAgents ?? existingRun.maxAgents,
    maxConcurrent: overrides.maxConcurrent ?? existingRun.maxConcurrent,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
    ...(verify !== undefined ? { verify } : {}),
    verifyMode,
    ...(targetScore !== undefined ? { targetScore } : {}),
    direction,
    workspaceMode: existingRun.workspaceMode,
    theme: overrides.theme ?? loadedConfig.theme,
    sandbox,
    headless,
    ...(output !== undefined ? { output } : {}),
  }
}

function shouldUseHeadless(
  command: ParsedRunCommand | ParsedResumeCommand | ParsedFollowUpCommand,
  config: ResolvedRunConfig,
  options: ExecuteCliRunOptions,
): boolean {
  if (config.headless || command.json || command.format !== undefined) {
    return true
  }
  if (options.terminal !== undefined) {
    return false
  }
  if (options.isInteractiveTty !== undefined) {
    return !options.isInteractiveTty
  }
  return !(process.stdin.isTTY && process.stdout.isTTY)
}

function resolveTuiExitCode(
  result: OrchestratorRunResult,
  quitReason: 'user_quit' | 'sigint' | null,
): number {
  if (
    result.outcome === 'solved' ||
    result.outcome === 'accepted' ||
    result.outcome === 'best_of_sprawl' ||
    result.outcome === 'paused'
  ) {
    return 0
  }
  if (quitReason === 'sigint') {
    return 130
  }
  return 1
}

async function resolveDetectionForResume(existingRun: RunRecord): Promise<WorkspaceDetection> {
  if (existingRun.workspaceMode === 'sandbox') {
    return {
      mode: 'non-repo',
      workspaceMode: 'sandbox',
      targetPath: existingRun.rootPath,
      rootPath: existingRun.rootPath,
      baseCommit: null,
      currentBranch: null,
      hasUncommittedChanges: false,
      dirtyFiles: [],
      warnings: [],
    }
  }

  if (existingRun.workspaceMode === 'shared') {
    const detected = await detectWorkspace(existingRun.rootPath, { workspaceMode: 'shared' })
    if (detected.workspaceMode !== 'shared') {
      throw new WorkspaceError(
        'MODE_MISMATCH',
        `Cannot resume shared-mode run "${existingRun.id}": failed to initialize shared workspace at ${existingRun.rootPath}.`,
      )
    }
    if (existingRun.baseCommit !== null && existingRun.baseCommit !== detected.baseCommit) {
      return {
        ...detected,
        baseCommit: existingRun.baseCommit,
      }
    }
    return detected
  }

  const detected = await detectWorkspace(existingRun.rootPath, { workspaceMode: 'worktree' })
  if (detected.workspaceMode !== 'worktree') {
    throw new WorkspaceError(
      'MODE_MISMATCH',
      `Cannot resume repo-mode run "${existingRun.id}": ${existingRun.rootPath} is no longer a git repository.`,
    )
  }

  if (existingRun.baseCommit !== null && existingRun.baseCommit !== detected.baseCommit) {
    return {
      ...detected,
      baseCommit: existingRun.baseCommit,
    }
  }

  return detected
}

function buildTuiReturnMeta(bridge: TuiOrchestratorBridge, navigationAction: TuiNavigationAction) {
  const detectedThemeAppearance = bridge.app.getDetectedThemeAppearance()
  return {
    navigationAction,
    themePreference: bridge.app.getThemePreference(),
    ...(detectedThemeAppearance !== undefined ? { detectedThemeAppearance } : {}),
  }
}

function formatRuntimeError(error: unknown): string {
  if (
    error instanceof ConfigError ||
    error instanceof OrchestratorError ||
    error instanceof WorkspaceError ||
    error instanceof StoreValidationError
  ) {
    return `${error.message}\n`
  }
  return `${error instanceof Error ? error.message : String(error)}\n`
}

async function runOrchestratorWithUi(params: {
  readonly runId: string
  readonly prompt?: string
  readonly resume: boolean
  readonly followUp?: { readonly message: string; readonly addAgents?: number }
  readonly store: SprawlStore
  readonly detection: WorkspaceDetection
  readonly runDirPath: string
  readonly config: ResolvedRunConfig
  readonly command: ParsedRunCommand | ParsedResumeCommand | ParsedFollowUpCommand
  readonly options: ExecuteCliRunOptions
}): Promise<ExecuteCliRunResult> {
  const {
    runId,
    prompt,
    resume,
    followUp,
    store,
    detection,
    runDirPath,
    config,
    command,
    options,
  } = params
  const useHeadless = shouldUseHeadless(command, config, options)
  const autoApproveHumanGate = options.autoApproveHumanGate ?? useHeadless

  let bufferedStdout = ''
  let bufferedStderr = ''
  const streamOut = options.io?.stdout
  const streamErr = options.io?.stderr

  const writeStdout = (text: string): boolean => {
    if (streamOut !== undefined) {
      return streamOut.write(text)
    }
    bufferedStdout += text
    return true
  }

  const writeStderr = (text: string): void => {
    if (streamErr !== undefined) {
      streamErr.write(text)
    } else {
      bufferedStderr += text
    }
  }

  let workspaceManager: WorkspaceManager
  let orchestrator: SwarmOrchestrator
  try {
    const drivers = options.drivers ?? createDriverRegistry()
    const ctlBinDir = options.ctlBinDir ?? ensureCtlShim(runDirPath)

    workspaceManager = createWorkspaceManager({
      runId,
      detection,
      runDir: runDirPath,
    })

    const resolvedOutputDir =
      config.output !== undefined ? resolve(options.cwd ?? process.cwd(), config.output) : undefined

    orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager,
      drivers,
      config,
      runId,
      resume,
      ...(prompt !== undefined ? { prompt } : {}),
      ctlBinDir,
      autoApproveHumanGate,
      promoteBestOnCancel:
        !useHeadless && config.verify !== undefined && config.verifyMode === 'numeric',
      ...(resolvedOutputDir !== undefined ? { outputDir: resolvedOutputDir } : {}),
      ...(options.promotionStrategy !== undefined
        ? { promotionStrategy: options.promotionStrategy }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.watchdog !== undefined ? { watchdog: options.watchdog } : {}),
      ...(options.verifierTimeoutMs !== undefined
        ? { verifierTimeoutMs: options.verifierTimeoutMs }
        : {}),
      ...(options.criticTimeoutMs !== undefined
        ? { criticTimeoutMs: options.criticTimeoutMs }
        : {}),
      ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      ...(options.rootHypotheses !== undefined ? { rootHypotheses: options.rootHypotheses } : {}),
      ...(options.synthesizeChildren !== undefined
        ? { synthesizeChildren: options.synthesizeChildren }
        : {}),
    })
  } catch (error) {
    if (useHeadless) {
      const bridge = new HeadlessOrchestratorBridge({
        format: mapCliFormatToHeadlessFormat(command.format),
        stdout: { write: writeStdout },
        signalTarget: options.signalTarget ?? process,
      })
      const exitCode = bridge.emitFatalError(runId, error)
      writeStderr(formatRuntimeError(error))
      return {
        exitCode,
        stdout: bufferedStdout,
        stderr: bufferedStderr,
        runId,
      }
    }
    writeStderr(formatRuntimeError(error))
    return {
      exitCode: 1,
      stdout: bufferedStdout,
      stderr: bufferedStderr,
      runId,
    }
  }

  options.onOrchestratorCreated?.(orchestrator)

  for (const warning of detection.warnings) {
    if (useHeadless) {
      writeStderr(`Warning: ${warning}\n`)
    }
  }

  if (useHeadless) {
    const bridge = new HeadlessOrchestratorBridge({
      format: mapCliFormatToHeadlessFormat(command.format),
      stdout: { write: writeStdout },
      signalTarget: options.signalTarget ?? process,
    })

    bridge.attach(orchestrator)
    try {
      const result =
        followUp !== undefined
          ? await orchestrator.followUp(
              followUp.message,
              followUp.addAgents !== undefined ? { addAgents: followUp.addAgents } : {},
            )
          : await orchestrator.start()
      const exitCode = bridge.emitFinalResult(result)
      return {
        exitCode,
        stdout: bufferedStdout,
        stderr: bufferedStderr,
        runId: result.run.id,
        orchestratorResult: result,
      }
    } catch (error) {
      const exitCode = bridge.emitFatalError(runId, error)
      writeStderr(formatRuntimeError(error))
      return {
        exitCode,
        stdout: bufferedStdout,
        stderr: bufferedStderr,
        runId,
      }
    } finally {
      bridge.detach()
    }
  }

  const tuiThemeOptions: ExposureThemeOptions =
    options.themeOptions?.appearance !== undefined || options.themeOptions?.mode !== undefined
      ? options.themeOptions
      : {
          ...options.themeOptions,
          mode: config.theme,
        }

  let tuiBridge: TuiOrchestratorBridge | null = null

  try {
    tuiBridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: runId,
      config,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
      ...(options.canReturnToLauncher === true ? { canReturnToLauncher: true } : {}),
      themeOptions: tuiThemeOptions,
      ...(options.initialDetectedAppearance !== undefined
        ? { initialDetectedAppearance: options.initialDetectedAppearance }
        : {}),
      writeOutput: (text) => {
        writeStdout(text)
      },
      logDirectory: workspaceManager.directories.logsDir,
    })
    options.onTuiCreated?.(tuiBridge)
    tuiBridge.start()

    let result =
      followUp !== undefined
        ? await orchestrator.followUp(
            followUp.message,
            followUp.addAgents !== undefined ? { addAgents: followUp.addAgents } : {},
          )
        : await orchestrator.start()

    for (;;) {
      if (tuiBridge.getNavigationAction() === 'launcher') {
        tuiBridge.finish(result, false)
        return {
          exitCode: resolveTuiExitCode(result, null),
          stdout: bufferedStdout,
          stderr: bufferedStderr,
          runId: result.run.id,
          orchestratorResult: result,
          ...buildTuiReturnMeta(tuiBridge, 'launcher'),
        }
      }

      if (tuiBridge.getQuitReason() !== null || result.outcome === 'paused') {
        tuiBridge.finish(result, true)
        return {
          exitCode: resolveTuiExitCode(result, tuiBridge.getQuitReason()),
          stdout: bufferedStdout,
          stderr: bufferedStderr,
          runId: result.run.id,
          orchestratorResult: result,
          ...buildTuiReturnMeta(tuiBridge, 'quit'),
        }
      }

      tuiBridge.enterPostCompletion(result)
      const nextAction = await tuiBridge.waitForPostCompletionAction()
      if (nextAction.kind === 'launcher') {
        tuiBridge.finish(result, false)
        return {
          exitCode: resolveTuiExitCode(result, null),
          stdout: bufferedStdout,
          stderr: bufferedStderr,
          runId: result.run.id,
          orchestratorResult: result,
          ...buildTuiReturnMeta(tuiBridge, 'launcher'),
        }
      }
      if (nextAction.kind === 'quit') {
        tuiBridge.finish(result, true)
        return {
          exitCode: resolveTuiExitCode(result, nextAction.reason),
          stdout: bufferedStdout,
          stderr: bufferedStderr,
          runId: result.run.id,
          orchestratorResult: result,
          ...buildTuiReturnMeta(tuiBridge, 'quit'),
        }
      }

      tuiBridge.beginFollowUp()
      result = await orchestrator.followUp(nextAction.message)
    }
  } catch (error) {
    tuiBridge?.stop(false)
    writeStderr(formatRuntimeError(error))
    return {
      exitCode: 1,
      stdout: bufferedStdout,
      stderr: bufferedStderr,
      runId,
    }
  } finally {
    tuiBridge?.detach()
  }
}

export async function executeRunCommand(
  command: ParsedRunCommand,
  config: ResolvedRunConfig,
  options: ExecuteCliRunOptions = {},
): Promise<ExecuteCliRunResult> {
  const cwd = resolve(options.cwd ?? process.cwd())
  let detection: WorkspaceDetection
  try {
    detection = await detectWorkspace(cwd, { workspaceMode: config.workspaceMode })
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: formatRuntimeError(error),
    }
  }

  const runId = (options.runIdFactory ?? generateRunId)()
  let runDir
  let store: SprawlStore
  try {
    runDir = resolveRunDirectory(runId, {
      cwd: detection.rootPath,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    })
    store = SprawlStore.openForRunDir(runDir)
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: formatRuntimeError(error),
      runId,
    }
  }
  try {
    return await runOrchestratorWithUi({
      runId,
      prompt: command.prompt,
      resume: false,
      store,
      detection,
      runDirPath: runDir.runDir,
      config,
      command,
      options,
    })
  } finally {
    store.close()
  }
}

async function executePersistedRunCommand(params: {
  readonly runId: string
  readonly actionLabel: 'resume' | 'follow up on'
  readonly followUp?: { readonly message: string; readonly addAgents?: number }
  readonly command: ParsedResumeCommand | ParsedFollowUpCommand
  readonly config: ResolvedRunConfig
  readonly options: ExecuteCliRunOptions
}): Promise<ExecuteCliRunResult> {
  const { runId, actionLabel, followUp, command, config, options } = params
  let runDir
  try {
    runDir = locateRunDirectory(runId, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    })
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: formatRuntimeError(error),
    }
  }

  if (runDir === null || !runDir.hasStateDb()) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Cannot ${actionLabel} run "${runId}": run directory or state.db not found.\n`,
    }
  }

  let store: SprawlStore
  try {
    store = SprawlStore.openForRunDir(runDir)
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: formatRuntimeError(error),
      runId,
    }
  }
  try {
    const existingRun = store.getRun(runId)
    if (existingRun === null) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Cannot ${actionLabel} run "${runId}": not found in ${runDir.stateDbPath}.\n`,
      }
    }

    let mergedConfig: ResolvedRunConfig
    let detection: WorkspaceDetection
    try {
      mergedConfig = mergeResumedRunConfig(existingRun, config, command.overrides)
      detection = await resolveDetectionForResume(existingRun)
    } catch (error) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: formatRuntimeError(error),
      }
    }

    return await runOrchestratorWithUi({
      runId: existingRun.id,
      resume: true,
      ...(followUp !== undefined ? { followUp } : {}),
      store,
      detection,
      runDirPath: runDir.runDir,
      config: mergedConfig,
      command,
      options,
    })
  } finally {
    store.close()
  }
}

export function executeResumeCommand(
  command: ParsedResumeCommand,
  config: ResolvedRunConfig,
  options: ExecuteCliRunOptions = {},
): Promise<ExecuteCliRunResult> {
  return executePersistedRunCommand({
    runId: command.runId,
    actionLabel: command.followUp !== undefined ? 'follow up on' : 'resume',
    ...(command.followUp !== undefined
      ? {
          followUp: {
            message: command.followUp,
            ...(command.addAgents !== undefined ? { addAgents: command.addAgents } : {}),
          },
        }
      : {}),
    command,
    config,
    options,
  })
}

export function executeFollowUpCommand(
  command: ParsedFollowUpCommand,
  config: ResolvedRunConfig,
  options: ExecuteCliRunOptions = {},
): Promise<ExecuteCliRunResult> {
  return executePersistedRunCommand({
    runId: command.runId,
    actionLabel: 'follow up on',
    followUp: {
      message: command.prompt,
      ...(command.addAgents !== undefined ? { addAgents: command.addAgents } : {}),
    },
    command,
    config,
    options,
  })
}
