import { chmodSync, writeFileSync } from 'node:fs'
import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'

function stripShebang(source: string): string {
  if (!source.startsWith('#!')) {
    return source
  }
  const nl = source.indexOf('\n')
  return nl === -1 ? '' : source.slice(nl + 1)
}

function buildWindowsNodeCmdWrapper(scriptPath: string): string {
  const escapedExec = process.execPath.replaceAll('%', '%%')
  const escapedScript = scriptPath.replaceAll('%', '%%')
  return `@echo off\r\n"${escapedExec}" "${escapedScript}" %*\r\n`
}

type FakeCliLayout =
  | { readonly platform: 'posix'; readonly filePath: string; readonly content: string }
  | {
      readonly platform: 'win32'
      readonly scriptPath: string
      readonly scriptContent: string
      readonly cmdPath: string
      readonly cmdContent: string
    }

function planFakeNodeCli(dir: string, name: string, source: string): FakeCliLayout {
  const body = stripShebang(source)
  if (process.platform !== 'win32') {
    return {
      platform: 'posix',
      filePath: path.join(dir, name),
      content: `#!${process.execPath}\n${body}`,
    }
  }
  const baseName = name.replace(/\.(?:m?js|cjs|cmd|bat|sh)$/i, '')
  const scriptPath = path.join(dir, `${baseName}.mjs`)
  const cmdPath = path.join(dir, `${baseName}.cmd`)
  return {
    platform: 'win32',
    scriptPath,
    scriptContent: body,
    cmdPath,
    cmdContent: buildWindowsNodeCmdWrapper(scriptPath),
  }
}

/**
 * Writes an executable fake Node CLI script that works identically on POSIX and Windows:
 * - POSIX: writes `<dir>/<name>` with `#!<process.execPath>` shebang and `0o755`.
 * - Windows (`win32`): writes `<dir>/<base>.mjs` plus `<dir>/<base>.cmd` wrapping
 *   `"<node>" "<base>.mjs" %*` (unwrapped directly by `tryUnwrapWindowsCmdShim`),
 *   returning the `.cmd` path.
 */
export async function createFakeNodeCli(
  dir: string,
  name: string,
  source: string,
): Promise<string> {
  const plan = planFakeNodeCli(dir, name, source)
  if (plan.platform === 'posix') {
    await writeFile(plan.filePath, plan.content, 'utf8')
    await chmod(plan.filePath, 0o755)
    return plan.filePath
  }
  await writeFile(plan.scriptPath, plan.scriptContent, 'utf8')
  await writeFile(plan.cmdPath, plan.cmdContent, 'utf8')
  return plan.cmdPath
}

export function createFakeNodeCliSync(dir: string, name: string, source: string): string {
  const plan = planFakeNodeCli(dir, name, source)
  if (plan.platform === 'posix') {
    writeFileSync(plan.filePath, plan.content, 'utf8')
    chmodSync(plan.filePath, 0o755)
    return plan.filePath
  }
  writeFileSync(plan.scriptPath, plan.scriptContent, 'utf8')
  writeFileSync(plan.cmdPath, plan.cmdContent, 'utf8')
  return plan.cmdPath
}
