import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { formatUpdateResult, handleUpdateCommand } from './command'

describe('updater/command', () => {
  it('supports --check in read-only mode with text and JSON output', async () => {
    const checkText = await handleUpdateCommand(
      { check: true, json: false },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'npm' },
        checkUpdateFn: async () => ({
          status: 'manual',
          latestVersion: '0.34.0',
          command: ['npm', 'install', '-g', 'sprawl@0.34.0'],
        }),
      },
    )
    expect(checkText.exitCode).toBe(0)
    expect(checkText.stdout).toContain('Update available: sprawl v0.34.0')
    expect(checkText.stdout).toContain('npm install -g sprawl@0.34.0')

    const checkJson = await handleUpdateCommand(
      { check: true, json: true },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'standalone', binaryPath: '/usr/local/bin/sprawl' },
        checkUpdateFn: async () => ({
          status: 'available',
          latestVersion: '0.34.0',
          asset: 'sprawl-darwin-arm64',
        }),
      },
    )
    expect(checkJson.exitCode).toBe(0)
    const parsed = z
      .object({ status: z.string(), latestVersion: z.string() })
      .parse(JSON.parse(checkJson.stdout))
    expect(parsed.status).toBe('available')
    expect(parsed.latestVersion).toBe('0.34.0')
  })

  it('formats all update execution statuses cleanly', () => {
    expect(
      formatUpdateResult(
        {
          status: 'current',
          channel: 'standalone',
          currentVersion: '0.33.0',
          latestVersion: '0.33.0',
        },
        { checkOnly: false },
      ),
    ).toContain('up to date')

    expect(
      formatUpdateResult(
        {
          status: 'updated',
          channel: 'standalone',
          currentVersion: '0.33.0',
          latestVersion: '0.34.0',
          stagedVersion: '0.34.0',
        },
        { checkOnly: false },
      ),
    ).toContain('Updated sprawl from v0.33.0 to v0.34.0')

    expect(
      formatUpdateResult(
        {
          status: 'deferred',
          channel: 'standalone',
          currentVersion: '0.33.0',
          latestVersion: '0.34.0',
          reason: 'Active runs in progress',
        },
        { checkOnly: false },
      ),
    ).toContain('deferred')

    expect(
      formatUpdateResult(
        { status: 'locked', channel: 'standalone', currentVersion: '0.33.0' },
        { checkOnly: false },
      ),
    ).toContain('already in progress'.replace('already', 'currently'))

    expect(
      formatUpdateResult(
        {
          status: 'skipped',
          channel: 'dev',
          currentVersion: '0.33.0',
          reason: 'Running from source',
        },
        { checkOnly: false },
      ),
    ).toContain('skipped')

    expect(
      formatUpdateResult(
        { status: 'error', channel: 'npm', currentVersion: '0.33.0', reason: 'timeout' },
        { checkOnly: false },
      ),
    ).toContain('timeout')
  })

  it('returns exitCode 1 and stderr on error in text mode', async () => {
    const res = await handleUpdateCommand(
      { check: true, json: false },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'npm' },
        checkUpdateFn: async () => {
          throw new Error('registry offline')
        },
      },
    )
    expect(res.exitCode).toBe(1)
    expect(res.stderr).toContain('registry offline')
  })

  it('prints manual_required guidance for unknown channels in explicit mode', async () => {
    const res = await handleUpdateCommand(
      { check: false, json: false },
      {
        currentVersion: '0.33.0',
        channelInfo: { channel: 'unknown', reason: 'Managed by Homebrew' },
      },
    )
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('Manual update required')
    expect(res.stdout).toContain('Managed by Homebrew')
  })
})
