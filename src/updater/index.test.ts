import { describe, expect, it } from 'vitest'
import * as updater from './index'

describe('updater/index barrel exports', () => {
  it('re-exports core updater functions and constants', () => {
    expect(updater.SPRAWL_OTA_PRODUCT.repo).toBe('victor36max/sprawl')
    expect(updater.UPDATE_CHECK_INTERVAL_MS).toBe(4 * 60 * 60 * 1000)
    expect(updater.TUI_UPDATE_POLL_INTERVAL_MS).toBe(30 * 60 * 1000)
    expect(typeof updater.detectInstallChannel).toBe('function')
    expect(typeof updater.executeUpdateOperation).toBe('function')
    expect(typeof updater.handleUpdateCommand).toBe('function')
    expect(typeof updater.resolvePassiveUpdateNotice).toBe('function')
    expect(typeof updater.createTuiUpdatePoller).toBe('function')
    expect(typeof updater.relaunchUpdatedExecutable).toBe('function')
  })
})
