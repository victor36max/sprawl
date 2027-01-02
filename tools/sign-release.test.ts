import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyUpdate } from 'cli-ota'
import { afterEach, describe, expect, it } from 'vitest'

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const signerScript = path.join(currentDir, 'sign-release.mjs')

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sprawl-sign-release-test-'))
  tempDirs.push(dir)
  return dir
}

function runSigner(cwd: string, args: readonly string[], stdinPem: string) {
  return spawnSync(process.execPath, [signerScript, ...args], {
    cwd,
    input: stdinPem,
    encoding: 'utf8',
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('tools/sign-release.mjs', () => {
  it('generates a valid 64-byte cli-ota/v1 Ed25519 signature, refuses to overwrite existing .sig, and verifies with cli-ota applyUpdate', async () => {
    const dir = makeTempDir()
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' })

    const assetName = `sprawl-${process.platform}-${process.arch}`
    const newBinary = Buffer.from('#!/bin/sh\necho "sprawl 0.35.0"\n', 'utf8')
    const sha = createHash('sha256').update(newBinary).digest('hex')
    const manifestBytes = Buffer.from(`${sha}  ${assetName}\n`, 'utf8')
    writeFileSync(path.join(dir, 'SHA256SUMS.txt'), manifestBytes)

    // 1. Sign manifest
    const res = runSigner(dir, ['victor36max/sprawl', 'v0.35.0'], privateKeyPem)
    expect(res.status).toBe(0)
    expect(res.stderr).toBe('')

    const sigPath = path.join(dir, 'SHA256SUMS.txt.sig')
    const sigBytes = readFileSync(sigPath)
    expect(sigBytes.length).toBe(64)

    // 2. Verify exact cli-ota/v1 wire format (and reject wrong repo, tag, or modified manifest)
    const exactPayload = Buffer.concat([
      Buffer.from('cli-ota/v1\nvictor36max/sprawl\nv0.35.0\n'),
      manifestBytes,
    ])
    expect(verify(null, exactPayload, publicKey, sigBytes)).toBe(true)

    const wrongTagPayload = Buffer.concat([
      Buffer.from('cli-ota/v1\nvictor36max/sprawl\nv0.35.1\n'),
      manifestBytes,
    ])
    expect(verify(null, wrongTagPayload, publicKey, sigBytes)).toBe(false)

    const wrongRepoPayload = Buffer.concat([
      Buffer.from('cli-ota/v1\nother/sprawl\nv0.35.0\n'),
      manifestBytes,
    ])
    expect(verify(null, wrongRepoPayload, publicKey, sigBytes)).toBe(false)

    // 3. Refuses to overwrite existing SHA256SUMS.txt.sig
    const overwriteRes = runSigner(dir, ['victor36max/sprawl', 'v0.35.0'], privateKeyPem)
    expect(overwriteRes.status).not.toBe(0)
    expect(readFileSync(sigPath).equals(sigBytes)).toBe(true)

    // 4. End-to-end verification against real cli-ota@0.2.0 applyUpdate on POSIX
    if (process.platform !== 'win32') {
      const binDir = makeTempDir()
      const binPath = path.join(binDir, 'sprawl')
      writeFileSync(binPath, '#!/bin/sh\necho "sprawl 0.34.3"\n', 'utf8')
      chmodSync(binPath, 0o755)

      const applied = await applyUpdate({
        repo: 'victor36max/sprawl',
        packageName: 'sprawl',
        binaryName: 'sprawl',
        currentVersion: '0.34.3',
        channel: 'standalone',
        binaryPath: binPath,
        publicKey: publicKeyPem,
        verifyArgs: ['--version'],
        canApply: () => true,
        fetchImpl: async (input: string | URL | Request): Promise<Response> => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (url === 'https://github.com/victor36max/sprawl/releases/latest') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://github.com/victor36max/sprawl/releases/tag/v0.35.0' },
            })
          }
          if (url.endsWith('/SHA256SUMS.txt')) {
            return new Response(new Uint8Array(manifestBytes), { status: 200 })
          }
          if (url.endsWith('/SHA256SUMS.txt.sig')) {
            return new Response(new Uint8Array(sigBytes), { status: 200 })
          }
          if (url.endsWith(`/${assetName}`)) {
            return new Response(new Uint8Array(newBinary), { status: 200 })
          }
          return new Response('not found', { status: 404 })
        },
      })

      expect(applied).toMatchObject({
        status: 'updated',
        latestVersion: '0.35.0',
        asset: assetName,
      })
      expect(readFileSync(binPath, 'utf8')).toBe(newBinary.toString('utf8'))
    }
  })

  it('rejects invalid CLI arguments, empty manifests, invalid PEM, and non-Ed25519 keys', () => {
    const dir = makeTempDir()
    const { privateKey: edKey } = generateKeyPairSync('ed25519')
    const edPem = edKey.export({ type: 'pkcs8', format: 'pem' })
    const { privateKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const ecPem = ecKey.export({ type: 'pkcs8', format: 'pem' })

    writeFileSync(path.join(dir, 'SHA256SUMS.txt'), `${'a'.repeat(64)}  sprawl-linux-x64\n`, 'utf8')

    // Bad arguments
    expect(runSigner(dir, ['victor36max/sprawl'], edPem).status).toBe(1)
    expect(runSigner(dir, ['invalid-repo', 'v1.0.0'], edPem).status).toBe(1)
    expect(runSigner(dir, ['victor36max/sprawl', '1.0.0'], edPem).status).toBe(1)
    expect(runSigner(dir, ['victor36max/sprawl', 'v1.0.0-beta.1'], edPem).status).toBe(1)

    // Invalid PEM and non-Ed25519 key
    const badPemRes = runSigner(dir, ['victor36max/sprawl', 'v1.0.0'], 'not-a-pem')
    expect(badPemRes.status).not.toBe(0)
    expect(badPemRes.stderr).toContain('unencrypted private key')

    const ecRes = runSigner(dir, ['victor36max/sprawl', 'v1.0.0'], ecPem)
    expect(ecRes.status).not.toBe(0)
    expect(ecRes.stderr).toContain('Ed25519')

    // Empty manifest
    const emptyDir = makeTempDir()
    writeFileSync(path.join(emptyDir, 'SHA256SUMS.txt'), '', 'utf8')
    const emptyRes = runSigner(emptyDir, ['victor36max/sprawl', 'v1.0.0'], edPem)
    expect(emptyRes.status).not.toBe(0)
    expect(emptyRes.stderr).toContain('SHA256SUMS.txt')
  })
})
