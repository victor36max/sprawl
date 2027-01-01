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
  const body = stripShebang(source)
  if (process.platform !== 'win32') {
    const filePath = path.join(dir, name)
    await writeFile(filePath, `#!${process.execPath}\n${body}`, 'utf8')
    await chmod(filePath, 0o755)
    return filePath
  }
  const baseName = name.replace(/\.(?:m?js|cjs|cmd|bat|sh)$/i, '')
  const scriptPath = path.join(dir, `${baseName}.mjs`)
  const cmdPath = path.join(dir, `${baseName}.cmd`)
  await writeFile(scriptPath, body, 'utf8')
  await writeFile(cmdPath, buildWindowsNodeCmdWrapper(scriptPath), 'utf8')
  return cmdPath
}

export function createFakeNodeCliSync(dir: string, name: string, source: string): string {
  const body = stripShebang(source)
  if (process.platform !== 'win32') {
    const filePath = path.join(dir, name)
    writeFileSync(filePath, `#!${process.execPath}\n${body}`, 'utf8')
    chmodSync(filePath, 0o755)
    return filePath
  }
  const baseName = name.replace(/\.(?:m?js|cjs|cmd|bat|sh)$/i, '')
  const scriptPath = path.join(dir, `${baseName}.mjs`)
  const cmdPath = path.join(dir, `${baseName}.cmd`)
  writeFileSync(scriptPath, body, 'utf8')
  writeFileSync(cmdPath, buildWindowsNodeCmdWrapper(scriptPath), 'utf8')
  return cmdPath
}
