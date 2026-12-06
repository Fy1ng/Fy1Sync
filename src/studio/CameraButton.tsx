/**
 * The streamer camera window, from the dock's right corner: frame it on the commentary
 * picture, then show, hide or size the window it floats in. Only there while the commentary plays.
 */

import { DEFAULT_CAMERA_WINDOW } from '../app/camera'
import type { CameraControls } from '../app/useCamera'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { clampWindow } from '../ui/CameraOverlay'
import type { StageInsets } from '../ui/floatingWindow'
import type { CameraUpscaleState } from '../ui/useCameraUpscale'
import { Icon, Popover, Range, Segmented, Switch, usePopover } from './kit'

export function CameraButton({
  camera,
  onFrame,
  upscale,
  stageRef,
  safeInsets,
}: {
  camera: CameraControls
  onFrame: () => void
  upscale?: CameraUpscaleState
  stageRef?: React.RefObject<HTMLElement | null>
  safeInsets?: StageInsets
}): React.ReactNode {
  const menu = usePopover()
  const session = useSession()
  const { settings } = useSessionSnapshot()
  if (!camera.available) return null
  const config = camera.config
  // Nothing framed yet: one press opens the framing sheet, with no menu in between.
  if (!config) {
    return (
      <button type="button" className="icon-btn" data-tour="dock-camera" onClick={onFrame} aria-label="框选主播摄像头" title="框选主播摄像头">
        <Icon name="user" />
      </button>
    )
  }

  const stageGeometry = () => {
    const stageNode = stageRef?.current
    const stage = { width: stageNode?.clientWidth ?? 0, height: stageNode?.clientHeight ?? 0 }
    const video = session.engine.element('commentary')
    const videoAspect = video?.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9
    const cropAspect = config.crop.h > 0 ? config.crop.w / config.crop.h : 16 / 9
    const insets = stageNode?.closest('.streams-stage[data-split]') ? undefined : safeInsets
    return { stage, screenAspect: cropAspect * videoAspect, insets }
  }

  const resizeFromMenu = (percent: number): void => {
    const { stage, screenAspect, insets } = stageGeometry()
    camera.setWindow(clampWindow({ ...config.window, width: percent / 100 }, stage, screenAspect, insets))
  }

  const resetPosition = (): void => {
    const { stage, screenAspect, insets } = stageGeometry()
    camera.setWindow(clampWindow(
      { ...config.window, x: DEFAULT_CAMERA_WINDOW.x, y: DEFAULT_CAMERA_WINDOW.y, width: DEFAULT_CAMERA_WINDOW.width },
      stage,
      screenAspect,
      insets,
    ), { animateReset: true })
    if (!config.enabled) camera.setEnabled(true)
  }

  return (
    <div className="camera-control" data-tour="dock-camera">
      <button type="button" className={`icon-btn ${config.enabled ? 'is-on' : ''}`.trim()} {...menu.trigger}
        aria-label="主播摄像头" title="主播摄像头">
        <Icon name="user" />
      </button>
      <Popover {...menu.popover} className="camera-menu" label="主播摄像头">
        <button type="button" className="menu-item" onClick={() => { menu.close(); camera.setEnabled(!config.enabled) }}>
          {config.enabled ? '隐藏摄像头小窗' : '显示摄像头小窗'}
        </button>
        <button type="button" className="menu-item" onClick={() => { menu.close(); onFrame() }}>重新框选</button>
        <button type="button" className="menu-item" onClick={() => { menu.close(); resetPosition() }}>重置小窗位置</button>
        <div className="camera-options">
          <Range label="小窗大小" value={Math.round(config.window.width * 100)} min={8} max={60} step={1} unit="%"
            onChange={resizeFromMenu} />
          <Switch label="摄像头置于弹幕上方" checked={!settings.danmaku.danmakuOverCamera}
            onChange={cameraOverDanmaku => session.updateDanmakuSettings({ danmakuOverCamera: !cameraOverDanmaku })} />
        </div>
        {upscale && <div className="camera-upscale">
          <span>小窗画质增强</span>
          {upscale.supported && <Segmented value={settings.cameraUpscale} label="小窗画质增强" options={[
            { value: 'off', label: '关' }, { value: 'performance', label: '省电' }, { value: 'quality', label: '画质' },
          ]} onChange={cameraUpscale => session.updateSettings({ cameraUpscale })} />}
          {upscale.sourceWidth > 0 && upscale.sourceHeight > 0 ? <>
            <small>源裁剪: {upscale.sourceWidth} x {upscale.sourceHeight} px</small>
            <small>输出物理: {upscale.outputWidth} x {upscale.outputHeight} px</small>
            <small>实际倍率: {upscale.scale.toFixed(2)}x{upscale.scale <= 1 ? ', 无需放大' : ''}</small>
          </> : <small>等待视频尺寸</small>}
          {upscale.mode === 'webgpu' && <>
            {upscale.effectiveTier === 'quality' && <small>实际画质: SPAN, 最高 30 fps</small>}
            {upscale.effectiveTier === 'performance' && <small>{settings.cameraUpscale === 'quality' ? '画质档当前走省电路径: FSR 1' : '实际省电: FSR 1'}</small>}
            {upscale.effectiveTier === 'off' && (
              <small>{upscale.passes?.includes('temporal') ? '仅时域清理, 不做超分' : '原生绘制, 不做超分'}</small>
            )}
            <small>按住小窗或聚焦后按住 O 看同帧原图, 松开恢复</small>
          </>}
          {upscale.reason === 'overload' && <small>{upscale.tier === 'off' ? '负载过高，已关闭增强' : '已切到省电'}</small>}
          {upscale.reason === 'span-unavailable' && <small>画质模型不可用，已切到省电</small>}
          {upscale.reason === 'low-power' && settings.cameraUpscale !== 'off' && <small>画中画低功耗时暂停增强</small>}
          {(upscale.reason === 'device-lost' || upscale.reason === 'render-error') && <small>已回退原画</small>}
          {upscale.reason === 'unsupported' && <small>{upscale.retry ? 'WebGPU 设备暂不可用，已回退原画' : '设备不支持 WebGPU, 保持原画'}</small>}
          {upscale.retry && <button type="button" className="menu-item" onClick={() => { menu.close(); upscale.retry?.() }}>重试画质增强</button>}
        </div>}
      </Popover>
    </div>
  )
}
