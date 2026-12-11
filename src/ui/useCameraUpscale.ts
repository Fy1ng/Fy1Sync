import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import type { CameraConfig } from '../app/camera'
import type { CameraUpscaleTier } from '../app/settings'
import { outputSize } from '../media/upscale/plan'
import {
  CameraUpscaler,
  CameraUpscalerInitError,
  probeWebGpu,
  type DowngradeReason,
  type UpscaleDiagnostics,
  type UpscaleInitFailureReason,
} from '../media/upscale/renderer'

export interface CameraUpscaleState {
  supported: boolean
  mode: '2d' | 'webgpu'
  tier: CameraUpscaleTier
  reason: string
  sourceWidth: number
  sourceHeight: number
  outputWidth: number
  outputHeight: number
  scale: number
  effectiveTier: CameraUpscaleTier
  passes?: string[]
  compareOriginal: boolean
  /** Present when WebGPU adapter was probed (`probeSupported`) and the current attempt failed, enabling menu retry. */
  retry?: () => void
}

export const INITIAL_UPSCALE_STATE: CameraUpscaleState = {
  supported: false,
  mode: '2d',
  tier: 'off',
  reason: 'initializing',
  sourceWidth: 0,
  sourceHeight: 0,
  outputWidth: 0,
  outputHeight: 0,
  scale: 0,
  effectiveTier: 'off',
  passes: [],
  compareOriginal: false,
}

type CameraGeometry = Pick<CameraUpscaleState, 'sourceWidth' | 'sourceHeight' | 'outputWidth' | 'outputHeight' | 'scale'>

function sameGeometry(a: CameraGeometry, b: CameraGeometry): boolean {
  return a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight
    && a.outputWidth === b.outputWidth && a.outputHeight === b.outputHeight && a.scale === b.scale
}

interface SessionLimit {
  choice: CameraUpscaleTier
  cap: CameraUpscaleTier
  capReason: DowngradeReason | null
  retries: number
  retryPlaybackKey: string | null
}

interface FailureRecord {
  reason: string
  session: object
  video: HTMLVideoElement
  choice: CameraUpscaleTier
  playbackKey: string
}

interface CommittedReady {
  session: object
  video: HTMLVideoElement
  choice: CameraUpscaleTier
  playbackKey: string
  revision: number
  canvasNode: HTMLCanvasElement
  state: CameraUpscaleState
}

interface ReconfigureState {
  attemptId: number
  nextGen: number
  phase: 'painting-2d' | 'committing-2d'
}

/** The cap belongs to the watching session, including overlay hide/show and room changes. */
const limits = new WeakMap<object, SessionLimit>()

function ensureLimit(session: object, choice: CameraUpscaleTier): SessionLimit {
  let limit = limits.get(session)
  if (!limit || limit.choice !== choice) {
    limit = { choice, cap: choice, capReason: null, retries: 0, retryPlaybackKey: null }
    limits.set(session, limit)
  }
  return limit
}

function buildUpscaleOptions(
  config: CameraConfig,
  cssWidth: number,
  cssHeight: number,
  tier: CameraUpscaleTier,
  video: HTMLVideoElement,
  canvasEl: HTMLCanvasElement | null,
  displayCanvasEl: HTMLCanvasElement | null,
) {
  return {
    crop: {
      x: config.crop.x * video.videoWidth,
      y: config.crop.y * video.videoHeight,
      width: Math.max(1, config.crop.w * video.videoWidth),
      height: Math.max(1, config.crop.h * video.videoHeight),
    },
    cssWidth: canvasEl?.clientWidth || displayCanvasEl?.clientWidth || cssWidth,
    cssHeight: canvasEl?.clientHeight || displayCanvasEl?.clientHeight || cssHeight,
    dpr: window.devicePixelRatio || 1,
    tier: tier === 'quality' ? ('quality' as const) : ('performance' as const),
  }
}

function measureCameraGeometry(
  value: ReturnType<typeof buildUpscaleOptions>,
  video: HTMLVideoElement,
): CameraGeometry {
  const output = outputSize(value.cssWidth, value.cssHeight, value.dpr)
  const sourceWidth = video.videoWidth ? Math.max(1, Math.round(value.crop.width)) : 0
  const sourceHeight = video.videoHeight ? Math.max(1, Math.round(value.crop.height)) : 0
  return {
    sourceWidth,
    sourceHeight,
    outputWidth: output.width,
    outputHeight: output.height,
    scale: sourceWidth && sourceHeight ? Math.max(output.width / sourceWidth, output.height / sourceHeight) : 0,
  }
}

