import { describe, expect, it } from 'vitest'
import { formatCommandHelp } from './help'

describe('cli/help', () => {
  it('formats top-level help with sprawl update and SPRAWL_NO_AUTO_UPDATE', () => {
    const out = formatCommandHelp('sprawl', '0.33.0')
    expect(out).toContain('sprawl update [--check] [--json]')
    expect(out).toContain('SPRAWL_NO_AUTO_UPDATE=1')
  })

  it('formats command-specific help for update and doctor', () => {
    const updateHelp = formatCommandHelp('sprawl', '0.33.0', 'update')
    expect(updateHelp).toContain('sprawl update [--check] [--json]')
    expect(updateHelp).toContain('--check')
    expect(updateHelp).toContain('--json')
    expect(updateHelp).toContain('SPRAWL_NO_AUTO_UPDATE=1')

    const doctorHelp = formatCommandHelp('sprawl', '0.33.0', 'doctor')
    expect(doctorHelp).toContain('version/update status')
  })
})
