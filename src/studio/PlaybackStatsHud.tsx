/**
 * Real-time "Stats for Nerds" playback telemetry overlay.
 *
 * Automatically begins lightweight background telemetry sampling as soon as any stream is
 * loaded (without React re-renders while closed) so opening the HUD via the topbar button
 * or Alt+I immediately displays live FPS, P95, frame-drop rate, and smoothness diagnostics.
 * Remains completely idle with zero frame callbacks, timers, or IPC calls when both slots
 * are empty and the panel is closed.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useSession } from '../app/SessionContext'
import { PLATFORM_LABEL } from '../core/mediaSources'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import {
  BUFFER_PHASE_LABEL,
  formatDvrLowLatencyTag,
  formatStallElapsed,
  formatTelemetrySummaryText,
  PlaybackTelemetryCollector,
  STALL_CATEGORY_LABEL,
  type DecoderRuntimeSummary,
  type PlaybackTelemetrySnapshot,
  type RoleTelemetrySnapshot,
} from '../media/playbackTelemetry'
import { Icon } from './kit'
import { ROLE_LABEL } from './sources'
import { useFeedbackEntry } from '../ui/feedbackEntry'
import './PlaybackStatsHud.css'

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
const OPEN_OVERLAY_SELECTOR = 'dialog[open], [aria-modal="true"], [role="alertdialog"], [data-popover-open="true"]'

function hasOpenOverlay(): boolean {
  if (typeof document === 'undefined') return false
  if (document.querySelector(OPEN_OVERLAY_SELECTOR) !== null) return true
  try {
    return document.querySelector('[role="dialog"]:popover-open') !== null
  } catch {
    return false
  }
}

function isHudShortcutBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.repeat || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return true
  if (event.code !== 'KeyI') return true
  if (event.isComposing || event.keyCode === 229) return true
  const target = event.target
  if (target instanceof Element && target.closest(EDITABLE_SELECTOR)) return true
  if (hasOpenOverlay()) return true
  return false
}

export function PlaybackStatsToggle({ open, onToggle }: {
  open: boolean
  onToggle: () => void
}): React.ReactNode {
  return (
    <button
      type="button"
      className="icon-btn glass small stats-hud-toggle"
      data-active={open ? 'true' : undefined}
      aria-pressed={open}
      aria-label="播放统计信息"
      title="播放统计信息（Alt+I）"
      onClick={onToggle}
    >
      <Icon name="stats" />
    </button>
  )
}

export interface PlaybackStatsHudProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Optional seam for deterministic tests. */
  readDecoderRuntime?: () => Promise<DecoderRuntimeSummary>
  /** Optional throttle cadence override in milliseconds (default 500 ms). */
  refreshIntervalMs?: number
}

