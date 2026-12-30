import { describe, expect, it } from 'vitest'
import { CTL_NAME, CTL_VERSION, formatCtlHelp, main, runCtl } from '@/cli/ctl-core'

describe('ctl-core', () => {
  it('exposes side-effect-free ctl library helpers safe to bundle into cli.js', async () => {
    expect(formatCtlHelp()).toContain(`${CTL_NAME} ${CTL_VERSION}`)

    const version = await runCtl(['--version'])
    expect(version).toEqual({
      exitCode: 0,
      stdout: `${CTL_NAME} ${CTL_VERSION}\n`,
      stderr: '',
    })

    let stdout = ''
    let stderr = ''
    const code = await main(['--help'], {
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
    })
    expect(code).toBe(0)
    expect(stdout).toContain('post-message')
    expect(stderr).toBe('')
  })
})
