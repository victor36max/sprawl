import { describe, expect, it } from 'vitest'
import { VirtualTerminal } from './virtual-terminal'

describe('VirtualTerminal', () => {
  it('forwards input and resize callbacks and records terminal writes', async () => {
    const term = new VirtualTerminal({ columns: 90, rows: 24 })
    const received: string[] = []
    let resizeCount = 0

    term.start(
      (data) => received.push(data),
      () => {
        resizeCount += 1
      },
    )
    expect(term.isStarted).toBe(true)

    term.sendInput('j')
    term.resize(60, 20)
    expect(received).toEqual(['j'])
    expect(resizeCount).toBe(1)
    expect(term.columns).toBe(60)
    expect(term.rows).toBe(20)

    term.setTitle('sprawl · 8f3a')
    term.setProgress(true)
    term.setKittyProtocolActive(true)
    term.setProgramStatus({ state: 'working', app: 'sprawl', message: 'running' })
    term.hideCursor()
    term.showCursor()
    term.moveBy(2)
    term.moveBy(-1)
    term.clearLine()
    term.clearFromCursor()
    term.clearScreen()
    term.restoreOnExit('before', 'after')
    await term.drainInput()

    expect(term.title).toBe('sprawl · 8f3a')
    expect(term.progressActive).toBe(true)
    expect(term.kittyProtocolActive).toBe(true)
    expect(term.cursorVisible).toBe(true)
    expect(term.getCombinedOutput()).toContain('before')
    expect(term.getCombinedOutput()).toContain('after')

    term.clearWrites()
    expect(term.writes).toEqual([])

    term.stop()
    expect(term.isStarted).toBe(false)
    term.sendInput('k')
    expect(received).toEqual(['j'])
  })
})
