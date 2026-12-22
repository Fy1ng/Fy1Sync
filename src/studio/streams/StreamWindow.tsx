import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError } from '../../core/errorDetails'
/**
 * One extra live room with its own quality, volume, picture-in-picture and seek. As a
 * floating window it is dragged by its header and sized from its corner.
 *
 * The video inside is not React's. It belongs to the registry's `IndependentMedia` for this
 * id and is only moved into the window's container, so nothing done to the window — moving
 * it, resizing it, raising it above another — recreates or reloads it.
 */

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { loadSettings } from '../../app/settings'
import { DEFAULT_BUFFER_RETENTION_SECONDS, normalizeBufferRetentionSeconds } from '../../core/types'
import { isCommercialBreakActive, TWITCH_COMMERCIAL_BREAK_NOTICE } from '../../core/commercialBreak'
import type { PlaybackSeekResult } from '../../media/playbackControls'
import { readTimebase } from '../../media/timebase'
import {
  isHevcRendition,
  isYoutubeLowBitrateCodec,
  MAX_HEVC_RECOVERY_ATTEMPTS,
  MAX_YOUTUBE_CODEC_RECOVERY_ATTEMPTS,
  pickHevcFallbackQuality,
  qualityDisplayLabel,
  sourceQualityUnavailable,
  waitForHevcPicture,
  waitForYoutubeCodecPicture,
} from '../../media/quality'
import type { YouTubeLowBitrateCodec } from '../../../server/platforms/types'
import type { PipState } from '../../../electron/pipManager'
import type { StreamSessionView } from '../../../electron/streamSessions'
import type { StageInsets } from '../../ui/floatingWindow'
import { Icon } from '../kit'
import { isLoginPlatformKey, useLoginStatus } from '../login/status'
import { NATIVE_REASON } from '../PipButton'
import { pipFailure } from '../pip/pipState'
import { PLATFORM_LABEL, roomFromInput } from '../sources'
import { sanitizeDisplayRoom, sanitizeStreamerName } from '../../core/streamerName'
import { movedRect, resizedRect, type Bounds, type Rect } from './layout'
import type { SplitDirectionAction } from './splitTree'
import { descriptorFor, type MediaEntry, type MediaRegistry } from './mediaRegistry'


const SEEK_STEP = 5
const NOTICE_MS = 1600
/** Grace delay before auto-pausing a muted split-screen tile covered by focus mode. */
export const FOCUS_AUTO_PAUSE_DELAY_MS = 4_000
/** Treat playback rewound more than this far behind the buffered tail as intentional DVR viewing. */
const FOCUS_PAUSE_MAX_REWIND_SECONDS = 8

export function streamTitle(view: StreamSessionView): { platform: string | null; room: string } {
  const platform = view.stream ? (PLATFORM_LABEL[view.stream.platform] ?? view.stream.platform) : null
  const room = view.stream?.platform === 'direct'
    ? (view.stream.label || view.stream.channel || view.input)
    : (sanitizeStreamerName(view.stream?.streamerName)
      ?? sanitizeDisplayRoom(view.stream?.displayRoom)
      ?? roomFromInput(view.input)
      ?? view.stream?.channel
      ?? view.input)
  return { platform, room }
}

function statusOf(view: StreamSessionView, playbackFailed: boolean, commercialBreak: boolean): { tone: 'wait' | 'ok' | 'bad'; text: string } {
  if (view.phase === 'opening') return { tone: 'wait', text: '载入中' }
  if (view.switching) return { tone: 'wait', text: '切换中' }
  if (view.phase === 'failed') return { tone: 'bad', text: '载入失败' }
  if (playbackFailed) return { tone: 'bad', text: '播放失败' }
  const buffer = view.buffer?.state
  if (buffer === 'reconnecting') return { tone: 'wait', text: '重新连接中' }
  if (buffer === 'stalled') return { tone: 'wait', text: '数据停滞' }
  if (buffer === 'failed') return { tone: 'bad', text: '缓冲失败' }
  if (commercialBreak) return { tone: 'wait', text: '广告时段' }
  return { tone: 'ok', text: '直播' }
}

function seekNotice(result: PlaybackSeekResult, delta: number | null): string | null {
  if (result.reason === 'cancelled') return null
  if (result.reason === 'timeout') return '跳转超时，请稍后重试'
  if (!result.ok) return delta === null ? '当前无法回到最新位置' : '当前无法跳转'
  if (delta === null) return '已回到最新位置'
  if (result.clamped) return delta < 0 ? '已到可回放范围起点' : '已到最新位置'
  return delta < 0 ? `后退 ${SEEK_STEP} 秒` : `前进 ${SEEK_STEP} 秒`
}

const isField = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('input, select, textarea, [contenteditable="true"]') !== null

type Gesture = { mode: 'move' | 'resize'; pointerId: number; x: number; y: number; start: Rect }

export interface WallSlotPlacement {
  slotId: string
  rect: Rect
  style?: React.CSSProperties
  focused: boolean
  hiddenByFocus: boolean
  dragSource: boolean
  dragTarget: boolean
  canSplit: boolean
  onBeginSwapDrag: (slotId: string, label: string, event: React.PointerEvent<HTMLElement>) => void
  onToggleFocus: (slotId: string) => void
  onSplit: (slotId: string, direction: SplitDirectionAction) => void
}

export interface StreamWindowProps {
  view: StreamSessionView
  placement: { rect: Rect; bounds: Bounds; insets?: StageInsets; z: number } | null
  wallSlot?: WallSlotPlacement | null
  selected: boolean
  pip: PipState | null
  registry: MediaRegistry
  getBufferRetentionSeconds?: () => number
  onSelect: (id: string) => void
  onRect: (id: string, rect: Rect) => void
  onView: (view: StreamSessionView) => void
  onClosed: (id: string) => void
  onPip: (state: PipState) => void
}

function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
}

function samePlacement(a: StreamWindowProps['placement'], b: StreamWindowProps['placement']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.z === b.z
    && sameRect(a.rect, b.rect)
    && a.bounds.w === b.bounds.w
    && a.bounds.h === b.bounds.h
    && a.insets?.top === b.insets?.top
    && a.insets?.bottom === b.insets?.bottom
    && a.insets?.left === b.insets?.left
    && a.insets?.right === b.insets?.right
}

