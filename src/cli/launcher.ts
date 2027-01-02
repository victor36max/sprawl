import { existsSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { ProcessTerminal } from '@earendil-works/pi-tui'
import packageJson from '../../package.json' with { type: 'json' }
import { createRunDiffPeekHandler } from '@/cli/diff-peek'
import {
  executeFollowUpCommand,
  executeResumeCommand,
  executeRunCommand,
  resolveStartupChannelInfo,
  type ExecuteCliRunOptions,
  type ExecuteCliRunResult,
} from '@/cli/runner'
import { discoverRunDirectories } from '@/cli/status-inspect'
import { toUpdateNoticeView } from '@/cli/tui-bridge-settings'
import { buildReadOnlyInspectState, formatRelativeAge } from '@/cli/tui-projection'
import {
  DEFAULT_RUN_CONFIG,
  loadLauncherConfigDraft,
  loadRunConfig,
  resolveHarnessPool,
  saveGlobalTheme,
  saveScopedRunConfig,
  type AutoDetectHarnessKind,
  type ConfigFile,
  type LauncherConfigDraft,
  type ResolvedRunConfig,
} from '@/config/index'
import { locateRunDirectory, SprawlStore } from '@/store/index'
import {
  createLauncherDraft,
  ExposureLauncherTui,
  ExposureRecordTui,
  type DiscoverModelsFn,
  type ExposureAppearance,
  type ExposureThemeOptions,
  type LauncherAction,
  type LauncherTab,
  type RecentRunItem,
} from '@/tui/index'
import {
  createTuiUpdatePoller,
  formatReloadHandoffMessage,
  hasActiveCliOtaWorker,
  isSemverNewer,
  readCliOtaState,
  resolveOtaInstallDir,
  resolveOtaStatePath,
  type PassiveUpdateNotice,
} from '@/updater/index'
import { detectWorkspace, REPORT_FILENAME } from '@/workspace/index'

const LAUNCHER_OPTIONAL_CONFIG_KEYS: readonly (keyof ConfigFile)[] = [
  'maxTime',
  'maxCost',
  'profiles',
  'defaultPool',
]

export { buildReadOnlyInspectState }

export interface ExecuteLauncherOptions extends ExecuteCliRunOptions {
  readonly detectAvailable?: () => readonly AutoDetectHarnessKind[]
  readonly discoverModels?: DiscoverModelsFn
  readonly nowMs?: () => number
  readonly initialTab?: LauncherTab
  readonly initialDetectedAppearance?: ExposureAppearance
  readonly onLauncherCreated?: (launcher: ExposureLauncherTui) => void
  readonly onInspectTuiCreated?: (tui: ExposureRecordTui) => void
}

export function listRecentRuns(
  options: {
    readonly cwd?: string
    readonly homeDir?: string
    readonly nowMs?: () => number
  } = {},
): RecentRunItem[] {
  const now = (options.nowMs ?? (() => Date.now()))()
  const dirs = discoverRunDirectories({
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })

  const items: RecentRunItem[] = []
  for (const dir of dirs) {
    let store: SprawlStore | null = null
    try {
      store = SprawlStore.openForRunDir(dir, { readOnly: true })
      const run = store.getRun(dir.runId) ?? store.listRuns()[0] ?? null
      if (run === null) {
        continue
      }
      const workers = store.listAgents(run.id, { role: 'worker' })
      let maxDepthReached = 0
      for (const worker of workers) {
        if (worker.depth > maxDepthReached) {
          maxDepthReached = worker.depth
        }
      }
      const candidateReportPath = dir.resultFilePath(REPORT_FILENAME)
      const reportPath = existsSync(candidateReportPath) ? candidateReportPath : null

      items.push({
        id: run.id,
        status: run.status,
        mode: run.mode,
        workspaceMode: run.workspaceMode,
        prompt: run.prompt,
        totalAgents: workers.length,
        maxAgents: run.maxAgents,
        maxDepthReached,
        maxDepth: run.maxDepth,
        updatedAt: run.updatedAt,
        ageLabel: formatRelativeAge(run.updatedAt, now),
        reportPath,
      })
    } catch {
      // Skip corrupt or partially created run directories.
    } finally {
      store?.close()
    }
  }

  items.sort((a, b) => {
    const byUpdated = b.updatedAt.localeCompare(a.updatedAt)
    return byUpdated !== 0 ? byUpdated : a.id.localeCompare(b.id)
  })
  return items
}

export async function openInspectRunTui(
  runId: string,
  options: ExecuteLauncherOptions = {},
): Promise<boolean> {
  const runDir = locateRunDirectory(runId, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  })
  if (runDir === null || !runDir.hasStateDb()) {
    return false
  }

  const store = SprawlStore.openForRunDir(runDir, { readOnly: true })
  try {
    const run = store.getRun(runId)
    if (run === null) {
      return false
    }
    const state = buildReadOnlyInspectState(
      store,
      runDir,
      run,
      (options.nowMs ?? (() => Date.now()))(),
    )
    const terminal = options.terminal ?? new ProcessTerminal()

    await new Promise<void>((resolveDone) => {
      const app = new ExposureRecordTui({
        state,
        terminal,
        deferShutdownSummary: true,
        ...(options.themeOptions !== undefined ? { themeOptions: options.themeOptions } : {}),
        ...(options.initialDetectedAppearance !== undefined
          ? { initialDetectedAppearance: options.initialDetectedAppearance }
          : {}),
        actions: {
          onInspectDiff: createRunDiffPeekHandler({
            store,
            getRunId: () => run.id,
            runDir,
          }),
          onPauseOrQuit: () => {
            resolveDone()
          },
        },
      })
      options.onInspectTuiCreated?.(app)
      app.start()
    })
    return true
  } finally {
    store.close()
  }
}