function initErrorReason(error: unknown): UpscaleInitFailureReason | null {
  if (error instanceof CameraUpscalerInitError) return error.reason
  if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'CameraUpscalerInitError') {
    const reason = (error as { reason?: unknown }).reason
    if (reason === 'unsupported' || reason === 'device-lost' || reason === 'render-error' || reason === 'aborted') return reason
  }
  return null
}

export function useCameraUpscale(config: CameraConfig, cssWidth: number, cssHeight: number, deferResize = false) {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const choice = snapshot.settings.cameraUpscale
  const source = snapshot.media.commentary.descriptor
  const hasSource = Boolean(source)
  const video = session.engine.element('commentary')
  const engineGeneration = typeof session.engine.playbackRevisions === 'function'
    ? session.engine.playbackRevisions('commentary').generation
    : null
  const playbackKey = !hasSource
    ? 'none'
    : engineGeneration !== null
      ? `g:${engineGeneration}`
      : `s:${source?.input ?? ''}|${source?.url ?? ''}`

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [canvasNode, setCanvasNode] = useState<HTMLCanvasElement | null>(null)
  const canvas = useCallback((node: HTMLCanvasElement | null) => {
    canvasRef.current = node
    setCanvasNode(previous => (previous === node ? previous : node))
  }, [])
  const displayCanvas = useRef<HTMLCanvasElement | null>(null)
  const renderer = useRef<CameraUpscaler | null>(null)
  const comparison = useRef(false)
  const interactionRef = useRef({ dragging: false, resizing: false })
  const deferResizeRef = useRef(deferResize)
  const attemptRef = useRef(0)
  const minAcceptedGenRef = useRef({ attemptId: 0, minGen: 0 })
  const pendingDeviceLossRetry = useRef<{ session: object; video: HTMLVideoElement; choice: CameraUpscaleTier; playbackKey: string } | null>(null)
  const reconfigureWaiterRef = useRef<{ attemptId: number; nextGen: number; phase: 'painting-2d' | 'committing-2d'; resolve: () => void } | null>(null)

  const [compareOriginal, setComparing] = useState(false)
  const [probeSupported, setProbeSupported] = useState(false)
  const [checked, setChecked] = useState(false)
  const [failure, setFailure] = useState<FailureRecord | null>(null)
  const [revision, setRevision] = useState(0)
  const [ready, setReady] = useState<CommittedReady | null>(null)
  const [reconfigure, setReconfigure] = useState<ReconfigureState | null>(null)

  // Pure render derivation: never mutate session limits or allocate global IDs during render.
  const storedLimit = limits.get(session)
  const limitMatchesChoice = storedLimit !== undefined && storedLimit.choice === choice
  const tier = limitMatchesChoice ? storedLimit.cap : choice
  const capReason = limitMatchesChoice ? storedLimit.capReason : null
  const failed = failure !== null
    && failure.session === session
    && failure.video === video
    && failure.choice === choice
    && failure.playbackKey === playbackKey
  const active = probeSupported && !failed && config.enabled && !snapshot.pipPresentationReduced && tier !== 'off'
  const canvasKey = `${revision}:${choice}:${playbackKey}`

  const committedRef = useRef({ config, cssWidth, cssHeight, tier, video })
  useLayoutEffect(() => {
    committedRef.current = { config, cssWidth, cssHeight, tier, video }
    deferResizeRef.current = deferResize
  }, [config, cssWidth, cssHeight, tier, video, deferResize])

  const readCommittedOptions = useCallback(() => {
    const value = committedRef.current
    return buildUpscaleOptions(value.config, value.cssWidth, value.cssHeight, value.tier, value.video, canvasRef.current, displayCanvas.current)
  }, [])

  const readCommittedGeometry = useCallback(() => {
    const value = committedRef.current
    return measureCameraGeometry(
      buildUpscaleOptions(value.config, value.cssWidth, value.cssHeight, value.tier, value.video, canvasRef.current, displayCanvas.current),
      value.video,
    )
  }, [])

  const [geometry, setGeometry] = useState<CameraGeometry>(() =>
    measureCameraGeometry(buildUpscaleOptions(config, cssWidth, cssHeight, tier, video, null, null), video),
  )

  const resolvePendingReconfigure = useCallback(() => {
    const waiter = reconfigureWaiterRef.current
    if (!waiter) return
    reconfigureWaiterRef.current = null
    waiter.resolve()
  }, [])

  const notifyFallbackPainted = useCallback(() => {
    const waiter = reconfigureWaiterRef.current
    if (!waiter || waiter.phase !== 'painting-2d' || waiter.attemptId !== attemptRef.current) return
    if (minAcceptedGenRef.current.attemptId === waiter.attemptId) {
      minAcceptedGenRef.current.minGen = Math.max(minAcceptedGenRef.current.minGen, waiter.nextGen)
    } else {
      minAcceptedGenRef.current = { attemptId: waiter.attemptId, minGen: waiter.nextGen }
    }
    waiter.phase = 'committing-2d'
    setReady(null)
    setReconfigure({ attemptId: waiter.attemptId, nextGen: waiter.nextGen, phase: 'committing-2d' })
  }, [])

  const setCompareOriginal = useCallback((held: boolean) => {
    const instance = renderer.current
    const next = Boolean(held && instance)
    if (comparison.current === next) return
    comparison.current = next
    setComparing(next)
    instance?.setCompareOriginal(next)
  }, [])

  // Step 3 of the 2D handoff: resolve the renderer waiter ONLY AFTER React commits the 2D-visible DOM state.
  useLayoutEffect(() => {
    if (reconfigure?.phase !== 'committing-2d') return
    const waiter = reconfigureWaiterRef.current
    if (waiter && waiter.attemptId === reconfigure.attemptId && waiter.nextGen === reconfigure.nextGen && waiter.phase === 'committing-2d') {
      reconfigureWaiterRef.current = null
      setReconfigure(null)
      waiter.resolve()
    } else {
      setReconfigure(null)
    }
  }, [reconfigure])

  // Synchronize session retry budget per playback generation (persisted in WeakMap across overlay unmount/remount),
  // and clear stale per-attempt failure records when committing a different tier/source/video/session so round-trip
  // tier switches (e.g. quality -> performance -> quality) can retry cleanly.
  useEffect(() => {
    const entry = ensureLimit(session, choice)
    if (entry.retryPlaybackKey !== null && entry.retryPlaybackKey !== playbackKey) {
      // Fresh playback generation allows a new device-loss retry while preserving session overload/model cap.
      entry.retries = 0
      entry.retryPlaybackKey = null
    }
    if (
      failure !== null
      && (failure.session !== session || failure.video !== video || failure.choice !== choice || failure.playbackKey !== playbackKey)
    ) {
      setFailure(null)
    }
  }, [failure, session, video, choice, playbackKey])

  useEffect(() => {
    let cancelled = false
    void probeWebGpu().then(value => { if (!cancelled) { setProbeSupported(value); setChecked(true) } })
    return () => { cancelled = true }
  }, [])

  // Synchronously revoke previous attempt & pending handoff before paint whenever activation identity changes.
  useLayoutEffect(() => {
    return () => {
      attemptRef.current += 1
      comparison.current = false
      resolvePendingReconfigure()
      setReconfigure(null)
      setReady(null)
      setComparing(false)
    }
  }, [active, hasSource, playbackKey, video, session, choice, revision, canvasNode, resolvePendingReconfigure])

  useEffect(() => {
    if (!active || !canvasNode || canvasRef.current !== canvasNode || !hasSource) return
    const attemptId = ++attemptRef.current
    minAcceptedGenRef.current = { attemptId, minGen: 0 }
    const abort = new AbortController()
    let cancelled = false
    let settled = false
    let owned: CameraUpscaler | null = null
    let latestDiagnostics: UpscaleDiagnostics | null = null

    const retryTag = pendingDeviceLossRetry.current
    let retryPendingPresentation = retryTag !== null
      && retryTag.session === session
      && retryTag.video === video
      && retryTag.choice === choice
      && retryTag.playbackKey === playbackKey
    if (retryPendingPresentation) pendingDeviceLossRetry.current = null

    const isCurrent = () => !cancelled && !abort.signal.aborted && !settled && attemptId === attemptRef.current

    const publishDiagnostics = (diagnostics: UpscaleDiagnostics) => {
      if (!isCurrent()) return
      if (diagnostics.presented !== true) {
        if (reconfigureWaiterRef.current?.phase !== 'painting-2d') setReady(null)
        return
      }
      const minGen = minAcceptedGenRef.current.attemptId === attemptId ? minAcceptedGenRef.current.minGen : 0
      if ((diagnostics.presentationGeneration ?? 0) < minGen) return
      // First confirmed frame completes device-loss recovery; subsequent independent errors keep their real reason.
      retryPendingPresentation = false
      const entry = limits.get(session)
      const next: CameraUpscaleState = {
        supported: true,
        mode: 'webgpu',
        tier: diagnostics.tier,
        reason: entry && entry.choice === choice && entry.cap !== choice ? (entry.capReason ?? 'overload') : 'active',
        sourceWidth: diagnostics.sourceWidth,
        sourceHeight: diagnostics.sourceHeight,
        outputWidth: diagnostics.width,
        outputHeight: diagnostics.height,
        scale: diagnostics.scale,
        effectiveTier: diagnostics.effectiveTier,
        passes: Array.isArray(diagnostics.passes) ? [...diagnostics.passes] : [],
        compareOriginal: false,
      }
      setReady(previous => {
        const samePasses = (previous?.state.passes?.length ?? 0) === (next.passes?.length ?? 0)
          && (previous?.state.passes ?? []).every((pass, idx) => pass === next.passes?.[idx])
        if (
          previous
          && previous.session === session
          && previous.video === video
          && previous.choice === choice
          && previous.playbackKey === playbackKey
          && previous.revision === revision
          && previous.canvasNode === canvasNode
          && previous.state.mode === next.mode
          && previous.state.tier === next.tier
          && previous.state.reason === next.reason
          && previous.state.effectiveTier === next.effectiveTier
          && samePasses
          && sameGeometry(previous.state, next)
        ) return previous
        return { session, video, choice, playbackKey, revision, canvasNode, state: next }
      })
    }

    const settleFailure = (reason: 'device-lost' | 'render-error' | 'unsupported', fromRetry: boolean) => {
      if (!isCurrent()) return
      settled = true
      abort.abort()
      resolvePendingReconfigure()
      setReconfigure(null)
      setReady(null)
      comparison.current = false
      setComparing(false)
      const activeRenderer = owned
      owned = null
      if (activeRenderer && renderer.current === activeRenderer) renderer.current = null
      try { activeRenderer?.dispose() } catch { /* ignore lost device */ }
      const entry = ensureLimit(session, choice)
      if (entry.retryPlaybackKey !== null && entry.retryPlaybackKey !== playbackKey) {
        entry.retries = 0
        entry.retryPlaybackKey = null
      }
      if (fromRetry) {
        setFailure({ reason: 'device-lost', session, video, choice, playbackKey })
        return
      }
      if (reason === 'device-lost' && entry.retries === 0) {
        entry.retries = 1
        entry.retryPlaybackKey = playbackKey
        pendingDeviceLossRetry.current = { session, video, choice, playbackKey }
        setRevision(value => value + 1)
        return
      }
      setFailure({ reason, session, video, choice, playbackKey })
    }

    void CameraUpscaler.create({
      canvas: canvasNode,
      video,
      signal: abort.signal,
      options: readCommittedOptions(),
      onBeforeCanvasReconfigure: (nextGen) => {
        if (!isCurrent()) return
        resolvePendingReconfigure()
        return new Promise<void>(resolve => {
          reconfigureWaiterRef.current = { attemptId, nextGen, phase: 'painting-2d', resolve }
          setReconfigure({ attemptId, nextGen, phase: 'painting-2d' })
        })
      },
      onState: (diagnostics) => {
        if (!isCurrent()) return
        latestDiagnostics = diagnostics
        if (owned !== null) publishDiagnostics(diagnostics)
      },
      onDowngrade: (next, downgradeReason = 'overload') => {
        if (!isCurrent()) return
        const entry = ensureLimit(session, choice)
        entry.cap = next
        entry.capReason = downgradeReason
        if (downgradeReason === 'span-unavailable') {
          session.notice('warn', '摄像头画质增强模型不可用，已自动降为省电')
        } else {
          session.notice('warn', next === 'off' ? '摄像头超分负载过高，已关闭' : '摄像头超分负载过高，已降为省电')
        }
        setRevision(value => value + 1)
      },
      onFailure: (reason) => {
        settleFailure(reason, retryPendingPresentation)
      },
    }).then(instance => {
      if (!isCurrent()) {
        try { instance.dispose() } catch { /* ignore */ }
        return
      }
      owned = instance
      renderer.current = instance
      if (interactionRef.current.dragging) instance.setInteracting?.(true)
      instance.update(readCommittedOptions())
      const initialDiag = latestDiagnostics ?? (typeof instance.diagnostics === 'function' ? instance.diagnostics() : null)
      if (initialDiag) publishDiagnostics(initialDiag)
    }).catch((error: unknown) => {
      if (!isCurrent()) return
      const initReason = initErrorReason(error)
      if (initReason === 'aborted') return
      if (retryPendingPresentation) {
        settleFailure('device-lost', true)
      } else if (initReason === 'device-lost') {
        settleFailure('device-lost', false)
      } else if (initReason === 'render-error') {
        settleFailure('render-error', false)
      } else {
        settleFailure('unsupported', false)
      }
    })

    return () => {
      cancelled = true
      abort.abort()
      resolvePendingReconfigure()
      comparison.current = false
      setComparing(false)
      const activeRenderer = owned
      owned = null
      if (activeRenderer && renderer.current === activeRenderer) renderer.current = null
      try { activeRenderer?.dispose() } catch { /* ignore lost device */ }
    }
  }, [active, hasSource, playbackKey, video, session, choice, revision, canvasNode, readCommittedOptions, resolvePendingReconfigure])

  const syncOptions = useCallback(() => {
    if (deferResizeRef.current || interactionRef.current.resizing) return
    renderer.current?.update(readCommittedOptions())
    const next = readCommittedGeometry()
    setGeometry(previous => (sameGeometry(previous, next) ? previous : next))
  }, [readCommittedOptions, readCommittedGeometry])

  const setInteraction = useCallback((next: { dragging: boolean; resizing: boolean }) => {
    const prev = interactionRef.current
    interactionRef.current = next
    if (prev.dragging !== next.dragging) {
      renderer.current?.setInteracting?.(next.dragging)
    }
    if (prev.resizing && !next.resizing && !deferResizeRef.current) {
      syncOptions()
    }
  }, [syncOptions])

  useEffect(() => {
    syncOptions()
  }, [config.crop, cssWidth, cssHeight, tier, video, session, active, canvasKey, canvasNode, deferResize, syncOptions])

  useEffect(() => {
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncOptions)
    if (canvasNode && canvasRef.current === canvasNode) observer?.observe(canvasNode)
    if (displayCanvas.current) observer?.observe(displayCanvas.current)
    window.addEventListener('resize', syncOptions)
    video.addEventListener('resize', syncOptions)
    video.addEventListener('loadedmetadata', syncOptions)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncOptions)
      video.removeEventListener('resize', syncOptions)
      video.removeEventListener('loadedmetadata', syncOptions)
    }
  }, [video, active, canvasKey, canvasNode, syncOptions])

  const retry = useCallback(() => {
    const entry = ensureLimit(session, choice)
    entry.retries = 0
    entry.retryPlaybackKey = null
    pendingDeviceLossRetry.current = null
    setFailure(null)
    setRevision(value => value + 1)
  }, [session, choice])

  const visibleSupported = probeSupported && !(failed && failure?.reason === 'unsupported')
  const canRetry = probeSupported && failed && !snapshot.pipPresentationReduced && tier !== 'off' && config.enabled && hasSource
  const reason = !probeSupported
    ? (checked ? 'unsupported' : 'initializing')
    : snapshot.pipPresentationReduced
      ? 'low-power'
      : tier === 'off'
        ? (choice === 'off' ? 'off' : (capReason ?? 'overload'))
        : failed
          ? failure!.reason
          : !config.enabled
            ? 'hidden'
            : !hasSource
              ? 'initializing'
              : null

  const readyMatches = active
    && canvasNode !== null
    && ready !== null
    && ready.session === session
    && ready.video === video
    && ready.choice === choice
    && ready.playbackKey === playbackKey
    && ready.revision === revision
    && ready.canvasNode === canvasNode

  const forcing2dForCommit = reconfigure?.phase === 'committing-2d'
  const needsFallbackPaint = reconfigure?.phase === 'painting-2d'

  const displayState = useMemo<CameraUpscaleState>(() => {
    if (reason) return { ...INITIAL_UPSCALE_STATE, ...geometry, supported: visibleSupported, reason, ...(canRetry ? { retry } : {}) }
    if (forcing2dForCommit || !readyMatches) {
      return { ...INITIAL_UPSCALE_STATE, ...geometry, supported: visibleSupported, reason: 'initializing' }
    }
    return { ...ready.state, compareOriginal }
  }, [reason, geometry, visibleSupported, canRetry, retry, forcing2dForCommit, readyMatches, ready, compareOriginal])

  return {
    canvas,
    displayCanvas,
    canvasKey,
    active,
    needsFallbackPaint,
    notifyFallbackPainted,
    state: displayState,
    setCompareOriginal,
    setInteraction,
  }
}