export function PlaybackStatsHud({
  open,
  defaultOpen = false,
  onOpenChange,
  readDecoderRuntime,
  refreshIntervalMs,
}: PlaybackStatsHudProps): React.ReactNode {
  const session = useSession()
  const [internalOpen, setInternalOpen] = useState(defaultOpen)
  const isControlled = open !== undefined
  const isOpen = isControlled ? open : internalOpen

  const readHasActivePlayback = useCallback((): boolean => {
    const media = session.snapshot?.media
    if (!media) return false
    return (media.official.status === 'ready' && media.official.firstFrame)
      || (media.commentary.status === 'ready' && media.commentary.firstFrame)
  }, [session])
  const [hasActivePlayback, setHasActivePlayback] = useState(readHasActivePlayback)
  const [telemetry, setTelemetry] = useState<PlaybackTelemetrySnapshot | null>(null)
  const [mainRole, setMainRole] = useState<SourceRole>(() => session.snapshot?.mainRole ?? 'official')

  const openRef = useRef(isOpen)
  openRef.current = isOpen
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const collectorRef = useRef<PlaybackTelemetryCollector | null>(null)
  const latestTelemetryRef = useRef<PlaybackTelemetrySnapshot | null>(null)

  const setOpen = useCallback((next: boolean) => {
    if (!isControlled) setInternalOpen(next)
    onOpenChangeRef.current?.(next)
  }, [isControlled])

  useEffect(() => {
    const syncActive = (): void => {
      const active = readHasActivePlayback()
      setHasActivePlayback(prev => (prev === active ? prev : active))
      collectorRef.current?.syncAttachments()
    }
    syncActive()
    return session.subscribe(syncActive)
  }, [session, readHasActivePlayback])

  const shouldCollect = isOpen || hasActivePlayback

  useEffect(() => {
    if (!shouldCollect) {
      collectorRef.current?.stop()
      collectorRef.current = null
      latestTelemetryRef.current = null
      return
    }
    let active = true
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => session.engine,
      getBuffers: () => session.snapshot?.buffers ?? { official: null, commentary: null },
      getDiagnostics: () => session.snapshot?.playbackDiagnostics ?? { official: null, commentary: null },
      shouldAttachRole: (_role, state) => openRef.current || (state.status === 'ready' && state.firstFrame),
      readDecoderRuntime,
      intervalMs: refreshIntervalMs,
    })
    collectorRef.current = collector
    collector.start((next) => {
      if (!active) return
      latestTelemetryRef.current = next
      if (openRef.current) {
        setTelemetry(next)
        setMainRole(session.snapshot?.mainRole ?? 'official')
      }
    })
    return () => {
      active = false
      collector.stop()
      if (collectorRef.current === collector) collectorRef.current = null
      latestTelemetryRef.current = null
    }
  }, [shouldCollect, session, readDecoderRuntime, refreshIntervalMs])

  useEffect(() => {
    collectorRef.current?.syncAttachments()
    if (!isOpen) {
      setTelemetry(null)
      return
    }
    const latest = latestTelemetryRef.current ?? collectorRef.current?.sampleNow() ?? null
    if (latest) {
      latestTelemetryRef.current = latest
      setTelemetry(latest)
    }
    setMainRole(session.snapshot?.mainRole ?? 'official')
  }, [isOpen, session])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!session.settings.shortcutsEnabled) return
      if (isHudShortcutBlocked(event)) return
      event.preventDefault()
      setOpen(!openRef.current)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [session, setOpen])

  if (!isOpen) return null

  const activeTelemetry = latestTelemetryRef.current ?? telemetry
  if (!activeTelemetry) return null

  return (
    <PlaybackStatsHudPanel
      telemetry={activeTelemetry}
      mainRole={session.snapshot?.mainRole ?? mainRole}
      onClose={() => setOpen(false)}
    />
  )
}

function smoothnessTone(kind: RoleTelemetrySnapshot['smoothness']['kind']): 'ok' | 'warn' | 'error' | undefined {
  if (kind === 'smooth') return 'ok'
  if (kind === 'source-low-fps' || kind === 'frame-drops' || kind === 'thread-busy') return 'warn'
  if (kind === 'media-stalled') return 'error'
  return undefined
}

function statusTextFor(item: RoleTelemetrySnapshot): string {
  if (item.status === 'empty') return '未载入'
  if (item.status === 'loading') return '载入中'
  if (item.status === 'error') return '播放异常'
  if (item.paused) return '已暂停'
  if (item.seeking) return '跳转中'
  if (item.buffering) return '缓冲中'
  return '播放中'
}

function formatDropSummary(item: RoleTelemetrySnapshot): string {
  if (item.droppedFrames === null || item.totalFrames === null) return '—'
  return item.recentDropRate !== null
    ? `${item.droppedFrames} / ${item.totalFrames} (${(item.recentDropRate * 100).toFixed(1)}%)`
    : `${item.droppedFrames} / ${item.totalFrames}`
}

