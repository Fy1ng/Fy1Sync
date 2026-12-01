/**
 * Windows DirectComposition and Multi-Plane Overlay (MPO) presentation compatibility.
 *
 * Fullscreen video playback in Chromium on Windows promotes `<video>` to a DirectComposition
 * hardware/software overlay plane and activates fullscreen letterboxing/Independent Flip paths.
 * When live overlays (scrolling danmaku, auto-hiding glass controls, PiP, camera canvas) sit
 * above the video, repeated overlay promote/demote cycles or DWM flip-mode transitions can
 * trigger persistent or periodic fullscreen flickering on Windows 10/11 (especially with VRR,
 * HDR, or discrete NVIDIA/AMD drivers).
 */

export type DirectCompositionMode = 'auto' | 'disabled'

export const WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH = 'disable-direct-composition'
export const WINDOWS_ENABLE_VIDEO_OVERLAYS_SWITCH = 'enable-direct-composition-video-overlays'

/**
 * Chromium GPU driver bug workarounds verified in the shipped Electron 44 / Chromium 152 binary.
 * These disable video MPO/software overlays and fullscreen letterbox optimization while keeping
 * D3D11 ANGLE GPU compositing, hardware video decoding, WebGL, WebGPU, and the DirectComposition
 * root swap chain intact.
 */
export const WINDOWS_VIDEO_OVERLAY_WORKAROUND_SWITCHES = [
  'disable_direct_composition_video_overlays',
  'disable_direct_composition_sw_video_overlays',
  'disable_direct_composition_letterbox_video_optimization',
] as const

export function isDirectCompositionMode(value: unknown): value is DirectCompositionMode {
  return value === 'auto' || value === 'disabled'
}

export interface CommandLineLike {
  hasSwitch(name: string): boolean
  getSwitchValue(name: string): string
  appendSwitch(name: string, value?: string): void
}

export interface WindowsPresentationOptions {
  platform: NodeJS.Platform
  hardwareAccelerationDisabled: boolean
  directComposition: DirectCompositionMode
}

export interface WindowsPresentationResult {
  appliedSwitches: string[]
  videoOverlaysDisabled: boolean
  directCompositionDisabled: boolean
}

/**
 * Applies Windows DirectComposition / MPO workarounds before `app` becomes ready.
 * Never touches non-Windows platforms or overrides explicit CLI flags.
 */
export function applyWindowsPresentationSwitches(
  commandLine: CommandLineLike,
  options: WindowsPresentationOptions,
): WindowsPresentationResult {
  if (options.platform !== 'win32' || options.hardwareAccelerationDisabled) {
    return { appliedSwitches: [], videoOverlaysDisabled: false, directCompositionDisabled: false }
  }

  const appliedSwitches: string[] = []
  if (commandLine.hasSwitch(WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH)) {
    return { appliedSwitches, videoOverlaysDisabled: true, directCompositionDisabled: true }
  }

  // Explicit CLI opt-in overrides persisted presentation compatibility settings for debugging.
  if (commandLine.hasSwitch(WINDOWS_ENABLE_VIDEO_OVERLAYS_SWITCH)) {
    return { appliedSwitches, videoOverlaysDisabled: false, directCompositionDisabled: false }
  }

  if (options.directComposition === 'disabled') {
    commandLine.appendSwitch(WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH)
    appliedSwitches.push(WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH)
    return { appliedSwitches, videoOverlaysDisabled: true, directCompositionDisabled: true }
  }

  for (const name of WINDOWS_VIDEO_OVERLAY_WORKAROUND_SWITCHES) {
    if (!commandLine.hasSwitch(name)) {
      commandLine.appendSwitch(name, '1')
      appliedSwitches.push(`${name}=1`)
    }
  }

  // Chromium treats `=0` on a GPU driver bug workaround switch as explicitly disabling the workaround.
  const videoOverlaysDisabled = commandLine.hasSwitch('disable_direct_composition_video_overlays')
    && commandLine.getSwitchValue('disable_direct_composition_video_overlays') !== '0'

  return {
    appliedSwitches,
    videoOverlaysDisabled,
    directCompositionDisabled: false,
  }
}