function sameWallSlot(a: WallSlotPlacement | null | undefined, b: WallSlotPlacement | null | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.slotId === b.slotId
    && sameRect(a.rect, b.rect)
    && a.style?.left === b.style?.left
    && a.style?.top === b.style?.top
    && a.style?.width === b.style?.width
    && a.style?.height === b.style?.height
    && a.style?.zIndex === b.style?.zIndex
    && a.focused === b.focused
    && a.hiddenByFocus === b.hiddenByFocus
    && a.dragSource === b.dragSource
    && a.dragTarget === b.dragTarget
    && a.canSplit === b.canSplit
    && a.onBeginSwapDrag === b.onBeginSwapDrag
    && a.onToggleFocus === b.onToggleFocus
    && a.onSplit === b.onSplit
}

function areStreamWindowPropsEqual(prev: StreamWindowProps, next: StreamWindowProps): boolean {
  return prev.view === next.view
    && prev.selected === next.selected
    && prev.pip === next.pip
    && prev.registry === next.registry
    && prev.getBufferRetentionSeconds === next.getBufferRetentionSeconds
    && prev.onSelect === next.onSelect
    && prev.onRect === next.onRect
    && prev.onView === next.onView
    && prev.onClosed === next.onClosed
    && prev.onPip === next.onPip
    && samePlacement(prev.placement, next.placement)
    && sameWallSlot(prev.wallSlot, next.wallSlot)
}

