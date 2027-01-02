import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Terminal } from '@earendil-works/pi-tui'
import packageJson from '../../package.json' with { type: 'json' }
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
import { toUpdateNoticeView } from '@/cli/tui-bridge-settings'
import { ConfigError, type CliConfigOverrides, type ResolvedRunConfig } from '@/config/index'
import {
  createSwarmOrchestrator,
  OrchestratorError,
  type OrchestratorOutcome,
  type OrchestratorRunResult,
  type SwarmOrchestrator,
  type SwarmOrchestratorOptions,
  type WatchdogConfig,
} from '@/orchestrator/index'
import {
  locateRunDirectory,
  resolveRunDirectory,
  SprawlStore,
  StoreValidationError,
  type RunDirectory,
  type RunRecord,
} from '@/store/index'
import {
  isTerminalRunStatus,
  type ExposureAppearance,
  type ExposureThemeMode,
  type ExposureThemeOptions,
  type SignalTarget,
} from '@/tui/index'
import {
  createTuiUpdatePoller,
  detectInstallChannel,
  formatReloadHandoffMessage,
  hasActiveCliOtaWorker,
  isSemverNewer,
  readCliOtaState,
  resolveOtaInstallDir,
  resolveOtaStatePath,
  type InstallChannelDetection,
  type PassiveUpdateNotice,
} from '@/updater/index'
import {
  createWorkspaceManager,
  detectWorkspace,
  REPORT_FILENAME,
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
  readonly stopGraceMs?: number
  readonly synthesizeChildren?: SwarmOrchestratorOptions['synthesizeChildren']
  readonly promotionStrategy?: RepoPromotionStrategy
  readonly env?: Readonly<Record<string, string>>
  readonly disableAutoUpdate?: boolean
  readonly updatePollIntervalMs?: number
  readonly updateChannelInfo?: InstallChannelDetection
  readonly updateStatePath?: string
  readonly updateAutoScheduled?: boolean
  readonly detectUpdateChannel?: () => InstallChannelDetection
  readonly updateFetchImpl?: typeof fetch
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
  const maxTimeMs =
    overrides.maxTimeMs ?? readPersistedOptionalCap(persisted, 'maxTimeMs', loadedConfig.maxTimeMs)
  const maxCost =
    overrides.maxCost ?? readPersistedOptionalCap(persisted, 'maxCost', loadedConfig.maxCost)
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

  const {
    maxTimeMs: _loadedMaxTimeMs,
    maxCost: _loadedMaxCost,
    output: _loadedOutput,
    ...restLoadedConfig
  } = loadedConfig

  return {
    ...restLoadedConfig,
    branchFactor: overrides.branchFactor ?? existingRun.branchFactor,
    maxDepth: overrides.maxDepth ?? existingRun.maxDepth,
    maxAgents: overrides.maxAgents ?? existingRun.maxAgents,
    maxConcurrent: overrides.maxConcurrent ?? existingRun.maxConcurrent,
    ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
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
  if (result.outcome === 'solved' || result.outcome === 'accepted' || result.outcome === 'paused') {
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

export function resolveStartupChannelInfo(options: ExecuteCliRunOptions): InstallChannelDetection {
  return (
    options.updateChannelInfo ??
    (options.detectUpdateChannel !== undefined
      ? options.detectUpdateChannel()
      : detectInstallChannel({
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        }))
  )
}

function finalizeReloadExit(
  result: ExecuteCliRunResult,
  options: ExecuteCliRunOptions,
  channelInfo: InstallChannelDetection,
  reloadNotice: PassiveUpdateNotice | null,
): ExecuteCliRunResult {
  if (result.navigationAction !== 'reload' || result.runId === undefined) {
    return result
  }
  const pathOpts = options.homeDir !== undefined ? { homeDir: options.homeDir } : {}
  const statePath = options.updateStatePath ?? resolveOtaStatePath(channelInfo, pathOpts)
  const installDir =
    options.updateStatePath !== undefined
      ? dirname(options.updateStatePath)
      : resolveOtaInstallDir(channelInfo, pathOpts)
  const diskState = readCliOtaState(statePath)
  const alreadyInstalled =
    diskState.status === 'updated' &&
    diskState.latestVersion !== null &&
    isSemverNewer(diskState.latestVersion, packageJson.version)
  const waitingWorker =
    !alreadyInstalled && (hasActiveCliOtaWorker(installDir) || reloadNotice?.waitingWorker === true)
  const version =
    reloadNotice?.version ??
    (diskState.latestVersion !== null && isSemverNewer(diskState.latestVersion, packageJson.version)
      ? diskState.latestVersion
      : undefined)
  const runTerminal =
    result.orchestratorResult !== undefined &&
    isTerminalRunStatus(result.orchestratorResult.run.status)
  return {
    ...result,
    exitCode: 0,
    stdout: formatReloadHandoffMessage({
      target: 'run',
      runId: result.runId,
      runTerminal,
      ...(version !== undefined ? { version } : {}),
      waitingWorker,
      alreadyInstalled,
    }),
    stderr: '',
    navigationAction: 'reload',
  }
}

function parsePersistedOutcome(raw: unknown, status: RunRecord['status']): OrchestratorOutcome {
  switch (raw) {
    case 'solved':
    case 'accepted':
    case 'caps_exhausted':
    case 'unsolved':
    case 'paused':
    case 'cancelled':
    case 'failed':
      return raw
    default:
      break
  }
  if (status === 'completed') {
    return 'solved'
  }
  if (status === 'cancelled') {
    return 'cancelled'
  }
  return 'failed'
}

function hydratePersistedTerminalRunResult(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly runDir: RunDirectory
}): OrchestratorRunResult {
  const { store, run, runDir } = params
  const finishedEvents = store.listEvents(run.id, { kind: 'run_finished' })
  const lastFinished = finishedEvents[finishedEvents.length - 1]
  const deliverableEvents = store.listEvents(run.id, { kind: 'deliverable_ready' })
  const lastDeliverable = deliverableEvents[deliverableEvents.length - 1]
  const proposalId =
    run.winnerProposalId ??
    (typeof lastFinished?.payload['winnerProposalId'] === 'string'
      ? lastFinished.payload['winnerProposalId']
      : typeof lastDeliverable?.payload['proposalId'] === 'string'
        ? lastDeliverable.payload['proposalId']
        : null)
  const winnerProposal = proposalId !== null ? store.getProposal(proposalId) : null
  const winnerAgentId =
    winnerProposal?.agentId ??
    (typeof lastFinished?.agentId === 'string'
      ? lastFinished.agentId
      : typeof lastDeliverable?.payload['agentId'] === 'string'
        ? lastDeliverable.payload['agentId']
        : null)
  const winnerAgent = winnerAgentId !== null ? store.getAgent(winnerAgentId) : null

  const persistedReportPath =
    typeof lastFinished?.payload['reportPath'] === 'string'
      ? lastFinished.payload['reportPath']
      : typeof lastDeliverable?.payload['reportPath'] === 'string'
        ? lastDeliverable.payload['reportPath']
        : null
  const fallbackReportPath = runDir.resultFilePath(REPORT_FILENAME)
  const reportPath =
    persistedReportPath ?? (existsSync(fallbackReportPath) ? fallbackReportPath : null)

  const stopReason =
    typeof lastFinished?.payload['stopReason'] === 'string'
      ? lastFinished.payload['stopReason']
      : `Run ${run.status}`

  const rawDuration = lastFinished?.payload['durationMs']
  const fallbackDuration = Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt))
  const durationMs =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration)
      ? rawDuration
      : Number.isNaN(fallbackDuration)
        ? 0
        : fallbackDuration

  return {
    run,
    outcome: parsePersistedOutcome(lastFinished?.payload['outcome'], run.status),
    winnerProposal,
    winnerAgent,
    promotion: null,
    reportPath,
    stopReason,
    durationMs,
  }
}

