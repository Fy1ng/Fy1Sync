import { useEffect, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import type { ToolUpdateState } from '../../electron/toolUpdater'
import { supportsMotion } from './motion'

export function formatToolBytes(bytes: number): string {
  if (bytes < 1_048_576) return `${Math.max(0, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1_048_576).toFixed(1)} MB`
}

export function formatToolSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`
  if (bytesPerSecond < 1_048_576) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`
  return `${(bytesPerSecond / 1_048_576).toFixed(2)} MB/s`
}

export function deriveToolUpdateProgress(update?: ToolUpdateState | null): {
  determinate: boolean
  percent: number | undefined
  title: string
  buttonLabel: string
} {
  const determinate = update?.phase === 'verifying' || (update?.phase === 'downloading' && update.totalBytes > 0)
  const percent = update?.phase === 'verifying'
    ? 100
    : update?.phase === 'downloading' && update.totalBytes > 0
      ? Math.min(100, Math.max(0, Math.floor(update.downloadedBytes * 100 / update.totalBytes)))
      : undefined
  const title = update?.phase === 'downloading'
    ? (update.downloadedVersion ? `正在下载 yt-dlp ${update.downloadedVersion}` : update.message || '正在下载…')
    : update?.phase === 'verifying'
      ? '正在校验 yt-dlp…'
      : update?.message || '正在检查更新…'
  const speedText = update?.phase === 'downloading' && update.bytesPerSecond && update.bytesPerSecond > 0
    ? formatToolSpeed(update.bytesPerSecond)
    : null
  const buttonLabel = update?.phase === 'verifying'
    ? '正在校验 yt-dlp…'
    : update?.phase === 'downloading'
      ? [
          '正在更新 yt-dlp',
          percent !== undefined ? `${percent}%` : null,
          speedText,
        ].filter(Boolean).join(' · ')
      : '正在更新 yt-dlp…'
  return { determinate, percent, title, buttonLabel }
}

/**
 * Poll `getToolsStatus` while a `yt-dlp` update is running so inline failure prompts can render
 * live progress bars and transfer speeds without duplicating state in every caller.
 * Stops polling and marks `finished` once an observed active update transitions to a terminal phase
 * so a stale snapshot never reverts to indeterminate progress or exposes the global cancel button.
 */
export function useLiveYtdlpUpdateState(active: boolean, pollMs = 300): {
  update: ToolUpdateState | null
  finished: boolean
} {
  const [state, setState] = useState<{ update: ToolUpdateState | null; finished: boolean }>({ update: null, finished: false })
  useEffect(() => {
    if (!active) {
      setState({ update: null, finished: false })
      return
    }
    let alive = true
    let sawActive = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      let done = false
      try {
        const result = await apiClient.getToolsStatus()
        if (alive && result.ok && result.value?.update) {
          const next = result.value.update
          if (next.phase === 'checking' || next.phase === 'downloading' || next.phase === 'verifying') {
            sawActive = true
            setState({ update: next, finished: false })
          } else if (sawActive) {
            done = true
            setState({ update: next, finished: true })
          }
        }
      } catch {
        // Keep last known progress or indeterminate state on transient status-poll errors.
      }
      if (alive && !done) timer = setTimeout(() => { void poll() }, pollMs)
    }
    void poll()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [active, pollMs])
  return active ? state : { update: null, finished: false }
}

