import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main } from '@/cli/ctl-core'

export {
  CTL_NAME,
  CTL_VERSION,
  formatCtlHelp,
  main,
  runCtl,
  type CtlIo,
  type CtlResult,
  type RunCtlOptions,
} from '@/cli/ctl-core'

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