export function buildResolvedConfigFromLaunchAction(
  action: Extract<LauncherAction, { readonly kind: 'launch' }>,
  configDraft: LauncherConfigDraft,
  detectAvailable?: () => readonly AutoDetectHarnessKind[],
): ResolvedRunConfig {
  const activePool = action.overrides.pool ?? []
  const profiles = { ...action.profiles }
  const pool = resolveHarnessPool({
    profiles,
    cliPool: activePool,
    ...(detectAvailable !== undefined ? { detectAvailable } : {}),
  })

  return {
    branchFactor: action.overrides.branchFactor ?? DEFAULT_RUN_CONFIG.branchFactor,
    maxDepth: action.overrides.maxDepth ?? DEFAULT_RUN_CONFIG.maxDepth,
    maxAgents: action.overrides.maxAgents ?? DEFAULT_RUN_CONFIG.maxAgents,
    maxConcurrent: action.overrides.maxConcurrent ?? DEFAULT_RUN_CONFIG.maxConcurrent,
    ...(action.overrides.maxTimeMs !== undefined ? { maxTimeMs: action.overrides.maxTimeMs } : {}),
    ...(action.overrides.maxCost !== undefined ? { maxCost: action.overrides.maxCost } : {}),
    workspaceMode: action.overrides.workspaceMode ?? DEFAULT_RUN_CONFIG.workspaceMode,
    theme: action.overrides.theme ?? configDraft.merged.theme,
    sandbox: action.overrides.sandbox ?? DEFAULT_RUN_CONFIG.sandbox,
    headless: false,
    ...(configDraft.merged.output !== undefined ? { output: configDraft.merged.output } : {}),
    profiles,
    cliPool: [...activePool],
    pool,
    sources: configDraft.sources,
  }
}

