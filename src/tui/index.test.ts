import { describe, expect, it } from 'vitest'
import * as tui from './index'

describe('src/tui barrel exports', () => {
  it('exports core TUI, theme, components, VirtualTerminal, and headless APIs', () => {
    expect(typeof tui.ExposureRecordTui).toBe('function')
    expect(typeof tui.createExposureTheme).toBe('function')
    expect(typeof tui.HeadlessRenderer).toBe('function')
    expect(typeof tui.resolveHeadlessExitCode).toBe('function')
    expect(typeof tui.VirtualTerminal).toBe('function')
    expect(typeof tui.TopZoneStripComponent).toBe('function')
    expect(typeof tui.UrgencyBandComponent).toBe('function')
    expect(typeof tui.LineageTreePane).toBe('function')
    expect(typeof tui.InspectorPane).toBe('function')
    expect(typeof tui.ScoreTrajectoryStripComponent).toBe('function')
    expect(typeof tui.SteerDockComponent).toBe('function')
    expect(typeof tui.PruneConfirmBarComponent).toBe('function')
    expect(typeof tui.BottomActionRailComponent).toBe('function')
    expect(typeof tui.HumanGateOverlayComponent).toBe('function')
    expect(typeof tui.SettingsOverlayComponent).toBe('function')
    expect(typeof tui.ExposureLauncherTui).toBe('function')
    expect(typeof tui.RunConfiguratorPane).toBe('function')
    expect(typeof tui.ResumePickerPane).toBe('function')
  })
})
