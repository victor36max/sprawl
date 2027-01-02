import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCommand, withInterrupts } from './demo/process.mjs'

if (process.platform === 'win32') throw new Error('Demo capture requires macOS or Linux')
const cwd = join(import.meta.dirname, '../node_modules/.sprawl-capture')
mkdirSync(cwd, { recursive: true })
// Without a local manifest Bun walks up to the CLI's package.json.
const manifest = join(cwd, 'package.json')
if (!existsSync(manifest)) writeFileSync(manifest, '{"private":true}\n', { flag: 'wx' })

await withInterrupts(async (signal) => {
  await runCommand(
    [
      process.execPath,
      'install',
      '--ignore-scripts',
      '--exact',
      '@xterm/xterm@6.0.0',
      'playwright-core@1.66.1',
      '@fontsource/jetbrains-mono@6.0.3',
    ],
    { cwd, signal },
  )
})
console.log('Demo packages installed. Use bun run demo --list to see the scenarios.')