async function runOrchestratorWithUi(params: {
  readonly runId: string
  readonly prompt?: string
  readonly resume: boolean
  readonly followUp?: { readonly message: string; readonly addAgents?: number }
  readonly store: SprawlStore
  readonly detection: WorkspaceDetection
  readonly runDir: RunDirectory
  readonly config: ResolvedRunConfig
  readonly command: ParsedRunCommand | ParsedResumeCommand | ParsedFollowUpCommand
  readonly options: ExecuteCliRunOptions
  readonly onReloadNotice?: (notice: PassiveUpdateNotice | null) => void
}): Promise<ExecuteCliRunResult> {
  const {
    runId,
    prompt,
    resume,
    followUp,
    store,
    detection,
    runDir,
    config,
    command,
    options,
    onReloadNotice,
  } = params
  const useHeadless = shouldUseHeadless(command, config, options)
  const persistedRun = resume ? store.getRun(runId) : null
  const reopenTerminalInPostCompletion =
    resume &&
    followUp === undefined &&
    !useHeadless &&
    persistedRun !== null &&
    isTerminalRunStatus(persistedRun.status)

  return executeOrchestratorWithUiBody({
    runId,
    ...(prompt !== undefined ? { prompt } : {}),
    resume,
    ...(followUp !== undefined ? { followUp } : {}),
    store,
    detection,
    runDir,
    config,
    command,
    options,
    useHeadless,
    ...(onReloadNotice !== undefined ? { onReloadNotice } : {}),
    ...(reopenTerminalInPostCompletion && persistedRun !== null
      ? { terminalRunToHydrate: persistedRun }
      : {}),
  })
}