export async function executeLauncherCommand(
  options: ExecuteLauncherOptions = {},
): Promise<ExecuteCliRunResult> {
  const cwd = resolve(options.cwd ?? process.cwd())
  const homeDir = options.homeDir
  const terminal = options.terminal ?? new ProcessTerminal()
  const startupChannelInfo = resolveStartupChannelInfo(options)

  let workspaceMode: 'repo' | 'non-repo' = 'non-repo'
  let workspaceLabel = basename(cwd) || cwd
  try {
    const detected = await detectWorkspace(cwd, { workspaceMode: 'auto' })
    workspaceMode = detected.mode
    workspaceLabel = basename(detected.rootPath) || detected.rootPath
  } catch {
    // Non-repo or unborn repo fallback; actual workspace check occurs on launch.
  }

  let activeTab: LauncherTab = options.initialTab ?? 'new-run'
  let sessionThemeMode = options.themeOptions?.appearance ?? options.themeOptions?.mode
  let lastDetectedAppearance = options.initialDetectedAppearance

  while (true) {
    const configDraft = loadLauncherConfigDraft({
      cwd,
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(options.detectAvailable !== undefined
        ? { detectAvailable: options.detectAvailable }
        : {}),
    })
    const baseDraft = createLauncherDraft(configDraft)
    const draft =
      sessionThemeMode !== undefined ? { ...baseDraft, theme: sessionThemeMode } : baseDraft
    const recentRuns = listRecentRuns({
      cwd,
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    })

    const launcherThemeOptions: ExposureThemeOptions | undefined =
      sessionThemeMode !== undefined
        ? {
            ...options.themeOptions,
            mode: sessionThemeMode,
          }
        : options.themeOptions

    let launcher: ExposureLauncherTui | null = null
    const updatePoller =
      options.disableAutoUpdate === true
        ? null
        : createTuiUpdatePoller({
            currentVersion: packageJson.version,
            ...(homeDir !== undefined ? { homeDir } : {}),
            ...(options.env !== undefined ? { env: options.env } : {}),
            isTty: options.isInteractiveTty ?? true,
            headless: false,
            command: 'launcher',
            channelInfo: startupChannelInfo,
            ...(options.updateStatePath !== undefined
              ? { statePath: options.updateStatePath }
              : {}),
            ...(options.updateAutoScheduled === true ? { autoUpdateScheduled: true } : {}),
            ...(options.updateFetchImpl !== undefined
              ? { fetchImpl: options.updateFetchImpl }
              : {}),
            ...(options.updatePollIntervalMs !== undefined
              ? { pollIntervalMs: options.updatePollIntervalMs }
              : {}),
            ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
            onNoticeChange: (notice) => {
              launcher?.setUpdateNotice(toUpdateNoticeView(notice))
            },
          })

    let action: LauncherAction
    let latestUpdateNotice: PassiveUpdateNotice | null = updatePoller?.getNotice() ?? null
    try {
      launcher = new ExposureLauncherTui({
        draft,
        recentRuns,
        workspaceLabel,
        workspaceMode,
        initialTab: activeTab,
        terminal,
        updateNotice: toUpdateNoticeView(latestUpdateNotice),
        ...(launcherThemeOptions !== undefined ? { themeOptions: launcherThemeOptions } : {}),
        ...(lastDetectedAppearance !== undefined
          ? { initialDetectedAppearance: lastDetectedAppearance }
          : {}),
        ...(options.discoverModels !== undefined ? { discoverModels: options.discoverModels } : {}),
        onSaveDefaults: (configFile, scope) => {
          const clearKeys = LAUNCHER_OPTIONAL_CONFIG_KEYS.filter(
            (key) => configFile[key] === undefined,
          )
          const saved = saveScopedRunConfig(configFile, {
            scope,
            cwd,
            ...(homeDir !== undefined ? { homeDir } : {}),
            mergeExisting: true,
            clearKeys,
            replaceProfiles: true,
          })
          return saved.path
        },
        onPersistTheme: (theme) => {
          const saved = saveGlobalTheme(theme, {
            cwd,
            ...(homeDir !== undefined ? { homeDir } : {}),
          })
          return saved.path
        },
      })
      options.onLauncherCreated?.(launcher)

      action = await launcher.run()
      latestUpdateNotice = updatePoller?.refreshFromDisk() ?? updatePoller?.getNotice() ?? null
      sessionThemeMode = launcher.getThemePreference()
      lastDetectedAppearance = launcher.getDetectedThemeAppearance() ?? lastDetectedAppearance
    } finally {
      await updatePoller?.stop()
    }

    const handoffThemeOptions: ExposureThemeOptions = {
      ...options.themeOptions,
      mode: sessionThemeMode,
    }

    if (action.kind === 'reload') {
      const pathOpts = homeDir !== undefined ? { homeDir } : {}
      const statePath = options.updateStatePath ?? resolveOtaStatePath(startupChannelInfo, pathOpts)
      const installDir =
        options.updateStatePath !== undefined
          ? dirname(options.updateStatePath)
          : resolveOtaInstallDir(startupChannelInfo, pathOpts)
      const diskState = readCliOtaState(statePath)
      const alreadyInstalled =
        diskState.status === 'updated' &&
        diskState.latestVersion !== null &&
        isSemverNewer(diskState.latestVersion, packageJson.version)
      const waitingWorker =
        !alreadyInstalled &&
        (hasActiveCliOtaWorker(installDir) || latestUpdateNotice?.waitingWorker === true)
      const version =
        latestUpdateNotice?.version ??
        (diskState.latestVersion !== null &&
        isSemverNewer(diskState.latestVersion, packageJson.version)
          ? diskState.latestVersion
          : undefined)
      return {
        exitCode: 0,
        stdout: formatReloadHandoffMessage({
          target: 'launcher',
          ...(version !== undefined ? { version } : {}),
          waitingWorker,
          alreadyInstalled,
        }),
        stderr: '',
        navigationAction: 'reload',
      }
    }

    if (action.kind === 'quit') {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
      }
    }

    if (action.kind === 'inspect') {
      await openInspectRunTui(action.runId, {
        ...options,
        cwd,
        terminal,
        themeOptions: handoffThemeOptions,
        ...(lastDetectedAppearance !== undefined
          ? { initialDetectedAppearance: lastDetectedAppearance }
          : {}),
      })
      activeTab = 'recent-runs'
      continue
    }

    if (action.kind === 'launch') {
      let resolved: ResolvedRunConfig
      try {
        resolved = buildResolvedConfigFromLaunchAction(action, configDraft, options.detectAvailable)
      } catch (error) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `${error instanceof Error ? error.message : String(error)}\n`,
        }
      }

      const runResult = await executeRunCommand(
        {
          kind: 'run',
          prompt: action.prompt,
          overrides: action.overrides,
          json: false,
        },
        resolved,
        {
          ...options,
          cwd,
          terminal,
          canReturnToLauncher: true,
          updateChannelInfo: startupChannelInfo,
          themeOptions: handoffThemeOptions,
          ...(lastDetectedAppearance !== undefined
            ? { initialDetectedAppearance: lastDetectedAppearance }
            : {}),
          isInteractiveTty: true,
        },
      )
      if (runResult.navigationAction === 'launcher') {
        sessionThemeMode = runResult.themePreference ?? sessionThemeMode
        lastDetectedAppearance = runResult.detectedThemeAppearance ?? lastDetectedAppearance
        activeTab = 'new-run'
        continue
      }
      return runResult
    }

    // action.kind === 'resume' | 'follow-up'
    let resolved: ResolvedRunConfig
    try {
      resolved = loadRunConfig({
        cwd,
        ...(homeDir !== undefined ? { homeDir } : {}),
        ...(options.detectAvailable !== undefined
          ? { detectAvailable: options.detectAvailable }
          : {}),
        cli: { headless: false, theme: sessionThemeMode },
      })
    } catch (error) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${error instanceof Error ? error.message : String(error)}\n`,
      }
    }

    if (action.kind === 'follow-up') {
      const followUpResult = await executeFollowUpCommand(
        {
          kind: 'follow-up',
          runId: action.runId,
          prompt: action.prompt,
          overrides: { headless: false, theme: sessionThemeMode },
          json: false,
        },
        resolved,
        {
          ...options,
          cwd,
          terminal,
          canReturnToLauncher: true,
          updateChannelInfo: startupChannelInfo,
          themeOptions: handoffThemeOptions,
          ...(lastDetectedAppearance !== undefined
            ? { initialDetectedAppearance: lastDetectedAppearance }
            : {}),
          isInteractiveTty: true,
        },
      )
      if (followUpResult.navigationAction === 'launcher') {
        sessionThemeMode = followUpResult.themePreference ?? sessionThemeMode
        lastDetectedAppearance = followUpResult.detectedThemeAppearance ?? lastDetectedAppearance
        activeTab = 'new-run'
        continue
      }
      return followUpResult
    }

    const resumeResult = await executeResumeCommand(
      {
        kind: 'resume',
        runId: action.runId,
        overrides: { headless: false, theme: sessionThemeMode },
        json: false,
      },
      resolved,
      {
        ...options,
        cwd,
        terminal,
        canReturnToLauncher: true,
        updateChannelInfo: startupChannelInfo,
        themeOptions: handoffThemeOptions,
        ...(lastDetectedAppearance !== undefined
          ? { initialDetectedAppearance: lastDetectedAppearance }
          : {}),
        isInteractiveTty: true,
      },
    )
    if (resumeResult.navigationAction === 'launcher') {
      sessionThemeMode = resumeResult.themePreference ?? sessionThemeMode
      lastDetectedAppearance = resumeResult.detectedThemeAppearance ?? lastDetectedAppearance
      activeTab = 'new-run'
      continue
    }
    return resumeResult
  }
}
