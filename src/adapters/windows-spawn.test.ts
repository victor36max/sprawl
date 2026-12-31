import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildSpawnPlan,
  buildWindowsCmdCommandLine,
  escapeWindowsCmdArg,
  escapeWindowsCmdCommand,
  runWindowsTaskkill,
  stopWindowsProcessTree,
  tryUnwrapWindowsCmdShim,
} from '@/adapters/windows-spawn'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/**
 * Simulates one `cmd.exe` caret-escape parsing pass (outside quotes) and records
 * whether any unescaped double quote or shell metacharacter was encountered.
 */
function simulateCmdCaretPass(input: string): {
  readonly output: string
  readonly unescapedQuotes: number
  readonly unescapedMetachars: string[]
} {
  const metaChars = new Set(['(', ')', '%', '!', '<', '>', '&', '|'])
  let output = ''
  let unescapedQuotes = 0
  const unescapedMetachars: string[] = []

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (ch === '^' && i + 1 < input.length) {
      output += input[i + 1] ?? ''
      i += 1
      continue
    }
    if (ch === '"') {
      unescapedQuotes += 1
    } else if (ch !== undefined && metaChars.has(ch)) {
      unescapedMetachars.push(ch)
    }
    output += ch ?? ''
  }

  return { output, unescapedQuotes, unescapedMetachars }
}

