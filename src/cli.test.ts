import { describe, expect, it } from 'vitest'
import { CLI_NAME, CLI_VERSION, formatHelp, main, runCli } from '@/cli'

describe('sprawl CLI', () => {
  it('prints version for --version and -v', () => {
    expect(runCli(['--version'])).toEqual({
      exitCode: 0,
      stdout: `${CLI_NAME} ${CLI_VERSION}\n`,
      stderr: '',
    })
    expect(runCli(['-v'])).toEqual({
      exitCode: 0,
      stdout: `${CLI_NAME} ${CLI_VERSION}\n`,
      stderr: '',
    })
  })

  it('prints help for --help, -h, and empty arguments', () => {
    const expected = {
      exitCode: 0,
      stdout: `${formatHelp()}\n`,
      stderr: '',
    }

    expect(runCli(['--help'])).toEqual(expected)
    expect(runCli(['-h'])).toEqual(expected)
    expect(runCli([])).toEqual(expected)
    expect(expected.stdout).toContain('Usage:')
    expect(expected.stdout).toContain('sprawl run')
  })

  it('returns exit code 1 and stderr guidance for unknown commands', () => {
    const result = runCli(['--unknown'])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Unknown command or option: --unknown')
    expect(result.stderr).toContain('sprawl --help')
  })

  it('writes output to provided streams in main()', () => {
    let stdout = ''
    let stderr = ''
    const io = {
      stdout: {
        write(chunk: string) {
          stdout += chunk
          return true
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk
          return true
        },
      },
    }

    expect(main(['--version'], io)).toBe(0)
    expect(stdout).toBe(`${CLI_NAME} ${CLI_VERSION}\n`)
    expect(stderr).toBe('')

    stdout = ''
    stderr = ''
    expect(main(['bogus'], io)).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('Unknown command or option: bogus')
  })
})
