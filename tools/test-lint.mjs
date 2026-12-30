// Exercise the actual oxlint CLI, config, JS plugin loader, type-aware TS rules,
// sibling-test gate, and 1,200-line per-source-file gate together.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'

const dir = mkdtempSync('src/lint-contract-')
const source = `${dir}/example.ts`
const siblingTest = `${dir}/example.test.ts`

function check(exe, args, expected) {
  const { status, stdout, stderr } = spawnSync(exe, args, { encoding: 'utf8' })
  const output = stdout + stderr
  if (expected) {
    assert.equal(status, 1, output)
    assert.match(output, expected)
  } else {
    assert.equal(status, 0, output)
  }
}

function lintFile(target, code, expected) {
  writeFileSync(target, code)
  check('bunx', ['oxlint', '--type-aware', '--deny-warnings', target], expected)
}

function buildLines(totalLines, exportName) {
  return `${'// filler line\n'.repeat(totalLines - 1)}export const ${exportName} = ${String(totalLines)}\n`
}

try {
  const good = 'export const answer = (n: number): number => n + 1\n'

  // 1. Missing sibling test must fail
  lintFile(source, good, /sibling-test/)

  // 2. Adding sibling test makes compliant source pass
  writeFileSync(siblingTest, 'export {}\n')
  lintFile(source, good)

  // 3. Type-aware rules must catch floating promises, explicit any, and await-thenable
  lintFile(source, 'async function save() { return 1 }\nsave()\n', /no-floating-promises/)
  lintFile(source, 'export const bad = (value: any): unknown => value\n', /no-explicit-any/)
  lintFile(source, 'export async function badAwait() { await 1 }\n', /await-thenable/)

  // 4. 1,200-line gate: 1,200 lines passes, 1,201 lines fails
  lintFile(source, buildLines(1200, 'atLimit'))
  lintFile(source, buildLines(1201, 'overLimit'), /max-file-lines/)

  // 5. Test files are exempt from the 1,200-line source-file gate
  lintFile(siblingTest, buildLines(1201, 'longTestFixture'))

  console.log(
    'Lint contract passed: sibling-test, type-aware rules, 1,200-line source gate, and compliant controls.',
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
