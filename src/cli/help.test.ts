import { describe, expect, it } from 'vitest'
import { formatCommandHelp } from './help'

describe('cli/help', () => {
  it('formats a compact TUI-first top-level help and hides internal plumbing and run flags', () => {
    const out = formatCommandHelp('sprawl', '0.35.0')
    const lines = out.split('\n')
    expect(lines.length).toBeGreaterThanOrEqual(11)
    expect(lines.length).toBeLessThanOrEqual(16)
    expect(out).toContain(
      'sprawl 0.35.0 — pit rival coding CLIs against hard problems in one terminal',
    )
    expect(out).toContain('sprawl "<prompt>"')
    expect(out).toContain('sprawl doctor [--json]')
    expect(out).toContain('sprawl update [--check]')
    expect(out).toContain('Scripting & automation: sprawl run "<prompt>" --headless --output ./out')
    expect(out).toContain('SPRAWL_NO_AUTO_UPDATE=1')

    expect(out).not.toContain('sprawl ctl')
    expect(out).not.toContain('sprawl status')
    expect(out).not.toContain('sprawl inspect')
    expect(out).not.toContain('sprawl resume')
    expect(out).not.toContain('follow-up')
    expect(out).not.toContain('--add-agents')
    expect(out).not.toContain('--max-branch')
    expect(out).not.toContain('--pool')
  })

  it('formats complete command-specific help for run, resume, status, inspect, doctor, update, and ctl', () => {
    const runHelp = formatCommandHelp('sprawl', '0.35.0', 'run')
    expect(runHelp).toContain('sprawl run "<problem prompt>" [options]')
    expect(runHelp).toContain('sprawl "<problem prompt>" [options]')
    expect(runHelp).toContain('--max-branch')
    expect(runHelp).toContain('--headless')
    expect(runHelp).not.toContain('--add-agents')

    const resumeHelp = formatCommandHelp('sprawl', '0.35.0', 'resume')
    expect(resumeHelp).toContain('sprawl resume <run-id> [options]')
    expect(resumeHelp).toContain('--follow-up <prompt>')
    expect(resumeHelp).not.toContain('--add-agents')

    const statusHelp = formatCommandHelp('sprawl', '0.35.0', 'status')
    expect(statusHelp).toContain('sprawl status [run-id] [--json]')

    const inspectHelp = formatCommandHelp('sprawl', '0.35.0', 'inspect')
    expect(inspectHelp).toContain('sprawl inspect <run-id>')
    expect(inspectHelp).toContain('--channel <name>')

    const updateHelp = formatCommandHelp('sprawl', '0.35.0', 'update')
    expect(updateHelp).toContain('sprawl update [--check] [--json]')
    expect(updateHelp).toContain('--check')
    expect(updateHelp).toContain('--json')
    expect(updateHelp).toContain('SPRAWL_NO_AUTO_UPDATE=1')

    const doctorHelp = formatCommandHelp('sprawl', '0.35.0', 'doctor')
    expect(doctorHelp).toContain('version/update status')

    const ctlHelp = formatCommandHelp('sprawl', '0.35.0', 'ctl')
    expect(ctlHelp).toContain('sprawl ctl')
  })
})
