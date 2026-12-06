import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CAMERA_WINDOW } from '../app/camera'
import type { CameraControls } from '../app/useCamera'
import { INITIAL_UPSCALE_STATE, type CameraUpscaleState } from '../ui/useCameraUpscale'
import { CameraButton } from './CameraButton'

const context = vi.hoisted(() => ({ updateSettings: vi.fn(), updateDanmakuSettings: vi.fn() }))
vi.mock('../media/upscale/renderer', () => ({ CameraUpscaler: {}, probeWebGpu: vi.fn() }))
vi.mock('../app/SessionContext', () => ({
  useSession: () => ({
    updateSettings: context.updateSettings,
    updateDanmakuSettings: context.updateDanmakuSettings,
    engine: { element: () => null },
  }),
  useSessionSnapshot: () => ({ settings: { cameraUpscale: 'quality', danmaku: { danmakuOverCamera: true } } }),
}))

const camera = {
  available: true,
  config: { enabled: true, window: DEFAULT_CAMERA_WINDOW, crop: { x: 0, y: 0, w: 0.1, h: 0.1 } },
  setEnabled: vi.fn(),
  setWindow: vi.fn(),
} as unknown as CameraControls

const base: CameraUpscaleState = {
  ...INITIAL_UPSCALE_STATE,
  supported: true,
  mode: 'webgpu',
  tier: 'quality',
  reason: 'active',
  sourceWidth: 226,
  sourceHeight: 128,
  outputWidth: 270,
  outputHeight: 152,
  scale: 270 / 226,
  effectiveTier: 'performance',
  passes: ['crop', 'temporal', 'easu', 'rcas'],
}

function open(state: CameraUpscaleState) {
  render(<CameraButton camera={camera} onFrame={vi.fn()} upscale={state} />)
  fireEvent.click(screen.getByRole('button', { name: '主播摄像头' }))
}

beforeEach(() => context.updateSettings.mockReset())
afterEach(cleanup)

describe('camera upscale menu', () => {
  it('keeps upscale controls concise without technical geometry or compare details', () => {
    open(base)
    expect(screen.getByRole('button', { name: '重置小窗位置' })).toBeVisible()
    expect(screen.queryByText(/源裁剪:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/输出物理:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/实际倍率:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/FSR 1|SPAN/)).not.toBeInTheDocument()
    expect(screen.queryByText(/同帧原图|按住 O/)).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '画质' })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: '省电' }))
    expect(context.updateSettings).toHaveBeenCalledWith({ cameraUpscale: 'performance' })
    const layerSwitch = screen.getByRole('switch', { name: '摄像头置于弹幕上方' })
    expect(layerSwitch).not.toBeChecked()
    fireEvent.click(layerSwitch)
    expect(context.updateDanmakuSettings).toHaveBeenCalledWith({ danmakuOverCamera: false })
  })

  it('shows fallback reasons and retry action when GPU or model is unavailable', () => {
    open({ ...base, scale: 1, effectiveTier: 'off', passes: ['crop', 'temporal', 'bilinear'] })
    expect(screen.queryByText(/无需放大|仅时域清理|原生绘制/)).not.toBeInTheDocument()
    cleanup()
    open({ ...base, supported: false, mode: '2d', tier: 'off', effectiveTier: 'off', reason: 'unsupported' })
    expect(screen.queryByText(/源裁剪:/)).not.toBeInTheDocument()
    expect(screen.queryByRole('radiogroup', { name: '小窗画质增强' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试画质增强' })).not.toBeInTheDocument()
    expect(screen.getByText('设备不支持 WebGPU, 保持原画')).toBeVisible()
    cleanup()
    const retry = vi.fn()
    open({ ...base, supported: false, mode: '2d', tier: 'off', effectiveTier: 'off', reason: 'unsupported', retry })
    expect(screen.queryByRole('radiogroup', { name: '小窗画质增强' })).not.toBeInTheDocument()
    expect(screen.getByText('WebGPU 设备暂不可用，已回退原画')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '重试画质增强' }))
    expect(retry).toHaveBeenCalledTimes(1)
    cleanup()
    open({ ...base, tier: 'performance', effectiveTier: 'performance', reason: 'span-unavailable' })
    expect(screen.getByText('画质模型不可用，已切到省电')).toBeVisible()
  })
})
