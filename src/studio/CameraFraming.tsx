/**
 * Picking the streamer's camera out of the commentary picture so it can float over the
 * match. Draw a loose box; "贴边" lets the program find the camera's own edges inside it.
 *
 * The preview reads the live commentary element and never changes its playback.
 */

import { useEffect, useRef, useState } from 'react'
import { useSession } from '../app/SessionContext'
import type { RoiRect } from '../core/profileSchema'
import { RoiWindow } from '../ui/regions/RoiWindow'
import { sampleCameraFrames, watchCameraFrames } from '../ui/cameraFrames'
import { tightenCamera } from '../ui/cameraTighten'
import { InlineConfirm } from './InlineConfirm'
import { Sheet } from './kit'

export function CameraFraming({ initial, onSave, onRemove, onClose }: {
  initial: RoiRect | null
  onSave: (crop: RoiRect) => void
  onRemove: (() => boolean) | null
  onClose: () => void
}): React.ReactNode {
  const session = useSession()
  // A callback ref: Sheet mounts its content only after the dialog opens, a commit after this
  // component's own, so the canvas is not there yet when an effect on mount would run.
  const [still, setStill] = useState<HTMLCanvasElement | null>(null)
  const stage = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [roi, setRoi] = useState<RoiRect>(initial ?? { x: 0.02, y: 0.4, w: 0.16, h: 0.2 })
  const [working, setWorking] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [removeFailed, setRemoveFailed] = useState(false)
  const [previous, setPrevious] = useState<RoiRect | null>(null)
  const mounted = useRef(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; pending.current?.abort() }
  }, [])

  useEffect(() => {
    const video = session.engine.element('commentary')
    const canvas = still
    if (!video || !canvas) return
    let lastPaint = Number.NEGATIVE_INFINITY
    let lastWidth = 0
    let lastHeight = 0
    setMessage('正在等待解说画面就绪…')
    const stop = watchCameraFrames(video, () => {
      const { videoWidth: width, videoHeight: height } = video
      const changed = width !== lastWidth || height !== lastHeight
      if (!changed && !video.paused && !video.seeking && performance.now() - lastPaint < 60) return
      const scale = Math.min(1, 960 / Math.max(width, height))
      const w = Math.max(1, Math.round(width * scale))
      const h = Math.max(1, Math.round(height * scale))
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      try {
        const context = canvas.getContext('2d')
        if (!context) throw new Error('Preview context unavailable')
        context.drawImage(video, 0, 0, w, h)
        lastPaint = performance.now()
        if (changed) { lastWidth = width; lastHeight = height; setSize({ width, height }); setPrevious(null); setMessage(null) }
      } catch { setMessage('暂时无法读取解说画面，请在画面恢复后重试') }
    }, { previewFallback: true })
    const reset = (): void => {
      pending.current?.abort()
      pending.current = null
      setWorking(false)
      setSize({ width: 0, height: 0 })
      setPrevious(null)
      lastWidth = lastHeight = 0
      setMessage('解说正在重新载入')
    }
    video.addEventListener('emptied', reset)
    video.addEventListener('loadstart', reset)
    return () => { stop(); video.removeEventListener('emptied', reset); video.removeEventListener('loadstart', reset) }
  }, [session, still])

  const change = (next: RoiRect): void => {
    pending.current?.abort()
    pending.current = null
    setWorking(false)
    setRoi(next)
    setPrevious(null)
    setMessage(null)
  }

  const snap = async (): Promise<void> => {
    const video = session.engine.element('commentary')
    if (!video || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    const rough = roi
    setWorking(true)
    setMessage(null)
    const interrupt = (): void => {
      controller.abort()
      if (mounted.current && pending.current === controller) {
        pending.current = null
        setWorking(false)
        setMessage('画面已变化，请在稳定后重新贴边')
      }
    }
    const events = ['pause', 'seeking', 'resize', 'emptied', 'loadstart', 'error', 'ended'] as const
    events.forEach((event) => video.addEventListener(event, interrupt))
    try {
      const sourceWidth = video.videoWidth, sourceHeight = video.videoHeight
      const sample = await sampleCameraFrames(video, rough, controller.signal)
      const result = await tightenCamera(sample, controller.signal)
      if (!mounted.current || controller.signal.aborted) return
      if (result.ambiguous) { setMessage('选框未改动。请缩小范围后重试，或手动调整。'); return }
      const edges = (r: RoiRect): number[] => [r.x * sourceWidth, r.y * sourceHeight, (r.x + r.w) * sourceWidth, (r.y + r.h) * sourceHeight]
      const before = edges(rough)
      const after = edges(result.roi)
      // The result may only shrink the box the viewer drew; anything else is discarded.
      const inside = after.every(Number.isFinite) && after[0]! >= before[0]! - 0.01 && after[1]! >= before[1]! - 0.01
        && after[2]! <= before[2]! + 0.01 && after[3]! <= before[3]! + 0.01 && after[2]! > after[0]! && after[3]! > after[1]!
      const shifted = result.found.map((value, i) => inside && value && Math.abs(after[i]! - before[i]!) >= 0.5)
      const moved = shifted.filter(Boolean).length
      // A side drawn on or right against the edge of the picture has nowhere to go: a camera in a corner is fully framed with two moves.
      const edgeSlack = 6
      const onEdge = [
        before[0]! <= edgeSlack,
        before[1]! <= edgeSlack,
        before[2]! >= sourceWidth - edgeSlack,
        before[3]! >= sourceHeight - edgeSlack,
      ]
      const settled = shifted.filter((value, i) => value || onEdge[i]).length
      if (moved > 0) { setPrevious(rough); setRoi(result.roi) }
      setMessage(moved === 0 ? '选框未改动，可手动调整' : settled < 4 ? '已部分贴边，其余可手动调整' : '已贴边，确认后可保存')
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) setMessage(error instanceof Error ? error.message : '贴边失败，选框未改动')
    } finally {
      events.forEach((event) => video.removeEventListener(event, interrupt))
      if (mounted.current && pending.current === controller) { pending.current = null; setWorking(false) }
    }
  }

  return (
    <Sheet title="摄像头小窗" onClose={onClose} wide>
      <div className="framing">
        <p className="muted">保存后，下次载入此房间会恢复小窗</p>
        <p className="muted">框住摄像头，留一点边。贴边只缩小选框，保存前可撤回。</p>
        <div
          className="framing-stage"
          ref={stage}
          style={size.width > 0 && size.height > 0 ? ({ '--framing-aspect': `${size.width} / ${size.height}` } as React.CSSProperties) : undefined}
        >
          <canvas ref={setStill} className="framing-still" />
          {size.width > 0 && <RoiWindow roi={roi} onChange={change} videoWidth={size.width} videoHeight={size.height} hostRef={stage} />}
        </div>
        {removeFailed ? <p className="form-error" role="alert">小窗设置删除失败，请重试</p>
          : message && <p className="muted" role="status">{message}</p>}
        <div className="row-split">
          {onRemove ? <InlineConfirm label="删除此房间的小窗设置" confirmLabel="确认删除" small={false}
            onConfirm={async () => setRemoveFailed(!onRemove())} /> : <span />}
          <span className="row-end">
            {previous && <button type="button" className="btn-quiet" disabled={working} onClick={() => { setRoi(previous); setPrevious(null); setMessage('已撤回本次贴边'); }}>撤回贴边</button>}
            <button type="button" className="btn-quiet" disabled={size.width === 0 || working} onClick={() => void snap()}>
              {working ? '正在贴边…' : '贴边'}
            </button>
            <button type="button" className="btn-solid" disabled={size.width === 0 || working} onClick={() => onSave(roi)}>保存</button>
          </span>
        </div>
      </div>
    </Sheet>
  )
}