function makeModernShim(prog: string, relScript: string): string {
  return [
    '@ECHO off',
    'SETLOCAL',
    'SET dp0=%~dp0',
    `IF EXIST "%dp0%\\${prog}.exe" (`,
    `  SET "_prog=%dp0%\\${prog}.exe"`,
    ') ELSE (',
    `  SET "_prog=${prog}"`,
    ')',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${relScript}" %*`,
  ].join('\r\n')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('Windows .cmd/.bat escaping, shim unwrapping & taskkill teardown', () => {
  it('double-escapes Windows cmd.exe arguments so pass-1 caret stripping still leaves quotes and metacharacters escaped for pass 2', () => {
    expect(escapeWindowsCmdCommand('C:\\Program Files\\Codex\\codex.cmd')).toBe(
      '"C:\\Program Files\\Codex\\codex.cmd"',
    )
    expect(escapeWindowsCmdCommand('C:\\Users\\100%dev\\tool.cmd')).toBe(
      '"C:\\Users\\100"^%"dev\\tool.cmd"',
    )

    // Spaces and empty string receive double caret escaping.
    expect(escapeWindowsCmdArg('hello world')).toBe('^^^"hello world^^^"')
    expect(escapeWindowsCmdArg('')).toBe('^^^"^^^"')

    // Trailing backslashes are MSVCRT-escaped before double caret escaping.
    expect(escapeWindowsCmdArg('C:\\Program Files\\dir\\')).toBe(
      '^^^"C:\\Program Files\\dir\\\\^^^"',
    )

    // Attack payload: JSON with embedded quotes, shell operators, env vars, parens, and carets.
    const payloads = [
      '{"cmd":"a&whoami"}',
      '{"prompt":"a & b | c < in > out (1) ^ d %PATH% !VAR!","nested":"x\\"y"}',
      'trailing-caret^',
      '\\"already&quoted|payload\\"',
      'a && calc.exe || echo %USERNAME% > pwn.txt',
    ]

    for (const payload of payloads) {
      const escaped = escapeWindowsCmdArg(payload)

      // Pass 1 (cmd.exe /d /s /c outer parse): zero unescaped quotes or metacharacters.
      const afterPass1 = simulateCmdCaretPass(escaped)
      expect(afterPass1.unescapedQuotes).toBe(0)
      expect(afterPass1.unescapedMetachars).toEqual([])

      // After pass 1 strips one caret layer, pass 2 (inside .cmd/.bat) must STILL see
      // every quote and metacharacter caret-escaped (zero unescaped quotes or metachars).
      const afterPass2 = simulateCmdCaretPass(afterPass1.output)
      expect(afterPass2.unescapedQuotes).toBe(0)
      expect(afterPass2.unescapedMetachars).toEqual([])

      // Final string handed by cmd.exe to CreateProcess is the exact MSVCRT-quoted argument.
      const expectedMsvcrt = `"${payload.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
      expect(afterPass2.output).toBe(expectedMsvcrt)
    }

    // Newlines are sanitized so raw CR/LF can never split or inject a second cmd.exe command.
    const multiLine = escapeWindowsCmdArg('line1\nwhoami\r\nline3\rline4')
    expect(multiLine).not.toContain('\n')
    expect(multiLine).not.toContain('\r')
    expect(multiLine).toBe('^^^"line1 whoami line3 line4^^^"')

    // Full /c command line has outer quotes for cmd.exe /d /s /c + windowsVerbatimArguments.
    const cmdLine = buildWindowsCmdCommandLine('C:\\Program Files\\tool.cmd', [
      '--flag=val',
      'a & b',
    ])
    expect(cmdLine).toBe('""C:\\Program Files\\tool.cmd" ^^^"--flag=val^^^" ^^^"a ^^^& b^^^""')
  })

  it('unwraps standard modern/legacy node & bun npm .cmd shims and direct .cmd wrappers', async () => {
    const dir = await makeTempDir('sprawl-win-shim-')
    const nodeExe = path.join(dir, 'node.exe')
    const bunExe = path.join(dir, 'bun.exe')
    const codexScriptDir = path.join(dir, 'node_modules', '@openai', 'codex', 'bin')
    await mkdir(codexScriptDir, { recursive: true })
    const codexScript = path.join(codexScriptDir, 'codex.js')
    await writeFile(nodeExe, 'fake node exe', 'utf8')
    await writeFile(bunExe, 'fake bun exe', 'utf8')
    await writeFile(codexScript, 'console.log("ok")\n', 'utf8')

    // Modern npm cmd-shim targeting node
    const modernShim = path.join(dir, 'codex.cmd')
    await writeFile(
      modernShim,
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        '  SET PATHEXT=%PATHEXT:;.JS;=;%',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ].join('\r\n'),
      'utf8',
    )

    const multiLinePrompt = 'Line 1\nLine 2 with {"json":true} & %PATH%'
    const plan = buildSpawnPlan(
      {
        command: 'codex',
        args: ['exec', '--prompt', multiLinePrompt],
        env: { Path: `"${dir}"` },
      },
      { platform: 'win32' },
    )
    expect(plan).toEqual({
      command: nodeExe,
      args: [codexScript, 'exec', '--prompt', multiLinePrompt],
      windowsVerbatimArguments: false,
      windowsHide: true,
      detached: false,
      unwrappedFromBatch: true,
      usedCmdExe: false,
    })

    // Modern bun cmd-shim
    const bunShim = path.join(dir, 'buntool.cmd')
    await writeFile(
      bunShim,
      [
        '@ECHO off',
        'SETLOCAL',
        'SET dp0=%~dp0',
        'IF EXIST "%dp0%\\bun.exe" (',
        '  SET "_prog=%dp0%\\bun.exe"',
        ') ELSE (',
        '  SET "_prog=bun"',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ].join('\r\n'),
      'utf8',
    )
    expect(tryUnwrapWindowsCmdShim(bunShim, { env: { Path: dir }, platform: 'win32' })).toEqual({
      command: bunExe,
      prefixArgs: [codexScript],
    })

    // Legacy npm cmd-shim
    const legacyShim = path.join(dir, 'agy.cmd')
    await writeFile(
      legacyShim,
      [
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
        ') ELSE (',
        '  @SETLOCAL',
        '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
        '  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
        ')',
      ].join('\r\n'),
      'utf8',
    )
    expect(tryUnwrapWindowsCmdShim(legacyShim, { env: { Path: dir }, platform: 'win32' })).toEqual({
      command: nodeExe,
      prefixArgs: [codexScript],
    })

    // Simple sprawl-ctl.cmd style wrapper
    const ctlShim = path.join(dir, 'sprawl-ctl.cmd')
    await writeFile(ctlShim, `@echo off\r\n"${nodeExe}" "${codexScript}" %*\r\n`, 'utf8')
    expect(tryUnwrapWindowsCmdShim(ctlShim, { env: { Path: dir }, platform: 'win32' })).toEqual({
      command: nodeExe,
      prefixArgs: [codexScript],
    })
  })

  it('refuses to unwrap modern npm shims with non-node/non-bun _prog runtimes and falls back to cmd.exe', async () => {
    const dir = await makeTempDir('sprawl-win-non-node-shim-')
    const nodeExe = path.join(dir, 'node.exe')
    const scriptDir = path.join(dir, 'bin')
    await mkdir(scriptDir, { recursive: true })
    const pyScript = path.join(scriptDir, 'tool.py')
    const shScript = path.join(scriptDir, 'tool.sh')
    const denoScript = path.join(scriptDir, 'tool.ts')
    await writeFile(nodeExe, 'fake node exe', 'utf8')
    await writeFile(pyScript, 'print("hello")\n', 'utf8')
    await writeFile(shScript, 'echo hello\n', 'utf8')
    await writeFile(denoScript, 'console.log("hello")\n', 'utf8')

    const pyShim = path.join(dir, 'pytool.cmd')
    const shShim = path.join(dir, 'shtool.cmd')
    const denoShim = path.join(dir, 'denotool.cmd')
    const missingProgShim = path.join(dir, 'noprog.cmd')

    await writeFile(pyShim, makeModernShim('python', 'bin\\tool.py'), 'utf8')
    await writeFile(shShim, makeModernShim('sh', 'bin\\tool.sh'), 'utf8')
    await writeFile(denoShim, makeModernShim('deno', 'bin\\tool.ts'), 'utf8')
    await writeFile(
      missingProgShim,
      [
        '@ECHO off',
        'SETLOCAL',
        'SET dp0=%~dp0',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\bin\\tool.py" %*',
      ].join('\r\n'),
      'utf8',
    )

    // None of these may default to node.exe; all must return undefined and fall back to cmd.exe.
    expect(
      tryUnwrapWindowsCmdShim(pyShim, { env: { Path: dir }, platform: 'win32' }),
    ).toBeUndefined()
    expect(
      tryUnwrapWindowsCmdShim(shShim, { env: { Path: dir }, platform: 'win32' }),
    ).toBeUndefined()
    expect(
      tryUnwrapWindowsCmdShim(denoShim, { env: { Path: dir }, platform: 'win32' }),
    ).toBeUndefined()
    expect(
      tryUnwrapWindowsCmdShim(missingProgShim, { env: { Path: dir }, platform: 'win32' }),
    ).toBeUndefined()

    const pyPlan = buildSpawnPlan(
      {
        command: 'pytool',
        args: ['--query', 'a&b'],
        env: { Path: dir, ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      },
      { platform: 'win32' },
    )
    expect(pyPlan.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(pyPlan.usedCmdExe).toBe(true)
    expect(pyPlan.unwrappedFromBatch).toBe(false)
    expect(pyPlan.args).toEqual([
      '/d',
      '/s',
      '/c',
      buildWindowsCmdCommandLine(pyShim, ['--query', 'a&b']),
    ])
  })

  it('falls back to ComSpec cmd.exe /d /s /c for custom .cmd/.bat scripts and preserves direct .exe and POSIX plans', async () => {
    const dir = await makeTempDir('sprawl-win-custom-cmd-')
    const customCmd = path.join(dir, 'custom.cmd')
    const nativeExe = path.join(dir, 'agy.exe')
    // Custom SET env var prevents unwrapping so full batch logic executes under cmd.exe.
    await writeFile(customCmd, '@echo off\r\nSET CUSTOM_FLAG=1\r\necho %*\r\n', 'utf8')
    await writeFile(nativeExe, 'pe binary', 'utf8')

    const customPlan = buildSpawnPlan(
      {
        command: 'custom',
        args: ['--json', '{"a":"b&c"}'],
        env: {
          Path: dir,
          ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        },
      },
      { platform: 'win32' },
    )
    expect(customPlan.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(customPlan.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(customPlan.args[3]).toBe(
      buildWindowsCmdCommandLine(customCmd, ['--json', '{"a":"b&c"}']),
    )
    expect(customPlan.windowsVerbatimArguments).toBe(true)
    expect(customPlan.windowsHide).toBe(true)
    expect(customPlan.detached).toBe(false)
    expect(customPlan.usedCmdExe).toBe(true)
    expect(customPlan.unwrappedFromBatch).toBe(false)

    // Native .exe resolves via PATH+PATHEXT and spawns directly without cmd.exe.
    const exePlan = buildSpawnPlan(
      {
        command: 'agy',
        args: ['--version'],
        env: { Path: dir },
      },
      { platform: 'win32' },
    )
    expect(exePlan).toEqual({
      command: nativeExe,
      args: ['--version'],
      windowsVerbatimArguments: false,
      windowsHide: true,
      detached: false,
      unwrappedFromBatch: false,
      usedCmdExe: false,
    })

    // POSIX preserves exact direct detached spawn.
    const posixPlan = buildSpawnPlan(
      {
        command: 'codex',
        args: ['exec'],
        env: { PATH: dir },
      },
      { platform: 'darwin' },
    )
    expect(posixPlan).toEqual({
      command: 'codex',
      args: ['exec'],
      windowsVerbatimArguments: false,
      windowsHide: false,
      detached: true,
      unwrappedFromBatch: false,
      usedCmdExe: false,
    })
  })

  it('dispatches taskkill /pid <pid> /T /F with windowsHide and best-effort error handling on win32', async () => {
    class FakeTaskkillChild extends EventEmitter {
      kill(): boolean {
        return true
      }
    }

    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = []
    await runWindowsTaskkill(4242, {
      spawnFn: (command, args, options) => {
        calls.push({ command, args, options })
        const emitter = new FakeTaskkillChild()
        queueMicrotask(() => {
          emitter.emit('close', 0, null)
        })
        return emitter
      },
    })
    expect(calls).toEqual([
      {
        command: 'taskkill',
        args: ['/pid', '4242', '/T', '/F'],
        options: { stdio: 'ignore', windowsHide: true },
      },
    ])

    // Best-effort ignores ENOENT / spawn errors cleanly.
    await expect(
      runWindowsTaskkill(9999, {
        spawnFn: () => {
          const emitter = new FakeTaskkillChild()
          queueMicrotask(() => {
            emitter.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }))
          })
          return emitter
        },
      }),
    ).resolves.toBeUndefined()

    // stopWindowsProcessTree runs killTree before child.kill fallback.
    const order: string[] = []
    const fakeChild = {
      pid: 7777,
      kill: vi.fn((sig?: NodeJS.Signals | number) => {
        order.push(`child.kill:${String(sig)}`)
        return true
      }),
    }
    await stopWindowsProcessTree(fakeChild, 'SIGTERM', {
      killTree: async (pid) => {
        order.push(`taskkill:${String(pid)}`)
      },
      isRunning: () => true,
    })
    expect(order).toEqual(['taskkill:7777', 'child.kill:SIGTERM'])

    // If taskkill already terminated the process, redundant child.kill is skipped.
    const alreadyStoppedChild = {
      pid: 8888,
      kill: vi.fn(() => true),
    }
    await stopWindowsProcessTree(alreadyStoppedChild, 'SIGKILL', {
      killTree: async () => {},
      isRunning: () => false,
    })
    expect(alreadyStoppedChild.kill).not.toHaveBeenCalled()
  })
})