function RoleTelemetryCard({ item, isMain }: { item: RoleTelemetrySnapshot; isMain: boolean }): React.ReactNode {
  const platformName = item.platform ? (PLATFORM_LABEL[item.platform] ?? '未知') : null
  const resolution = item.videoWidth > 0 && item.videoHeight > 0 ? `${item.videoWidth}×${item.videoHeight}` : '—'
  const fpsDisplay = item.presentedFps !== null
    ? `${item.presentedFps.toFixed(1)} fps${item.frameIntervalP95Ms !== null ? ` · P95 ${item.frameIntervalP95Ms.toFixed(1)} ms` : ''}`
    : '—'
  const rateDeviation = Math.abs(item.playbackRate - 1) > 0.01
  const dvrRetainSuffix = item.dvrRetainSeconds !== null ? ` / ${Math.round(item.dvrRetainSeconds)}s` : ''
  const dvrText = item.dvrBufferSeconds !== null
    ? `${item.dvrBufferSeconds.toFixed(1)}s${dvrRetainSuffix} · ${item.dvrBufferPhase ? BUFFER_PHASE_LABEL[item.dvrBufferPhase] : '未知'}`
    : '未启用'
  const llTag = item.dvrBufferSeconds !== null
    ? formatDvrLowLatencyTag(item.dvrLowLatencyStatus, item.dvrPartTargetSeconds, item.dvrRetainSeconds)
    : null
  const tone = smoothnessTone(item.smoothness.kind)
  const dropTone = item.recentDropRate !== null && item.recentDropRate >= 0.05 && (item.recentDroppedFrames ?? 0) >= 2
    ? 'warn'
    : undefined

  return (
    <section className="stats-hud-card" data-role={item.role} aria-label={`${ROLE_LABEL[item.role]}播放统计`}>
      <div className="stats-hud-card-head">
        <span className="stats-hud-role">
          <span>{ROLE_LABEL[item.role]}</span>
          {isMain && item.status !== 'empty' && <span className="stats-hud-main-tag">主</span>}
        </span>
        <span className="stats-hud-platform">
          {platformName ? `${platformName} · ` : ''}{statusTextFor(item)}
        </span>
      </div>

      {item.status === 'empty' ? (
        <p className="stats-hud-empty">当前未载入片源</p>
      ) : (
        <>
          <dl className="stats-hud-rows">
            <div className="stats-hud-row">
              <dt>解码分辨率</dt>
              <dd className="num">{resolution}</dd>
            </div>
            <div className="stats-hud-row">
              <dt>档位 / 编码</dt>
              <dd className="stats-hud-badges">
                {item.codec.qualityLabel && <span>{item.codec.qualityLabel}</span>}
                {item.codec.videoCodec && (
                  <span className="stats-hud-badge" data-tone={item.codec.videoCodec === 'HEVC' ? 'accent' : undefined}>
                    {item.codec.videoCodec}
                  </span>
                )}
                {item.codec.hdr && <span className="stats-hud-badge" data-tone="accent">HDR</span>}
                {item.codec.audioCodec && (
                  <span className="stats-hud-badge" data-tone={item.codec.audioCodec === 'E-AC-3' ? 'accent' : undefined}>
                    {item.codec.audioCodec}
                  </span>
                )}
                {!item.codec.qualityLabel && !item.codec.videoCodec && !item.codec.hdr && !item.codec.audioCodec && <span>—</span>}
              </dd>
            </div>
            <div className="stats-hud-row">
              <dt>呈现帧率</dt>
              <dd className="num stats-hud-tone" data-tone={tone}>{fpsDisplay}</dd>
            </div>
            <div className="stats-hud-row">
              <dt>丢帧 / 总帧</dt>
              <dd className="num stats-hud-tone" data-tone={dropTone}>{formatDropSummary(item)}</dd>
            </div>
            <div className="stats-hud-row">
              <dt>播放速率</dt>
              <dd className="num stats-hud-tone" data-tone={rateDeviation ? 'warn' : undefined}>
                {item.playbackRate.toFixed(2)}x
              </dd>
            </div>
            <div className="stats-hud-row">
              <dt>MSE 前向缓冲</dt>
              <dd className="num" data-metric="mse-buffer">{item.mseBufferAheadSeconds.toFixed(1)}s</dd>
            </div>
            <div className="stats-hud-row">
              <dt>本地 DVR 缓冲</dt>
              <dd className="num stats-hud-badges" data-metric="dvr-buffer">
                <span>{dvrText}</span>
                {llTag && (
                  <span className="stats-hud-badge" data-metric="dvr-low-latency" data-tone={llTag.tone} title={llTag.title}>
                    {llTag.label}
                  </span>
                )}
              </dd>
            </div>
            <div className="stats-hud-row">
              <dt>流畅度诊断</dt>
              <dd className="stats-hud-tone" data-tone={tone}>{item.smoothness.hint}</dd>
            </div>
          </dl>

          {item.lastStall && (() => {
            const elapsed = formatStallElapsed(item.lastStallAgeMs, item.lastStall.ongoing)
            return (
              <p className="stats-hud-stall">
                最近卡顿：{STALL_CATEGORY_LABEL[item.lastStall.category]} · {(item.lastStall.durationMs / 1000).toFixed(1)}s
                {item.lastStall.ongoing ? '（尚未恢复）' : (elapsed ? ` · ${elapsed}` : '')} · {item.lastStall.hint}
              </p>
            )
          })()}
        </>
      )}
    </section>
  )
}