function StreamWindowInner({ view, placement, wallSlot, selected, pip, registry, getBufferRetentionSeconds, onSelect, onRect, onView, onClosed, onPip }: StreamWindowProps): React.ReactNode {
  const { id } = view
  const mount = useRef<HTMLDivElement | null>(null)
  const gesture = useRef<Gesture | null>(null)
  const captureTarget = useRef<HTMLElement | null>(null)
  const gestureCleanup = useRef<(() => void) | null>(null)
  const latest = useRef<Rect | null>(null)
  const onRectRef = useRef(onRect)
  onRectRef.current = onRect
  const idRef = useRef(id)
  idRef.current = id
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const manualOpId = useRef(0)
  const autoSwitchingRef = useRef(false)
  const autoRecoveryRunRef = useRef<AbortController | null>(null)
  const focusAutoPausedKeyRef = useRef<string | null>(null)
  const focusPauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const wasExternalSwitching = useRef(false)
  const hevcAbort = useRef<AbortController | null>(null)
  const hevcRunKeyRef = useRef<string | null>(null)
  const hevcVerifiedKey = useRef<string | null>(null)
  const hevcRecovery = useRef<{
    failedIds: Set<string>
    attempts: number
    previousQuality?: string
    firstFailedLabel?: string
  } | null>(null)
  const ytCodecAbort = useRef<AbortController | null>(null)
  const ytCodecRunKeyRef = useRef<string | null>(null)
  const ytCodecVerifiedKey = useRef<string | null>(null)
  const ytCodecRecovery = useRef<{
    excluded: Set<YouTubeLowBitrateCodec>
    attempts: number
    firstFailedCodec?: YouTubeLowBitrateCodec
  } | null>(null)
  const [manualSwitching, setManualSwitching] = useState(false)
  const [hevcRecheckNonce, setHevcRecheckNonce] = useState(0)
  const [loadedKeyState, setLoadedKeyState] = useState<string | null>(null)
  const [verifyDoneNonce, setVerifyDoneNonce] = useState(0)
  const [draft, setDraft] = useState<Rect | null>(null)
  const [muted, setMuted] = useState(true)
  const [volume, setVolume] = useState(1)
  const [nativePip, setNativePip] = useState(false)
  const [documentHidden, setDocumentHidden] = useState(() => typeof document !== 'undefined' && document.hidden)
  const [playbackFailed, setPlaybackFailed] = useState(false)
  const [playbackError, setPlaybackError, playbackDetail] = useErrorState()
  // A picture is up: a quality switch or restart keeps showing it rather than a blank panel.
  const [attached, setAttached] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem, problemDetail] = useErrorState()
  const [notice, setNotice] = useState<string | null>(null)
  const [commercialActive, setCommercialActive] = useState(false)

  // Move the stable element into this window and follow what it does.
  useLayoutEffect(() => {
    const entry = registry.acquire(id)
    if (!entry) return
    const video = entry.media.video
    entry.media.mount(mount.current)
    const syncVolume = (): void => { setMuted(video.muted); setVolume(video.volume) }
    const onError = (): void => {
      setPlaybackFailed(true)
      setPlaybackError(displayError(video.error ? { code: video.error.code, message: video.error.message } : { code: 'media-error' }, '播放失败，请稍后重试'))
    }
    const onPlaying = (): void => { setPlaybackFailed(false); setPlaybackError(null) }
    const onEnter = (): void => setNativePip(true)
    const onLeave = (): void => setNativePip(false)
    syncVolume()
    video.addEventListener('volumechange', syncVolume)
    video.addEventListener('error', onError)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('enterpictureinpicture', onEnter)
    video.addEventListener('leavepictureinpicture', onLeave)
    const off = entry.media.subscribeErrors(error => {
      if (error) { setPlaybackError(displayError(error.detail ?? error, error.message)); if (error.fatal) setPlaybackFailed(true) }
      else { setPlaybackError(null); setPlaybackFailed(false) }
    })
    return () => {
      video.removeEventListener('volumechange', syncVolume)
      video.removeEventListener('error', onError)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('enterpictureinpicture', onEnter)
      video.removeEventListener('leavepictureinpicture', onLeave)
      off()
    }
  }, [id, registry])

  // Attach the controlled source whenever the backend hands over a new buffer generation.
  const stream = view.stream
  const latestStreamNote = (stream?.platform === 'huya' || stream?.platform === 'bilibili') ? stream.notes?.at(-1) : undefined
  useEffect(() => {
    if (latestStreamNote) setProblem(latestStreamNote)
  }, [stream?.url, stream?.quality, view.bufferGeneration, latestStreamNote])
  useEffect(() => {
    if (view.phase === 'ready' && view.error) {
      setProblem(displayError(view.errorDetail ?? { message: view.error }, view.error))
    }
  }, [view.phase, view.error, view.errorDetail])
  useEffect(() => {
    const entry = registry.acquire(id)
    if (!entry) return
    const arrived = view.phase === 'ready' && entry.lastPhase !== 'ready'
    entry.lastPhase = view.phase
    if (arrived && view.bufferGeneration === undefined) entry.readyCount += 1
    if (view.phase !== 'ready') return
    let live = true
    const controller = new AbortController()
    const attach = async (): Promise<void> => {
      let source = view.stream
      if (!source) {
        const result = await apiClient.feature('getStreamPlayback', { id })
        if (!live) return
        if (!result.ok || !result.value) { setPlaybackError(displayError(result, result.ok ? '播放来源尚未就绪' : undefined)); setPlaybackFailed(true); return }
        source = result.value
      }
      const generation = view.bufferGeneration ?? source.bufferGeneration
      const key = generation !== undefined
        ? `gen:${generation}|${source.kind}|${source.url}`
        : `${entry.readyCount}|${source.kind}|${source.url}|${source.quality ?? ''}`
      if (entry.loadedKey === key) {
        if (live) {
          setAttached(true)
          setLoadedKeyState((prev) => (prev === key ? prev : key))
        }
        return
      }
      entry.loadedKey = key
      focusAutoPausedKeyRef.current = null
      if (focusPauseTimerRef.current !== null) {
        clearTimeout(focusPauseTimerRef.current)
        focusPauseTimerRef.current = null
      }
      setPlaybackFailed(false)
      setPlaybackError(null)
      try {
        await entry.media.load(descriptorFor(view, source))
      } catch (caught) {
        if (live && entry.loadedKey === key) { entry.loadedKey = null; setLoadedKeyState(null); setPlaybackFailed(true); setPlaybackError(displayError(caught, '播放来源载入失败')) }
        return
      }
      if (entry.loadedKey !== key) return
      if (live) {
        setAttached(true)
        setLoadedKeyState(key)
      }
      const video = entry.media.video
      void video.play().catch(caught => {
        if (live && entry.loadedKey === key) { setPlaybackFailed(true); setPlaybackError(displayError(caught, '播放失败，请稍后重试')) }
      })
    }
    void attach().catch(caught => { if (live) { setPlaybackFailed(true); setPlaybackError(displayError(caught, '播放来源载入失败')) } })
    return () => { live = false; controller.abort() }
    // The view object changes with every buffer report; only these fields mean a new source.
  }, [id, registry, view.phase, view.bufferGeneration, stream?.url, stream?.kind, stream?.quality, stream?.bufferGeneration])

  // Lifecycle unmount / stream-id change guard declared BEFORE the HEVC verification effect so
  // real unmounts always mark `mountedRef.current = false` and abort any active auto-recovery loop.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      autoSwitchingRef.current = false
      autoRecoveryRunRef.current = null
      hevcRunKeyRef.current = null
      hevcAbort.current?.abort()
      hevcAbort.current = null
      ytCodecRunKeyRef.current = null
      ytCodecAbort.current?.abort()
      ytCodecAbort.current = null
      focusAutoPausedKeyRef.current = null
      if (focusPauseTimerRef.current !== null) {
        clearTimeout(focusPauseTimerRef.current)
        focusPauseTimerRef.current = null
      }
    }
  }, [id])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const syncVisibility = (): void => setDocumentHidden(document.hidden)
    syncVisibility()
    document.addEventListener('visibilitychange', syncVisibility)
    return () => document.removeEventListener('visibilitychange', syncVisibility)
  }, [])

  // Auto-pause muted split-screen tiles covered by focus mode OR when the app window is minimized/hidden
  // after a brief grace window to save decoder & CPU/GPU budget. Strictly respects audio ownership, PiP,
  // active codec verification, manual pause, and intentional DVR rewind, and only resumes the exact paused generation.
  const enhancedHereForPause = pip !== null && pip.streamId === id && (pip.phase === 'opening' || pip.phase === 'ready')
  const hiddenByFocus = Boolean(wallSlot?.hiddenByFocus)
  const hiddenFromView = hiddenByFocus || documentHidden
  const eligibleForFocusPause = hiddenFromView
    && muted
    && !nativePip
    && !enhancedHereForPause
    && attached
    && view.phase === 'ready'
    && !view.switching
    && !manualSwitching
    && !playbackFailed

  useEffect(() => {
    if (focusPauseTimerRef.current !== null) {
      clearTimeout(focusPauseTimerRef.current)
      focusPauseTimerRef.current = null
    }
    const entry = registry.peek(id)
    if (!eligibleForFocusPause) {
      const pausedKey = focusAutoPausedKeyRef.current
      focusAutoPausedKeyRef.current = null
      if (
        pausedKey !== null
        && entry
        && entry.loadedKey === pausedKey
        && attached
        && view.phase === 'ready'
        && !playbackFailed
      ) {
        void entry.media.resumeFromHidden?.()
      }
      return
    }
    focusPauseTimerRef.current = setTimeout(() => {
      focusPauseTimerRef.current = null
      if (!mountedRef.current || autoSwitchingRef.current) return
      if (hevcAbort.current && !hevcAbort.current.signal.aborted) return
      if (ytCodecAbort.current && !ytCodecAbort.current.signal.aborted) return
      const currentEntry = registry.peek(id)
      if (!currentEntry || !currentEntry.loadedKey) return
      const video = currentEntry.media.video
      if (!video.muted || video.paused) return
      // Avoid interrupting a viewer who intentionally rewound this extra stream in DVR (or VOD playback).
      const timebase = readTimebase(video, currentEntry.media.isLive?.())
      if (
        timebase
        && (timebase.kind === 'vod'
          || (Number.isFinite(video.currentTime) && timebase.seekableEnd - video.currentTime > FOCUS_PAUSE_MAX_REWIND_SECONDS))
      ) {
        return
      }
      if (currentEntry.media.pauseForHidden?.()) {
        focusAutoPausedKeyRef.current = currentEntry.loadedKey
      }
    }, FOCUS_AUTO_PAUSE_DELAY_MS)
    return () => {
      if (focusPauseTimerRef.current !== null) {
        clearTimeout(focusPauseTimerRef.current)
        focusPauseTimerRef.current = null
      }
    }
  }, [attached, eligibleForFocusPause, id, loadedKeyState, playbackFailed, registry, verifyDoneNonce, view.phase])

  // External/manual `view.switching` aborts in-flight HEVC picture waits, while `view.switching`
  // caused by our OWN auto HEVC recovery must never abort the ongoing recovery loop.
  useEffect(() => {
    if (view.switching && !autoSwitchingRef.current) {
      wasExternalSwitching.current = true
      hevcAbort.current?.abort()
      hevcAbort.current = null
      ytCodecAbort.current?.abort()
      ytCodecAbort.current = null
    } else if (!view.switching && wasExternalSwitching.current) {
      wasExternalSwitching.current = false
      if (!autoSwitchingRef.current && !manualSwitching) {
        setHevcRecheckNonce(n => n + 1)
      }
    }
  }, [view.switching, manualSwitching])

  // Independently verify decoded video frames for any active HEVC rendition (initial auto-load,
  // manual switch, downgraded HEVC tier, or HEVC rollback) so StrictMode cleanups cannot skip it.
  // Only manual operations, unmount, or external source/key replacements can supersede auto HEVC recovery.
  useEffect(() => {
    const entry = registry.peek(id)
    if (autoSwitchingRef.current && !manualSwitching && hevcAbort.current && !hevcAbort.current.signal.aborted
      && entry && entry.loadedKey && hevcRunKeyRef.current === entry.loadedKey) {
      // An auto HEVC recovery switch is already in flight for this stream (e.g. dying old buffer
      // pushed view.phase='failed' before switchStreamSessionQuality settled): keep it running!
      return
    }
    if (manualSwitching || (view.switching && !autoSwitchingRef.current)) {
      hevcAbort.current?.abort()
      hevcAbort.current = null
      hevcRunKeyRef.current = null
      return
    }
    if (!attached || view.phase !== 'ready' || !stream) return
    if (!entry || !entry.loadedKey) return
    const key = entry.loadedKey
    const isHevc = (stream.platform === 'huya' || stream.platform === 'bilibili')
      && isHevcRendition(stream.videoCodec, stream.quality, stream.qualities)
    if (!isHevc) {
      hevcRecovery.current = null
      return
    }
    if (hevcVerifiedKey.current === key) return
    let live = true
    const controller = new AbortController()
    const opId = manualOpId.current
    hevcAbort.current?.abort()
    hevcAbort.current = controller
    hevcRunKeyRef.current = key
    const stillActive = () => live && mountedRef.current && !controller.signal.aborted && opId === manualOpId.current && entry.loadedKey === key
    const verify = async (): Promise<void> => {
      try {
        const platformLabel = stream.platform === 'huya' ? '虎牙' : '哔哩哔哩'
        const option = stream.qualities?.find(item => item.id === stream.quality)
          ?? { id: stream.quality ?? '', label: qualityDisplayLabel(stream.qualities, stream.quality), videoCodec: 'hevc' as const }
        const recovery = hevcRecovery.current ?? { failedIds: new Set<string>(), attempts: 0 }
        // Always verify the currently mounted HEVC candidate first, even if switch budget is already 0.
        const picture = await waitForHevcPicture(entry.media.video, option, controller.signal)
        if (!stillActive()) return
        if (picture) {
          hevcVerifiedKey.current = key
          const hadRecovery = Boolean(recovery.firstFailedLabel)
          hevcRecovery.current = null
          if (!hadRecovery && !latestStreamNote) setProblem(null)
          return
        }
        if (stream.quality) recovery.failedIds.add(stream.quality)
        recovery.firstFailedLabel ??= option.label
        let activeQualities = stream.qualities ?? []
        let switched = false
        autoSwitchingRef.current = true
        autoRecoveryRunRef.current = controller
        try {
          while (recovery.attempts < MAX_HEVC_RECOVERY_ATTEMPTS) {
            if (!stillActive()) return
            const preferred = recovery.attempts === 0 ? recovery.previousQuality : undefined
            const nextTarget = pickHevcFallbackQuality(activeQualities, recovery.failedIds, preferred)
            if (!nextTarget) break
            recovery.attempts += 1
            hevcRecovery.current = recovery
            const result = await apiClient.feature('switchStreamSessionQuality', { id, quality: nextTarget })
            if (!stillActive()) return
            if (!result.ok) {
              if (result.code === 'stream-not-found') { onClosed(id); return }
              recovery.failedIds.add(nextTarget)
              continue
            }
            const updated = result.value
            const nextStream = updated.stream
            if (nextStream?.qualities?.length) activeQualities = nextStream.qualities
            if (nextStream && nextStream.quality !== nextTarget) recovery.failedIds.add(nextTarget)
            const keptFailedStream = Boolean(
              updated.error
              || (nextStream && nextStream.quality && recovery.failedIds.has(nextStream.quality) && nextStream.url === stream.url),
            )
            if (keptFailedStream) {
              recovery.failedIds.add(nextTarget)
              continue
            }
            if (updated.phase === 'ready' && nextStream) {
              hevcVerifiedKey.current = key
              if (autoRecoveryRunRef.current === controller) {
                autoSwitchingRef.current = false
                autoRecoveryRunRef.current = null
              }
              onView(updated)
              const actualLabel = qualityDisplayLabel(nextStream.qualities, nextStream.quality)
              setProblem(
                nextStream.quality && nextStream.quality === recovery.previousQuality
                  ? `${platformLabel} ${recovery.firstFailedLabel} 未正常出画，已恢复原清晰度`
                  : `${platformLabel} ${recovery.firstFailedLabel} 未正常出画，已自动切换为 ${actualLabel}`,
              )
              switched = true
              break
            }
            recovery.failedIds.add(nextTarget)
          }
        } finally {
          // Only clear shared auto-recovery flags if THIS run is still the active owner,
          // so a late-settling cancelled run cannot clobber a newer recovery loop's state.
          if (autoRecoveryRunRef.current === controller) {
            autoSwitchingRef.current = false
            autoRecoveryRunRef.current = null
            if (hevcRunKeyRef.current === key) hevcRunKeyRef.current = null
          }
        }
        if (!switched && stillActive()) {
          hevcVerifiedKey.current = key
          hevcRecovery.current = null
          setProblem(`${platformLabel}所选画质未正常出画，请切换清晰度或重试`)
        }
      } finally {
        if (autoRecoveryRunRef.current === controller) {
          autoSwitchingRef.current = false
          autoRecoveryRunRef.current = null
        }
        if (hevcAbort.current === controller) {
          hevcAbort.current = null
          hevcRunKeyRef.current = null
          if (mountedRef.current) setVerifyDoneNonce(n => n + 1)
        }
      }
    }
    void verify()
    return () => {
      if (autoSwitchingRef.current && autoRecoveryRunRef.current === controller
        && mountedRef.current && opId === manualOpId.current && entry.loadedKey === key) {
        return
      }
      live = false
      controller.abort()
      if (autoRecoveryRunRef.current === controller) {
        autoSwitchingRef.current = false
        autoRecoveryRunRef.current = null
      }
      if (hevcAbort.current === controller) {
        hevcAbort.current = null
        hevcRunKeyRef.current = null
      }
    }
  }, [id, registry, attached, view.phase, view.bufferGeneration, stream?.platform, stream?.url, stream?.quality, stream?.videoCodec, stream?.bufferGeneration, manualSwitching, hevcRecheckNonce])

  // Verify decoded frames for YouTube low-bitrate AV1/VP9 renditions and fall back in-place via
  // `restartStreamSession` with `excludeVideoCodecs` (bounded to AV1 -> VP9 -> H.264).
  useEffect(() => {
    const entry = registry.peek(id)
    if (autoSwitchingRef.current && !manualSwitching && ytCodecAbort.current && !ytCodecAbort.current.signal.aborted
      && entry && entry.loadedKey && ytCodecRunKeyRef.current === entry.loadedKey) {
      return
    }
    if (manualSwitching || (view.switching && !autoSwitchingRef.current)) {
      ytCodecAbort.current?.abort()
      ytCodecAbort.current = null
      ytCodecRunKeyRef.current = null
      return
    }
    if (!attached || view.phase !== 'ready' || !stream) return
    if (!entry || !entry.loadedKey) return
    const key = entry.loadedKey
    const codec = stream.platform === 'youtube' && isYoutubeLowBitrateCodec(stream.videoCodec)
      ? stream.videoCodec
      : undefined
    if (!codec) {
      ytCodecRecovery.current = null
      return
    }
    if (ytCodecVerifiedKey.current === key) return
    let live = true
    const controller = new AbortController()
    const opId = manualOpId.current
    ytCodecAbort.current?.abort()
    ytCodecAbort.current = controller
    ytCodecRunKeyRef.current = key
    const stillActive = () => live && mountedRef.current && !controller.signal.aborted && opId === manualOpId.current && entry.loadedKey === key
    const verify = async (): Promise<void> => {
      try {
        const recovery = ytCodecRecovery.current ?? { excluded: new Set<YouTubeLowBitrateCodec>(), attempts: 0 }
        const picture = playbackFailed
          ? false
          : await new Promise<boolean>(resolve => {
              let settled = false
              const done = (ok: boolean) => {
                if (settled) return
                settled = true
                offFatal()
                resolve(ok)
              }
              const offFatal = entry.media.subscribeErrors(err => {
                if (err?.fatal) done(false)
              })
              void waitForYoutubeCodecPicture(entry.media.video, controller.signal).then(done)
            })
        if (!stillActive()) return
        if (picture) {
          ytCodecVerifiedKey.current = key
          ytCodecRecovery.current = null
          return
        }
        recovery.excluded.add(codec)
        recovery.firstFailedCodec ??= codec
        if (recovery.attempts >= MAX_YOUTUBE_CODEC_RECOVERY_ATTEMPTS) {
          ytCodecVerifiedKey.current = key
          ytCodecRecovery.current = null
          setProblem('YouTube 省流编码未正常出画，请尝试关闭省流编码或重试')
          return
        }
        recovery.attempts += 1
        ytCodecRecovery.current = recovery
        autoSwitchingRef.current = true
        autoRecoveryRunRef.current = controller
        try {
          const excludedList = [...recovery.excluded]
          const result = await apiClient.feature('restartStreamSession', { id, excludeVideoCodecs: excludedList })
          if (!stillActive()) return
          if (!result.ok) {
            ytCodecVerifiedKey.current = key
            if (result.code === 'stream-not-found') onClosed(id)
            else setProblem(displayError(result, 'YouTube 省流编码回退失败，请重试'))
            return
          }
          ytCodecVerifiedKey.current = key
          if (autoRecoveryRunRef.current === controller) {
            autoSwitchingRef.current = false
            autoRecoveryRunRef.current = null
          }
          onView(result.value)
          const nextCodec = result.value.stream?.videoCodec
          const failedName = recovery.firstFailedCodec === 'av1' ? 'AV1' : 'VP9'
          setProblem(
            nextCodec === 'vp9'
              ? `YouTube ${failedName} 解码异常，已自动回退到 VP9`
              : `YouTube ${failedName} 解码异常，已自动回退到兼容 H.264`,
          )
        } catch (caught) {
          if (stillActive()) {
            ytCodecVerifiedKey.current = key
            setProblem(displayError(caught, 'YouTube 省流编码回退失败，请重试'))
          }
        } finally {
          if (autoRecoveryRunRef.current === controller) {
            autoSwitchingRef.current = false
            autoRecoveryRunRef.current = null
            if (ytCodecRunKeyRef.current === key) ytCodecRunKeyRef.current = null
          }
        }
      } finally {
        if (autoRecoveryRunRef.current === controller) {
          autoSwitchingRef.current = false
          autoRecoveryRunRef.current = null
        }
        if (ytCodecAbort.current === controller) {
          ytCodecAbort.current = null
          ytCodecRunKeyRef.current = null
          if (mountedRef.current) setVerifyDoneNonce(n => n + 1)
        }
      }
    }
    void verify()
    return () => {
      if (autoSwitchingRef.current && autoRecoveryRunRef.current === controller
        && mountedRef.current && opId === manualOpId.current && entry.loadedKey === key) {
        return
      }
      live = false
      controller.abort()
      if (autoRecoveryRunRef.current === controller) {
        autoSwitchingRef.current = false
        autoRecoveryRunRef.current = null
      }
      if (ytCodecAbort.current === controller) {
        ytCodecAbort.current = null
        ytCodecRunKeyRef.current = null
      }
    }
  }, [id, registry, attached, view.phase, view.bufferGeneration, stream?.platform, stream?.url, stream?.quality, stream?.videoCodec, stream?.bufferGeneration, manualSwitching, hevcRecheckNonce, playbackFailed])

  useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current) }, [])

  const commercialBreak = view.buffer?.commercialBreak
  const bufferSeconds = view.buffer?.seconds
  useEffect(() => {
    if (stream?.platform !== 'twitch' || !commercialBreak || view.phase === 'failed' || playbackFailed) {
      setCommercialActive(false)
      return
    }
    const entry = registry.peek(id)
    const video = entry?.media.video
    const evaluate = (): void => {
      setCommercialActive(isCommercialBreakActive({
        platform: stream.platform,
        status: view.phase === 'ready' ? 'ready' : 'loading',
        commercialBreak,
        bufferSeconds,
        currentTime: video?.currentTime,
        timebase: video ? readTimebase(video) : null,
      }))
    }
    evaluate()
    if (!video) return
    const events = ['loadedmetadata', 'timeupdate', 'seeked', 'playing'] as const
    for (const name of events) video.addEventListener(name, evaluate)
    return () => { for (const name of events) video.removeEventListener(name, evaluate) }
  }, [id, registry, stream?.platform, view.phase, playbackFailed, commercialBreak, bufferSeconds])

  const media = (): MediaEntry | null => registry.peek(id)

  const flash = (text: string | null): void => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    setNotice(text)
    noticeTimer.current = text ? setTimeout(() => setNotice(null), NOTICE_MS) : null
  }

  const run = async <T,>(operation: () => Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }>,
    done: (value: T) => void, onFail?: () => void): Promise<void> => {
    setProblem(null)
    setBusy(true)
    try {
      const result = await operation()
      if (result.ok) done(result.value)
      else {
        onFail?.()
        if (result.code === 'stream-not-found') onClosed(id)
        else setProblem(result)
      }
    } catch (caught) {
      onFail?.()
      setProblem(displayError(caught, '同屏操作失败'))
    } finally {
      setBusy(false)
    }
  }

  const changeQuality = (quality: string): void => {
    const target = (stream?.qualities ?? []).find((option) => option.id === quality)
    if (!target || quality === stream?.quality || sourceQualityUnavailable(target, signedIn, stream?.quality)) return
    const opId = ++manualOpId.current
    autoSwitchingRef.current = false
    autoRecoveryRunRef.current = null
    setManualSwitching(true)
    hevcAbort.current?.abort()
    hevcAbort.current = null
    hevcRunKeyRef.current = null
    ytCodecAbort.current?.abort()
    ytCodecAbort.current = null
    ytCodecRunKeyRef.current = null
    ytCodecRecovery.current = null
    const previousQuality = stream?.quality
    const nextRecovery = (stream?.platform === 'huya' || stream?.platform === 'bilibili') && previousQuality
      ? { failedIds: new Set<string>(), attempts: 0, previousQuality }
      : null
    hevcRecovery.current = nextRecovery
    const desiredRetain = normalizeBufferRetentionSeconds(
      getBufferRetentionSeconds ? getBufferRetentionSeconds() : loadSettings().bufferRetentionSeconds,
    )
    const currentRetain = stream?.bufferRetainSeconds ?? view.buffer?.retainSeconds ?? view.retainSeconds
    const nextRetain = currentRetain !== undefined
      ? (desiredRetain !== currentRetain ? desiredRetain : undefined)
      : (desiredRetain !== DEFAULT_BUFFER_RETENTION_SECONDS ? desiredRetain : undefined)
    void run(() => apiClient.feature('switchStreamSessionQuality', {
      id,
      quality,
      ...(nextRetain !== undefined ? { retainSeconds: nextRetain } : {}),
    }), (updated) => {
      if (opId === manualOpId.current) {
        setManualSwitching(false)
        setHevcRecheckNonce(n => n + 1)
      }
      if (opId !== manualOpId.current) return
      onView(updated)
      const selected = updated.stream
      if (updated.phase === 'ready' && updated.error) {
        if (hevcRecovery.current === nextRecovery) hevcRecovery.current = null
        setProblem(displayError(updated.errorDetail ?? { message: updated.error }, updated.error))
        return
      }
      const resolvedHevc = selected ? isHevcRendition(selected.videoCodec, selected.quality, selected.qualities) : false
      if (hevcRecovery.current === nextRecovery && !resolvedHevc) hevcRecovery.current = null
      if (selected && selected.quality !== quality) {
        const note = selected.notes?.at(-1)?.trim()
        const actualLabel = qualityDisplayLabel(selected.qualities, selected.quality)
        setProblem(note || (selected.quality ? `所选画质不可用，已切换为${actualLabel}` : '所选画质不可用，已保持当前清晰度'))
      }
    }, () => {
      if (opId === manualOpId.current) {
        setManualSwitching(false)
        setHevcRecheckNonce(n => n + 1)
      }
      if (hevcRecovery.current === nextRecovery) hevcRecovery.current = null
    })
  }
  const restart = (): void => {
    ++manualOpId.current
    autoSwitchingRef.current = false
    autoRecoveryRunRef.current = null
    setManualSwitching(false)
    hevcAbort.current?.abort()
    hevcAbort.current = null
    hevcRunKeyRef.current = null
    ytCodecAbort.current?.abort()
    ytCodecAbort.current = null
    ytCodecRunKeyRef.current = null
    ytCodecRecovery.current = null
    hevcRecovery.current = null
    hevcVerifiedKey.current = null
    ytCodecVerifiedKey.current = null
    const entry = media()
    if (entry) entry.loadedKey = null
    setHevcRecheckNonce(n => n + 1)
    const desiredRetain = normalizeBufferRetentionSeconds(
      getBufferRetentionSeconds ? getBufferRetentionSeconds() : loadSettings().bufferRetentionSeconds,
    )
    const currentRetain = stream?.bufferRetainSeconds ?? view.buffer?.retainSeconds ?? view.retainSeconds
    const nextRetain = currentRetain !== undefined
      ? (desiredRetain !== currentRetain ? desiredRetain : undefined)
      : (desiredRetain !== DEFAULT_BUFFER_RETENTION_SECONDS ? desiredRetain : undefined)
    void run(() => apiClient.feature('restartStreamSession', {
      id,
      ...(nextRetain !== undefined ? { retainSeconds: nextRetain } : {}),
    }), onView)
  }
  const close = (): void => {
    ++manualOpId.current
    autoSwitchingRef.current = false
    autoRecoveryRunRef.current = null
    setManualSwitching(false)
    hevcAbort.current?.abort()
    hevcAbort.current = null
    hevcRunKeyRef.current = null
    ytCodecAbort.current?.abort()
    ytCodecAbort.current = null
    ytCodecRunKeyRef.current = null
    ytCodecRecovery.current = null
    void run(() => apiClient.feature('closeStreamSession', { id }), () => onClosed(id))
  }

  const toggleNative = (): void => {
    const entry = media()
    if (!entry) return
    setProblem(null)
    // Called straight from the click so the gesture still counts.
    void entry.media.controls.toggleNativePip().then((result) => {
      setNativePip(result.active)
      if (!result.ok && result.reason) setProblem(displayError(result, NATIVE_REASON[result.reason] ?? NATIVE_REASON.failed!))
    }).catch(caught => setProblem(displayError(caught, '系统画中画操作失败')))
  }

  const enhancedHere = pip !== null && pip.streamId === id && (pip.phase === 'opening' || pip.phase === 'ready')
  const toggleEnhanced = (): void => {
    void run(
      () => enhancedHere ? apiClient.feature('closeEnhancedPip', undefined) : apiClient.feature('openEnhancedPip', { id }),
      (state) => {
        onPip(state)
        if (state.phase === 'failed') setProblem(displayError(pipFailure(state), state.message ?? '增强画中画打开失败'))
      },
    )
  }

  const seek = (delta: number | null): void => {
    const entry = media()
    if (!entry) return
    const pending = delta === null ? entry.media.controls.returnToLive() : entry.media.controls.seekBy(delta)
    setProblem(null)
    void pending.then(result => {
      const text = seekNotice(result, delta)
      if (!result.ok && text) setProblem(displayError(result, text))
      else flash(text)
    }).catch(caught => setProblem(displayError(caught, '跳转失败')))
  }

  const setMute = (next: boolean): void => {
    const video = media()?.media.video
    if (!video) return
    video.muted = next
    if (!next && video.volume === 0) video.volume = 1
  }
  const changeVolume = (value: number): void => {
    const video = media()?.media.video
    if (!video) return
    video.volume = value
    video.muted = value === 0
  }

  const clearGesture = (commit: boolean): void => {
    const active = gesture.current
    if (!active) return
    gesture.current = null
    gestureCleanup.current?.()
    gestureCleanup.current = null
    const target = captureTarget.current
    captureTarget.current = null
    try {
      if (target?.hasPointerCapture?.(active.pointerId)) target.releasePointerCapture(active.pointerId)
    } catch {
      // Capture may already have been released by the browser.
    }
    const value = latest.current
    latest.current = null
    if (commit && value) onRectRef.current(idRef.current, value)
    setDraft(null)
  }

  useEffect(() => {
    if (!placement) clearGesture(false)
  }, [Boolean(placement)])

  useEffect(() => () => {
    gestureCleanup.current?.()
    gestureCleanup.current = null
    gesture.current = null
    captureTarget.current = null
    latest.current = null
  }, [])

  const placementRef = useRef(placement)
  placementRef.current = placement
  const applyMove = (pointerId: number, clientX: number, clientY: number, buttons: number, pointerType: string): void => {
    const active = gesture.current
    const currentPlacement = placementRef.current
    if (!currentPlacement || !active || active.pointerId !== pointerId) return
    if (buttons === 0 || (pointerType === 'mouse' && (buttons & 1) === 0)) {
      clearGesture(true)
      return
    }
    const dx = clientX - active.x
    const dy = clientY - active.y
    const next = active.mode === 'move'
      ? movedRect(active.start, dx, dy, currentPlacement.bounds, currentPlacement.insets)
      : resizedRect(active.start, dx, dy, currentPlacement.bounds, currentPlacement.insets)
    latest.current = next
    setDraft(next)
  }

  const begin = (mode: Gesture['mode']) => (event: React.PointerEvent<HTMLElement>): void => {
    if (!placement || event.button !== 0) return
    if (mode === 'move' && event.target instanceof Element && event.target.closest('button, select, input')) return
    event.preventDefault()
    if (gesture.current) clearGesture(false)
    const target = event.currentTarget
    let captured = false
    try {
      if (target.setPointerCapture) {
        target.setPointerCapture(event.pointerId)
        captured = true
      }
    } catch {
      captured = false
    }
    captureTarget.current = captured ? target : null
    gesture.current = { mode, pointerId: event.pointerId, x: event.clientX, y: event.clientY, start: placement.rect }
    latest.current = null
    const onWindowMove = (windowEvent: PointerEvent): void => {
      if (!captured) applyMove(windowEvent.pointerId, windowEvent.clientX, windowEvent.clientY, windowEvent.buttons, windowEvent.pointerType)
    }
    const onWindowUp = (windowEvent: PointerEvent): void => {
      if (gesture.current?.pointerId === windowEvent.pointerId) clearGesture(true)
    }
    const onWindowCancel = (windowEvent: PointerEvent): void => {
      if (gesture.current?.pointerId === windowEvent.pointerId) clearGesture(false)
    }
    const onWindowBlur = (): void => clearGesture(false)
    if (!captured) window.addEventListener('pointermove', onWindowMove)
    window.addEventListener('pointerup', onWindowUp)
    window.addEventListener('pointercancel', onWindowCancel)
    window.addEventListener('blur', onWindowBlur)
    gestureCleanup.current = () => {
      if (!captured) window.removeEventListener('pointermove', onWindowMove)
      window.removeEventListener('pointerup', onWindowUp)
      window.removeEventListener('pointercancel', onWindowCancel)
      window.removeEventListener('blur', onWindowBlur)
    }
  }
  const move = (event: React.PointerEvent<HTMLElement>): void => {
    applyMove(event.pointerId, event.clientX, event.clientY, event.buttons, event.pointerType)
  }
  const end = (commit: boolean) => (event: React.PointerEvent<HTMLElement>): void => {
    const active = gesture.current
    if (!active || active.pointerId !== event.pointerId) return
    clearGesture(commit)
  }
  const gestureHandlers = {
    onPointerMove: move,
    onPointerUp: end(true),
    onPointerCancel: end(false),
    onLostPointerCapture: end(true),
  }

  const shown = placement ? draft ?? placement.rect : null
  const title = streamTitle(view)
  const status = statusOf(view, playbackFailed, commercialActive)
  const qualities = stream?.qualities ?? []
  const loginStatus = useLoginStatus(qualities.some((option) => option.requiresLogin))
  const signedIn = isLoginPlatformKey(stream?.platform) && Boolean(loginStatus?.[stream.platform]?.loggedIn)
  const bufferFailed = view.buffer?.state === 'failed'
  const canRetry = view.phase === 'failed' || playbackFailed || bufferFailed
  const windowStyle: React.CSSProperties | undefined = placement && shown
    ? { left: shown.x, top: shown.y, width: shown.w, height: shown.h, zIndex: placement.z }
    : wallSlot
      ? (wallSlot.style ?? {
          left: wallSlot.rect.x,
          top: wallSlot.rect.y,
          width: wallSlot.rect.w,
          height: wallSlot.rect.h,
          zIndex: wallSlot.focused ? 8 : wallSlot.hiddenByFocus ? 0 : 2,
        })
      : undefined
  const headerDragHandlers = placement
    ? { onPointerDown: begin('move'), ...gestureHandlers }
    : wallSlot && !wallSlot.focused
      ? {
          onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
            if (event.button !== 0) return
            if (event.target instanceof Element && event.target.closest('button, select, input')) return
            wallSlot.onBeginSwapDrag(wallSlot.slotId, title.room, event)
          },
        }
      : {}

  return (
    <section
      className={`xs-window ${selected ? 'is-selected' : ''} ${placement && draft ? 'is-moving' : ''} ${wallSlot ? 'is-wall-slot' : ''} ${wallSlot?.focused ? 'is-focused-slot' : ''} ${wallSlot?.dragSource ? 'is-swap-source' : ''} ${wallSlot?.dragTarget ? 'is-swap-target' : ''}`.trim()}
      style={windowStyle}
      tabIndex={0}
      role="group"
      aria-label={`${title.platform ? `${title.platform} ` : ''}${title.room}`}
      aria-hidden={wallSlot?.hiddenByFocus || undefined}
      data-stream-id={id}
      data-slot-id={wallSlot?.slotId}
      data-window-dragging={placement && draft ? 'true' : undefined}
      data-hidden-by-focus={wallSlot?.hiddenByFocus ? 'true' : undefined}
      onPointerDownCapture={() => onSelect(id)}
      onFocus={() => onSelect(id)}
      onKeyDown={(event) => {
        if (event.ctrlKey || event.altKey || event.metaKey || isField(event.target)) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          seek(event.key === 'ArrowLeft' ? -SEEK_STEP : SEEK_STEP)
        }
      }}
    >
      <header className="xs-head" {...headerDragHandlers}>
        <span className="xs-dot" data-tone={status.tone} aria-hidden="true" />
        {title.platform && <span className="xs-platform">{title.platform}</span>}
        <span className="xs-room">{title.room}</span>
        <span className="xs-status">{status.text}</span>
        {wallSlot && !wallSlot.focused && wallSlot.canSplit && (
          <>
            <button
              type="button"
              className="icon-btn xs-slot-action"
              onClick={() => wallSlot.onSplit(wallSlot.slotId, 'right')}
              aria-label="向右拆分"
              title="向右拆分新格"
            >
              <Icon name="splitRight" />
            </button>
            <button
              type="button"
              className="icon-btn xs-slot-action"
              onClick={() => wallSlot.onSplit(wallSlot.slotId, 'down')}
              aria-label="向下拆分"
              title="向下拆分新格"
            >
              <Icon name="splitDown" />
            </button>
          </>
        )}
        {wallSlot && (
          <button
            type="button"
            className={`icon-btn xs-slot-action ${wallSlot.focused ? 'is-on' : ''}`.trim()}
            onClick={() => wallSlot.onToggleFocus(wallSlot.slotId)}
            aria-label={wallSlot.focused ? '退出聚焦' : '聚焦放大'}
            title={wallSlot.focused ? '退出聚焦（Esc）' : '聚焦放大此画面'}
          >
            <Icon name={wallSlot.focused ? 'shrink' : 'expand'} />
          </button>
        )}
        <button type="button" className="icon-btn xs-close" onClick={close} disabled={busy} aria-label="关闭" title="关闭">
          <Icon name="close" />
        </button>
      </header>

      <div className="xs-stage">
        <div className="xs-mount" ref={mount} />
        {(view.phase === 'opening' && !attached) || view.phase === 'failed' || playbackFailed || bufferFailed ? (
          <div className="xs-overlay">
            {view.phase === 'opening' && <span className="muted">正在载入</span>}
            {view.phase === 'failed' && <span className="form-error"><ErrorText error={view.errorDetail ?? { phase: view.phase, message: view.error }} message={view.error ?? '载入失败，请稍后重试'} /></span>}
            {view.phase === 'ready' && playbackFailed && <span className="form-error"><ErrorText error={playbackDetail ?? { message: playbackError }} message={playbackError || '播放失败，请稍后重试'} /></span>}
            {view.phase === 'ready' && !playbackFailed && bufferFailed && <span className="form-error"><ErrorText error={view.buffer?.failure?.detail ?? view.buffer?.failure ?? { state: 'failed' }} message={view.buffer?.failure?.message ?? '缓冲失败，请稍后重试'} /></span>}
            {canRetry && (
              <button type="button" className="btn-glass small" onClick={restart} disabled={busy}>
                <Icon name="refresh" /> 重试
              </button>
            )}
          </div>
        ) : null}
        {commercialActive && !notice && !playbackError && (
          <span className="xs-notice xs-commercial-notice" role="status">{TWITCH_COMMERCIAL_BREAK_NOTICE}</span>
        )}
        {notice && <span className="xs-notice" role="status">{notice}</span>}
        {playbackError && !playbackFailed && <span className="xs-notice" role="alert"><ErrorText error={playbackDetail ?? playbackError} message={playbackError} /></span>}
      </div>

      <footer className="xs-controls">
        <button type="button" className="icon-btn" onClick={() => setMute(!muted)}
          aria-label={muted ? '取消静音' : '静音'} title={muted ? '取消静音' : '静音'}>
          <Icon name={muted ? 'mute' : 'volume'} />
        </button>
        <input type="range" className="xs-volume" min={0} max={1} step={0.05} value={muted ? 0 : volume}
          style={{ '--fill': `${Math.round((muted ? 0 : volume) * 100)}%` } as React.CSSProperties}
          onChange={(event) => changeVolume(Number(event.target.value))} aria-label="音量" />
        {qualities.length > 1 && (
          <select className="xs-quality" value={stream?.quality ?? ''} disabled={busy || view.phase === 'opening' || Boolean(view.switching)}
            onChange={(event) => changeQuality(event.target.value)} aria-label="清晰度">
            {!stream?.quality && <option value="" disabled>清晰度</option>}
            {qualities.map((option) => {
              const reason = sourceQualityUnavailable(option, signedIn, stream?.quality)
              return (
                <option key={option.id} value={option.id} disabled={Boolean(reason)}>
                  {reason ? `${option.label}（${reason}）` : option.label}
                </option>
              )
            })}
          </select>
        )}
        <span className="xs-spacer" />
        <button type="button" className="btn-quiet small" onClick={() => seek(null)} disabled={view.phase !== 'ready'}
          title="回到直播">回到直播</button>
        <button type="button" className={`icon-btn ${nativePip ? 'is-on' : ''}`.trim()} onClick={toggleNative}
          aria-label={nativePip ? '关闭系统画中画' : '系统画中画'} title={nativePip ? '关闭系统画中画' : '系统画中画'}>
          <Icon name="pip" />
        </button>
        <button type="button" className={`btn-quiet small ${enhancedHere ? 'is-on' : ''}`.trim()} onClick={toggleEnhanced}
          disabled={busy || view.phase !== 'ready' || pip?.phase === 'opening'}
          aria-pressed={enhancedHere} title={enhancedHere ? '关闭增强画中画' : '增强画中画'}>
          画中画
        </button>
      </footer>
      {problem && <p className="form-error xs-problem" role="alert"><ErrorText error={problemDetail ?? problem} message={problem} /></p>}

      {placement && <span className="xs-resize" onPointerDown={begin('resize')} {...gestureHandlers} aria-hidden="true" />}
    </section>
  )
}

export const StreamWindow = memo(StreamWindowInner, areStreamWindowPropsEqual)