async function executeOrchestratorWithUiBody(params: {
  readonly runId: string
  readonly prompt?: string
  readonly resume: boolean
  readonly followUp?: { readonly message: string; readonly addAgents?: number }
  readonly store: SprawlStore
  readonly detection: WorkspaceDetection
  readonly runDir: RunDirectory
  readonly config: ResolvedRunConfig
  readonly command: ParsedRunCommand | ParsedResumeCommand | ParsedFollowUpCommand
  readonly options: ExecuteCliRunOptions
  readonly useHeadless: boolean
  readonly onReloadNotice?: (notice: PassiveUpdateNotice | null) => void
  readonly terminalRunToHydrate?: RunRecord
}): Promise<ExecuteCliRunResult> {
  const {
    runId,
    prompt,
    resume,
    followUp,
    store,
    detection,
    runDir,
    config,
    command,
    options,
    useHeadless,
    onReloadNotice,
    terminalRunToHydrate,
  } = params
  const runDirPath = runDir.runDir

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

    const effectiveConfig: ResolvedRunConfig =
      useHeadless && !config.headless ? { ...config, headless: true } : config

    orchestrator = createSwarmOrchestrator({
      store,
      workspaceManager,
      drivers,
      config: effectiveConfig,
      runId,
      resume,
      continuous: !useHeadless,
      ...(prompt !== undefined ? { prompt } : {}),
      ctlBinDir,
      ...(resolvedOutputDir !== undefined ? { outputDir: resolvedOutputDir } : {}),
      ...(options.promotionStrategy !== undefined
        ? { promotionStrategy: options.promotionStrategy }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.watchdog !== undefined ? { watchdog: options.watchdog } : {}),
      ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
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
  const updatePoller =
    options.disableAutoUpdate === true
      ? null
      : createTuiUpdatePoller({
          currentVersion: packageJson.version,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
          isTty: true,
          headless: false,
          command: command.kind,
          ...(options.updateChannelInfo !== undefined
            ? { channelInfo: options.updateChannelInfo }
            : {}),
          ...(options.updateStatePath !== undefined ? { statePath: options.updateStatePath } : {}),
          ...(options.updateAutoScheduled === true ? { autoUpdateScheduled: true } : {}),
          ...(options.updateFetchImpl !== undefined ? { fetchImpl: options.updateFetchImpl } : {}),
          ...(options.updatePollIntervalMs !== undefined
            ? { pollIntervalMs: options.updatePollIntervalMs }
            : {}),
          onNoticeChange: (notice) => {
            tuiBridge?.setUpdateNotice(toUpdateNoticeView(notice))
          },
        })

  try {
    tuiBridge = new TuiOrchestratorBridge({
      store,
      orchestrator,
      initialRunId: runId,
      runDir,
      workspaceManager,
      config,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
      ...(options.canReturnToLauncher === true ? { canReturnToLauncher: true } : {}),
      initialUpdateNotice: toUpdateNoticeView(updatePoller?.getNotice() ?? null),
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
      terminalRunToHydrate !== undefined
        ? hydratePersistedTerminalRunResult({ store, run: terminalRunToHydrate, runDir })
        : followUp !== undefined
          ? await orchestrator.followUp(
              followUp.message,
              followUp.addAgents !== undefined ? { addAgents: followUp.addAgents } : {},
            )
          : await orchestrator.start()

    for (;;) {
      if (tuiBridge.getNavigationAction() === 'reload') {
        onReloadNotice?.(updatePoller?.refreshFromDisk() ?? updatePoller?.getNotice() ?? null)
        tuiBridge.finish(result, false)
        return {
          exitCode: 0,
          stdout: bufferedStdout,
          stderr: bufferedStderr,
          runId: result.run.id,
          orchestratorResult: result,
          ...buildTuiReturnMeta(tuiBridge, 'reload'),
        }
      }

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
      if (nextAction.kind === 'reload') {
        onReloadNotice?.(updatePoller?.refreshFromDisk() ?? updatePoller?.getNotice() ?? null)
        tuiBridge.finish(result, false)
        return {
          exitCode: 0,
          stdout: bufferedStdout,
          stderr: bufferedStderr,
          runId: result.run.id,
          orchestratorResult: result,
          ...buildTuiReturnMeta(tuiBridge, 'reload'),
        }
      }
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
    await updatePoller?.stop()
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
  const startupChannelInfo = resolveStartupChannelInfo(options)
  const effectiveOptions: ExecuteCliRunOptions = {
    ...options,
    updateChannelInfo: startupChannelInfo,
  }
  let result: ExecuteCliRunResult
  let reloadNotice: PassiveUpdateNotice | null = null
  try {
    result = await runOrchestratorWithUi({
      runId,
      prompt: command.prompt,
      resume: false,
      store,
      detection,
      runDir,
      config,
      command,
      options: effectiveOptions,
      onReloadNotice: (notice) => {
        reloadNotice = notice
      },
    })
  } finally {
    store.close()
  }

  return finalizeReloadExit(result, effectiveOptions, startupChannelInfo, reloadNotice)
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
  const startupChannelInfo = resolveStartupChannelInfo(options)
  const effectiveOptions: ExecuteCliRunOptions = {
    ...options,
    updateChannelInfo: startupChannelInfo,
  }
  let result: ExecuteCliRunResult
  let reloadNotice: PassiveUpdateNotice | null = null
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

    result = await runOrchestratorWithUi({
      runId: existingRun.id,
      resume: true,
      ...(followUp !== undefined ? { followUp } : {}),
      store,
      detection,
      runDir,
      config: mergedConfig,
      command,
      options: effectiveOptions,
      onReloadNotice: (notice) => {
        reloadNotice = notice
      },
    })
  } finally {
    store.close()
  }

  return finalizeReloadExit(result, effectiveOptions, startupChannelInfo, reloadNotice)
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
