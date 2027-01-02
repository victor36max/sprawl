import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { autoUpdate } from 'cli-ota'
import { CTL_VERSION, main as runCtlMain, type CtlIo, type RunCtlOptions } from '@/cli/ctl-core'
import { runEntryAutoUpdate, type InstallChannelDetection } from '@/updater/index'

export {
  CTL_NAME,
  CTL_VERSION,
  formatCtlHelp,
  runCtl,
  type CtlIo,
  type CtlResult,
  type RunCtlOptions,
} from '@/cli/ctl-core'

export interface CtlEntryOptions extends RunCtlOptions {
  readonly homeDir?: string
  readonly cacheDir?: string
  readonly channelInfo?: InstallChannelDetection
  readonly autoUpdateFn?: typeof autoUpdate
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  io: CtlIo = {},
  options: CtlEntryOptions = {},
): Promise<number> {
  const stderr = io.stderr ?? process.stderr
  const entryUpdate = await runEntryAutoUpdate({
    entry: 'ctl',
    argv,
    currentVersion: CTL_VERSION,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    isTty: false,
    ...(options.channelInfo !== undefined ? { channelInfo: options.channelInfo } : {}),
    ...(options.autoUpdateFn !== undefined ? { autoUpdateFn: options.autoUpdateFn } : {}),
  })
  if (entryUpdate.kind === 'busy') {
    stderr.write(`${entryUpdate.message}\n`)
    return 1
  }

  return runCtlMain(argv, io, options)
}

function isMainModule(): boolean {
  if ('main' in import.meta && Boolean((import.meta as { main?: boolean }).main)) {
    return true
  }
  const entry = process.argv[1]
  if (!entry) {
    return false
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `Fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
      )
      process.exitCode = 1
    })
}
