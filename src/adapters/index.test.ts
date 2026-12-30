import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultDrivers, probeAvailableDrivers } from '@/adapters/index'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('adapters registry helpers', () => {
  it('registers default agy and pi drivers and probes their availability concurrently', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sprawl-idx-test-'))
    tempDirs.push(dir)

    const fakeAgy = path.join(dir, 'fake-agy')
    await writeFile(fakeAgy, `#!${process.execPath}\nconsole.log('1.6.6')\n`, 'utf8')
    await chmod(fakeAgy, 0o755)

    const drivers = createDefaultDrivers({
      agy: { command: fakeAgy },
      pi: { command: path.join(dir, 'missing-pi') },
    })

    expect([...drivers.keys()]).toEqual(['agy', 'pi'])

    const probed = await probeAvailableDrivers(drivers.values())
    expect(probed).toEqual([
      {
        kind: 'agy',
        result: { available: true, version: '1.6.6' },
      },
      {
        kind: 'pi',
        result: {
          available: false,
          reason: `Command "${path.join(dir, 'missing-pi')}" not found on PATH`,
        },
      },
    ])
  })
})