function PlaybackStatsHudPanel({
  telemetry,
  mainRole,
  onClose,
}: {
  telemetry: PlaybackTelemetrySnapshot
  mainRole: SourceRole
  onClose: () => void
}): React.ReactNode {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimer.current !== null) {
        clearTimeout(copyTimer.current)
        copyTimer.current = null
      }
    }
  }, [])

  const copySummary = useCallback(() => {
    const text = formatTelemetrySummaryText(telemetry)
    const setTransient = (next: 'copied' | 'failed'): void => {
      if (!mountedRef.current) return
      setCopyStatus(next)
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => {
        if (!mountedRef.current) return
        setCopyStatus('idle')
        copyTimer.current = null
      }, 2000)
    }
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      setTransient('failed')
      return
    }
    void clipboard.writeText(text).then(
      () => setTransient('copied'),
      () => setTransient('failed'),
    )
  }, [telemetry])

  const openFeedback = useFeedbackEntry()
  const order: SourceRole[] = [mainRole, ...SOURCE_ROLES.filter(role => role !== mainRole)]

  return (
    <aside className="stats-hud" role="region" aria-label="播放统计信息">
      <div className="stats-hud-head">
        <div className="stats-hud-title-group">
          <span className="stats-hud-title">播放统计信息</span>
          <span
            className="stats-hud-decoder"
            data-mode={telemetry.decoder.mode}
            title={telemetry.decoder.detail ?? telemetry.decoder.label}
          >
            {telemetry.decoder.label}
            {telemetry.decoder.detail ? ` · ${telemetry.decoder.detail}` : ''}
          </span>
        </div>
        <div className="stats-hud-actions">
          <button
            type="button"
            className="stats-hud-copy"
            onClick={copySummary}
            aria-label="复制诊断摘要"
          >
            {copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制摘要'}
          </button>
          {openFeedback && (
            <button
              type="button"
              className="stats-hud-copy"
              onClick={() => openFeedback({ telemetrySummary: formatTelemetrySummaryText(telemetry) })}
            >
              反馈问题
            </button>
          )}
          <button
            type="button"
            className="stats-hud-close"
            onClick={onClose}
            aria-label="关闭播放统计信息"
            title="关闭（Alt+I）"
          >
            <Icon name="close" />
          </button>
        </div>
      </div>

      <div className="stats-hud-grid">
        {order.map(role => (
          <RoleTelemetryCard key={role} item={telemetry.roles[role]} isMain={role === mainRole} />
        ))}
      </div>
    </aside>
  )
}