export function ToolUpdateProgressCard({
  update,
  cancelling = false,
  onCancel,
  compact = false,
  decorative = false,
  showCancelPlaceholder = false,
}: {
  update?: ToolUpdateState | null
  cancelling?: boolean
  onCancel?: () => void
  compact?: boolean
  decorative?: boolean
  showCancelPlaceholder?: boolean
}): React.ReactNode {
  const { determinate, percent, title } = deriveToolUpdateProgress(update)
  return (
    <div className={`tool-update-card${compact ? ' is-compact' : ''}`}>
      <div className="tool-update-head">
        <span className="tool-update-title" role={decorative ? undefined : 'status'}>{title}</span>
        {percent !== undefined && <span className="tool-update-pct num">{percent}%</span>}
      </div>
      <div
        className={`tool-progress-track${determinate ? '' : ' is-indeterminate'}`}
        role={decorative ? undefined : 'progressbar'}
        aria-label={decorative ? undefined : 'yt-dlp 更新进度'}
        aria-valuemin={decorative ? undefined : 0}
        aria-valuemax={decorative ? undefined : 100}
        aria-valuenow={decorative ? undefined : percent}
      >
        <div className="tool-progress-fill" style={percent !== undefined ? { width: `${percent}%` } : undefined} />
      </div>
      <div className="tool-update-foot">
        <span className="tool-update-stats num muted">
          {update?.phase === 'downloading' ? (
            <>
              <span>{formatToolBytes(update.downloadedBytes)}{update.totalBytes > 0 ? ` / ${formatToolBytes(update.totalBytes)}` : ''}</span>
              {update.bytesPerSecond && update.bytesPerSecond > 0 ? <span className="tool-update-speed">{formatToolSpeed(update.bytesPerSecond)}</span> : null}
            </>
          ) : update?.phase === 'verifying' ? '校验 SHA256 与可执行版本' : '正在连接 GitHub 官方发布源'}
        </span>
        {!decorative && onCancel ? (
          <button type="button" className="btn-quiet small" disabled={cancelling} onClick={onCancel}>
            {cancelling ? '正在取消…' : '取消'}
          </button>
        ) : decorative && showCancelPlaceholder ? (
          <span className="btn-quiet small" data-disabled={cancelling || undefined}>{cancelling ? '正在取消…' : '取消'}</span>
        ) : null}
      </div>
    </div>
  )
}

interface LeavingProgressSnapshot {
  update: ToolUpdateState | null
  compact: boolean
  hasCancel: boolean
  cancelling: boolean
}

/**
 * Animated collapsible host for `ToolUpdateProgressCard`.
 * Unfolds smoothly via CSS grid row interpolation (`0fr <-> 1fr`) and keeps an inert,
 * non-semantic visual ghost during collapse so interactive roles disappear immediately
 * without snapping the surrounding centered layout.
 */
export function ToolUpdateProgressCollapse({
  open,
  update,
  cancelling = false,
  onCancel,
  compact = false,
  spaced = true,
}: {
  open: boolean
  update?: ToolUpdateState | null
  cancelling?: boolean
  onCancel?: () => void
  compact?: boolean
  spaced?: boolean
}): React.ReactNode {
  const [collapse, setCollapse] = useState<{
    prevOpen: boolean
    leaving: LeavingProgressSnapshot | null
  }>({ prevOpen: open, leaving: null })
  const lastSnapshotRef = useRef<LeavingProgressSnapshot | null>(null)
  if (open) {
    lastSnapshotRef.current = {
      update: update ?? null,
      compact,
      hasCancel: Boolean(onCancel),
      cancelling,
    }
  }
  let leaving = collapse.leaving
  if (open !== collapse.prevOpen) {
    if (open) {
      leaving = null
    } else if (collapse.prevOpen && supportsMotion() && lastSnapshotRef.current) {
      leaving = lastSnapshotRef.current
    } else {
      leaving = null
    }
    setCollapse({ prevOpen: open, leaving })
  }
  useEffect(() => {
    if (!leaving) return
    const timer = setTimeout(() => {
      setCollapse(current => (current.leaving ? { ...current, leaving: null } : current))
    }, 280)
    return () => clearTimeout(timer)
  }, [leaving])

  return (
    <div
      className={`tool-update-collapse${spaced ? ' has-space' : ''}`}
      data-open={open ? 'true' : 'false'}
      onTransitionEnd={(event) => {
        if (!open && leaving && event.target === event.currentTarget && event.propertyName === 'grid-template-rows') {
          setCollapse(current => (current.leaving ? { ...current, leaving: null } : current))
        }
      }}
    >
      <div
        className="tool-update-collapse-inner"
        aria-hidden={!open || undefined}
        inert={!open || undefined}
      >
        {open ? (
          <ToolUpdateProgressCard
            update={update}
            cancelling={cancelling}
            onCancel={onCancel}
            compact={compact}
          />
        ) : leaving ? (
          <ToolUpdateProgressCard
            update={leaving.update}
            cancelling={leaving.cancelling}
            compact={leaving.compact}
            decorative
            showCancelPlaceholder={leaving.hasCancel}
          />
        ) : null}
      </div>
    </div>
  )
}
