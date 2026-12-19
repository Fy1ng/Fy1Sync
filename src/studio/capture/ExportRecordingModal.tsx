/**
 * Export preview modal for cache-backed recordings:
 * - Scrubbable timeline backed by on-demand FFmpeg preview frames.
 * - Interactive draggable and corner-resizable cropped camera overlay sharing the
 *   exact pixel geometry (`computeCameraOverlayPixels`) used during FFmpeg compositing.
 * - Per-export quality/resolution/fps overrides with automatic lossless stream-copy
 *   disclosure when camera overlay is off and source dimensions/fps are kept.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import type { CacheExportResult, CacheRecordingJobView, PreviewFramesResponse } from '../../../electron/recordingManager'
import {
  computeCameraOverlayPixels,
  computeCropDisplayAspect,
  computeOutputDimensions,
  computeSafeCropPixels,
  normalizeRecordingCameraLayout,
  snapCameraLayoutToCorner,
  type CameraCornerPreset,
  type RecordingCameraLayout,
  type RecordingFpsPreset,
  type RecordingPreferences,
  type RecordingQualityPreset,
  type RecordingResolutionPreset,
} from '../../core/recordingLayout'
import { displayError, errorMessage } from '../../core/errorDetails'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { Range, Segmented, Sheet, Switch } from '../kit'

interface Props {
  job: CacheRecordingJobView
  preferences: RecordingPreferences
  onClose: () => void
  onSaved: (result: CacheExportResult) => void
  onDiscarded: () => void
}

type DragMode = 'move' | 'nw' | 'ne' | 'sw' | 'se'

const RESOLUTION_OPTIONS: { value: RecordingResolutionPreset; label: string }[] = [
  { value: 'source', label: '跟随原画' },
  { value: '1080p', label: '1080p' },
  { value: '720p', label: '720p' },
]

const FPS_OPTIONS: { value: RecordingFpsPreset; label: string }[] = [
  { value: 'source', label: '跟随原画' },
  { value: '60', label: '60 帧' },
  { value: '30', label: '30 帧' },
]

const QUALITY_OPTIONS: { value: RecordingQualityPreset; label: string }[] = [
  { value: 'high', label: '高画质' },
  { value: 'balanced', label: '均衡' },
  { value: 'compact', label: '省空间' },
]

const CORNER_OPTIONS: { corner: CameraCornerPreset; label: string }[] = [
  { corner: 'top-left', label: '左上' },
  { corner: 'top-right', label: '右上' },
  { corner: 'bottom-left', label: '左下' },
  { corner: 'bottom-right', label: '右下' },
]

const MP4_COPY_CODECS = new Set(['h264', 'hevc', 'vp9', 'av1'])

function formatClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function drawRgbaToCanvas(canvas: HTMLCanvasElement | null, frame: { width: number; height: number; rgba: Uint8Array } | null): void {
  if (!canvas || !frame || frame.width < 2 || frame.height < 2) return
  if (canvas.width !== frame.width) canvas.width = frame.width
  if (canvas.height !== frame.height) canvas.height = frame.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const pixels = new Uint8ClampedArray(frame.rgba.byteLength)
  pixels.set(frame.rgba)
  ctx.putImageData(new ImageData(pixels, frame.width, frame.height), 0, 0)
}

export function ExportRecordingModal({ job, preferences, onClose, onSaved, onDiscarded }: Props): React.ReactNode {
  const [resolution, setResolution] = useState<RecordingResolutionPreset>(preferences.resolution)
  const [fps, setFps] = useState<RecordingFpsPreset>(preferences.fps)
  const [quality, setQuality] = useState<RecordingQualityPreset>(preferences.quality)
  const [camera, setCamera] = useState<RecordingCameraLayout>(() =>
    normalizeRecordingCameraLayout(job.defaultCameraLayout, job.defaultCameraLayout.enabled && job.cameraAvailable),
  )
  const [scrubSeconds, setScrubSeconds] = useState<number>(() => Math.min(1, Math.max(0, job.durationSeconds * 0.25)))
  const [preview, setPreview] = useState<PreviewFramesResponse | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [error, setError, errorDetail] = useErrorState('')

  const stageRef = useRef<HTMLDivElement | null>(null)
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const camCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const dragRef = useRef<{
    mode: DragMode
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    originW: number
    originH: number
    stageW: number
    stageH: number
    aspect: number
  } | null>(null)
  const previewReqRef = useRef(0)

  const srcW = job.videoProbe?.width && job.videoProbe.width > 0 ? job.videoProbe.width : 1920
  const srcH = job.videoProbe?.height && job.videoProbe.height > 0 ? job.videoProbe.height : 1080
  const camSrcW = job.commentaryProbe?.width && job.commentaryProbe.width > 0 ? job.commentaryProbe.width : 1920
  const camSrcH = job.commentaryProbe?.height && job.commentaryProbe.height > 0 ? job.commentaryProbe.height : 1080
  const camSar = job.commentaryProbe?.sar && job.commentaryProbe.sar > 0 ? job.commentaryProbe.sar : 1

  const cameraEffective = job.cameraAvailable && camera.enabled && job.cameraCrop !== null
  const isLossless = !cameraEffective
    && resolution === 'source'
    && fps === 'source'
    && Boolean(job.videoProbe?.codec && MP4_COPY_CODECS.has(job.videoProbe.codec.toLowerCase()))

  const outDims = useMemo(
    () => computeOutputDimensions(srcW, srcH, isLossless ? 'source' : resolution),
    [srcW, srcH, isLossless, resolution],
  )

  const overlayPixels = useMemo(() => {
    if (!job.cameraAvailable || !job.cameraCrop) return null
    return computeCameraOverlayPixels({
      outputWidth: outDims.width,
      outputHeight: outDims.height,
      commentaryWidth: camSrcW,
      commentaryHeight: camSrcH,
      commentarySar: camSar,
      crop: job.cameraCrop,
      layout: camera,
    })
  }, [job.cameraAvailable, job.cameraCrop, outDims.width, outDims.height, camSrcW, camSrcH, camSar, camera])

  const cropAspect = useMemo(() => {
    if (!job.cameraCrop) return 16 / 9
    const px = computeSafeCropPixels(job.cameraCrop, camSrcW, camSrcH)
    return px ? computeCropDisplayAspect(px, camSar) : 16 / 9
  }, [job.cameraCrop, camSrcW, camSrcH, camSar])

  const fetchPreview = useCallback(async (seconds: number): Promise<void> => {
    if (job.phase !== 'ready') return
    const reqId = ++previewReqRef.current
    setLoadingPreview(true)
    try {
      const res = await apiClient.feature('getRecordingPreviewFrames', { id: job.id, timeSeconds: seconds })
      if (reqId !== previewReqRef.current) return
      if (res.ok) {
        setPreview(res.value)
        setError('')
      } else {
        setError(res)
      }
    } catch (caught) {
      if (reqId === previewReqRef.current) setError(displayError(caught, '读取预览画面失败'))
    } finally {
      if (reqId === previewReqRef.current) setLoadingPreview(false)
    }
  }, [job.id, job.phase, setError])

  useEffect(() => {
    if (job.phase !== 'ready') return
    const timer = setTimeout(() => { void fetchPreview(scrubSeconds) }, preview ? 120 : 0)
    return () => clearTimeout(timer)
  }, [scrubSeconds, job.id, job.phase, fetchPreview])

  useEffect(() => {
    drawRgbaToCanvas(mainCanvasRef.current, preview?.main ?? null)
  }, [preview?.main])

  useEffect(() => {
    drawRgbaToCanvas(camCanvasRef.current, preview?.camera ?? null)
  }, [preview?.camera, cameraEffective])

  const busyExport = job.phase === 'exporting' || job.phase === 'saving'

  const startDrag = (mode: DragMode) => (event: React.PointerEvent<HTMLElement>): void => {
    if (busyExport || !overlayPixels || !stageRef.current) return
    event.preventDefault()
    event.stopPropagation()
    const rect = stageRef.current.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      mode,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: overlayPixels.destX / outDims.width,
      originY: overlayPixels.destY / outDims.height,
      originW: overlayPixels.destW / outDims.width,
      originH: overlayPixels.destH / outDims.height,
      stageW: rect.width,
      stageH: rect.height,
      aspect: cropAspect,
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dxFrac = (event.clientX - drag.startX) / drag.stageW
    const dyFrac = (event.clientY - drag.startY) / drag.stageH

    if (drag.mode === 'move') {
      const nextX = Math.max(0, Math.min(1 - drag.originW, drag.originX + dxFrac))
      const nextY = Math.max(0, Math.min(1 - drag.originH, drag.originY + dyFrac))
      setCamera(prev => ({ ...prev, x: nextX, y: nextY }))
      return
    }

    // Corner resize preserving aspect ratio with opposite corner anchored.
    const stageAspect = outDims.width / outDims.height
    const signedDx = drag.mode === 'ne' || drag.mode === 'se' ? dxFrac : -dxFrac
    const signedDy = drag.mode === 'sw' || drag.mode === 'se' ? dyFrac : -dyFrac
    const deltaW = Math.abs(signedDx) >= Math.abs(signedDy) ? signedDx : signedDy * (drag.aspect / stageAspect)
    const nextW = Math.max(0.08, Math.min(0.6, drag.originW + deltaW))
    const nextH = (nextW * stageAspect) / drag.aspect
    const right = drag.originX + drag.originW
    const bottom = drag.originY + drag.originH
    const nextX = drag.mode === 'nw' || drag.mode === 'sw' ? Math.max(0, right - nextW) : drag.originX
    const nextY = drag.mode === 'nw' || drag.mode === 'ne' ? Math.max(0, bottom - nextH) : drag.originY
    setCamera(prev => ({ ...prev, x: nextX, y: nextY, width: nextW }))
  }

  const endDrag = (event: React.PointerEvent<HTMLElement>): void => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null
    }
  }

  const handleExport = async (): Promise<void> => {
    if (busyExport || discarding) return
    setError('')
    try {
      const res = await apiClient.feature('exportCacheRecording', {
        id: job.id,
        overrides: {
          quality,
          resolution,
          fps,
          camera: overlayPixels ? overlayPixels.normalized : camera,
        },
      })
      if (!res.ok) {
        setError(res)
        return
      }
      if (res.value.status === 'saved') {
        onSaved(res.value)
      }
    } catch (caught) {
      setError(displayError(caught, '导出视频失败，请重试'))
    }
  }

  const handleCancelExport = async (): Promise<void> => {
    try {
      await apiClient.feature('cancelCacheRecordingExport', { id: job.id })
    } catch (caught) {
      setError(displayError(caught, '取消导出失败'))
    }
  }

  const handleDiscard = async (): Promise<void> => {
    if (busyExport || discarding) return
    setDiscarding(true)
    setError('')
    try {
      const res = await apiClient.feature('discardCacheRecording', { id: job.id })
      if (!res.ok) {
        setError(res)
        setDiscarding(false)
        return
      }
      onDiscarded()
    } catch (caught) {
      setError(displayError(caught, '丢弃素材失败'))
      setDiscarding(false)
    }
  }

  const stageStyle = { aspectRatio: `${outDims.width} / ${outDims.height}` }
  const camBoxStyle = overlayPixels
    ? {
        left: `${(overlayPixels.destX / outDims.width) * 100}%`,
        top: `${(overlayPixels.destY / outDims.height) * 100}%`,
        width: `${(overlayPixels.destW / outDims.width) * 100}%`,
        height: `${(overlayPixels.destH / outDims.height) * 100}%`,
        borderRadius: `${overlayPixels.radiusPx > 0 ? ((overlayPixels.radiusPx / overlayPixels.destW) * 100).toFixed(2) : 0}% / ${overlayPixels.radiusPx > 0 ? ((overlayPixels.radiusPx / overlayPixels.destH) * 100).toFixed(2) : 0}%`,
        borderWidth: `${overlayPixels.borderPx > 0 ? Math.max(1, Math.min(4, overlayPixels.borderPx)) : 0}px`,
      }
    : undefined

  const progressPct = job.exportProgress?.percent ?? 0

  return (
    <Sheet title="导出录屏" onClose={onClose} wide>
      <div className="export-modal">
        {job.notice && <p className="export-notice" role="status">{job.notice}</p>}

        <div className="export-layout">
          <div className="export-preview-col">
            <div ref={stageRef} className="export-stage" style={stageStyle}>
              <canvas ref={mainCanvasRef} className="export-main-canvas" aria-label="录屏画面预览" />
              {!preview && (
                <div className="export-stage-placeholder">
                  <span>{loadingPreview ? '正在读取预览帧…' : '等待预览画面'}</span>
                </div>
              )}
              {cameraEffective && overlayPixels && camBoxStyle && (
                <div
                  className={`export-cam-box ${busyExport ? 'is-locked' : ''}`.trim()}
                  style={camBoxStyle}
                  role="region"
                  aria-label="拖拽调整主播摄像头位置"
                  onPointerDown={startDrag('move')}
                  onPointerMove={handlePointerMove}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                >
                  <canvas ref={camCanvasRef} className="export-cam-canvas" />
                  {!busyExport && (
                    <>
                      <span className="export-cam-tag">拖拽调整位置</span>
                      <button type="button" className="export-cam-handle is-nw" aria-label="左上角缩放" onPointerDown={startDrag('nw')} onPointerMove={handlePointerMove} onPointerUp={endDrag} />
                      <button type="button" className="export-cam-handle is-ne" aria-label="右上角缩放" onPointerDown={startDrag('ne')} onPointerMove={handlePointerMove} onPointerUp={endDrag} />
                      <button type="button" className="export-cam-handle is-sw" aria-label="左下角缩放" onPointerDown={startDrag('sw')} onPointerMove={handlePointerMove} onPointerUp={endDrag} />
                      <button type="button" className="export-cam-handle is-se" aria-label="右下角缩放" onPointerDown={startDrag('se')} onPointerMove={handlePointerMove} onPointerUp={endDrag} />
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="export-scrub">
              <span className="num">{formatClock(scrubSeconds)}</span>
              <input
                type="range"
                min={0}
                max={Math.max(0.1, job.durationSeconds)}
                step={0.1}
                value={Math.min(scrubSeconds, Math.max(0.1, job.durationSeconds))}
                disabled={busyExport}
                aria-label="预览时间轴"
                onChange={(event) => setScrubSeconds(Number(event.target.value))}
              />
              <span className="num">{formatClock(job.durationSeconds)}</span>
            </div>

            <div className="export-meta muted num">
              <span>画面：{job.videoRole === 'official' ? '源画面' : '解说画面'} ({outDims.width}×{outDims.height})</span>
              <span>声音：{job.audioRole === 'commentary' ? '解说声音' : '源画面声音'}</span>
              <span>时长：{formatClock(job.durationSeconds)}</span>
            </div>
          </div>

          <div className="export-controls-col">
            {job.cameraAvailable && (
              <div className="export-section">
                <Switch
                  label="包含框选后的摄像头"
                  detail="可在左侧预览画面上直接拖拽位置或拉动四角缩放"
                  checked={camera.enabled}
                  disabled={busyExport}
                  onChange={(enabled) => setCamera(prev => ({ ...prev, enabled }))}
                />
                {camera.enabled && (
                  <div className="export-cam-controls">
                    <div className="export-corner-row">
                      {CORNER_OPTIONS.map(item => (
                        <button
                          key={item.corner}
                          type="button"
                          className="btn-quiet small"
                          disabled={busyExport}
                          onClick={() => setCamera(prev => snapCameraLayoutToCorner(prev, item.corner, outDims.width, outDims.height, cropAspect))}
                        >
                          {item.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="btn-quiet small"
                        disabled={busyExport}
                        onClick={() => setCamera(normalizeRecordingCameraLayout(job.defaultCameraLayout, true))}
                      >
                        恢复默认
                      </button>
                    </div>
                    <Range
                      label="大小"
                      value={Math.round(camera.width * 100)}
                      min={8}
                      max={60}
                      step={1}
                      unit="%"
                      disabled={busyExport}
                      onChange={(pct) => setCamera(prev => ({ ...prev, width: pct / 100 }))}
                    />
                    <Range
                      label="圆角"
                      value={camera.radius}
                      min={0}
                      max={40}
                      step={2}
                      unit="px"
                      disabled={busyExport}
                      onChange={(radius) => setCamera(prev => ({ ...prev, radius }))}
                    />
                    <Range
                      label="边框"
                      value={camera.border}
                      min={0}
                      max={8}
                      step={1}
                      unit="px"
                      disabled={busyExport}
                      onChange={(border) => setCamera(prev => ({ ...prev, border }))}
                    />
                  </div>
                )}
              </div>
            )}

            <div className="export-section">
              <div className="field-stack">
                <span className="field-label">分辨率</span>
                <Segmented<RecordingResolutionPreset>
                  label="导出分辨率"
                  value={resolution}
                  onChange={setResolution}
                  options={RESOLUTION_OPTIONS}
                />
              </div>
              <div className="field-stack">
                <span className="field-label">帧率</span>
                <Segmented<RecordingFpsPreset>
                  label="导出帧率"
                  value={fps}
                  onChange={setFps}
                  options={FPS_OPTIONS}
                />
              </div>
              <div className={`field-stack ${isLossless ? 'is-dimmed' : ''}`.trim()}>
                <span className="field-label">合成画质</span>
                <Segmented<RecordingQualityPreset>
                  label="导出合成画质"
                  value={quality}
                  onChange={setQuality}
                  options={QUALITY_OPTIONS}
                />
              </div>
            </div>

            <div className={`export-mode-banner ${isLossless ? 'is-lossless' : 'is-compose'}`}>
              {isLossless ? (
                <>
                  <strong>无损直出 MP4 · 零重编码</strong>
                  <span>直接封装原始缓存画质与帧率（按关键帧边界截取，几秒完成）；合成画质仅叠加摄像头或变更分辨率/帧率时生效。</span>
                </>
              ) : (
                <>
                  <strong>FFmpeg 合成导出 · H.264 + 原声无损</strong>
                  <span>按左侧预览位置叠加摄像头并编码输出 MP4，解说音轨保持无损复制。</span>
                </>
              )}
            </div>
          </div>
        </div>

        {busyExport && (
          <div className="export-progress" role="status">
            <div className="row-split">
              <strong>{job.phase === 'saving' ? '正在保存 MP4 文件…' : isLossless ? '正在无损封装 MP4…' : '正在合成导出 MP4…'}</strong>
              <span className="num">{progressPct}%</span>
            </div>
            <div className="capture-meter" aria-hidden="true">
              <span style={{ width: `${Math.max(4, progressPct)}%` }} />
            </div>
          </div>
        )}

        {error && (
          <p className="form-error" role="alert">
            <ErrorText error={errorDetail ?? error} message={errorMessage(error)} />
          </p>
        )}

        <div className="export-footer">
          <button
            type="button"
            className="btn-quiet small"
            disabled={busyExport || discarding}
            onClick={() => void handleDiscard()}
          >
            {discarding ? '正在清理…' : '丢弃素材'}
          </button>
          <div className="row-end">
            {busyExport ? (
              <button
                type="button"
                className="btn-quiet small"
                disabled={job.phase === 'saving'}
                onClick={() => void handleCancelExport()}
              >
                取消导出
              </button>
            ) : (
              <>
                <button type="button" className="btn-quiet small" onClick={onClose}>稍后导出</button>
                <button type="button" className="btn-solid small" onClick={() => void handleExport()}>
                  {isLossless ? '无损导出 MP4' : '合成导出 MP4'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </Sheet>
  )
}
