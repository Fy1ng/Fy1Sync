import { describe, expect, it } from 'vitest'
import {
  applyWindowsPresentationSwitches,
  isDirectCompositionMode,
  WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH,
  WINDOWS_ENABLE_VIDEO_OVERLAYS_SWITCH,
  WINDOWS_VIDEO_OVERLAY_WORKAROUND_SWITCHES,
  type CommandLineLike,
} from './windowsPresentation'

function fakeCommandLine(initial: Record<string, string | undefined> = {}): CommandLineLike & { switches: Map<string, string> } {
  const switches = new Map<string, string>()
  for (const [name, value] of Object.entries(initial)) switches.set(name, value ?? '')
  return {
    switches,
    hasSwitch: name => switches.has(name),
    getSwitchValue: name => switches.get(name) ?? '',
    appendSwitch: (name, value = '') => { switches.set(name, value) },
  }
}

describe('Windows DirectComposition and MPO presentation workarounds', () => {
  it('validates direct composition preference values strictly', () => {
    expect(isDirectCompositionMode('auto')).toBe(true)
    expect(isDirectCompositionMode('disabled')).toBe(true)
    for (const invalid of [undefined, null, true, '', 'enabled', 'software']) {
      expect(isDirectCompositionMode(invalid)).toBe(false)
    }
  })

  it('disables DirectComposition video overlays by default on Windows without disabling GPU acceleration', () => {
    const cli = fakeCommandLine()
    const result = applyWindowsPresentationSwitches(cli, {
      platform: 'win32',
      hardwareAccelerationDisabled: false,
      directComposition: 'auto',
    })
    expect(result).toEqual({
      appliedSwitches: WINDOWS_VIDEO_OVERLAY_WORKAROUND_SWITCHES.map(name => `${name}=1`),
      videoOverlaysDisabled: true,
      directCompositionDisabled: false,
    })
    for (const name of WINDOWS_VIDEO_OVERLAY_WORKAROUND_SWITCHES) {
      expect(cli.switches.get(name)).toBe('1')
    }
    expect(cli.hasSwitch(WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH)).toBe(false)
  })

  it('disables DirectComposition completely when fullscreen compatibility mode is enabled on Windows', () => {
    const cli = fakeCommandLine()
    const result = applyWindowsPresentationSwitches(cli, {
      platform: 'win32',
      hardwareAccelerationDisabled: false,
      directComposition: 'disabled',
    })
    expect(result).toEqual({
      appliedSwitches: [WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH],
      videoOverlaysDisabled: true,
      directCompositionDisabled: true,
    })
    expect(cli.hasSwitch(WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH)).toBe(true)
    for (const name of WINDOWS_VIDEO_OVERLAY_WORKAROUND_SWITCHES) {
      expect(cli.hasSwitch(name)).toBe(false)
    }
  })

  it('respects explicit command-line overrides for DirectComposition and video overlays', () => {
    const cliDisabled = fakeCommandLine({ [WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH]: '' })
    expect(applyWindowsPresentationSwitches(cliDisabled, {
      platform: 'win32',
      hardwareAccelerationDisabled: false,
      directComposition: 'auto',
    })).toEqual({
      appliedSwitches: [],
      videoOverlaysDisabled: true,
      directCompositionDisabled: true,
    })

    // Explicit --enable-direct-composition-video-overlays takes precedence even over persisted disabled mode.
    const cliOptIn = fakeCommandLine({ [WINDOWS_ENABLE_VIDEO_OVERLAYS_SWITCH]: '' })
    expect(applyWindowsPresentationSwitches(cliOptIn, {
      platform: 'win32',
      hardwareAccelerationDisabled: false,
      directComposition: 'disabled',
    })).toEqual({
      appliedSwitches: [],
      videoOverlaysDisabled: false,
      directCompositionDisabled: false,
    })
    expect(cliOptIn.hasSwitch(WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH)).toBe(false)

    // Explicit `=0` reverts the Chromium GPU workaround and must be reported accurately.
    const cliPartial = fakeCommandLine({ disable_direct_composition_video_overlays: '0' })
    const partialResult = applyWindowsPresentationSwitches(cliPartial, {
      platform: 'win32',
      hardwareAccelerationDisabled: false,
      directComposition: 'auto',
    })
    expect(cliPartial.switches.get('disable_direct_composition_video_overlays')).toBe('0')
    expect(partialResult).toEqual({
      appliedSwitches: [
        'disable_direct_composition_sw_video_overlays=1',
        'disable_direct_composition_letterbox_video_optimization=1',
      ],
      videoOverlaysDisabled: false,
      directCompositionDisabled: false,
    })
  })

  it('does not apply Windows presentation switches on non-Windows platforms or when GPU is already disabled', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const cli = fakeCommandLine()
      expect(applyWindowsPresentationSwitches(cli, {
        platform,
        hardwareAccelerationDisabled: false,
        directComposition: 'disabled',
      })).toEqual({
        appliedSwitches: [],
        videoOverlaysDisabled: false,
        directCompositionDisabled: false,
      })
      expect(cli.switches.size).toBe(0)
    }

    const gpuOff = fakeCommandLine()
    expect(applyWindowsPresentationSwitches(gpuOff, {
      platform: 'win32',
      hardwareAccelerationDisabled: true,
      directComposition: 'disabled',
    })).toEqual({
      appliedSwitches: [],
      videoOverlaysDisabled: false,
      directCompositionDisabled: false,
    })
    expect(gpuOff.switches.size).toBe(0)
  })
})
